const express = require('express');
const router = express.Router();
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { generatePdfForRms } = require('../utils/rms-pdf');

// LEGACY endpoint (the frontend uses GET /api/rms/:id/pdf): since 2026-12-07 it returns the same formal PDF as the main generator
// (utils/rms-pdf.js), live and in the company language; tenant isolation is the generator's company_id filter (404 for other companies).
router.get('/:id', async (req, res) => {
  const companyId = req.companyId ?? null;
  const rmsId = Number(req.params.id);
  if (!companyId || !Number.isInteger(rmsId) || rmsId <= 0) {
    return res.sendStatus(404);
  }

  const tmpFile = path.join(os.tmpdir(), `liftelo-rms-${companyId}-${rmsId}-${crypto.randomBytes(6).toString('hex')}.pdf`);
  const cleanup = () => fs.unlink(tmpFile, () => {});
  try {
    await generatePdfForRms(rmsId, companyId, { outputPath: tmpFile });
    return res.download(tmpFile, `RMS-${rmsId}.pdf`, (err) => {
      cleanup();
      if (err && !res.headersSent) res.status(500).json({ error: 'Failed to send PDF' });
    });
  } catch (err) {
    cleanup();
    if (err.message === 'RMS not found') return res.sendStatus(404);
    console.error('Greška prilikom generiranja RMS PDF-a:', err);
    return res.status(500).json({ error: 'Failed to load RMS record' });
  }
});

module.exports = router;
