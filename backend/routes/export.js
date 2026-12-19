const express = require('express');
const router = express.Router();
const { Parser } = require('json2csv');
const db = require('../db');
const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const { isRmsExpected } = require('../utils/rms-expectations');
const { getResolvedLanguage, getLocaleForLanguage } = require('../utils/i18n/getResolvedLanguage');
const { loadTranslations } = require('../utils/i18n/loadTranslations');
const { isCompanyAdmin } = require('../utils/membership');
const { resolveLogoFile } = require('../utils/pdfBranding');

const ensureAdmin = async (req, res, next) => {
  const userId = req.session?.user_id;
  const companyId = req.companyId;
  if (!userId || !companyId) {
    return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
  }

  try {
    const canManage = await isCompanyAdmin({ userId, companyId, globalRole: req.session?.global_role });
    if (!canManage) {
      return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    }
    return next();
  } catch (err) {
    console.error('ensureAdmin error:', err);
    return res.status(500).json({ error: 'Database error' });
  }
};

const getPdfTranslations = (language = 'hr') =>
  loadTranslations({ namespace: 'monthly-report-pdf', language, defaultLanguage: 'hr' });

const padMonth = (value) => String(value).padStart(2, '0');

// Location / company names are user-controlled and are rendered by headless Chrome: escape them, otherwise
// markup in a name (<script>, <img src=http://internal/...>) would run inside the PDF renderer.
const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const buildMonthlyRmsSummary = async (companyId, year, month) => {
  const [locations] = await db.query(
    'SELECT id, name, rms_frequency FROM locations WHERE company_id = ?',
    [companyId]
  );

  if (!locations.length) {
    return {
      expected: 0,
      done: 0,
      late: 0,
      missing: 0,
      coverage_percent: 0,
      per_location: []
    };
  }

  const locationIds = locations.map(row => row.id);
  const locationById = locations.reduce((acc, row) => {
    acc[row.id] = row;
    return acc;
  }, {});

  const nextMonth = month === 12 ? 1 : month + 1;
  const nextYear = month === 12 ? year + 1 : year;

  const [currentRows] = await db.query(
    `SELECT l.id AS location_id,
            MAX(CASE WHEN YEAR(COALESCE(v.rms_month, v.visit_date)) = ? AND MONTH(COALESCE(v.rms_month, v.visit_date)) = ? THEN 1 ELSE 0 END) AS has_rms
     FROM locations l
     LEFT JOIN rms_visits v
       ON v.location_id = l.id
      AND v.company_id = l.company_id
     WHERE l.company_id = ?
       AND l.id IN (${locationIds.map(() => '?').join(',')})
     GROUP BY l.id`,
    [year, month, companyId, ...locationIds]
  );

  const [nextRows] = await db.query(
    `SELECT l.id AS location_id,
            MAX(CASE WHEN YEAR(COALESCE(v.rms_month, v.visit_date)) = ? AND MONTH(COALESCE(v.rms_month, v.visit_date)) = ? THEN 1 ELSE 0 END) AS has_rms
     FROM locations l
     LEFT JOIN rms_visits v
       ON v.location_id = l.id
      AND v.company_id = l.company_id
     WHERE l.company_id = ?
       AND l.id IN (${locationIds.map(() => '?').join(',')})
     GROUP BY l.id`,
    [nextYear, nextMonth, companyId, ...locationIds]
  );

  const nextByLocation = nextRows.reduce((acc, row) => {
    acc[row.location_id] = Boolean(row.has_rms);
    return acc;
  }, {});

  let expected = 0;
  let done = 0;
  let late = 0;
  let missing = 0;
  const perLocation = [];

  currentRows.forEach(row => {
    const location = locationById[row.location_id];
    if (!location) return;

    const expectedThisMonth = isRmsExpected(location, year, month);
    const hasRms = Boolean(row.has_rms);
    const nextHasRms = nextByLocation[row.location_id] || false;

    if (expectedThisMonth) {
      expected += 1;
      if (hasRms) {
        done += 1;
      } else if (nextHasRms) {
        late += 1;
      } else {
        missing += 1;
      }
    }

    let statusKey = 'notApplicable';
    if (expectedThisMonth) {
      if (hasRms) {
        statusKey = 'done';
      } else if (nextHasRms) {
        statusKey = 'late';
      } else {
        statusKey = 'missing';
      }
    }

    perLocation.push({
      location_id: row.location_id,
      location_name: location.name,
      expected: expectedThisMonth,
      statusKey
    });
  });

  const coveragePercent = expected > 0
    ? Math.round((done / expected) * 100)
    : 0;

  return {
    expected,
    done,
    late,
    missing,
    coverage_percent: coveragePercent,
    per_location: perLocation
  };
};

