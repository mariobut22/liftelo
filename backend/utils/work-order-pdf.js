const PDFDocument = require('pdfkit');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const db = require('../db');
const { hasUnitTypeColumn, unitTypeSql } = require('./unitType');
const { generateInitials, documentNameToFilename } = require('./document-naming');
const { getResolvedLanguage, getLocaleForLanguage } = require('./i18n/getResolvedLanguage');
const { workOrderStatusLabel } = require('./i18n/statusLabels');
const { loadTranslations } = require('./i18n/loadTranslations');
const { drawWorkLinesTable, getWorkLinesTranslations } = require('./work-lines-pdf');
const { loadBranding } = require('./pdfBranding');
const { newDocument, createFormalDocument, registerFonts, COLORS } = require('./pdf-formal');
const { formatLocationBlock, loadLocationForHeader } = require('./locationType');
const { loadWorkLines, serializeWorkLine } = require('./workLines');

const getPdfTranslations = (language = 'hr') =>
  loadTranslations({ namespace: 'work-order-pdf', language, defaultLanguage: 'hr' });

const formatDate = (value, locale, fallback) => {
  if (!value) return fallback;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'short' }).format(new Date(value));
};

const formatDateTime = (value, locale, fallback) => {
  if (!value) return fallback;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' }).format(new Date(value));
};

const sanitizeWorkOrderName = (locationName, dueDate) => {
  const initials = generateInitials(locationName || 'lokacija');
  const formattedDate = dueDate
    ? new Intl.DateTimeFormat('hr-HR', { dateStyle: 'short' }).format(new Date(dueDate))
    : 'bez-datuma';
  const randomNumber = Math.floor(1000 + Math.random() * 9000);
  return `${initials}-RADNI-NALOG-${formattedDate}-${randomNumber}`;
};

