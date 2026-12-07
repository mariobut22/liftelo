// PDF of the service logbook of one elevator (A4, company branding, hr/en). Built in memory (no file is written): the route streams the
// buffer. Presentation only: the data comes from utils/elevatorLogbook.js (already tenant-checked); nothing here is stored or hashed.
const PDFDocument = require('pdfkit');
const fs = require('fs');
const path = require('path');
const db = require('../db');
const { getResolvedLanguage, getLocaleForLanguage } = require('./i18n/getResolvedLanguage');
const { translate } = require('./i18n/translate');
const { rmsStatusLabel, workOrderStatusLabel } = require('./i18n/statusLabels');
const { rmsLabel } = require('./rmsLabel');
const { loadBranding, drawCompanyLogo } = require('./pdfBranding');
const { parseYmd } = require('./warranties');
const { recordDisplayName } = require('./elevatorRecords');

const FONT_DIR = path.join(__dirname, '..', 'fonts');
const FONT_REGULAR = path.join(FONT_DIR, 'DejaVuSans.ttf');
const FONT_BOLD = path.join(FONT_DIR, 'DejaVuSans-Bold.ttf');
const STATE_COLOR = { valid: '#047857', ok: '#047857', expiring: '#b45309', due_soon: '#b45309', expired: '#b91c1c', overdue: '#b91c1c', no_expiry: '#52525b', none: '#52525b', superseded: '#71717a' };
const PDF_ROW_CAP = 200;

async function loadCompanyInfo(companyId) {
  const [[row]] = await db.query('SELECT name, default_language FROM companies WHERE id = ? LIMIT 1', [companyId]);
  return row || {};
}

/** Resolves the document language the same way as the other PDFs: ?lang -> company language -> hr. */
const resolveLanguage = (requested, companyLanguage) => getResolvedLanguage({ userLanguage: requested, companyLanguage, fallback: 'hr' });

/**
 * Renders the logbook. `data` = result of loadLogbook (records sections complete, history lists capped by the caller).
 * Returns a Buffer.
 */