router.get('/monthly-report.pdf', ensureAdmin, async (req, res) => {
  const companyId = req.companyId ?? null;
  const year = Number(req.query.year);
  const month = Number(req.query.month);

  if (!companyId) {
    return res.sendStatus(404);
  }

  if (!year || !month || month < 1 || month > 12) {
    return res.status(400).json({ error: 'Invalid year or month', code: 'invalid_year_or_month' });
  }

  try {
    const [[companyRow]] = await db.query(
      'SELECT name, logo_path, default_language FROM companies WHERE id = ? LIMIT 1',
      [companyId]
    );

    const companyLanguage = await getResolvedLanguage({
      companyLanguage: companyRow?.default_language,
      fallback: 'hr'
    });
    const t = getPdfTranslations(companyLanguage);
    const locale = getLocaleForLanguage(companyLanguage);

    const rmsSummary = await buildMonthlyRmsSummary(companyId, year, month);

    const [openWorkOrders] = await db.query(
      `SELECT w.id,
              w.due_date,
              l.name AS location_name
       FROM work_orders w
       LEFT JOIN locations l ON w.location_id = l.id
       WHERE w.company_id = ?
         AND w.status = 'open'
         AND YEAR(w.created_at) = ?
         AND MONTH(w.created_at) = ?
       ORDER BY w.created_at ASC`,
      [companyId, year, month]
    );

    const [closedWorkOrders] = await db.query(
      `SELECT w.id,
              w.due_date,
              l.name AS location_name
       FROM work_orders w
       LEFT JOIN locations l ON w.location_id = l.id
       WHERE w.company_id = ?
         AND w.status = 'completed'
         AND w.closed_at IS NOT NULL
         AND YEAR(w.closed_at) = ?
         AND MONTH(w.closed_at) = ?
       ORDER BY w.closed_at ASC`,
      [companyId, year, month]
    );

    const reportPeriod = `${padMonth(month)}/${year}`;
    const companyLogoAbsolute = resolveLogoFile(companyRow?.logo_path, companyId);
    const companyLogoSrc = companyLogoAbsolute
      ? `file://${companyLogoAbsolute}`
      : '';
    // formal black-and-white look shared with the other PDFs (docs/infrastructure.md "PDF dokumenti: formalni izgled"):
    // company name top left, the company logo top right, a SMALL title with a black rule, thin grey section rules, no colour
    const html = `
      <html lang="${companyLanguage}">
      <head>
        <meta charset="UTF-8" />
        <style>
          body { font-family: 'DejaVu Sans', 'Helvetica', sans-serif; color: #000000; margin: 40px; font-size: 12px; }
          .header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
          .company { font-size: 14px; font-weight: bold; }
          .logo-company { max-height: 46px; max-width: 150px; }
          h1 { font-size: 16px; margin: 28px 0 14px 0; padding-bottom: 5px; border-bottom: 1px solid #000000; }
          h2 { font-size: 13px; margin-top: 24px; border-bottom: 1px solid #999999; padding-bottom: 4px; }
          table { width: 100%; border-collapse: collapse; margin-top: 12px; }
          th, td { border: 1px solid #999999; padding: 7px; font-size: 11px; text-align: left; }
          th { font-weight: bold; }
          .muted { color: #555555; }
          .summary { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin-top: 12px; }
          .summary div { border: 1px solid #999999; padding: 8px; font-size: 11px; }
        </style>
      </head>
      <body>
        <div class="header">
          <div class="company">${escapeHtml(companyRow?.name || 'Liftelo')}</div>
          <div class="header-logos">
            ${companyLogoSrc ? `<img src="${companyLogoSrc}" alt="${t.labels.companyLogoAlt}" class="logo-company" />` : ''}
          </div>
        </div>
        <h1>${escapeHtml(t.header.subtitle)} ${reportPeriod}</h1>
        <h2>${t.sections.rmsSummary}</h2>
        <div class="summary">
          <div>${t.summary.expected}: <strong>${rmsSummary.expected}</strong></div>
          <div>${t.summary.done}: <strong>${rmsSummary.done}</strong></div>
          <div>${t.summary.late}: <strong>${rmsSummary.late}</strong></div>
          <div>${t.summary.missing}: <strong>${rmsSummary.missing}</strong></div>
          <div>${t.summary.coverage}: <strong>${rmsSummary.coverage_percent}%</strong></div>
        </div>

        <h2>${t.sections.rmsByLocation}</h2>
        <table>
          <thead>
            <tr>
              <th>${t.labels.location}</th>
              <th>${t.labels.expected}</th>
              <th>${t.labels.status}</th>
            </tr>
          </thead>
          <tbody>
            ${rmsSummary.per_location.map(row => `
              <tr>
                <td>${row.location_name ? escapeHtml(row.location_name) : t.values.empty}</td>
                <td>${row.expected ? t.values.yes : t.values.no}</td>
                <td>${t.status[row.statusKey] || t.values.empty}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>

        <h2>${t.sections.openWorkOrders} ${reportPeriod}</h2>
        <table>
          <thead>
            <tr>
              <th>${t.labels.id}</th>
              <th>${t.labels.location}</th>
              <th>${t.labels.dueDate}</th>
            </tr>
          </thead>
          <tbody>
            ${openWorkOrders.length ? openWorkOrders.map(order => `
              <tr>
                <td>${order.id}</td>
                <td>${order.location_name ? escapeHtml(order.location_name) : t.values.empty}</td>
                <td>${order.due_date ? new Date(order.due_date).toLocaleDateString(locale) : t.values.empty}</td>
              </tr>
            `).join('') : `
              <tr><td colspan="3" class="muted">${t.values.noOpenOrders}</td></tr>
            `}
          </tbody>
        </table>

        <h2>${t.sections.closedWorkOrders} ${reportPeriod}</h2>
        <table>
          <thead>
            <tr>
              <th>${t.labels.id}</th>
              <th>${t.labels.location}</th>
              <th>${t.labels.dueDate}</th>
            </tr>
          </thead>
          <tbody>
            ${closedWorkOrders.length ? closedWorkOrders.map(order => `
              <tr>
                <td>${order.id}</td>
                <td>${order.location_name ? escapeHtml(order.location_name) : t.values.empty}</td>
                <td>${order.due_date ? new Date(order.due_date).toLocaleDateString(locale) : t.values.empty}</td>
              </tr>
            `).join('') : `
              <tr><td colspan="3" class="muted">${t.values.noClosedOrders}</td></tr>
            `}
          </tbody>
        </table>
      </body>
      </html>
    `;

    const browser = await puppeteer.launch({
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
    const page = await browser.newPage();
    await page.setContent(html, { waitUntil: 'networkidle0' });
    const pdf = await page.pdf({ format: 'A4', printBackground: true, margin: { top: '30px', bottom: '30px', left: '20px', right: '20px' } });
    await browser.close();

    res.contentType('application/pdf');
    res.setHeader('Content-Disposition', `inline; filename=monthly-report-${year}-${padMonth(month)}.pdf`);
    return res.send(pdf);
  } catch (err) {
    console.error('Greška pri generiranju mjesečnog izvještaja:', err);
    return res.status(500).json({ error: 'Failed to generate report' });
  }
});

router.get('/:type', async (req, res) => {
  const type = req.params.type;
  const companyId = req.companyId ?? null;

  if (!companyId) {
    return res.sendStatus(404);
  }
  // Legacy CSV export. (Was callback-style on the promise pool and referenced a non-existent interventions.elevator_id,
  // which crashed the process; now awaited, tenant-scoped and wrapped in try/catch.)
  const sql = type === 'rms'
    ? `SELECT v.id, v.visit_date AS date, l.address, u.username AS technician
       FROM rms_visits v
       JOIN locations l ON v.location_id = l.id AND l.company_id = v.company_id
       LEFT JOIN users u ON v.user_id = u.id
       WHERE v.company_id = ?`
    : `SELECT i.id, i.date, l.address, i.technician, i.status
       FROM interventions i
       JOIN locations l ON i.location_id = l.id AND l.company_id = i.company_id
       WHERE i.company_id = ?`;

  try {
    const [rows] = await db.query(sql, [companyId]);
    const csv = rows.length ? new Parser().parse(rows) : '';
    res.header('Content-Type', 'text/csv');
    res.attachment(`${type === 'rms' ? 'rms' : 'interventions'}.csv`);
    return res.send(csv);
  } catch (err) {
    console.error('[EXPORT CSV ERROR]', err.message);
    return res.sendStatus(500);
  }
});

module.exports = router;
