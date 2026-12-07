// utils/rms-pdf.js
const PDFDocument = require('pdfkit');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const db = require('../db');
const { hasItemElevatorId, itemIdSql, itemsByCurrentLabel, groupRowsByElevator } = require('./elevatorLink');
const { generateRMSDocumentName, documentNameToFilename } = require('./document-naming');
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
const { rmsPeriod } = require('./rmsLabel');

const getPdfTranslations = (language = 'hr') =>
  loadTranslations({ namespace: 'rms-pdf', language, defaultLanguage: 'hr' });

// Faults (findings) entered in THIS RMS: all of them, several per elevator are allowed. Findings of other / older RMSs are not listed.
// Without the findings tables (migration not run) there are none.
async function loadVisitFindings(companyId, visitId) {
  try {
    const [rows] = await db.query(
      `SELECT f.id, f.elevator_id, f.elevator_label, f.description
       FROM findings f
       INNER JOIN rms_visit_items i ON i.id = f.source_id AND i.company_id = f.company_id
       WHERE f.company_id = ? AND f.source_type = 'rms_visit_item' AND i.visit_id = ? AND i.company_id = ?
       ORDER BY f.id ASC`,
      [companyId, visitId, companyId]
    );
    return rows;
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') return [];
    throw err;
  }
}

