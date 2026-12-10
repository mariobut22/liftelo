const express = require('express');
const router = express.Router();
const db = require('../db');
const { geocodeAddress } = require('../utils/geocoding');
const { isRmsExpected } = require('../utils/rms-expectations');
const { isCompanyAdmin, getCompanyRole } = require('../utils/membership');
const { attachAssignees } = require('../utils/locationAssignments');
const { putAssignee } = require('./location-assignments');
const { ElevatorLimitError, assertCanAddElevators } = require('../utils/elevatorLimits');
const { UNIT_TYPES, isUnitType, hasUnitTypeColumn, unitTypeSql } = require('../utils/unitType');
const { hasLocationTypeColumns, locationTypeSql, parseLocationFields, needsColumns } = require('../utils/locationType');
const { hasItemElevatorId, itemElevatorJoin, itemLabelSql, itemCurrentLabelSql, applyCurrentLabel } = require('../utils/elevatorLink');

// Assignee info (utils/locationAssignments.js) for list/detail rows: adds `assignee` ({id, name} | null) and `assigned_to_me`.
// `?mine=1` keeps only the caller's locations, `?unassigned=1` only locations without an (active) assignee. Without the
// location_assignments table nothing changes (assignee null everywhere; the filters then match nothing / everything unassigned).
async function withAssignees(req, rows, { filter = true } = {}) {
  const role = req.session?.global_role === 'superadmin' ? 'admin' : await getCompanyRole(req.session?.user_id, req.companyId);
  await attachAssignees(req.companyId, rows, { userId: req.session?.user_id, role });
  if (!filter) return rows;
  if (req.query.mine === '1' && role !== 'viewer') return rows.filter((r) => r.assigned_to_me);
  if (req.query.unassigned === '1' && role !== 'viewer') return rows.filter((r) => !r.assignee);
  return rows;
}

// Dohvati sve lokacije
router.get('/', async (req, res) => {
  try {
    const companyId = req.companyId;
    const [results] = await db.query(
      `SELECT id, name, address, ${locationTypeSql('locations', await hasLocationTypeColumns())}, latitude, longitude, contact_person, contact_phone, notes,
              rms_frequency, company_id, upravitelj, kljuc_strojarnice
       FROM locations
       WHERE company_id = ?`,
      [companyId]
    );
    res.json(await withAssignees(req, results));
  } catch (err) {
    console.error('Greška pri dohvaćanju lokacija:', err);
    res.status(500).json({ error: 'Failed to load locations' });
  }
});

// Offline read cache: every elevator of the company in ONE request (so a technician can start an RMS/intervention without signal).
// Must stay before the /:id routes.
router.get('/all-elevators', async (req, res) => {
  try {
    const companyId = req.companyId;
    const unitType = unitTypeSql('elevators', await hasUnitTypeColumn());
    const [rows] = await db.query(
      `SELECT id, location_id, label, serial_number, ${unitType} AS unit_type FROM elevators WHERE company_id = ? ORDER BY label ASC`,
      [companyId]
    );
    res.json(rows);
  } catch (err) {
    console.error('Greška pri dohvaćanju svih dizala:', err);
    res.status(500).json({ error: 'Failed to load elevators' });
  }
});

