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
const { loadBranding, drawCompanyLogo } = require('./pdfBranding');
const { loadWorkLines, serializeWorkLine } = require('./workLines');

const getPdfTranslations = (language = 'hr') =>
  loadTranslations({ namespace: 'work-order-pdf', language, defaultLanguage: 'hr' });

const formatDate = (value, locale, fallback) => {
  if (!value) return fallback;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'short' }).format(new Date(value));
};

const formatTime = (value, locale, fallback) => {
  if (!value) return fallback;
  return new Intl.DateTimeFormat(locale, { timeStyle: 'medium' }).format(new Date(value));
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
    `SELECT w.*, l.name AS location_name, l.address, l.contact_person, l.contact_phone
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
  const headingColor = branding.heading || '#000000';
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

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      margin: 50,
      size: 'A4',
      bufferPages: true
    });
    const writeStream = fs.createWriteStream(filePath);
    doc.pipe(writeStream);

    const fontPath = path.join(__dirname, '..', 'fonts', 'DejaVuSans.ttf');
    const fontBoldPath = path.join(__dirname, '..', 'fonts', 'DejaVuSans-Bold.ttf');

    if (fs.existsSync(fontPath)) {
      doc.registerFont('DejaVu', fontPath);
    }
    if (fs.existsSync(fontBoldPath)) {
      doc.registerFont('DejaVu-Bold', fontBoldPath);
    }

    const logoPath = path.join(__dirname, '..', 'public', 'logo.png');
    if (fs.existsSync(logoPath)) {
      doc.image(logoPath, 400, 50, { width: 150 });
    }

    // company logo (right aligned, left of the Liftelo logo); nothing is drawn without a valid logo
    drawCompanyLogo(doc, branding, { x: 300, y: 50, width: 90, height: 48 });

    doc.fontSize(20)
      .fillColor(headingColor)
      .font(fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold')
      .text(t.title, 50, 50);

    doc.moveDown(2);

    doc.fontSize(14)
      .fillColor(headingColor)
      .font(fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold')
      .text(t.sections.locationInfo);

    doc.fontSize(11)
      .fillColor('#000000')
      .font(fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica');

    doc.moveDown(0.5);
    doc.text(`${t.labels.location}: ${workOrder.location_name || t.values.notAvailable}`);
    doc.text(`${t.labels.address}: ${workOrder.address || t.values.notAvailable}`);
    doc.text(`${t.labels.contactPerson}: ${workOrder.contact_person || t.values.notAvailable}`);
    doc.text(`${t.labels.contactPhone}: ${workOrder.contact_phone || t.values.notAvailable}`);

    doc.moveDown(1.5);

    doc.fontSize(14)
      .fillColor(headingColor)
      .font(fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold')
      .text(t.sections.workOrderInfo);

    doc.fontSize(11)
      .fillColor('#000000')
      .font(fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica');

    doc.moveDown(0.5);
    doc.text(`${t.labels.status}: ${workOrderStatusLabel(workOrder.status, companyLanguage) || t.values.notAvailable}`);
    doc.text(`${t.labels.issuedDate}: ${formatDate(workOrder.issued_date, locale, t.values.notAvailable)}`);
    doc.text(`${t.labels.dueDate}: ${formatDate(workOrder.due_date, locale, t.values.notAvailable)}`);
    doc.text(`${t.labels.createdDate}: ${formatDate(workOrder.created_at, locale, t.values.notAvailable)}`);
    doc.text(`${t.labels.createdTime}: ${formatTime(workOrder.created_at, locale, t.values.notAvailable)}`);

    doc.moveDown(1.5);

    doc.fontSize(14)
      .fillColor(headingColor)
      .font(fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold')
      .text(t.sections.assignedUsers);

    doc.fontSize(11)
      .fillColor('#000000')
      .font(fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica');

    doc.moveDown(0.5);
    if (!userRows.length) {
      doc.text(t.values.noAssignedUsers);
    } else {
      userRows.forEach(user => {
        const label = user.full_name || user.username || t.values.notAvailable;
        doc.text(`• ${label}`);
      });
    }

    doc.moveDown(1.5);

    doc.fontSize(14)
      .fillColor(headingColor)
      .font(fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold')
      .text(elevatorRows.length === 0 || elevatorRows.every((u) => u.unit_type !== 'escalator') ? t.sections.elevators : elevatorRows.every((u) => u.unit_type === 'escalator') ? t.sections.elevatorsEscalators : t.sections.elevatorsUnits);

    doc.fontSize(11)
      .fillColor('#000000')
      .font(fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica');

    doc.moveDown(0.5);
    if (!elevatorRows.length) {
      doc.text(t.values.noElevators);
    } else {
      elevatorRows.forEach(elevator => {
        doc.text(`• ${elevator.label}`);
      });
    }

    doc.moveDown(1.5);

    doc.fontSize(14)
      .fillColor(headingColor)
      .font(fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold')
      .text(t.sections.items);

    doc.fontSize(11)
      .fillColor('#000000')
      .font(fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica');

    doc.moveDown(0.5);
    if (!items.length) {
      doc.text(t.values.noItems);
    } else {
      items.forEach(item => {
        doc.text(`• ${item.description}`);
      });
    }

    doc.moveDown(1.5);

    // work / material table: empty ruled table for handwriting when nothing was entered, otherwise the entered rows
    const workLinesBottom = () => doc.page.height - doc.page.margins.bottom - 30;
    if (doc.y + 130 > workLinesBottom()) doc.addPage();
    doc.fontSize(14)
      .fillColor(headingColor)
      .font(fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold')
      .text(getWorkLinesTranslations(companyLanguage).title, 50, doc.y);
    doc.moveDown(0.5);
    drawWorkLinesTable({
      doc,
      lines: workLines,
      language: companyLanguage,
      locale,
      fonts: {
        regular: fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica',
        bold: fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold'
      },
      colors: { text: '#000000' },
      bottomLimit: workLinesBottom
    });
    doc.moveDown(1.5);

    if (workOrder.general_comment) {
      doc.fontSize(14)
        .fillColor(headingColor)
        .font(fs.existsSync(fontBoldPath) ? 'DejaVu-Bold' : 'Helvetica-Bold')
        .text(t.sections.note);

      doc.fontSize(11)
        .fillColor('#000000')
        .font(fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica');

      doc.moveDown(0.5);
      doc.text(workOrder.general_comment, { width: 500, align: 'left' });
      doc.moveDown(1.5);
    }

    doc.moveDown(2);
    if (doc.y + 40 > doc.page.height - doc.page.margins.bottom - 30) doc.addPage();
    doc.fontSize(10).fillColor('#000000').font(fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica');
    doc.text('_________________________________');
    doc.text(t.labels.signatureTechnician);

    const footerTextDate = `${t.footer.generatedAt}: ${new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'medium' }).format(new Date())}`;
    const footerTextCompany = companyRow?.name || 'Liftelo';
    const footerFont = fs.existsSync(fontPath) ? 'DejaVu' : 'Helvetica';
    const footerRange = doc.bufferedPageRange();
    for (let i = 0; i < footerRange.count; i += 1) {
      doc.switchToPage(footerRange.start + i);
      const footerTopY = doc.page.height - doc.page.margins.bottom - 18;
      doc.fontSize(8)
        .fillColor('#666666')
        .font(footerFont)
        .text(footerTextDate, 50, footerTopY, { align: 'left', lineBreak: false });
      doc.text(footerTextCompany, 50, footerTopY + 10, { align: 'left', lineBreak: false });
    }

    doc.end();

    writeStream.on('finish', () => resolve({ filePath }));
    writeStream.on('error', (err) => reject(err));
  });
}

module.exports = {
  generatePdfForWorkOrder
};