async function generatePdfForRms(rmsId, companyId, options = {}) {
  const query = `
    SELECT v.*,
           DATE_FORMAT(COALESCE(v.rms_month, v.visit_date), '%Y-%m-%d') AS period_date,
           l.name AS location_name,
           u.username AS technician_name
    FROM rms_visits v
    LEFT JOIN locations l ON v.location_id = l.id
    LEFT JOIN users u ON v.user_id = u.id
    WHERE v.id = ?
      AND v.company_id = ?
  `;

  const [results] = await db.query(query, [rmsId, companyId]);
  
  if (results.length === 0) {
    throw new Error('RMS not found');
  }
  
  const rms = results[0];
  // signature state shown in the signature block (a frozen snapshot passes its own info, a live PDF uses the current state)
  const signatureInfo = options.signatureInfo || await loadSignatureInfo('rms', companyId, rms);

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

  let elevators = [];
  let latestVisitItemsByLabel = {};
  let visitFindings = [];

  if (rms.location_id) {
    const [elevatorRows] = await db.query(
      `SELECT id, label, ${unitTypeSql('elevators', await hasUnitTypeColumn())} AS unit_type FROM elevators WHERE location_id = ? AND company_id = ? ORDER BY label ASC`,
      [rms.location_id, companyId]
    );
    elevators = elevatorRows || [];

    const [itemRows] = await db.query(
      `SELECT id, elevator_label, ${itemIdSql('rms_visit_items', await hasItemElevatorId('rms_visit_items'))} AS elevator_id, status, comment
       FROM rms_visit_items WHERE visit_id = ? AND company_id = ?`,
      [rms.id, companyId]
    );
    // matched to the CURRENT elevators by id (survives renames); rows without an id by their label
    latestVisitItemsByLabel = itemsByCurrentLabel(itemRows || [], elevators);
    visitFindings = await loadVisitFindings(companyId, rms.id);
  }
  const locationRow = rms.location_id ? await loadLocationForHeader(companyId, rms.location_id) : null;

  // Generiraj naziv dokumenta (s "/")
  const documentName = generateRMSDocumentName(
    rms.location_name || 'lokacija',
    rms.visit_date,
    rms.rms_period
  );
  
  // Pretvori u naziv datoteke (zamijeni "/" s "-" i hrvatske znakove)
  const baseFileName = documentNameToFilename(documentName);
  // Language-specific file name when a language was requested, so two languages never overwrite each other
  const fileName = ['hr', 'en'].includes(options.language) ? baseFileName.replace(/\.pdf$/i, `-${options.language}.pdf`) : baseFileName;
  // Unique suffix (company + random): document names are guessable and two tenants can generate the same name
  const uniqueFileName = fileName.replace(/\.pdf$/i, `-c${Number(companyId) || 0}-${crypto.randomBytes(6).toString('hex')}.pdf`);
  const filePath = options.outputPath || path.join(__dirname, '..', 'public', 'pdfs', uniqueFileName);

  // Ensure pdfs directory exists
  const pdfsDir = path.dirname(filePath);
  if (!fs.existsSync(pdfsDir)) {
    fs.mkdirSync(pdfsDir, { recursive: true });
  }

  return new Promise((resolve, reject) => {
    const doc = newDocument();
    const writeStream = fs.createWriteStream(filePath);
    doc.pipe(writeStream);

    const fonts = registerFonts(doc);
    const locale = getLocaleForLanguage(companyLanguage);
    const formal = createFormalDocument(doc, {
      fonts,
      footerText: footerLine({ companyName: companyName || 'Liftelo', info: signatureInfo, language: companyLanguage, locale })
    });
    const period = rmsPeriod(rms.period_date);

    // 1. address block (top left) + the company's own logo (top right)
    formal.header({
      lines: formatLocationBlock(locationRow || { name: rms.location_name }, companyLanguage),
      branding
    });

    // 2. title + sentence
    formal.title(translate('rms-pdf:title', companyLanguage, { period }));
    formal.sentence(translate('rms-pdf:executed', companyLanguage, { period }));

    // 3. items per elevator / unit: status, every fault entered in this RMS, the technician's comment
    const hasEscalator = elevators.some((u) => u.unit_type === 'escalator'); // a location with an escalator lists "units"
    formal.section(hasEscalator ? t.sections.itemsUnits : t.sections.items);
    if (elevators.length === 0) {
      formal.paragraph(t.items.none);
    } else {
      const faultsByElevator = groupRowsByElevator(visitFindings, elevators);
      elevators.forEach((elevator) => {
        const item = latestVisitItemsByLabel[elevator.label] || {};
        const rows = (faultsByElevator.get(elevator.id) || []).map((f) => ({ label: t.labels.fault, text: f.description }));
        if (item.comment) rows.push({ label: t.labels.note, text: item.comment });
        formal.unitBlock({
          name: elevator.label,
          statusText: `${t.labels.status}: ${rmsStatusLabel(item.status, companyLanguage, elevator.unit_type) || t.values.notAvailable}`,
          rows
        });
      });
    }
    doc.y += 8;

    // 4. general note
    if (rms.notes_general) {
      formal.section(t.sections.notes);
      formal.paragraph(rms.notes_general, { gap: 16 });
    }

    // attached files (legacy list; images as thumbnails)
    if (rms.uploaded_files) {
      const uploadedFiles = rms.uploaded_files.split(',').map((item) => item.trim()).filter(Boolean);
      if (uploadedFiles.length > 0) {
        formal.section(t.sections.attachments);
        const imageExtensions = ['.jpg', '.jpeg', '.png'];
        const thumbnailWidth = (formal.width - 20) / 2;
        const thumbnailHeight = 120;
        const imageFiles = [];
        uploadedFiles.forEach((stored) => {
          const absolutePath = stored.startsWith('/uploads') ? path.join(__dirname, '..', stored) : (path.isAbsolute(stored) ? stored : path.join(__dirname, '..', stored));
          const filename = path.basename(stored);
          formal.ensureSpace(14);
          doc.font(fonts.regular).fontSize(9).fillColor(COLORS.text).text(`• ${filename}`, formal.left, doc.y, { width: formal.width, link: stored.startsWith('/') ? stored : `/${stored}`, underline: true });
          if (imageExtensions.includes(path.extname(filename).toLowerCase()) && fs.existsSync(absolutePath)) imageFiles.push({ absolutePath });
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
                console.warn('[rms-pdf] attachment image skipped:', err.message);
              }
            });
            doc.y = rowTop + thumbnailHeight + 12;
          }
        }
        doc.y += 6;
      }
    }

    // 5. technician(s) + creation time
    formal.ensureSpace(80);
    formal.section(t.sections.technician);
    formal.field(t.labels.technician, rms.technician || rms.technician_name || t.values.notAvailable, { labelWidth: 110 });
    if (rms.second_technician) formal.field(t.labels.secondTechnician, rms.second_technician, { labelWidth: 110 });
    const createdFormatted = rms.created_at
      ? new Intl.DateTimeFormat(locale, { timeZone: 'Europe/Zagreb', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(rms.created_at))
      : t.values.notAvailable;
    formal.field(t.labels.createdAt, createdFormatted, { labelWidth: 110 });
    doc.y += 12;

    // 6. signatures
    formal.ensureSpace(190);
    formal.section(t.sections.signatures);
    drawSignatureBlock({
      doc,
      info: signatureInfo,
      language: companyLanguage,
      locale,
      fonts,
      technicianFallbackName: rms.technician_name,
      notAvailable: t.values.notAvailable
    });

    doc.end();

    writeStream.on('finish', () => resolve({ success: true, filePath, language: companyLanguage }));
    writeStream.on('error', reject);
    doc.on('error', reject);
  });
}

module.exports = { generatePdfForRms };