// ✅ Nova ruta: Lokacije s posljednjom aktivnošću (RMS ili Intervencija)
// VAŽNO: Ova ruta mora biti PRIJE /:id rute
router.get('/with-last-activity', async (req, res) => {
  const companyId = req.companyId;
  const typeColumns = locationTypeSql('l', await hasLocationTypeColumns());
  const sql = `
    SELECT l.id,
           l.name,
           l.address,
           ${typeColumns},
           l.latitude,
           l.longitude,
           MAX(activity.date) AS last_activity,
           GROUP_CONCAT(
             DISTINCT CONCAT_WS(' ',
               e.label,
               e.serial_number,
               e.control_group_type,
               e.cabin_door_type,
               e.lock_type,
               e.machine_room_key,
               e.comment
             ) SEPARATOR ' | '
           ) AS elevator_search
    FROM locations l
    LEFT JOIN elevators e
      ON e.location_id = l.id
     AND e.company_id = ?
    LEFT JOIN (
      SELECT location_id, visit_date AS date
      FROM rms_visits
      WHERE company_id = ?
      UNION ALL
      SELECT location_id, date
      FROM interventions
      WHERE company_id = ?
    ) AS activity ON l.id = activity.location_id
    WHERE l.company_id = ?
    GROUP BY l.id
    ORDER BY l.address ASC
  `;

  try {
    const [results] = await db.query(sql, [companyId, companyId, companyId, companyId]);
    if (!results.length) {
      return res.json([]);
    }

    const locationIds = results.map(row => row.id);
    // NOTE:
    // Current elevator status is derived by merging
    // the latest RMS visit per location and the latest
    // intervention per location. Intervention overwrites RMS.
    // This is a UI-only summary and does NOT strictly compare
    // created_at across sources.
    const [latestVisits] = await db.query(
      `SELECT v.id, v.location_id
       FROM rms_visits v
       INNER JOIN (
          SELECT location_id, MAX(created_at) AS max_created_at
          FROM rms_visits
          WHERE company_id = ?
          GROUP BY location_id
        ) latest
          ON latest.location_id = v.location_id
         AND latest.max_created_at = v.created_at
       WHERE v.location_id IN (${locationIds.map(() => '?').join(',')})
         AND v.company_id = ?`,
      [companyId, ...locationIds, companyId]
    );

    const visitByLocation = latestVisits.reduce((acc, row) => {
      if (!acc[row.location_id]) {
        acc[row.location_id] = row.id;
      }
      return acc;
    }, {});

    const rmsVisitIds = Object.values(visitByLocation);
    let rmsItemsByVisit = {};

    if (rmsVisitIds.length) {
      const rmsLinked = await hasItemElevatorId('rms_visit_items');
      const [items] = await db.query(
        `SELECT i.visit_id, ${itemLabelSql('i', 'ce', rmsLinked)} AS elevator_label, i.status
         FROM rms_visit_items i
         ${itemElevatorJoin('i', 'ce', rmsLinked)}
         WHERE i.visit_id IN (${rmsVisitIds.map(() => '?').join(',')})
           AND i.company_id = ?`,
        [...rmsVisitIds, companyId]
      );

      rmsItemsByVisit = items.reduce((acc, item) => {
        acc[item.visit_id] = acc[item.visit_id] || [];
        acc[item.visit_id].push({
          elevator_label: item.elevator_label,
          status: item.status,
          source: 'rms'
        });
        return acc;
      }, {});
    }

    const [latestInterventions] = await db.query(
      `SELECT i.id, i.location_id
       FROM interventions i
       INNER JOIN (
          SELECT location_id, MAX(created_at) AS max_created_at
          FROM interventions
          WHERE company_id = ?
          GROUP BY location_id
        ) latest
          ON latest.location_id = i.location_id
         AND latest.max_created_at = i.created_at
       WHERE i.location_id IN (${locationIds.map(() => '?').join(',')})
         AND i.company_id = ?`,
      [companyId, ...locationIds, companyId]
    );

    const interventionByLocation = latestInterventions.reduce((acc, row) => {
      if (!acc[row.location_id]) {
        acc[row.location_id] = row.id;
      }
      return acc;
    }, {});

    const interventionIds = Object.values(interventionByLocation);
    let interventionItemsByIntervention = {};

    if (interventionIds.length) {
      const intLinked = await hasItemElevatorId('intervention_items');
      const [items] = await db.query(
        `SELECT i.intervention_id, ${itemLabelSql('i', 'ce', intLinked)} AS elevator_label, i.status
         FROM intervention_items i
         ${itemElevatorJoin('i', 'ce', intLinked)}
         WHERE i.intervention_id IN (${interventionIds.map(() => '?').join(',')})
           AND i.company_id = ?`,
        [...interventionIds, companyId]
      );

      interventionItemsByIntervention = items.reduce((acc, item) => {
        acc[item.intervention_id] = acc[item.intervention_id] || [];
        acc[item.intervention_id].push({
          elevator_label: item.elevator_label,
          status: item.status,
          source: 'intervention'
        });
        return acc;
      }, {});
    }

    const payload = results.map(row => {
      const rmsItems = rmsItemsByVisit[visitByLocation[row.id]] || [];
      const interventionItems = interventionItemsByIntervention[interventionByLocation[row.id]] || [];

      const combined = new Map();
      rmsItems.forEach(item => {
        combined.set(item.elevator_label, item);
      });
      interventionItems.forEach(item => {
        combined.set(item.elevator_label, item);
      });

      return {
        ...row,
        elevator_statuses: Array.from(combined.values())
      };
    });

    res.json(await withAssignees(req, payload));
  } catch (err) {
    console.error('Greška u dohvaćanju lokacija s aktivnostima:', err);
    res.status(500).json({ error: 'Failed to load activity' });
  }
});

