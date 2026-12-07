const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const db = require('../db');
const { hasItemElevatorId, itemIdSql, itemsByCurrentLabel, groupRowsByElevator } = require('./elevatorLink');
const { getResolvedLanguage, getLocaleForLanguage } = require('./i18n/getResolvedLanguage');
const { rmsStatusLabel } = require('./i18n/statusLabels');
const { hasUnitTypeColumn, unitTypeSql } = require('./unitType');
const { loadTranslations } = require('./i18n/loadTranslations');
const { loadSignatureInfo } = require('./reportSignatures');
const { loadBranding } = require('./pdfBranding');
const { drawSignatureBlock, footerLine } = require('./signature-pdf');
const { newDocument, createFormalDocument, registerFonts, COLORS } = require('./pdf-formal');
const { formatLocationBlock, loadLocationForHeader } = require('./locationType');
const { translate } = require('./i18n/translate');
const { drawWorkLinesTable, getWorkLinesTranslations } = require('./work-lines-pdf');
const { loadWorkLines, serializeWorkLine } = require('./workLines');

const getPdfTranslations = (language = 'hr') =>
  loadTranslations({ namespace: 'intervention-pdf', language, defaultLanguage: 'hr' });

// Faults entered in this intervention and faults it resolved (finding_events.intervention_id). Without the findings tables: none.
async function loadInterventionFindings(companyId, interventionId) {
  try {
    const [created] = await db.query(
      `SELECT f.id, f.elevator_id, f.elevator_label, f.description FROM findings f
       WHERE f.company_id = ? AND f.source_type = 'intervention' AND f.source_id = ? ORDER BY f.id ASC`,
      [companyId, interventionId]
    );
    const [resolved] = await db.query(
      `SELECT f.id, f.elevator_id, f.elevator_label, f.description
       FROM finding_events e
       INNER JOIN findings f ON f.id = e.finding_id AND f.company_id = e.company_id
       WHERE e.company_id = ? AND e.intervention_id = ? AND e.event_type = 'resolved' AND f.company_id = ?
       ORDER BY f.id ASC`,
      [companyId, interventionId, companyId]
    );
    return { created, resolved };
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') return { created: [], resolved: [] };
    throw err;
  }
}

