const express = require('express');
const router = express.Router();
const db = require('../db');
const { isCompanyAdmin } = require('../utils/membership');
const { companyHasFeature } = require('../utils/planFeatures');
const { hasWarrantiesTable, todayYmd, SELECT_SQL, serialize } = require('../utils/warranties');
const { hasElevatorRecordsTable, SELECT_SQL: RECORD_SELECT_SQL, serialize: serializeRecord } = require('../utils/elevatorRecords');

const { hasUnitTypeColumn, unitTypeSql, attachUnitTypes } = require('../utils/unitType');
const { hasLocationTypeColumns, locationTypeSql } = require('../utils/locationType');

const MIN_LENGTH = 2;
const MAX_LENGTH = 100;
const LIMIT = 5;

// LIKE wildcards in user input are escaped with "!" (ESCAPE '!'), so "%" and "_" only match themselves.
const escapeLike = (value) => value.replace(/[!%_]/g, (ch) => `!${ch}`);

// GET /api/search?q=  (all roles; vehicles only for admins because the vehicles page is admin-only)
// Every statement filters by company_id (also on the joined locations) and is parameterized.
router.get('/', async (req, res) => {
  try {
    const companyId = req.companyId;
    const raw = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, MAX_LENGTH) : '';
    const empty = { locations: [], elevators: [], vehicles: [], rms: [], interventions: [], work_orders: [], warranties: [], records: [] };
    if (raw.length < MIN_LENGTH) {
      return res.json({ query: raw, ...empty });
    }

    const like = `%${escapeLike(raw)}%`;
    const numeric = /^#?\d{1,9}$/.test(raw) ? Number(raw.replace('#', '')) : -1;

    const admin = await isCompanyAdmin({
      userId: req.session?.user_id,
      companyId,
      globalRole: req.session?.global_role
    });

    const [locations] = await db.query(
      `SELECT id, name, address, ${locationTypeSql('locations', await hasLocationTypeColumns())}
       FROM locations
       WHERE company_id = ? AND (name LIKE ? ESCAPE '!' OR address LIKE ? ESCAPE '!')
       ORDER BY name ASC
       LIMIT ${LIMIT}`,
      [companyId, like, like]
    );

    const [elevators] = await db.query(
      `SELECT e.id, e.label, e.serial_number, e.location_id, ${unitTypeSql('e', await hasUnitTypeColumn())} AS unit_type, l.name AS location_name
       FROM elevators e
       INNER JOIN locations l ON l.id = e.location_id AND l.company_id = e.company_id
       WHERE e.company_id = ? AND (e.label LIKE ? ESCAPE '!' OR e.serial_number LIKE ? ESCAPE '!')
       ORDER BY e.label ASC
       LIMIT ${LIMIT}`,
      [companyId, like, like]
    );

    let vehicles = [];
    if (admin) {
      [vehicles] = await db.query(
        `SELECT id, name
         FROM vehicles
         WHERE company_id = ? AND name LIKE ? ESCAPE '!'
         ORDER BY name ASC
         LIMIT ${LIMIT}`,
        [companyId, like]
      );
    }

    const [rms] = await db.query(
      `SELECT r.id, r.visit_date AS date, r.location_id, l.name AS location_name
       FROM rms_visits r
       INNER JOIN locations l ON l.id = r.location_id AND l.company_id = r.company_id
       WHERE r.company_id = ? AND (l.name LIKE ? ESCAPE '!' OR l.address LIKE ? ESCAPE '!' OR r.id = ?)
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT ${LIMIT}`,
      [companyId, like, like, numeric]
    );

    const [interventions] = await db.query(
      `SELECT i.id, i.date, i.location_id, l.name AS location_name
       FROM interventions i
       INNER JOIN locations l ON l.id = i.location_id AND l.company_id = i.company_id
       WHERE i.company_id = ? AND (l.name LIKE ? ESCAPE '!' OR l.address LIKE ? ESCAPE '!' OR i.id = ?)
       ORDER BY i.created_at DESC, i.id DESC
       LIMIT ${LIMIT}`,
      [companyId, like, like, numeric]
    );

    const [workOrders] = await db.query(
      `SELECT w.id, w.status, w.due_date, w.location_id, l.name AS location_name
       FROM work_orders w
       INNER JOIN locations l ON l.id = w.location_id AND l.company_id = w.company_id
       WHERE w.company_id = ? AND (l.name LIKE ? ESCAPE '!' OR l.address LIKE ? ESCAPE '!' OR w.id = ?)
       ORDER BY w.created_at DESC, w.id DESC
       LIMIT ${LIMIT}`,
      [companyId, like, like, numeric]
    );

    // Warranties (title / supplier / document no.; same read rules as everyone: all roles; voided ones are hidden)
    let warranties = [];
    // plan gate: warranties / logbook records are Standard+ (no results otherwise; data is kept)
    const [hasWarrantyFeature, hasLogbookFeature] = await Promise.all([companyHasFeature(companyId, 'warranties'), companyHasFeature(companyId, 'logbook')]);
    if (hasWarrantyFeature && await hasWarrantiesTable()) {
      const today = todayYmd();
      const [warrantyRows] = await db.query(
        `${SELECT_SQL}
         WHERE w.company_id = ? AND w.voided_at IS NULL
           AND (w.title LIKE ? ESCAPE '!' OR w.supplier LIKE ? ESCAPE '!' OR w.document_ref LIKE ? ESCAPE '!')
         ORDER BY w.created_at DESC, w.id DESC
         LIMIT ${LIMIT}`,
        [companyId, like, like, like]
      );
      warranties = warrantyRows.map((r) => {
        const w = serialize(r, today);
        return { id: w.id, title: w.title, supplier: w.supplier, elevator_id: w.elevator_id, location_id: w.location_id, location_name: w.location_name, elevator_label: w.elevator_label, end_date: w.end_date, state: w.state };
      });
      await attachUnitTypes(companyId, warranties);
    }

    // Elevator records of the service logbook (title / identifier / inspector / document no.; all roles; removed ones are hidden)
    let records = [];
    if (hasLogbookFeature && await hasElevatorRecordsTable()) {
      const today = todayYmd();
      const [recordRows] = await db.query(
        `${RECORD_SELECT_SQL}
         WHERE r.company_id = ? AND r.voided_at IS NULL
           AND (r.title LIKE ? ESCAPE '!' OR r.identifier LIKE ? ESCAPE '!' OR r.performed_by LIKE ? ESCAPE '!' OR r.document_ref LIKE ? ESCAPE '!')
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ${LIMIT}`,
        [companyId, like, like, like, like]
      );
      records = recordRows.map((row) => {
        const r = serializeRecord(row, today);
        return {
          id: r.id, record_type: r.record_type, title: r.title, identifier: r.identifier, elevator_id: r.elevator_id, elevator_label: r.elevator_label,
          location_id: r.location_id, location_name: r.location_name, valid_until: r.valid_until, state: r.state, superseded: r.superseded
        };
      });
      await attachUnitTypes(companyId, records);
    }

    return res.json({
      query: raw,
      locations,
      elevators,
      vehicles,
      rms,
      interventions,
      work_orders: workOrders,
      warranties,
      records
    });
  } catch (err) {
    console.error('Search error:', err);
    return res.status(500).json({ error: 'Search failed' });
  }
});

module.exports = router;