// Admin: assign / reassign / unassign the responsible technician of a location (routes/location-assignments.js)
router.put('/:id/assignee', putAssignee);

// ✅ Dohvati dizala za lokaciju
router.get('/:id/elevators', async (req, res) => {
  const locationId = req.params.id;
  try {
    const companyId = req.companyId;
    // optional ?unit_type=elevator|escalator filter; rows carry unit_type ('elevator' for everything until the migration ran)
    const hasType = await hasUnitTypeColumn();
    const wanted = typeof req.query.unit_type === 'string' ? req.query.unit_type : null;
    if (wanted && !isUnitType(wanted)) return res.status(400).json({ error: 'Invalid unit type', code: 'invalid_unit_type' });
    const [rows] = await db.query(
      `SELECT * FROM elevators WHERE location_id = ? AND company_id = ?${wanted && hasType ? ' AND unit_type = ?' : ''} ORDER BY label ASC`,
      wanted && hasType ? [locationId, companyId, wanted] : [locationId, companyId]
    );
    if (!hasType) {
      const plain = rows.map((row) => ({ ...row, unit_type: 'elevator' }));
      return res.json(wanted === 'escalator' ? [] : plain);
    }
    res.json(rows);
  } catch (err) {
    console.error('Greška pri dohvaćanju dizala:', err);
    res.status(500).json({ error: 'Failed to load elevators' });
  }
});

// ✅ Dodaj dizalo za lokaciju
router.post('/:id/elevators', async (req, res) => {
  const locationId = req.params.id;
  const {
    label,
    serial_number,
    control_group_type,
    cabin_door_type,
    lock_type,
    machine_room_key,
    comment,
    unit_type: rawUnitType
  } = req.body;
  if (!label) return res.status(400).json({ error: 'Label is required', code: 'label_required' });
  // unit_type is optional (default elevator); anything but elevator|escalator is refused. An escalator has no control group / cabin doors /
  // lock type / machine-room key: those fields are ignored (stored NULL) for escalators.
  const unitType = rawUnitType === undefined || rawUnitType === null || rawUnitType === '' ? 'elevator' : rawUnitType;
  if (!isUnitType(unitType)) return res.status(400).json({ error: `Invalid unit type (allowed: ${UNIT_TYPES.join(', ')})`, code: 'invalid_unit_type' });
  const isEscalator = unitType === 'escalator';
  let connection;
  try {
    const companyId = req.companyId;
    const hasType = await hasUnitTypeColumn();
    if (isEscalator && !hasType) {
      return res.status(503).json({ error: 'Escalators need a pending database migration', code: 'unit_type_unavailable' });
    }
    // Tenant isolation: the location from the URL must belong to the caller's company
    const [[ownedLocation]] = await db.query('SELECT id FROM locations WHERE id = ? AND company_id = ? LIMIT 1', [locationId, companyId]);
    if (!ownedLocation) {
      return res.status(404).json({ error: 'Location not found', code: 'location_not_found' });
    }
    // plan elevator limit, race-safe: the check runs in the same transaction as the insert, with the company row locked
    connection = await db.getConnection();
    await connection.beginTransaction();
    await assertCanAddElevators(connection, companyId, 1);
    await connection.query(
      `INSERT INTO elevators (
        location_id,
        company_id,
        label,
        serial_number,
        control_group_type,
        cabin_door_type,
        lock_type,
        machine_room_key,
        comment${hasType ? ',\n        unit_type' : ''}
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${hasType ? ', ?' : ''})`
      ,
      [
        locationId,
        companyId,
        label,
        serial_number || null,
        isEscalator ? null : control_group_type || null,
        isEscalator ? null : cabin_door_type || null,
        isEscalator ? null : lock_type || null,
        isEscalator ? null : machine_room_key || null,
        comment || null,
        ...(hasType ? [unitType] : [])
      ]
    );
    await connection.commit();
    res.status(201).json({ message: isEscalator ? 'Escalator added' : 'Elevator added', unit_type: unitType });
  } catch (err) {
    if (connection) { try { await connection.rollback(); } catch { /* connection already gone */ } }
    if (err instanceof ElevatorLimitError) return res.status(err.status).json(err.toBody());
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'An elevator with this label already exists', code: 'elevator_label_exists' });
    }
    console.error('Greška pri dodavanju dizala:', err);
    res.status(500).json({ error: 'Failed to add elevator' });
  } finally {
    if (connection) connection.release();
  }
});