async function generateLogbookPdf(data, companyId, { language: requested } = {}) {
  const company = await loadCompanyInfo(companyId);
  const language = await resolveLanguage(requested, company.default_language);
  const locale = getLocaleForLanguage(language);
  const branding = await loadBranding(companyId);
  const heading = branding.heading || '#111827';
  const tr = (key, params) => translate(`elevator-logbook-pdf:${key}`, language, params);
  const hasFonts = fs.existsSync(FONT_REGULAR) && fs.existsSync(FONT_BOLD);
  const regular = hasFonts ? 'DejaVu' : 'Helvetica';
  const bold = hasFonts ? 'DejaVu-Bold' : 'Helvetica-Bold';

  const fmtDate = (value) => {
    if (!value) return tr('values.none');
    const d = /^\d{4}-\d{2}-\d{2}$/.test(String(value)) && parseYmd(String(value)) ? new Date(`${value}T12:00:00`) : new Date(value);
    return Number.isNaN(d.getTime()) ? tr('values.none') : new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(d);
  };
  const dash = (value) => (value === null || value === undefined || value === '' ? tr('values.none') : String(value));
  const stateText = (state, daysLeft) => {
    if (state === 'no_expiry' || daysLeft === null || daysLeft === undefined) return tr(`states.${state}`);
    if (daysLeft < 0) return `${tr(`states.${state}`)} (${tr('states.daysAgo', { count: -daysLeft })})`;
    if (daysLeft === 0) return `${tr(`states.${state}`)} (${tr('states.today')})`;
    return `${tr(`states.${state}`)} (${tr('states.daysLeft', { count: daysLeft })})`;
  };
  const recordState = (r) => (r.superseded ? { text: tr('states.superseded'), color: STATE_COLOR.superseded } : { text: stateText(r.state, r.days_left), color: STATE_COLOR[r.state] });
  const withVoid = (text, r) => (r.voided_at ? `${text} (x)` : text);

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: 'A4', bufferPages: true, info: { Title: `${tr(data.elevator.unit_type === 'escalator' ? 'titleEscalator' : 'title')} - ${data.elevator.label}`, Author: company.name || 'Liftelo' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    if (hasFonts) { doc.registerFont('DejaVu', FONT_REGULAR); doc.registerFont('DejaVu-Bold', FONT_BOLD); }

    const left = doc.page.margins.left;
    const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const bottom = () => doc.page.height - doc.page.margins.bottom - 24;
    const ensure = (height) => { if (doc.y + height > bottom()) { doc.addPage(); doc.x = left; } };

    // --- header: company, title, logo
    const topY = doc.y;
    doc.font(regular).fontSize(9).fillColor('#52525b').text(company.name || 'Liftelo', left, topY, { width: width - 130 });
    doc.font(bold).fontSize(18).fillColor(heading).text(tr(data.elevator.unit_type === 'escalator' ? 'titleEscalator' : 'title'), left, doc.y + 2, { width: width - 130 });
    doc.font(bold).fontSize(13).fillColor('#111827').text(`${data.elevator.label} - ${data.location.name}`, left, doc.y + 2, { width: width - 130 });
    drawCompanyLogo(doc, branding, { x: left + width - 120, y: topY, width: 120, height: 50 });
    doc.y = Math.max(doc.y, topY + 54) + 8;
    doc.moveTo(left, doc.y).lineTo(left + width, doc.y).strokeColor(heading).lineWidth(1.2).stroke();
    doc.y += 10;

    const sectionTitle = (key) => {
      ensure(60);
      doc.font(bold).fontSize(11).fillColor(heading).text(tr(`sections.${key}`), left, doc.y, { width });
      doc.y += 4;
    };

    // --- generic table: columns [{label, w (relative), get(row) -> string | {text, color}}]
    const table = (columns, rows, { cap = PDF_ROW_CAP, total = rows.length } = {}) => {
      if (!rows.length) {
        doc.font(regular).fontSize(9).fillColor('#71717a').text(tr('values.empty'), left, doc.y, { width });
        doc.y += 8;
        return;
      }
      const sum = columns.reduce((s, c) => s + c.w, 0);
      const widths = columns.map((c) => (c.w / sum) * width);
      const pad = 3;
      const fontSize = 8;
      const header = () => {
        doc.font(bold).fontSize(fontSize);
        const h = Math.max(...columns.map((c, i) => doc.heightOfString(c.label, { width: widths[i] - pad * 2 }))) + pad * 2;
        const y = doc.y;
        doc.rect(left, y, width, h).fillColor('#f4f4f5').fill();
        let x = left;
        columns.forEach((c, i) => { doc.fillColor('#27272a').text(c.label, x + pad, y + pad, { width: widths[i] - pad * 2, lineBreak: true }); x += widths[i]; });
        doc.y = y + h;
      };
      ensure(50);
      header();
      rows.slice(0, cap).forEach((row, rowIndex) => {
        const cells = columns.map((c) => { const v = c.get(row); return typeof v === 'object' && v !== null ? v : { text: dash(v) }; });
        doc.font(regular).fontSize(fontSize);
        const h = Math.max(...cells.map((cell, i) => doc.heightOfString(cell.text, { width: widths[i] - pad * 2 }))) + pad * 2;
        if (doc.y + h > bottom()) { doc.addPage(); doc.x = left; header(); }
        const y = doc.y;
        if (rowIndex % 2 === 1) doc.rect(left, y, width, h).fillColor('#fafafa').fill();
        let x = left;
        cells.forEach((cell, i) => {
          doc.font(regular).fontSize(fontSize).fillColor(cell.color || '#111827').text(cell.text, x + pad, y + pad, { width: widths[i] - pad * 2 });
          x += widths[i];
        });
        doc.moveTo(left, y + h).lineTo(left + width, y + h).strokeColor('#e4e4e7').lineWidth(0.5).stroke();
        doc.y = y + h;
      });
      if (total > cap || total > rows.length) {
        doc.font(regular).fontSize(8).fillColor('#71717a').text(tr('shownOf', { shown: Math.min(cap, rows.length), total }), left, doc.y + 3, { width });
      }
      doc.y += 10;
    };

    // --- elevator + location block (two columns of label: value)
    const isEscalator = data.elevator.unit_type === 'escalator'; // escalators: own wording, no elevator-only fields
    sectionTitle(isEscalator ? 'escalator' : 'elevator');
    const e = data.elevator;
    const l = data.location;
    const info = [
      [tr(isEscalator ? 'labels.escalator' : 'labels.elevator'), e.label], [tr('labels.location'), l.name], [tr('labels.serial'), e.serial_number], [tr(isEscalator ? 'labels.unitId' : 'labels.elevatorId'), `#${e.id}`], [tr('labels.address'), l.address],
      ...(isEscalator ? [] : [[tr('labels.controlGroup'), e.control_group_type], [tr('labels.cabinDoor'), e.cabin_door_type], [tr('labels.lock'), e.lock_type]]),
      [tr('labels.rmsFrequency'), tr(`rmsFrequency.${[1, 2, 3].includes(l.rms_frequency) ? l.rms_frequency : 1}`)]
    ];
    const colWidth = width / 2;
    const infoTop = doc.y;
    let rowY = infoTop;
    for (let i = 0; i < info.length; i += 2) {
      let rowHeight = 0;
      [info[i], info[i + 1]].filter(Boolean).forEach((pair, k) => {
        doc.font(regular).fontSize(8).fillColor('#71717a').text(pair[0], left + k * colWidth, rowY, { width: colWidth - 10 });
        doc.font(bold).fontSize(9.5).fillColor('#111827').text(dash(pair[1]), left + k * colWidth, doc.y, { width: colWidth - 10 });
        rowHeight = Math.max(rowHeight, doc.y - rowY);
      });
      rowY += rowHeight + 5;
      doc.y = rowY;
    }
    doc.y += 6;

    // --- deadlines overview
    sectionTitle('deadlines');
    const s = data.summary;
    const stateRows = [];
    const rmsState = s.next_rms.state;
    stateRows.push({
      item: s.next_rms.due_date ? `${tr('deadlines.nextRms')}: ${rmsLabel(s.next_rms.due_date)}` : tr('deadlines.nextRms'), date: fmtDate(s.next_rms.due_date), state: tr(`states.${rmsState}`), color: STATE_COLOR[rmsState],
      info: [s.next_rms.overdue_since ? tr('deadlines.rmsInfo', { label: rmsLabel(s.next_rms.overdue_since) }) : null, s.next_rms.last_visit_date ? tr('deadlines.lastRms', { label: rmsLabel(s.next_rms.last_visit_date), date: fmtDate(s.next_rms.last_visit_date) }) : null].filter(Boolean).join('; ')
    });
    if (s.annual_inspection) {
      stateRows.push({ item: tr('deadlines.annual'), date: fmtDate(s.annual_inspection.valid_until), state: stateText(s.annual_inspection.state, s.annual_inspection.days_left), color: STATE_COLOR[s.annual_inspection.state], info: fmtDate(s.annual_inspection.performed_on) });
    } else {
      stateRows.push({ item: tr('deadlines.annual'), date: tr('values.none'), state: tr('deadlines.noAnnual'), color: STATE_COLOR.none, info: '' });
    }
    const ex = s.fire_extinguishers;
    stateRows.push(ex.count
      ? { item: tr('deadlines.extinguishers'), date: fmtDate(ex.nearest.valid_until), state: stateText(ex.nearest.state, ex.nearest.days_left), color: STATE_COLOR[ex.nearest.state], info: tr('deadlines.extinguishersInfo', { count: ex.count, name: recordDisplayName(ex.nearest, language) }) }
      : { item: tr('deadlines.extinguishers'), date: tr('values.none'), state: tr('deadlines.noExtinguishers'), color: STATE_COLOR.none, info: '' });
    const ot = s.other;
    stateRows.push(ot.count
      ? { item: tr('deadlines.other'), date: fmtDate(ot.nearest.valid_until), state: stateText(ot.nearest.state, ot.nearest.days_left), color: STATE_COLOR[ot.nearest.state], info: tr('deadlines.otherInfo', { count: ot.count, name: recordDisplayName(ot.nearest, language) }) }
      : { item: tr('deadlines.other'), date: tr('values.none'), state: tr('deadlines.noOther'), color: STATE_COLOR.none, info: '' });
    const wr = s.warranties;
    stateRows.push(wr.in_force
      ? { item: tr('deadlines.warranties'), date: fmtDate(wr.nearest.end_date), state: stateText(wr.nearest.state === 'active' ? 'valid' : 'expiring', wr.nearest.days_left), color: wr.nearest.state === 'active' ? STATE_COLOR.valid : STATE_COLOR.expiring, info: tr('deadlines.warrantiesInfo', { count: wr.in_force }) }
      : { item: tr('deadlines.warranties'), date: tr('values.none'), state: tr('deadlines.noWarranties'), color: STATE_COLOR.none, info: '' });
    stateRows.push(s.open_findings
      ? { item: tr('deadlines.findings'), date: tr('values.none'), state: tr('deadlines.findingsInfo', { count: s.open_findings, urgent: s.open_findings_out_of_service }), color: s.open_findings_out_of_service ? STATE_COLOR.expired : STATE_COLOR.expiring, info: '' }
      : { item: tr('deadlines.findings'), date: tr('values.none'), state: tr('deadlines.noFindings'), color: STATE_COLOR.valid, info: '' });
    table([
      { label: tr('deadlines.item'), w: 2.2, get: (r) => r.item },
      { label: tr('deadlines.dueDate'), w: 1.6, get: (r) => r.date },
      { label: tr('deadlines.state'), w: 3, get: (r) => ({ text: r.state, color: r.color }) },
      { label: tr('columns.notes'), w: 3, get: (r) => r.info }
    ], stateRows);

    // --- records
    const sec = data.sections;
    const typeLabel = (r) => tr(`types.${r.record_type}`);
    sectionTitle('inspections');
    table([
      { label: tr('columns.date'), w: 1.4, get: (r) => withVoid(fmtDate(r.performed_on), r) },
      { label: tr('columns.type'), w: 2, get: (r) => typeLabel(r) },
      { label: tr('columns.result'), w: 1.8, get: (r) => (r.result ? tr(`results.${r.result}`) : '') },
      { label: tr('columns.validUntil'), w: 1.4, get: (r) => fmtDate(r.valid_until) },
      { label: tr('columns.state'), w: 2.2, get: (r) => { const st = recordState(r); return { text: st.text, color: st.color }; } },
      { label: tr('columns.by'), w: 1.8, get: (r) => r.performed_by },
      { label: tr('columns.document'), w: 2, get: (r) => [r.document_ref, r.notes].filter(Boolean).join(' - ') }
    ], sec.inspections.items);
    sectionTitle('fire_extinguishers');
    table([
      { label: tr('columns.name'), w: 2.6, get: (r) => withVoid(recordDisplayName(r, language), r) },
      { label: tr('columns.lastService'), w: 1.6, get: (r) => fmtDate(r.performed_on) },
      { label: tr('columns.validUntil'), w: 1.4, get: (r) => fmtDate(r.valid_until) },
      { label: tr('columns.state'), w: 2.2, get: (r) => { const st = recordState(r); return { text: st.text, color: st.color }; } },
      { label: tr('columns.by'), w: 1.8, get: (r) => r.performed_by },
      { label: tr('columns.document'), w: 2, get: (r) => [r.document_ref, r.notes].filter(Boolean).join(' - ') }
    ], sec.fire_extinguishers.items);
    sectionTitle('replaced_parts');
    table([
      { label: tr('columns.date'), w: 1.4, get: (r) => withVoid(fmtDate(r.performed_on), r) },
      { label: tr('columns.part'), w: 2.6, get: (r) => r.title },
      { label: tr('columns.serial'), w: 1.6, get: (r) => r.identifier },
      { label: tr('columns.by'), w: 1.8, get: (r) => r.performed_by },
      { label: tr('columns.document'), w: 3, get: (r) => [r.document_ref, r.notes].filter(Boolean).join(' - ') }
    ], sec.replaced_parts.items);
    sectionTitle('other');
    table([
      { label: tr('columns.title'), w: 2.6, get: (r) => withVoid(recordDisplayName(r, language), r) },
      { label: tr('columns.date'), w: 1.4, get: (r) => fmtDate(r.performed_on) },
      { label: tr('columns.validUntil'), w: 1.4, get: (r) => fmtDate(r.valid_until) },
      { label: tr('columns.state'), w: 2.2, get: (r) => { const st = recordState(r); return { text: st.text, color: st.color }; } },
      { label: tr('columns.by'), w: 1.8, get: (r) => r.performed_by },
      { label: tr('columns.document'), w: 2, get: (r) => [r.document_ref, r.notes].filter(Boolean).join(' - ') }
    ], sec.other.items);

    // --- history
    sectionTitle('rms');
    table([
      { label: tr('columns.date'), w: 2.7, get: (r) => `${rmsLabel(r.effective_date)} · ${fmtDate(r.effective_date)}` },
      { label: tr('columns.technician'), w: 1.8, get: (r) => r.technician_name },
      { label: tr('columns.status'), w: 2.4, get: (r) => rmsStatusLabel(r.status, language) },
      { label: tr('columns.comment'), w: 3.3, get: (r) => r.comment }
    ], sec.rms.items, { total: sec.rms.total });
    sectionTitle('interventions');
    table([
      { label: tr('columns.date'), w: 1.4, get: (r) => fmtDate(r.date) },
      { label: tr('columns.type'), w: 1.3, get: (r) => (r.type ? tr(`interventionTypes.${r.type}`) : '') },
      { label: tr('columns.technician'), w: 1.8, get: (r) => [r.technician, r.second_technician].filter(Boolean).join(', ') },
      { label: tr('columns.status'), w: 2, get: (r) => rmsStatusLabel(r.status, language) },
      { label: tr('columns.description'), w: 4, get: (r) => [r.description, r.comment].filter(Boolean).join(' - ') }
    ], sec.interventions.items, { total: sec.interventions.total });
    sectionTitle('findings');
    table([
      { label: tr('columns.date'), w: 1.4, get: (r) => fmtDate(r.created_at) },
      { label: tr('columns.severity'), w: 1.6, get: (r) => tr(`severities.${r.severity}`) },
      { label: tr('columns.category'), w: 1.6, get: (r) => tr(`categories.${r.category}`) },
      { label: tr('columns.state'), w: 1.4, get: (r) => ({ text: tr(`findingStates.${r.state}`), color: r.state === 'resolved' ? STATE_COLOR.valid : STATE_COLOR.expired }) },
      { label: tr('columns.description'), w: 4, get: (r) => r.description }
    ], sec.findings.items, { total: sec.findings.total });
    sectionTitle('work_orders');
    table([
      { label: tr('columns.number'), w: 0.8, get: (r) => `#${r.id}` },
      { label: tr('columns.status'), w: 1.4, get: (r) => workOrderStatusLabel(r.status, language) },
      { label: tr('columns.dueDate'), w: 1.4, get: (r) => fmtDate(r.due_date) },
      { label: tr('columns.comment'), w: 5, get: (r) => r.general_comment }
    ], sec.work_orders.items, { total: sec.work_orders.total });
    sectionTitle('warranties');
    table([
      { label: tr('columns.title'), w: 2.6, get: (r) => r.title },
      { label: tr('columns.installed'), w: 1.4, get: (r) => fmtDate(r.installed_on) },
      { label: tr('columns.validUntil'), w: 1.4, get: (r) => fmtDate(r.end_date) },
      { label: tr('columns.state'), w: 2, get: (r) => { const k = r.state === 'active' ? 'valid' : r.state === 'expiring_soon' ? 'expiring' : 'expired'; return { text: stateText(k, r.days_left), color: STATE_COLOR[k] }; } },
      { label: tr('columns.supplier'), w: 1.8, get: (r) => r.supplier }
    ], sec.warranties.items, { total: sec.warranties.total });

    // --- footer on every page: generated date, company, page x / y (no signature block by design)
    const range = doc.bufferedPageRange();
    const generated = `${tr('generatedAt')}: ${new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date())}`;
    for (let i = 0; i < range.count; i += 1) {
      doc.switchToPage(range.start + i);
      const y = doc.page.height - doc.page.margins.bottom - 4;
      doc.page.margins.bottom = 0; // allow footer text below the content area without adding a page
      doc.font(regular).fontSize(7.5).fillColor('#71717a')
        .text(`${generated} - ${company.name || 'Liftelo'}`, left, y, { width: width - 90, lineBreak: false })
        .text(tr('page', { page: i + 1, pages: range.count }), left + width - 90, y, { width: 90, align: 'right', lineBreak: false });
    }
    doc.end();
  });
}

module.exports = { generateLogbookPdf, PDF_ROW_CAP };