async function generatePdfForWorkOrder(workOrderId, companyId, options = {}) {
  const [orders] = await db.query(
    `SELECT w.*, l.name AS location_name
     FROM work_orders w
     LEFT JOIN locations l ON w.location_id = l.id
     WHERE w.id = ?
       AND w.company_id = ?`,
    [workOrderId, companyId]
  );

  if (!orders.length) {
    throw new Error('Work order not found');
  }

  const workOrder = orders[0];

  const [[companyRow]] = await db.query(
    'SELECT name, default_language FROM companies WHERE id = ? LIMIT 1',
    [companyId]
  );
  const branding = await loadBranding(companyId);
  const companyLanguage = await getResolvedLanguage({
    // options.language = language requested for this export (?lang=); otherwise the company default
    userLanguage: options.language,
    companyLanguage: companyRow?.default_language,
    fallback: 'hr'
  });
  const t = getPdfTranslations(companyLanguage);
  const locale = getLocaleForLanguage(companyLanguage);

  const [items] = await db.query(
    `SELECT description, sort_order
     FROM work_order_items
     WHERE work_order_id = ?
       AND company_id = ?
     ORDER BY sort_order ASC, id ASC`,
    [workOrderId, companyId]
  );

  const workLines = (await loadWorkLines(db, 'work_order', companyId, workOrderId)).map(serializeWorkLine);

  const [elevatorRows] = await db.query(
    `SELECT e.label, ${unitTypeSql('e', await hasUnitTypeColumn())} AS unit_type
     FROM work_order_elevators woe
     INNER JOIN elevators e ON woe.elevator_id = e.id
     WHERE woe.work_order_id = ?
       AND woe.company_id = ?
     ORDER BY e.label ASC`,
    [workOrderId, companyId]
  );

  const [userRows] = await db.query(
    `SELECT u.full_name, u.username
     FROM work_order_users wou
     INNER JOIN users u ON wou.user_id = u.id
     WHERE wou.work_order_id = ?
       AND wou.company_id = ?
     ORDER BY u.full_name ASC, u.username ASC`,
    [workOrderId, companyId]
  );

  const documentName = sanitizeWorkOrderName(workOrder.location_name, workOrder.due_date);
  const baseFileName = documentNameToFilename(documentName);
  // Language-specific file name when a language was requested, so two languages never overwrite each other
  const fileName = ['hr', 'en'].includes(options.language) ? baseFileName.replace(/\.pdf$/i, `-${options.language}.pdf`) : baseFileName;
  // Unique suffix (company + random): document names are guessable and two tenants can generate the same name
  const uniqueFileName = fileName.replace(/\.pdf$/i, `-c${Number(companyId) || 0}-${crypto.randomBytes(6).toString('hex')}.pdf`);
  const filePath = path.join(__dirname, '..', 'public', 'pdfs', uniqueFileName);

  const pdfsDir = path.join(__dirname, '..', 'public', 'pdfs');
  if (!fs.existsSync(pdfsDir)) {
    fs.mkdirSync(pdfsDir, { recursive: true });
  }

  const locationRow = workOrder.location_id ? await loadLocationForHeader(companyId, workOrder.location_id) : null;

  return new Promise((resolve, reject) => {
    const doc = newDocument();
    const writeStream = fs.createWriteStream(filePath);
    doc.pipe(writeStream);

    const fonts = registerFonts(doc);
    const footerText = [companyRow?.name || 'Liftelo', `${t.footer.generatedAt} ${formatDateTime(new Date(), locale, '')}`].join('  ·  ');
    const formal = createFormalDocument(doc, { fonts, footerText });

    formal.header({ lines: formatLocationBlock(locationRow || { name: workOrder.location_name }, companyLanguage), branding });
    formal.title(t.title);

    formal.section(t.sections.workOrderInfo);
    formal.field(t.labels.status, workOrderStatusLabel(workOrder.status, companyLanguage) || t.values.notAvailable, { labelWidth: 110 });
    formal.field(t.labels.issuedDate, formatDate(workOrder.issued_date, locale, t.values.notAvailable), { labelWidth: 110 });
    formal.field(t.labels.dueDate, formatDate(workOrder.due_date, locale, t.values.notAvailable), { labelWidth: 110 });
    formal.field(t.labels.createdAt, formatDateTime(workOrder.created_at, locale, t.values.notAvailable), { labelWidth: 110 });
    doc.y += 10;

    formal.section(t.sections.assignedUsers);
    if (!userRows.length) {
      formal.paragraph(t.values.noAssignedUsers, { gap: 10 });
    } else {
      userRows.forEach((user) => {
        formal.ensureSpace(14);
        doc.font(fonts.regular).fontSize(9.5).fillColor(COLORS.text).text(`• ${user.full_name || user.username || t.values.notAvailable}`, formal.left, doc.y, { width: formal.width });
      });
      doc.y += 10;
    }

    formal.section(elevatorRows.length === 0 || elevatorRows.every((u) => u.unit_type !== 'escalator') ? t.sections.elevators : elevatorRows.every((u) => u.unit_type === 'escalator') ? t.sections.elevatorsEscalators : t.sections.elevatorsUnits);
    if (!elevatorRows.length) {
      formal.paragraph(t.values.noElevators, { gap: 10 });
    } else {
      elevatorRows.forEach((elevator) => {
        formal.ensureSpace(14);
        doc.font(fonts.regular).fontSize(9.5).fillColor(COLORS.text).text(`• ${elevator.label}`, formal.left, doc.y, { width: formal.width });
      });
      doc.y += 10;
    }

    formal.section(t.sections.items);
    if (!items.length) {
      formal.paragraph(t.values.noItems, { gap: 10 });
    } else {
      items.forEach((item) => {
        formal.ensureSpace(14);
        doc.font(fonts.regular).fontSize(9.5).fillColor(COLORS.text).text(`• ${item.description}`, formal.left, doc.y, { width: formal.width });
      });
      doc.y += 10;
    }

    // work / material table: empty ruled table for handwriting when nothing was entered, otherwise the entered rows
    formal.ensureSpace(130);
    formal.section(getWorkLinesTranslations(companyLanguage).title);
    drawWorkLinesTable({
      doc,
      lines: workLines,
      language: companyLanguage,
      locale,
      fonts,
      colors: { text: COLORS.text },
      bottomLimit: formal.bottomLimit
    });
    doc.y += 12;

    if (workOrder.general_comment) {
      formal.section(t.sections.note);
      formal.paragraph(workOrder.general_comment, { gap: 16 });
    }

    // signatures: two empty lines for handwriting (a work order has no in-app signature)
    formal.ensureSpace(110);
    formal.section(t.sections.signatures);
    const gap = 30;
    const colWidth = (formal.width - gap) / 2;
    const top = doc.y + 4;
    [[formal.left, t.labels.signatureTechnician], [formal.left + colWidth + gap, t.labels.signatureClient]].forEach(([x, caption]) => {
      doc.font(fonts.regular).fontSize(9).fillColor(COLORS.muted).text(caption, x, top, { width: colWidth, lineBreak: false });
      doc.moveTo(x, top + 62).lineTo(x + colWidth, top + 62).lineWidth(0.6).strokeColor(COLORS.text).stroke();
    });
    doc.y = top + 72;

    doc.end();

    writeStream.on('finish', () => resolve({ filePath }));
    writeStream.on('error', (err) => reject(err));
  });
}

module.exports = {
  generatePdfForWorkOrder
};