// Dodaj novu lokaciju
router.post('/', async (req, res) => {
  const { name, address, contact_person, contact_phone, upravitelj, kljuc_strojarnice } = req.body;

  const parsedFields = parseLocationFields(req.body);
  if (parsedFields.error) return res.status(parsedFields.error.status).json(parsedFields.error.body);
  let typeValues = parsedFields.values;

  try {
    if (!(await hasLocationTypeColumns())) {
      // before the migration: only the harmless defaults are accepted (and ignored)
      if (needsColumns(typeValues)) {
        return res.status(503).json({ error: 'Location type and postal address need a pending database migration', code: 'location_type_unavailable' });
      }
      typeValues = {};
    }
    let latitude = null;
    let longitude = null;

    const trimmedUpravitelj = typeof upravitelj === 'string' ? upravitelj.trim() : null;
    const trimmedKljuc = typeof kljuc_strojarnice === 'string' ? kljuc_strojarnice.trim() : null;

    // Pokušaj geocodirati adresu
    if (address) {
      try {
        const coords = await geocodeAddress(address);
        latitude = coords.lat;
        longitude = coords.lng;
        console.log(`✅ Geocoded: ${address} -> ${latitude}, ${longitude}`);
      } catch (geocodeErr) {
        console.warn('⚠️ Geocoding nije uspio:', geocodeErr.message);
        // Nastavi bez koordinata
      }
    }

    const companyId = req.companyId;
    const typeKeys = Object.keys(typeValues);
    const [result] = await db.query(
      `INSERT INTO locations (name, address, latitude, longitude, contact_person, contact_phone, company_id, upravitelj, kljuc_strojarnice${typeKeys.map((k) => `, ${k}`).join('')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?${typeKeys.map(() => ', ?').join('')})`,
      [
        name,
        address,
        latitude,
        longitude,
        contact_person,
        contact_phone,
        companyId,
        trimmedUpravitelj || null,
        trimmedKljuc || null,
        ...typeKeys.map((k) => typeValues[k])
      ]
    );
    res.status(201).json({ id: result.insertId, latitude, longitude });
  } catch (err) {
    console.error('Greška pri dodavanju lokacije:', err);
    res.status(500).json({ error: 'Failed to add location' });
  }
});

