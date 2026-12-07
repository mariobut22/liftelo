const fs = require('fs');
const path = require('path');
const { loadTranslations } = require('./i18n/loadTranslations');

/*
 * Signature block + footer line shared by the RMS and intervention PDFs.
 * `info` comes from utils/reportSignatures.js (describeSignatures): state, document_number, document_hash, technician, client.
 * All texts come from backend/locales/<lang>/signature-pdf.json.
 */

const getSignatureTranslations = (language = 'hr') =>
  loadTranslations({ namespace: 'signature-pdf', language, defaultLanguage: 'hr' });

const formatDateTime = (value, locale) =>
  value ? new Intl.DateTimeFormat(locale, { timeZone: 'Europe/Zagreb', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(value)) : '—';

// "Document no. RMS-000028 · Integrity hash 3fa2c1d09ab4" (hash only when known)
function documentLine(info, language) {
  if (!info?.document_number) return '';
  const t = getSignatureTranslations(language);
  const parts = [`${t.documentNumber} ${info.document_number}`];
  if (info.document_hash) parts.push(`${t.integrityHash} ${String(info.document_hash).slice(0, 12)}`);
  return parts.join(' · ');
}

const absoluteSignature = (stored) => {
  if (typeof stored !== 'string' || !stored.startsWith('/uploads/')) return null;
  const abs = path.join(__dirname, '..', stored);
  return fs.existsSync(abs) ? abs : null;
};

/**
 * Footer text of a document page: "<company>  ·  Document no. X  ·  Integrity hash Y  ·  Issued <date time>" (document parts only for saved
 * reports; the issue time is always there).
 */
function footerLine({ companyName, info, language, locale }) {
  const t = getSignatureTranslations(language);
  const parts = [companyName || 'Liftelo'];
  const docLine = documentLine(info, language);
  if (docLine) parts.push(docLine);
  parts.push(`${t.generatedAt} ${formatDateTime(new Date(), locale)}`);
  return parts.join('  ·  ');
}

/*
 * Formal signature block (black and grey only): two columns, each = caption, the signature image standing on a line, then name (bold),
 * role and time of signing underneath. Left: technician ("Technician signature"); right: the authorised person of the client
 * ("Authorised person signature"). States of the right column: drawn (image), scan attached, closed without client, awaiting the client
 * (empty line + "Awaiting client signature"), not signed. The caller draws the "Signatures" section heading first.
 */
function drawSignatureBlock({ doc, info, language, locale, fonts, technicianFallbackName, notAvailable }) {
  const t = getSignatureTranslations(language);
  const gap = 30;
  const totalWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  const colWidth = (totalWidth - gap) / 2;
  const top = doc.y + 4;
  const lineY = top + 80;
  const regular = fonts.regular;
  const bold = fonts.bold;

  const column = (x, caption, draw) => {
    doc.font(regular).fontSize(9).fillColor('#555555').text(caption, x, top, { width: colWidth, lineBreak: false });
    let y = lineY + 6;
    const put = (text, { isBold = false, size = 8.5, color = '#000000' } = {}) => {
      if (!text) return;
      doc.font(isBold ? bold : regular).fontSize(size).fillColor(color).text(String(text), x, y, { width: colWidth });
      y = doc.y + 2;
    };
    const image = (stored) => {
      const file = absoluteSignature(stored);
      if (!file) return;
      try {
        doc.image(file, x, top + 14, { fit: [colWidth - 10, 62], align: 'center', valign: 'bottom' });
      } catch (err) {
        console.warn('[signature-pdf] signature image skipped:', err.message);
      }
    };
    const note = (text, offset = 20, isBold = true) => {
      doc.font(isBold ? bold : regular).fontSize(8.5).fillColor('#000000').text(text, x, top + offset, { width: colWidth });
    };
    draw({ put, image, note });
    doc.moveTo(x, lineY).lineTo(x + colWidth, lineY).lineWidth(0.6).strokeColor('#000000').stroke();
    return y;
  };

  // technician
  const tech = info?.technician || null;
  const techEnd = column(doc.page.margins.left, t.technician, ({ put, image }) => {
    if (tech) image(tech.path);
    put(tech?.name || (tech ? technicianFallbackName : null) || technicianFallbackName || notAvailable, { isBold: true, size: 9.5 });
    put(t.technicianRole, { color: '#555555' });
    put(tech ? formatDateTime(tech.at, locale) : t.unsigned, { color: '#555555' });
  });

  // authorised person of the client
  const client = info?.client || null;
  const rightX = doc.page.margins.left + colWidth + gap;
  const clientEnd = column(rightX, t.client, ({ put, image, note }) => {
    if (client && client.method === 'drawn') {
      image(client.path);
      put(client.name || notAvailable, { isBold: true, size: 9.5 });
      put(client.role, { color: '#555555' });
      put(formatDateTime(client.at, locale), { color: '#555555' });
    } else if (client && client.method === 'scan') {
      note(t.scanAttached);
      put(client.name, { isBold: true, size: 9.5 });
      put(client.role, { color: '#555555' });
      put(formatDateTime(client.at, locale), { color: '#555555' });
      if (client.by_name) put(`${t.attachedBy}: ${client.by_name}`, { color: '#555555' });
    } else if (client && client.method === 'declined') {
      note(t.declined);
      note(`${t.reason}: ${client.note || '—'}`, 40, false);
      put(formatDateTime(client.at, locale), { color: '#555555' });
      if (client.by_name) put(`${t.recordedBy}: ${client.by_name}`, { color: '#555555' });
    } else if (info?.state === 'awaiting_client') {
      put(t.awaitingClient, { color: '#555555' });
    } else {
      put(t.unsigned, { color: '#555555' });
    }
  });

  doc.x = doc.page.margins.left;
  doc.y = Math.max(techEnd, clientEnd) + 6;
  doc.font(regular).fontSize(9).fillColor('#000000');
}

module.exports = { drawSignatureBlock, documentLine, footerLine, getSignatureTranslations, formatDateTime };
