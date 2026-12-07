// History of an elevator that is linked ONLY by (location + elevator label text): RMS visit items, intervention items and findings.
// Renaming such an elevator would silently detach that history (logbook, RMS deadlines, overviews), so PUT /api/elevators/:id refuses the
// rename once any of it exists (409 elevator_label_locked). Elevator_id based tables (warranties, elevator_records, work_order_elevators)
// are not affected. Read-only, every query filters by company_id and is parameterized; a table that is not migrated counts as "no history".
const db = require('../db');

const missingTable = (e) => e && (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146);
const safeRows = async (sql, params) => {
  try { return (await db.query(sql, params))[0]; } catch (e) { if (missingTable(e)) return []; throw e; }
};

const LABEL_SOURCES = [
  `SELECT DISTINCT i.elevator_label AS label FROM rms_visit_items i
   INNER JOIN rms_visits v ON v.id = i.visit_id AND v.company_id = i.company_id
   WHERE i.company_id = ? AND v.location_id = ?`,
  `SELECT DISTINCT i.elevator_label AS label FROM intervention_items i
   INNER JOIN interventions n ON n.id = i.intervention_id AND n.company_id = i.company_id
   WHERE i.company_id = ? AND n.location_id = ?`,
  'SELECT DISTINCT f.elevator_label AS label FROM findings f WHERE f.company_id = ? AND f.location_id = ?'
];

/** Lower-cased labels (the column collation is case-insensitive) of the location that have RMS / intervention / finding history. */
async function labelsWithHistory(companyId, locationId) {
  const labels = new Set();
  for (const sql of LABEL_SOURCES) {
    const rows = await safeRows(sql, [companyId, locationId]);
    rows.forEach((r) => { if (r.label != null) labels.add(String(r.label).trim().toLowerCase()); });
  }
  return labels;
}

/** True when the elevator (location + label) has any RMS / intervention / finding history. */
async function hasLabelHistory(companyId, locationId, label) {
  const checks = [
    `SELECT 1 AS x FROM rms_visit_items i INNER JOIN rms_visits v ON v.id = i.visit_id AND v.company_id = i.company_id
     WHERE i.company_id = ? AND v.location_id = ? AND i.elevator_label = ? LIMIT 1`,
    `SELECT 1 AS x FROM intervention_items i INNER JOIN interventions n ON n.id = i.intervention_id AND n.company_id = i.company_id
     WHERE i.company_id = ? AND n.location_id = ? AND i.elevator_label = ? LIMIT 1`,
    'SELECT 1 AS x FROM findings f WHERE f.company_id = ? AND f.location_id = ? AND f.elevator_label = ? LIMIT 1'
  ];
  for (const sql of checks) {
    if ((await safeRows(sql, [companyId, locationId, label])).length) return true;
  }
  return false;
}

module.exports = { labelsWithHistory, hasLabelHistory };