// Ažuriraj lokaciju
router.put('/:id', async (req, res) => {
  const { name, address, contact_person, contact_phone, notes, rms_frequency, upravitelj, kljuc_strojarnice } = req.body;

  const parsedFrequency = Number(rms_frequency);
  if (rms_frequency !== undefined && (![1, 2, 3].includes(parsedFrequency))) {
    return res.status(400).json({ error: 'Invalid rms_frequency', code: 'invalid_rms_frequency' });
  }

  const trimmedUpravitelj = typeof upravitelj === 'string' ? upravitelj.trim() : null;
  const trimmedKljuc = typeof kljuc_strojarnice === 'string' ? kljuc_strojarnice.trim() : null;

  // location_type / postal_code / city: only the fields that are sent are written (old clients and offline drafts leave them alone)
  const parsedFields = parseLocationFields(req.body);
  if (parsedFields.error) return res.status(parsedFields.error.status).json(parsedFields.error.body);
  let typeValues = parsedFields.values;

  try {
    if (!(await hasLocationTypeColumns())) {
      // before the migration: only the harmless defaults are accepted (and ignored)
      if (needsColumns(typeValues)) {
        return res.status(503).json({ error: 'Location type and postal address need a pending database migration', code: 'location_type_unavailable' });
      }
      typeValues = {};
    }
    // Ako se adresa promijenila, pokušaj geocodirati novu adresu
    let latitude = null;
    let longitude = null;

    if (address) {
      try {
        const coords = await geocodeAddress(address);
        latitude = coords.lat;
        longitude = coords.lng;
        console.log(`✅ Geocoded updated address: ${address} -> ${latitude}, ${longitude}`);
      } catch (geocodeErr) {
        console.warn('⚠️ Geocoding nije uspio za novu adresu:', geocodeErr.message);
      }
    }

    const typeKeys = Object.keys(typeValues);
    await db.query(
      `UPDATE locations SET name = ?, address = ?, latitude = ?, longitude = ?, contact_person = ?, contact_phone = ?, notes = ?, rms_frequency = COALESCE(?, rms_frequency), upravitelj = ?, kljuc_strojarnice = ?${typeKeys.map((k) => `, ${k} = ?`).join('')} WHERE id = ? AND company_id = ?`,
      [
        name,
        address,
        latitude,
        longitude,
        contact_person,
        contact_phone,
        notes,
        rms_frequency ?? null,
        trimmedUpravitelj || null,
        trimmedKljuc || null,
        ...typeKeys.map((k) => typeValues[k]),
        req.params.id,
        req.companyId
      ]
    );
    res.json({ message: 'Location updated' });
  } catch (err) {
    console.error('Greška pri ažuriranju lokacije:', err);
    res.status(500).json({ error: 'Failed to update location' });
  }
});

// Obriši lokaciju
router.delete('/:id', async (req, res) => {
  try {
    // Deleting a location removes its elevators and orphans RMS/intervention history: admins only
    const canManage = await isCompanyAdmin({ userId: req.session?.user_id, companyId: req.companyId, globalRole: req.session?.global_role });
    if (!canManage) {
      return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    }
    // Tenant isolation: only delete a location that belongs to the caller's company
    const [result] = await db.query('DELETE FROM locations WHERE id = ? AND company_id = ?', [req.params.id, req.companyId]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Location not found', code: 'location_not_found' });
    }
    res.json({ message: 'Location deleted' });
  } catch (err) {
    console.error('Greška pri brisanju lokacije:', err);
    res.status(500).json({ error: 'Failed to delete location' });
  }
});

