'use strict';
/*
 * Formal black-and-white look shared by the generated PDF documents (RMS, intervention, work order; the logbook and the monthly report
 * follow the same rules). PRESENTATION ONLY: nothing here is part of a content hash (utils/reportSignatures.js hashes rows, items, photos,
 * signatures and findings, never layout), so the layout can change without invalidating signed documents.
 *
 * Rules (docs/infrastructure.md "PDF dokumenti: formalni izgled"):
 *   - only black and greys: NO colour anywhere (the company accent colour is no longer used in PDFs), no coloured chips or fills;
 *   - A4, margin 50, DejaVu fonts (backend/fonts);
 *   - top-left address block (utils/locationType.js formatLocationBlock), the company logo once top right (drawCompanyLogo, box 150x46);
 *   - a SMALL title (12 pt bold) with a black rule under it, sections = 10 pt bold with a thin grey rule;
 *   - statuses are plain text ("Status: O.K."); signatures are lines with name / role / time underneath (utils/signature-pdf.js);
 *   - footer on every page (small grey): company · document number · control hash · issue time.
 * New PDF in this style: createFormalDocument(doc, { footerText }) -> { header, title, sentence, section, paragraph, unitBlock, ensureSpace, ... }.
 */
const fs = require('fs');
const path = require('path');
const { drawCompanyLogo } = require('./pdfBranding');

const COLORS = Object.freeze({ text: '#000000', muted: '#555555', rule: '#999999' });
const MARGIN = 50;
const LOGO_BOX = Object.freeze({ width: 150, height: 46 });

const FONT_REGULAR = path.join(__dirname, '..', 'fonts', 'DejaVuSans.ttf');
const FONT_BOLD = path.join(__dirname, '..', 'fonts', 'DejaVuSans-Bold.ttf');

/** Registers the DejaVu fonts on the document and returns { regular, bold } names (Helvetica when the files are missing). */
function registerFonts(doc) {
  const hasRegular = fs.existsSync(FONT_REGULAR);
  const hasBold = fs.existsSync(FONT_BOLD);
  if (hasRegular) doc.registerFont('DejaVu', FONT_REGULAR);
  if (hasBold) doc.registerFont('DejaVu-Bold', FONT_BOLD);
  return { regular: hasRegular ? 'DejaVu' : 'Helvetica', bold: hasBold ? 'DejaVu-Bold' : 'Helvetica-Bold' };
}

/** New A4 document with the formal margins. */
const newDocument = (options = {}) => {
  const PDFDocument = require('pdfkit');
  return new PDFDocument({ margin: MARGIN, size: 'A4', ...options });
};

