// Service logbook of one elevator. Mounted in index.js at /api/elevators (before the elevators router) behind requireCompanyContext +
// requireSubscriptionAccess. Read-only; every role of the company may read (viewer, technician, admin). Another company's elevator = 404.
//   GET /api/elevators/:id/logbook?limit=20          -> aggregate (utils/elevatorLogbook.js)
//   GET /api/elevators/:id/logbook/pdf{/:name}?lang= -> PDF (A4, company branding); the name segment only gives the URL a meaningful end
// `today=YYYY-MM-DD` is honoured only when NODE_ENV === 'test'.
const express = require('express');
const router = express.Router();
const { requireFeature } = require('../utils/planFeatures');
const { getCompanyRole } = require('../utils/membership');
const { todayYmd, parseYmd } = require('../utils/warranties');
const { loadLogbook } = require('../utils/elevatorLogbook');
const { generateLogbookPdf } = require('../utils/elevator-logbook-pdf');
const { resolvePdfName } = require('../utils/pdfFilename');

const toId = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) && n > 0 && String(n) === String(value).trim() ? n : null;
};
const todayFor = (req) => (process.env.NODE_ENV === 'test' && parseYmd(String(req.query.today || '')) ? String(req.query.today) : todayYmd());
const notFound = (res) => res.status(404).json({ error: 'Elevator not found', code: 'elevator_not_found' });

router.get('/:id/logbook', requireFeature('logbook'), async (req, res) => {
  const companyId = req.companyId;
  const id = toId(req.params.id);
  if (!companyId) return res.status(400).json({ error: 'Company context required', code: 'invalid_request' });
  if (!id) return notFound(res);
  try {
    const role = req.session?.global_role === 'superadmin' ? 'admin' : await getCompanyRole(req.session?.user_id, companyId);
    const data = await loadLogbook(companyId, id, {
      today: todayFor(req),
      limit: req.query.limit,
      includeVoided: role === 'admin' && ['1', 'true'].includes(String(req.query.include_voided || ''))
    });
    if (!data) return notFound(res);
    return res.json({ ...data, role });
  } catch (err) {
    console.error('Failed to load elevator logbook:', err);
    return res.status(500).json({ error: 'Failed to load logbook', code: 'logbook_failed' });
  }
});

router.get('/:id/logbook/pdf{/:name}', requireFeature('logbook'), async (req, res) => {
  const companyId = req.companyId;
  const id = toId(req.params.id);
  if (!companyId) return res.status(400).json({ error: 'Company context required', code: 'invalid_request' });
  if (!id) return notFound(res);
  try {
    // 404 before anything is generated (and for another company's elevator)
    const data = await loadLogbook(companyId, id, { today: todayFor(req), limit: 200 });
    if (!data) return notFound(res);
    const pdfName = await resolvePdfName(req, res, { kind: 'logbook', id, companyId });
    if (!pdfName) return; // redirected to the URL that ends with the file name
    const requested = ['hr', 'en'].includes(req.query?.lang) ? req.query.lang : undefined;
    const buffer = await generateLogbookPdf(data, companyId, { language: requested });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${pdfName}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Cache-Control', 'no-store');
    return res.send(buffer);
  } catch (err) {
    console.error('Failed to generate logbook PDF:', err);
    return res.status(500).json({ error: 'Failed to generate PDF', code: 'logbook_pdf_failed' });
  }
});

module.exports = router;