// Dohvati profil lokacije (info, dizala, RMS, intervencije)
router.get('/:id/profile', async (req, res) => {
  const locationId = req.params.id;

  try {
    const companyId = req.companyId;
    const [locResults] = await db.query(
      'SELECT * FROM locations WHERE id = ? AND company_id = ?',
      [locationId, companyId]
    );
    if (locResults.length === 0) return res.sendStatus(404);

    const [elevResults] = await db.query(
      'SELECT * FROM elevators WHERE location_id = ? AND company_id = ?',
      [locationId, companyId]
    );

    const [rmsResults] = await db.query(`
      SELECT v.*
      FROM rms_visits v
      WHERE v.location_id = ?
        AND v.company_id = ?
      ORDER BY v.visit_date DESC, v.created_at DESC
      LIMIT 5
    `, [locationId, companyId]);

    const [intResults] = await db.query(`
      SELECT i.*, e.label AS elevator_label
      FROM interventions i
      LEFT JOIN elevators e ON i.elevator_id = e.id
      WHERE i.location_id = ?
        AND i.company_id = ?
      ORDER BY i.date DESC
      LIMIT 5
    `, [locationId, companyId]);

    res.json({
      location: locResults[0],
      elevators: elevResults,
      rms: rmsResults,
      interventions: intResults
    });
  } catch (err) {
    console.error('Greška pri dohvaćanju profila lokacije:', err);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

// ✅ Trenutni aktivni status lokacije
router.get('/:id/active-status', async (req, res) => {
  const locationId = req.params.id;

  try {
    const companyId = req.companyId;
    const [interventions] = await db.query(
      `SELECT status, date, created_at
       FROM interventions
       WHERE location_id = ?
         AND company_id = ?
       ORDER BY date DESC, created_at DESC
       LIMIT 1`,
      [locationId, companyId]
    );

    const [rms] = await db.query(
      `SELECT status, visit_date AS date, created_at
       FROM rms_visits
       WHERE location_id = ?
         AND company_id = ?
       ORDER BY visit_date DESC, created_at DESC
       LIMIT 1`,
      [locationId, companyId]
    );

    const latestIntervention = interventions[0] || null;
    const latestRms = rms[0] || null;

    const redStatus = 'Potreban popravak - Dizalo nije u funkciji';
    const yellowStatus = 'Potreban popravak - Dizalo u funkciji';

    if (latestIntervention?.status === redStatus) {
      return res.json({
        status: redStatus,
        source: 'intervention',
        updatedAt: latestIntervention.created_at || latestIntervention.date
      });
    }

    const getTimestamp = (record) => {
      if (!record) return 0;
      return new Date(record.created_at || record.date).getTime();
    };

    const latestRecord = getTimestamp(latestIntervention) >= getTimestamp(latestRms)
      ? { ...latestIntervention, source: 'intervention' }
      : { ...latestRms, source: 'rms' };

    if (latestRecord?.status === yellowStatus) {
      return res.json({
        status: yellowStatus,
        source: latestRecord.source,
        updatedAt: latestRecord.created_at || latestRecord.date
      });
    }

    return res.json({
      status: 'O.K.',
      source: latestRecord?.source || null,
      updatedAt: latestRecord?.created_at || latestRecord?.date || null
    });
  } catch (err) {
    console.error('Greška pri dohvaćanju aktivnog statusa:', err);
    res.status(500).json({ error: 'Failed to load active status' });
  }
});

// ✅ RMS posjeti po lokaciji (za mjesečni pregled)
router.get('/:id/rms-visits', async (req, res) => {
  const locationId = req.params.id;
  try {
    const companyId = req.companyId;
    const [visits] = await db.query(
      `SELECT id, location_id, visit_date, rms_month, created_at
       FROM rms_visits
       WHERE location_id = ?
         AND company_id = ?
       ORDER BY visit_date DESC, created_at DESC`,
      [locationId, companyId]
    );

    res.json(visits);
  } catch (err) {
    console.error('Greška pri dohvaćanju RMS posjeta:', err);
    res.status(500).json({ error: 'Failed to load RMS visits' });
  }
});

// ✅ Zadnji RMS posjet + stavke po dizalu
router.get('/:id/rms-visits/latest', async (req, res) => {
  const locationId = req.params.id;
  try {
    const companyId = req.companyId;
    const [visits] = await db.query(
      `SELECT * FROM rms_visits
       WHERE location_id = ?
         AND company_id = ?
       ORDER BY visit_date DESC, created_at DESC
       LIMIT 1`,
      [locationId, companyId]
    );

    if (!visits.length) {
      return res.json(null);
    }

    const visit = visits[0];
    const linkPresent = await hasItemElevatorId('rms_visit_items');
    const [itemRows] = await db.query(
      `SELECT i.*, ${itemCurrentLabelSql('ce', linkPresent)} FROM rms_visit_items i
       ${itemElevatorJoin('i', 'ce', linkPresent)}
       WHERE i.visit_id = ?
         AND i.company_id = ?
       ORDER BY i.elevator_label ASC`,
      [visit.id, companyId]
    );
    const items = itemRows.map(applyCurrentLabel);

    res.json({
      ...visit,
      items
    });
  } catch (err) {
    console.error('Greška pri dohvaćanju zadnjeg RMS posjeta:', err);
    res.status(500).json({ error: 'Failed to load latest RMS visit' });
  }
});

// Dohvati pojedinačnu lokaciju (mora biti na kraju zbog /:id matching-a)
router.get('/:id', async (req, res) => {
  try {
    const companyId = req.companyId;
    const [results] = await db.query(
      `SELECT id, name, address, ${locationTypeSql('locations', await hasLocationTypeColumns())}, latitude, longitude, contact_person, contact_phone, notes,
              rms_frequency, company_id, upravitelj, kljuc_strojarnice
       FROM locations
       WHERE id = ? AND company_id = ?`,
      [req.params.id, companyId]
    );
    if (results.length === 0) {
      return res.status(404).json({ error: 'Location not found', code: 'location_not_found' });
    }
    const [withAssignee] = await withAssignees(req, [results[0]], { filter: false });
    res.json(withAssignee);
  } catch (err) {
    console.error('Greška pri dohvaćanju lokacije:', err);
    res.status(500).json({ error: 'Failed to load location' });
  }
});

module.exports = router;
