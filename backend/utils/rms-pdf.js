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
const { hasFindingsTables } = require('./findings');

const MAX_REMINDERS_PER_ELEVATOR = 10;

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

// "From before" reminder: faults of this location that were already OPEN when this RMS was created. A stable snapshot: the state is derived
// from the events written BEFORE the RMS (created_at strictly earlier), so closing a fault later never changes an RMS that was issued
// earlier. Faults entered in this RMS itself are never included. Read-only; any failure (no tables, query error) = no reminder rows.
async function loadEarlierOpenFindings(companyId, rms) {
  try {
    if (!rms.location_id || !rms.created_at || !(await hasFindingsTables())) return { rows: [], answers: new Map() };
    const [rows] = await db.query(
      `SELECT f.id, f.elevator_id, f.elevator_label, f.description, f.created_at,
         (SELECT e.state FROM finding_events e
           WHERE e.finding_id = f.id AND e.company_id = f.company_id AND e.state IS NOT NULL AND e.created_at < v.created_at
           ORDER BY e.created_at DESC, e.id DESC LIMIT 1) AS state_then
       FROM findings f
       INNER JOIN rms_visits v ON v.id = ? AND v.company_id = f.company_id
       WHERE f.company_id = ? AND f.location_id = ? AND f.created_at < v.created_at
         AND NOT EXISTS (SELECT 1 FROM rms_visit_items i WHERE f.source_type = 'rms_visit_item' AND i.id = f.source_id AND i.visit_id = ? AND i.company_id = f.company_id)
       HAVING state_then IS NULL OR state_then <> 'resolved'
       ORDER BY f.created_at ASC, f.id ASC`,
      [rms.id, companyId, rms.location_id, rms.id]
    );
    // answers given in THIS RMS (waiting_part / in_progress); the audit row carries the RMS id ("still the same" is not recorded anywhere)
    const [audit] = await db.query(
      `SELECT metadata FROM audit_logs WHERE company_id = ? AND action = 'finding_status_changed'
         AND CAST(JSON_UNQUOTE(JSON_EXTRACT(metadata, '$.rms_visit_id')) AS UNSIGNED) = ?`,
      [companyId, Number(rms.id)]
    );
    const answers = new Map();
    for (const row of audit) {
      try {
        const meta = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
        if (meta && Number(meta.rms_visit_id) === Number(rms.id) && ['waiting_part', 'in_progress'].includes(meta.to)) answers.set(Number(meta.finding_id), meta.to);
      } catch { /* unreadable audit row: no answer shown */ }
    }
    return { rows, answers };
  } catch (err) {
    console.warn('[rms-pdf] earlier open faults skipped:', err.message);
    return { rows: [], answers: new Map() };
  }
}

const formatDmy = (value) => {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Zagreb', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(new Date(value));
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return `${get('day')}. ${get('month')}. ${get('year')}.`;
};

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
  let earlier = { rows: [], answers: new Map() };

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
    earlier = await loadEarlierOpenFindings(companyId, rms);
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
      const earlierByElevator = groupRowsByElevator(earlier.rows, elevators);
      const hasReminders = [...earlierByElevator.values()].some((list) => list.length > 0);
      elevators.forEach((elevator) => {
        const item = latestVisitItemsByLabel[elevator.label] || {};
        const rows = (faultsByElevator.get(elevator.id) || []).map((f) => ({ label: t.labels.fault, text: f.description }));
        if (item.comment) rows.push({ label: t.labels.note, text: item.comment });
        // reminder: faults already open before this RMS (oldest first), purely informational
        const reminders = earlierByElevator.get(elevator.id) || [];
        reminders.slice(0, MAX_REMINDERS_PER_ELEVATOR).forEach((f) => {
          const detail = [translate('rms-pdf:earlier.openedOn', companyLanguage, { date: formatDmy(f.created_at) })];
          if (f.state_then === 'waiting_part') detail.push(translate('rms-pdf:earlier.waitingPart', companyLanguage));
          if (f.state_then === 'in_progress') detail.push(translate('rms-pdf:earlier.inProgress', companyLanguage));
          const answer = earlier.answers.get(Number(f.id));
          if (answer) detail.push(translate('rms-pdf:earlier.answer', companyLanguage, { answer: translate(`rms-pdf:earlier.answers.${answer}`, companyLanguage) }));
          rows.push({ label: t.labels.earlierFault, text: f.description, detail: detail.join(' · ') });
        });
        if (reminders.length > MAX_REMINDERS_PER_ELEVATOR) {
          rows.push({ label: '', text: translate('rms-pdf:earlier.more', companyLanguage, { count: reminders.length - MAX_REMINDERS_PER_ELEVATOR }) });
        }
        formal.unitBlock({
          name: elevator.label,
          statusText: `${t.labels.status}: ${rmsStatusLabel(item.status, companyLanguage, elevator.unit_type) || t.values.notAvailable}`,
          rows,
          labelWidth: hasReminders ? 112 : undefined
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