async function generatePdfForIntervention(interventionData, pdfPath, companyId, options = {}) {
  let elevators = [];
  let latestVisitItemsByLabel = {};
  let interventionItemsByLabel = {};
  let findingsOfIntervention = { created: [], resolved: [] };

  if (interventionData.location_id) {
    const [elevatorRows] = await db.query(
      `SELECT id, label, ${unitTypeSql('elevators', await hasUnitTypeColumn())} AS unit_type FROM elevators WHERE location_id = ? AND company_id = ? ORDER BY label ASC`,
      [interventionData.location_id, companyId]
    );
    elevators = elevatorRows || [];

    if (interventionData.intervention_id) {
      const [interventionItems] = await db.query(
        `SELECT elevator_label, ${itemIdSql('intervention_items', await hasItemElevatorId('intervention_items'))} AS elevator_id, status, comment
         FROM intervention_items WHERE intervention_id = ? AND company_id = ?`,
        [interventionData.intervention_id, companyId]
      );
      interventionItemsByLabel = itemsByCurrentLabel(interventionItems || [], elevators);
      findingsOfIntervention = await loadInterventionFindings(companyId, interventionData.intervention_id);
    }

    const [visitRows] = await db.query(
      'SELECT id FROM rms_visits WHERE location_id = ? AND company_id = ? ORDER BY visit_date DESC, created_at DESC LIMIT 1',
      [interventionData.location_id, companyId]
    );

    if (visitRows.length > 0) {
      const latestVisitId = visitRows[0].id;
      const [itemRows] = await db.query(
        `SELECT elevator_label, ${itemIdSql('rms_visit_items', await hasItemElevatorId('rms_visit_items'))} AS elevator_id, status, comment
         FROM rms_visit_items WHERE visit_id = ? AND company_id = ?`,
        [latestVisitId, companyId]
      );
      latestVisitItemsByLabel = itemsByCurrentLabel(itemRows || [], elevators);
    }
  }

  let branding = { logo: null, accent: null, heading: null };
  let companyLanguage = 'hr';
  let companyName = '';
  if (companyId) {
    const [[companyRow]] = await db.query(
      'SELECT name, default_language FROM companies WHERE id = ? LIMIT 1',
      [companyId]
    );
    companyName = companyRow?.name || '';
    branding = await loadBranding(companyId);
    companyLanguage = await getResolvedLanguage({
      // options.language = language requested for this export (?lang=); otherwise the company default
      userLanguage: options.language,
      companyLanguage: companyRow?.default_language,
      fallback: 'hr'
    });
  }

  const t = getPdfTranslations(companyLanguage);

  // signature block: a frozen snapshot passes its own info, a live PDF uses the current state of a saved intervention
  let signatureInfo = options.signatureInfo || null;
  if (!signatureInfo && interventionData.intervention_id && companyId) {
    const [[row]] = await db.query('SELECT * FROM interventions WHERE id = ? AND company_id = ?', [interventionData.intervention_id, companyId]);
    if (row) signatureInfo = await loadSignatureInfo('intervention', companyId, row);
  }

  const locationRow = interventionData.location_id ? await loadLocationForHeader(companyId, interventionData.location_id) : null;

  return new Promise((resolve, reject) => {
    // Osiguraj da direktorij postoji
    const pdfDir = path.dirname(pdfPath);
    if (!fs.existsSync(pdfDir)) {
      fs.mkdirSync(pdfDir, { recursive: true });
    }

    const doc = newDocument();
    const stream = fs.createWriteStream(pdfPath);
    doc.pipe(stream);

    const fonts = registerFonts(doc);
    const locale = getLocaleForLanguage(companyLanguage);
    const formal = createFormalDocument(doc, {
      fonts,
      footerText: footerLine({ companyName: companyName || 'Liftelo', info: signatureInfo, language: companyLanguage, locale })
    });
    const dateFormatted = interventionData.date
      ? new Intl.DateTimeFormat(locale, { timeZone: 'Europe/Zagreb', dateStyle: 'short' }).format(new Date(interventionData.date))
      : t.values.notAvailable;

    // address block + company logo, small title, date and status as plain text
    formal.header({
      lines: formatLocationBlock(locationRow || { name: interventionData.location }, companyLanguage),
      branding
    });
    formal.title(translate('intervention-pdf:title', companyLanguage, { date: dateFormatted }));
    formal.field(t.labels.date, dateFormatted, { labelWidth: 110 });
    formal.field(t.labels.status, rmsStatusLabel(interventionData.status, companyLanguage) || t.values.notAvailable, { labelWidth: 110 });
    doc.y += 10;

    const hasEscalator = elevators.some((u) => u.unit_type === 'escalator'); // generic "units" wording when an escalator is present

    // items per elevator of this intervention: status, faults entered, faults resolved, comment
    formal.section(hasEscalator ? t.sections.itemsInterventionUnits : t.sections.itemsIntervention);
    if (elevators.length === 0) {
      formal.paragraph(t.values.noElevators);
    } else {
      const createdBy = groupRowsByElevator(findingsOfIntervention.created, elevators);
      const resolvedBy = groupRowsByElevator(findingsOfIntervention.resolved, elevators);
      elevators.forEach((elevator) => {
        const item = interventionItemsByLabel[elevator.label] || {};
        const rows = [
          ...(createdBy.get(elevator.id) || []).map((f) => ({ label: t.labels.fault, text: f.description })),
          ...(resolvedBy.get(elevator.id) || []).map((f) => ({ label: t.labels.resolved, text: f.description }))
        ];
        if (item.comment) rows.push({ label: t.labels.note, text: item.comment });
        formal.unitBlock({
          name: elevator.label,
          statusText: item.status ? `${t.labels.status}: ${rmsStatusLabel(item.status, companyLanguage, elevator.unit_type)}` : '',
          rows
        });
      });
    }
    doc.y += 8;

    // items of the latest RMS of the location
    formal.section(hasEscalator ? t.sections.itemsLatestRmsUnits : t.sections.itemsLatestRms);
    if (elevators.length === 0) {
      formal.paragraph(t.values.noElevators);
    } else {
      elevators.forEach((elevator) => {
        const item = latestVisitItemsByLabel[elevator.label] || {};
        formal.unitBlock({
          name: elevator.label,
          statusText: `${t.labels.status}: ${rmsStatusLabel(item.status, companyLanguage, elevator.unit_type) || t.values.notAvailable}`,
          rows: item.comment ? [{ label: t.labels.note, text: item.comment }] : []
        });
      });
    }
    doc.y += 8;

    // notes / description of the work
    formal.section(t.sections.notes);
    formal.paragraph(interventionData.notes || t.values.noComment, { gap: 16 });

    // work / material table: empty ruled table for handwriting when nothing was entered, otherwise the entered rows
    formal.ensureSpace(110);
    formal.section(getWorkLinesTranslations(companyLanguage).title);
    drawWorkLinesTable({
      doc,
      lines: interventionData.workLines || [],
      language: companyLanguage,
      locale,
      fonts,
      colors: { text: COLORS.text },
      bottomLimit: () => doc.page.height - doc.page.margins.bottom - 22
    });
    doc.y += 12;

    if (interventionData.uploadedFiles && interventionData.uploadedFiles.length > 0) {
      formal.section(t.sections.attachments);
      const imageExtensions = ['.jpg', '.jpeg', '.png']; // pdfkit cannot embed webp
      const thumbnailWidth = (formal.width - 20) / 2;
      const thumbnailHeight = 120;
      const imageFiles = [];

      interventionData.uploadedFiles.forEach((stored) => {
        const absolutePath = stored.startsWith('/uploads')
          ? path.join(__dirname, '..', stored)
          : (path.isAbsolute(stored) ? stored : path.join(__dirname, '..', stored));
        const filename = path.basename(stored);
        formal.ensureSpace(14);
        doc.font(fonts.regular).fontSize(9).fillColor(COLORS.text)
          .text(`• ${filename}`, formal.left, doc.y, { width: formal.width, link: stored.startsWith('/') ? stored : `/${stored}`, underline: true });
        if (imageExtensions.includes(path.extname(filename).toLowerCase()) && fs.existsSync(absolutePath)) {
          imageFiles.push({ absolutePath });
        }
      });

      if (imageFiles.length > 0) {
        doc.y += 6;
        for (let index = 0; index < imageFiles.length; index += 2) {
          formal.ensureSpace(thumbnailHeight + 16);
          const rowTop = doc.y;
          [imageFiles[index], imageFiles[index + 1]].forEach((img, k) => {
            if (!img) return;
            try {
              doc.image(img.absolutePath, formal.left + k * (thumbnailWidth + 20), rowTop, { fit: [thumbnailWidth, thumbnailHeight] });
            } catch (err) {
              console.warn('[intervention-pdf] photo skipped:', err.message);
            }
          });
          doc.y = rowTop + thumbnailHeight + 12;
        }
      }
      doc.y += 6;
    }

    // technicians + creation time
    formal.ensureSpace(80);
    formal.section(t.sections.technician);
    formal.field(t.labels.technician, interventionData.technician || t.values.notAvailable, { labelWidth: 110 });
    if (interventionData.second_technician) formal.field(t.labels.secondTechnician, interventionData.second_technician, { labelWidth: 110 });
    const createdFormatted = interventionData.created_at
      ? new Intl.DateTimeFormat(locale, { timeZone: 'Europe/Zagreb', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(interventionData.created_at))
      : t.values.notAvailable;
    formal.field(t.labels.createdAt, createdFormatted, { labelWidth: 110 });
    doc.y += 12;

    formal.ensureSpace(190);
    formal.section(t.sections.signatures);
    drawSignatureBlock({
      doc,
      info: signatureInfo,
      language: companyLanguage,
      locale,
      fonts,
      technicianFallbackName: interventionData.technician,
      notAvailable: t.values.notAvailable
    });

    doc.end();

    stream.on('finish', () => resolve(pdfPath));
    stream.on('error', (err) => reject(err));
  });
}

// Data for the PDF of a saved intervention (shared by GET /api/interventions/:id/pdf and the frozen snapshots).
// Returns null when the intervention does not exist in this company.
async function loadInterventionPdfData(interventionId, companyId) {
  const [rows] = await db.query('SELECT * FROM interventions WHERE id = ? AND company_id = ?', [interventionId, companyId]);
  if (rows.length === 0) return null;
  const intervention = rows[0];

  const [locRows] = await db.query('SELECT name FROM locations WHERE id = ? AND company_id = ?', [intervention.location_id, companyId]);
  const locationName = locRows.length > 0 ? locRows[0].name : null;

  const uploadedFiles = intervention.uploaded_files
    ? intervention.uploaded_files.split(',').map(item => item.trim()).filter(Boolean)
    : [];
  try {
    const [photoRows] = await db.query(
      'SELECT file_path FROM intervention_photos WHERE company_id = ? AND intervention_id = ? ORDER BY created_at ASC, id ASC',
      [companyId, intervention.id]
    );
    photoRows.forEach((row) => uploadedFiles.push(row.file_path));
  } catch (photoErr) {
    // table missing before the migration was applied: the PDF still works with the legacy files
    console.warn('intervention_photos not readable for PDF:', photoErr.code || photoErr.message);
  }

  const workLines = (await loadWorkLines(db, 'intervention', companyId, intervention.id)).map(serializeWorkLine);

  const [[companyRow]] = await db.query('SELECT logo_path FROM companies WHERE id = ? LIMIT 1', [companyId]);
  return {
    technician: intervention.technician,
    second_technician: intervention.second_technician,
    intervention_id: intervention.id,
    location: locationName,
    location_id: intervention.location_id,
    date: intervention.date,
    notes: intervention.notes,
    status: intervention.status,
    created_at: intervention.created_at,
    uploadedFiles,
    workLines,
    companyLogoPath: companyRow?.logo_path || null
  };
}

// Frozen snapshot PDF: writes the PDF of intervention `id` to `pdfPath` with the given signature info.
async function generateInterventionPdfById(interventionId, companyId, pdfPath, options = {}) {
  const data = await loadInterventionPdfData(interventionId, companyId);
  if (!data) throw new Error('Intervention not found');
  await generatePdfForIntervention(data, pdfPath, companyId, options);
  return pdfPath;
}

module.exports = generatePdfForIntervention;
module.exports.loadInterventionPdfData = loadInterventionPdfData;
module.exports.generateInterventionPdfById = generateInterventionPdfById;
