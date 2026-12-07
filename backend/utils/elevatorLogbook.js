// Service logbook ("servisna knjizica") of ONE elevator: a read-only, tenant-safe aggregate of everything known about it (RMS history,
// interventions, replaced parts, inspections, fire extinguishers, other records, findings, work orders, warranties) plus the derived
// deadlines. Used by GET /api/elevators/:id/logbook (JSON) and /logbook/pdf. Nothing is stored here; every query filters by company_id.
//
// RMS visits / interventions belong to a LOCATION and list their elevators per item (rms_visit_items / intervention_items). The elevator's
// history = items of the same location with the elevator's stable id (elevator_id); only items WITHOUT an id (legacy rows written before
// migration 20261205, ambiguous or deleted elevators) fall back to the label snapshot. Renaming an elevator therefore never loses history.
const db = require('../db');
const { isRmsExpected } = require('./rms-expectations');
const { effectiveDateSql } = require('./rmsOverviewSync');
const { todayYmd, daysBetween, hasWarrantiesTable, SELECT_SQL: WARRANTY_SELECT, serialize: serializeWarranty } = require('./warranties');
const { hasFindingsTables, DERIVED_SELECT, serializeFinding } = require('./findings');
const { hasItemElevatorId, itemMatch } = require('./elevatorLink');
const { hasUnitTypeColumn, unitTypeSql } = require('./unitType');
const { hasLocationTypeColumns, locationTypeSql } = require('./locationType');
const { hasElevatorRecordsTable, SELECT_SQL: RECORD_SELECT, serialize: serializeRecord } = require('./elevatorRecords');

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 200;
const RMS_WARNING_DAYS = 7; // same threshold as the monthly RMS deadline (utils/rmsDeadlines.js)

const pad = (n) => String(n).padStart(2, '0');
const monthKey = (y, m) => `${y}-${pad(m)}`;
const addMonths = (y, m, n) => { const t = y * 12 + (m - 1) + n; return [Math.floor(t / 12), (t % 12) + 1]; };

/**
 * Next RMS of one elevator, DERIVED from the months in which it had an RMS item (effective month = COALESCE(rms_month, visit_date)) and the
 * location's rms_frequency (1 = every month, 2 = months 1,3,5.., 3 = months 1,4,7,10). `due` = first expected month (from the current one) without
 * a visit; due date = its last day. `overdue_since` = first expected month after the last visit and before the current month that was missed
 * (only when the elevator had at least one RMS; a visit in a later month makes it up). state: overdue | due_soon (<= 7 days) | ok.
 */
const computeNextRms = ({ frequency, doneMonths, today }) => {
  const [ty, tm] = today.split('-').map(Number);
  const done = doneMonths instanceof Set ? doneMonths : new Set(doneMonths || []);
  const location = { rms_frequency: frequency };
  const sorted = [...done].sort();
  const lastKey = sorted.length ? sorted[sorted.length - 1] : null;
  let overdueSince = null;
  if (lastKey && lastKey < monthKey(ty, tm)) {
    let [y, m] = lastKey.split('-').map(Number);
    [y, m] = addMonths(y, m, 1);
    for (let i = 0; i < 120 && monthKey(y, m) < monthKey(ty, tm); i += 1) {
      if (isRmsExpected(location, y, m)) { overdueSince = monthKey(y, m); break; }
      [y, m] = addMonths(y, m, 1);
    }
  }
  let [y, m] = [ty, tm];
  let due = null;
  for (let i = 0; i < 36; i += 1) {
    if (isRmsExpected(location, y, m) && !done.has(monthKey(y, m))) { due = { year: y, month: m }; break; }
    [y, m] = addMonths(y, m, 1);
  }
  const dueDate = due ? `${due.year}-${pad(due.month)}-${pad(new Date(due.year, due.month, 0).getDate())}` : null;
  const daysLeft = dueDate ? daysBetween(today, dueDate) : null;
  let state = 'ok';
  if (overdueSince) state = 'overdue';
  else if (daysLeft !== null && daysLeft <= RMS_WARNING_DAYS) state = 'due_soon';
  return { due_date: dueDate, days_left: daysLeft, overdue_since: overdueSince, state, last_month: lastKey };
};