function createFormalDocument(doc, { footerText = '', fonts = registerFonts(doc), footerOnEveryPage = true } = {}) {
  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const bottomLimit = () => doc.page.height - doc.page.margins.bottom - 22; // keeps clear of the footer line
  const setBody = () => { doc.font(fonts.regular).fontSize(9.5).fillColor(COLORS.text); };

  const drawFooter = () => {
    if (!footerText) return;
    const previousY = doc.y;
    doc.font(fonts.regular).fontSize(7).fillColor(COLORS.muted)
      .text(footerText, left, doc.page.height - doc.page.margins.bottom - 10, { width, align: 'left', lineBreak: false });
    doc.y = previousY;
  };
  if (footerOnEveryPage) {
    drawFooter();
    doc.on('pageAdded', () => { drawFooter(); setBody(); });
  }

  const ensureSpace = (height) => {
    if (doc.y + height > bottomLimit()) {
      doc.addPage();
      setBody();
    }
  };

  /** Address block top left (lines = formatLocationBlock result) + company logo top right. */
  const header = ({ lines = [], branding = null } = {}) => {
    const top = 52;
    doc.y = top;
    const textWidth = width - LOGO_BOX.width - 20;
    lines.forEach((line, index) => {
      doc.font(line.bold || index === 0 ? fonts.bold : fonts.regular).fontSize(index === 0 ? 11 : 10).fillColor(COLORS.text)
        .text(line.text, left, doc.y, { width: textWidth });
    });
    const hasLogo = drawCompanyLogo(doc, branding, { x: left + width - LOGO_BOX.width, y: 48, width: LOGO_BOX.width, height: LOGO_BOX.height });
    doc.y = Math.max(doc.y, hasLogo ? 98 : top) + 22;
    setBody();
  };

  /** Small title (12 pt bold) with a black rule under it. */
  const title = (text) => {
    doc.font(fonts.bold).fontSize(12).fillColor(COLORS.text).text(text, left, doc.y, { width });
    const y = doc.y + 4;
    doc.moveTo(left, y).lineTo(left + width, y).lineWidth(1).strokeColor(COLORS.text).stroke();
    doc.y = y + 12;
    setBody();
  };

  const sentence = (text) => {
    doc.font(fonts.regular).fontSize(10).fillColor(COLORS.text).text(text, left, doc.y, { width });
    doc.y += 14;
    setBody();
  };

  /** Section heading: 10 pt bold + thin grey rule. */
  const section = (text) => {
    ensureSpace(46);
    doc.font(fonts.bold).fontSize(10).fillColor(COLORS.text).text(text, left, doc.y, { width });
    const y = doc.y + 2;
    doc.moveTo(left, y).lineTo(left + width, y).lineWidth(0.6).strokeColor(COLORS.rule).stroke();
    doc.y = y + 8;
    setBody();
  };

  const paragraph = (text, { gap = 14 } = {}) => {
    doc.font(fonts.regular).fontSize(9.5).fillColor(COLORS.text).text(text, left, doc.y, { width });
    doc.y += gap;
  };

  /** Grey "Label:" followed by the value on one line pair (label at x, value at x + labelWidth). */
  const field = (label, value, { x = left, labelWidth = 95, w = width } = {}) => {
    const y = doc.y;
    doc.font(fonts.regular).fontSize(9).fillColor(COLORS.muted).text(`${label}:`, x, y, { width: labelWidth, lineBreak: false });
    doc.font(fonts.regular).fontSize(9.5).fillColor(COLORS.text).text(String(value), x + labelWidth, y, { width: w - labelWidth });
    doc.y = Math.max(doc.y, y + 14);
  };

  /**
   * One unit (elevator / escalator): bold name on the left, "Status: <text>" right aligned, then indented rows ("Fault:", "Note:").
   * rows = [{ label, text }]. A block that does not fit moves to the next page as a whole (up to a page).
   */
  const unitBlock = ({ name, statusText = '', rows = [], labelWidth = 70 }) => {
    const statusWidth = 240;
    const nameWidth = width - statusWidth - 10;
    const rowLabelWidth = labelWidth;
    const rowX = left + 12;
    const rowTextX = left + 12 + rowLabelWidth;
    const rowTextWidth = width - 12 - rowLabelWidth;
    doc.font(fonts.bold).fontSize(10);
    const nameHeight = doc.heightOfString(name, { width: nameWidth });
    doc.font(fonts.regular).fontSize(9);
    const statusHeight = statusText ? doc.heightOfString(statusText, { width: statusWidth, align: 'right' }) : 0;
    const headHeight = Math.max(nameHeight, statusHeight);
    const heights = rows.map((row) => {
      doc.font(fonts.regular).fontSize(9);
      const main = Math.max(12, doc.heightOfString(String(row.text), { width: rowTextWidth }));
      if (!row.detail) return main + 3;
      doc.fontSize(8.5);
      return main + doc.heightOfString(String(row.detail), { width: rowTextWidth }) + 3;
    });
    const total = headHeight + 6 + heights.reduce((a, b) => a + b, 0);
    ensureSpace(Math.min(total, 500));
    let y = doc.y;
    doc.font(fonts.bold).fontSize(10).fillColor(COLORS.text).text(name, left, y, { width: nameWidth });
    if (statusText) {
      doc.font(fonts.regular).fontSize(9).fillColor(COLORS.text).text(statusText, left + width - statusWidth, y + 1, { width: statusWidth, align: 'right' });
    }
    y += headHeight + 6;
    rows.forEach((row, index) => {
      if (y + heights[index] > bottomLimit()) {
        doc.addPage();
        setBody();
        y = doc.y;
      }
      if (row.label) doc.font(fonts.regular).fontSize(9).fillColor(COLORS.muted).text(`${row.label}:`, rowX, y, { width: rowLabelWidth, lineBreak: false });
      doc.font(fonts.regular).fontSize(9).fillColor(COLORS.text).text(String(row.text), rowTextX, y, { width: rowTextWidth });
      if (row.detail) {
        const mainHeight = Math.max(12, doc.heightOfString(String(row.text), { width: rowTextWidth }));
        doc.font(fonts.regular).fontSize(8.5).fillColor(COLORS.muted).text(String(row.detail), rowTextX, y + mainHeight, { width: rowTextWidth });
      }
      y += heights[index];
    });
    doc.y = y + 5;
    doc.x = left;
    setBody();
  };

  return { doc, fonts, left, width, bottomLimit, setBody, ensureSpace, header, title, sentence, section, paragraph, field, unitBlock, drawFooter };
}

module.exports = { COLORS, MARGIN, LOGO_BOX, registerFonts, newDocument, createFormalDocument };