// A table that is not migrated (yet) must not break the logbook.
const missingTable = (e) => e && (e.code === 'ER_NO_SUCH_TABLE' || e.errno === 1146);
const safeQuery = async (sql, params) => {
  try { return (await db.query(sql, params))[0]; } catch (e) { if (missingTable(e)) return []; throw e; }
};

const severityRank = { out_of_service: 0, in_service: 1, recommendation: 2 };

/** Worst-first pick: expired records (most recently expired first), then the soonest expiry. */
const mostUrgent = (records) => [...records].sort((a, b) => {
  const ax = a.days_left < 0 ? 0 : 1;
  const bx = b.days_left < 0 ? 0 : 1;
  if (ax !== bx) return ax - bx;
  return Math.abs(a.days_left) - Math.abs(b.days_left) || a.id - b.id;
})[0] || null;

/**
 * Loads the whole logbook. `limit` caps each history list (RMS, interventions, findings, work orders, warranties; totals are exact).
 * Records (inspections etc.) are always complete. Returns null when the elevator does not exist in the company.
 */
async function loadLogbook(companyId, elevatorId, { today = todayYmd(), limit = DEFAULT_LIMIT, includeVoided = false } = {}) {
  const cap = Math.min(MAX_LIMIT, Math.max(1, Number.parseInt(limit, 10) || DEFAULT_LIMIT));
  const [[elevator]] = await db.query(
    `SELECT e.id, e.label, e.serial_number, e.control_group_type, e.cabin_door_type, e.lock_type, e.location_id, ${unitTypeSql('e', await hasUnitTypeColumn())} AS unit_type,
            l.name AS location_name, l.address AS location_address, ${locationTypeSql('l', await hasLocationTypeColumns())}, l.rms_frequency
     FROM elevators e
     INNER JOIN locations l ON l.id = e.location_id AND l.company_id = e.company_id
     WHERE e.id = ? AND e.company_id = ? LIMIT 1`,
    [elevatorId, companyId]
  );
  if (!elevator) return null;
  const locationId = Number(elevator.location_id);
  const eff = effectiveDateSql('v');
  const rmsLink = itemMatch('i', await hasItemElevatorId('rms_visit_items'), elevator);
  const intLink = itemMatch('i', await hasItemElevatorId('intervention_items'), elevator);

  // --- RMS visits of this elevator
  const rmsRows = await safeQuery(
    `SELECT v.id, DATE_FORMAT(${eff}, '%Y-%m-%d') AS effective_date, v.created_at, COALESCE(u.full_name, u.username) AS technician_name,
            i.status, i.comment
     FROM rms_visit_items i
     INNER JOIN rms_visits v ON v.id = i.visit_id AND v.company_id = i.company_id
     LEFT JOIN users u ON u.id = v.user_id
     WHERE i.company_id = ? AND v.location_id = ? AND ${rmsLink.sql}
     ORDER BY v.created_at DESC, v.id DESC
     LIMIT ${cap}`,
    [companyId, locationId, ...rmsLink.params]
  );
  const rmsMonths = await safeQuery(
    `SELECT DATE_FORMAT(${eff}, '%Y-%m') AS m, COUNT(*) AS c
     FROM rms_visit_items i
     INNER JOIN rms_visits v ON v.id = i.visit_id AND v.company_id = i.company_id
     WHERE i.company_id = ? AND v.location_id = ? AND ${rmsLink.sql}
     GROUP BY DATE_FORMAT(${eff}, '%Y-%m')`,
    [companyId, locationId, ...rmsLink.params]
  );
  const rmsTotal = rmsMonths.reduce((sum, r) => sum + Number(r.c), 0);
  const nextRms = computeNextRms({ frequency: elevator.rms_frequency, doneMonths: new Set(rmsMonths.map((r) => r.m).filter(Boolean)), today });
  const lastVisitDate = (await safeQuery(
    `SELECT DATE_FORMAT(MAX(${eff}), '%Y-%m-%d') AS d
     FROM rms_visit_items i INNER JOIN rms_visits v ON v.id = i.visit_id AND v.company_id = i.company_id
     WHERE i.company_id = ? AND v.location_id = ? AND ${rmsLink.sql}`,
    [companyId, locationId, ...rmsLink.params]
  ))[0]?.d || null;

  // --- interventions of this elevator
  const interventionRows = await safeQuery(
    `SELECT n.id, DATE_FORMAT(n.date, '%Y-%m-%d') AS date, n.created_at, n.type, n.technician, n.second_technician,
            LEFT(n.description, 500) AS description, i.status, i.comment
     FROM intervention_items i
     INNER JOIN interventions n ON n.id = i.intervention_id AND n.company_id = i.company_id
     WHERE i.company_id = ? AND n.location_id = ? AND ${intLink.sql}
     ORDER BY n.created_at DESC, n.id DESC
     LIMIT ${cap}`,
    [companyId, locationId, ...intLink.params]
  );
  const [interventionCount] = await safeQuery(
    `SELECT COUNT(*) AS c FROM intervention_items i INNER JOIN interventions n ON n.id = i.intervention_id AND n.company_id = i.company_id
     WHERE i.company_id = ? AND n.location_id = ? AND ${intLink.sql}`,
    [companyId, locationId, ...intLink.params]
  );

  // --- work orders that include this elevator
  const workOrderRows = await safeQuery(
    `SELECT w.id, w.status, DATE_FORMAT(w.issued_date, '%Y-%m-%d') AS issued_date, DATE_FORMAT(w.due_date, '%Y-%m-%d') AS due_date,
            LEFT(w.general_comment, 300) AS general_comment, w.created_at
     FROM work_order_elevators woe
     INNER JOIN work_orders w ON w.id = woe.work_order_id AND w.company_id = woe.company_id
     WHERE woe.company_id = ? AND woe.elevator_id = ? AND w.location_id = ?
     ORDER BY w.created_at DESC, w.id DESC
     LIMIT ${cap}`,
    [companyId, elevatorId, locationId]
  );
  const [workOrderCount] = await safeQuery(
    `SELECT COUNT(*) AS c FROM work_order_elevators woe
     INNER JOIN work_orders w ON w.id = woe.work_order_id AND w.company_id = woe.company_id
     WHERE woe.company_id = ? AND woe.elevator_id = ? AND w.location_id = ?`,
    [companyId, elevatorId, locationId]
  );

  // --- findings (matched by elevator id, or by label inside the location for findings without an elevator id)
  let findings = [];
  if (await hasFindingsTables()) {
    const rows = await safeQuery(
      `SELECT x.* FROM (${DERIVED_SELECT}) x
       WHERE x.elevator_id = ? OR (x.elevator_id IS NULL AND x.location_id = ? AND x.elevator_label = ?)
       ORDER BY x.created_at DESC, x.id DESC
       LIMIT 500`,
      [companyId, elevatorId, locationId, elevator.label]
    );
    findings = rows.map(serializeFinding);
  }
  const openFindings = findings.filter((f) => f.state !== 'resolved');
  const findingsList = [...findings].sort((a, b) =>
    (a.state === 'resolved') - (b.state === 'resolved')
    || (a.state === 'resolved' ? 0 : severityRank[a.severity] - severityRank[b.severity])
    || new Date(b.created_at) - new Date(a.created_at) || b.id - a.id);

  // --- warranties
  let warranties = [];
  if (await hasWarrantiesTable()) {
    const rows = await safeQuery(
      `${WARRANTY_SELECT} WHERE w.company_id = ? AND w.elevator_id = ? AND w.voided_at IS NULL ORDER BY w.installed_on DESC, w.id DESC LIMIT 200`,
      [companyId, elevatorId]
    );
    warranties = rows.map((r) => serializeWarranty(r, today));
  }
  const warrantiesInForce = warranties.filter((w) => w.state !== 'expired');

  // --- records (inspections, fire extinguishers, replaced parts, other)
  const recordsAvailable = await hasElevatorRecordsTable();
  let records = [];
  if (recordsAvailable) {
    const rows = await safeQuery(
      `${RECORD_SELECT} WHERE r.company_id = ? AND r.elevator_id = ? ${includeVoided ? '' : 'AND r.voided_at IS NULL'}
       ORDER BY (r.voided_at IS NOT NULL) ASC, r.performed_on DESC, r.id DESC LIMIT 500`,
      [companyId, elevatorId]
    );
    records = rows.map((r) => serializeRecord(r, today));
  }
  const live = records.filter((r) => !r.voided_at);
  const active = live.filter((r) => !r.superseded && r.valid_until);
  const ofType = (...types) => records.filter((r) => types.includes(r.record_type));
  const activeOf = (type) => active.filter((r) => r.record_type === type);
  const counts = (list) => ({
    count: list.length,
    expired: list.filter((r) => r.state === 'expired').length,
    expiring: list.filter((r) => r.state === 'expiring').length,
    nearest: mostUrgent(list)
  });
  const annual = activeOf('annual_inspection')[0] || null;
  let overall = 'none';
  if (active.some((r) => r.state === 'expired')) overall = 'expired';
  else if (active.some((r) => r.state === 'expiring')) overall = 'expiring';
  else if (active.length) overall = 'ok';

  return {
    today,
    records_available: recordsAvailable,
    elevator: {
      id: elevator.id, label: elevator.label, serial_number: elevator.serial_number, control_group_type: elevator.control_group_type,
      cabin_door_type: elevator.cabin_door_type, lock_type: elevator.lock_type, unit_type: elevator.unit_type || 'elevator'
    },
    location: { id: locationId, name: elevator.location_name, address: elevator.location_address, location_type: elevator.location_type || 'residential', postal_code: elevator.postal_code || null, city: elevator.city || null, rms_frequency: Number(elevator.rms_frequency) || 1 },
    summary: {
      overall_state: overall,
      next_rms: { ...nextRms, last_visit_date: lastVisitDate },
      next_expiry: mostUrgent(active),
      annual_inspection: annual,
      annual_inspection_last: ofType('annual_inspection').find((r) => !r.voided_at) || null,
      fire_extinguishers: counts(activeOf('fire_extinguisher')),
      other: counts(activeOf('other')),
      warranties: {
        count: warranties.length,
        in_force: warrantiesInForce.length,
        expiring: warranties.filter((w) => w.state === 'expiring_soon').length,
        expired: warranties.filter((w) => w.state === 'expired').length,
        nearest: warrantiesInForce.length ? [...warrantiesInForce].sort((a, b) => a.days_left - b.days_left)[0] : null
      },
      open_findings: openFindings.length,
      open_findings_out_of_service: openFindings.filter((f) => f.severity === 'out_of_service').length
    },
    sections: {
      inspections: { items: ofType('annual_inspection', 'extraordinary_inspection'), total: ofType('annual_inspection', 'extraordinary_inspection').length },
      fire_extinguishers: { items: ofType('fire_extinguisher'), total: ofType('fire_extinguisher').length },
      replaced_parts: { items: ofType('replaced_part'), total: ofType('replaced_part').length },
      other: { items: ofType('other'), total: ofType('other').length },
      rms: { items: rmsRows, total: rmsTotal },
      interventions: { items: interventionRows, total: Number(interventionCount?.c) || 0 },
      findings: { items: findingsList.slice(0, cap), total: findingsList.length, open: openFindings.length },
      work_orders: { items: workOrderRows, total: Number(workOrderCount?.c) || 0 },
      warranties: { items: warranties.slice(0, cap), total: warranties.length }
    },
    limit: cap
  };
}

module.exports = { loadLogbook, computeNextRms, DEFAULT_LIMIT, MAX_LIMIT };
