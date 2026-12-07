const express = require('express');
const { hasUnitTypeColumn, unitTypeSql } = require('../utils/unitType');
const { resolvePdfName } = require('../utils/pdfFilename');
const { uploadErrorBody } = require('../utils/uploadErrors');
const { sniffFileType } = require('../utils/uploadValidation');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const db = require('../db');
const { generatePdfForWorkOrder } = require('../utils/work-order-pdf');
const { createNotification } = require('../utils/createNotification');
const { isCompanyAdmin } = require('../utils/membership');
const { ensureRecurringWorkOrders } = require('../utils/workOrderRecurrence');
const { hasFindingsTables } = require('../utils/findings');
const { prepareWorkLines, hasWorkLinesTable, insertWorkLines, replaceWorkOrderWorkLines, loadWorkLines, serializeWorkLine, WorkLineError } = require('../utils/workLines');

const workOrderUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

const uploadWorkOrderFile = (req, res, next) => {
  workOrderUpload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ error: 'Attachment exceeds 10MB limit', code: 'attachment_too_large' });
    }
    return res.status(400).json(uploadErrorBody(err, 'Invalid attachment upload'));
  });
};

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

const normalizeArray = (value) => (Array.isArray(value) ? value : []);

// Work / material table (`work_lines`: name, quantity, unit, hours). Returns { lines } (undefined = field not sent) or sends the
// error response itself and returns null. 503 when the migration 20261115 is not applied and rows were sent.
const readWorkLines = async (req, res) => {
  if (req.body?.work_lines === undefined) return { lines: undefined };
  try {
    const lines = prepareWorkLines(req.body.work_lines);
    if (!(await hasWorkLinesTable('work_order'))) {
      if (lines.length > 0) {
        res.status(503).json({ error: 'Work lines are not available yet', code: 'work_lines_unavailable' });
        return null;
      }
      return { lines: undefined };
    }
    return { lines };
  } catch (err) {
    if (err instanceof WorkLineError) {
      res.status(err.status).json({ error: err.message, code: err.code });
      return null;
    }
    throw err;
  }
};

router.post('/', ensureAdmin, async (req, res) => {
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;
  const {
    location_id,
    issued_date,
    due_date,
    general_comment
  } = req.body;

  console.log('Incoming work order payload:', req.body);
  console.log('Company ID:', companyId);

  const items = normalizeArray(req.body.items);
  const elevatorIds = normalizeArray(req.body.elevator_ids);
  const assignedUserIds = normalizeArray(req.body.assigned_user_ids);

  if (!location_id) {
    return res.status(400).json({ error: 'Missing location_id', code: 'missing_required_fields' });
  }

  if (!items.length) {
    return res.status(400).json({ error: 'At least one item is required', code: 'items_required' });
  }

  if (issued_date && Number.isNaN(Date.parse(issued_date))) {
    return res.status(400).json({ error: 'Invalid issued_date format', code: 'invalid_date' });
  }

  if (due_date && Number.isNaN(Date.parse(due_date))) {
    return res.status(400).json({ error: 'Invalid due_date format', code: 'invalid_date' });
  }

  for (const item of items) {
    if (!item?.description) {
      return res.status(400).json({ error: 'Each item requires description', code: 'item_description_required' });
    }
  }

  let workLinesInput;
  try {
    workLinesInput = await readWorkLines(req, res);
  } catch (err) {
    console.error('WORK ORDER CREATE ERROR:', err);
    return res.status(500).json({ error: 'Failed to save work order' });
  }
  if (!workLinesInput) return undefined;

  try {
    const [[locationRow]] = await db.query(
      'SELECT id FROM locations WHERE id = ? AND company_id = ? LIMIT 1',
      [location_id, companyId]
    );

    if (!locationRow) {
      return res.status(403).json({ message: 'Invalid location' });
    }

    if (elevatorIds.length > 0) {
      const uniqueElevatorIds = Array.from(new Set(elevatorIds));
      const [elevatorRows] = await db.query(
        `SELECT id FROM elevators
         WHERE id IN (${uniqueElevatorIds.map(() => '?').join(',')})
           AND company_id = ?
           AND location_id = ?`,
        [...uniqueElevatorIds, companyId, location_id]
      );

      if (elevatorRows.length !== uniqueElevatorIds.length) {
        return res.status(400).json({ error: 'Invalid elevator_ids', code: 'invalid_elevators' });
      }
    }

    if (assignedUserIds.length > 0) {
      const uniqueUserIds = Array.from(new Set(assignedUserIds));
      const [userRows] = await db.query(
        `SELECT id FROM users
         WHERE id IN (${uniqueUserIds.map(() => '?').join(',')})
           AND company_id = ?`,
        [...uniqueUserIds, companyId]
      );

      if (userRows.length !== uniqueUserIds.length) {
        return res.status(400).json({ error: 'Invalid assigned_user_ids', code: 'invalid_assigned_users' });
      }
    }

    // Optional link to a fault (finding): same company AND same location, otherwise nothing is written.
    let findingId = null;
    if (req.body.finding_id !== undefined && req.body.finding_id !== null && req.body.finding_id !== '') {
      findingId = Number(req.body.finding_id);
      if (!Number.isInteger(findingId) || findingId < 1) {
        return res.status(400).json({ error: 'Invalid finding_id', code: 'invalid_request' });
      }
      if (!(await hasFindingsTables())) {
        return res.status(503).json({ error: 'Findings are not available yet', code: 'findings_unavailable' });
      }
      const [[findingRow]] = await db.query(
        'SELECT id, location_id FROM findings WHERE id = ? AND company_id = ? LIMIT 1',
        [findingId, companyId]
      );
      if (!findingRow) {
        return res.status(404).json({ error: 'Finding not found', code: 'finding_not_found' });
      }
      if (Number(findingRow.location_id) !== Number(location_id)) {
        return res.status(400).json({ error: 'Finding belongs to another location', code: 'finding_location_mismatch' });
      }
    }

    const connection = await db.getConnection();
    try {
      await connection.beginTransaction();

      const [result] = await connection.query(
        `INSERT INTO work_orders
          (company_id, location_id, created_by_user_id, status, issued_date, due_date, general_comment)
         VALUES (?, ?, ?, 'open', ?, ?, ?)`,
        [companyId, location_id, userId, issued_date || new Date().toISOString().slice(0, 10), due_date || null, general_comment || null]
      );

      const workOrderId = result.insertId;

      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        const sortOrder = Number.isInteger(item.sort_order) ? item.sort_order : index + 1;
        await connection.query(
          `INSERT INTO work_order_items
            (work_order_id, company_id, description, sort_order)
           VALUES (?, ?, ?, ?)`,
          [workOrderId, companyId, item.description, sortOrder]
        );
      }

      for (const elevatorId of elevatorIds) {
        await connection.query(
          `INSERT INTO work_order_elevators
            (work_order_id, company_id, elevator_id)
           VALUES (?, ?, ?)`,
          [workOrderId, companyId, elevatorId]
        );
      }

      for (const assignedUserId of assignedUserIds) {
        await connection.query(
          `INSERT INTO work_order_users
            (work_order_id, company_id, user_id)
           VALUES (?, ?, ?)`,
          [workOrderId, companyId, assignedUserId]
        );
      }

      if (workLinesInput.lines && workLinesInput.lines.length > 0) {
        await insertWorkLines(connection, 'work_order', { companyId, parentId: workOrderId, lines: workLinesInput.lines });
      }

      await connection.query(
        `INSERT INTO work_order_activity (work_order_id, company_id, user_id, type, meta)
         VALUES (?, ?, ?, 'edited', NULL)`,
        [workOrderId, companyId, userId]
      );

      if (findingId) {
        // History stays append-only: the link IS an event (no state, so the derived state of the fault does not change).
        await connection.query(
          `INSERT INTO finding_events (finding_id, company_id, event_type, state, note, user_id, work_order_id)
           VALUES (?, ?, 'work_order_created', NULL, NULL, ?, ?)`,
          [findingId, companyId, userId, workOrderId]
        );
      }

      await connection.commit();

      for (const assignedUserId of assignedUserIds) {
        try {
          await createNotification({
            userId: assignedUserId,
            type: 'work_order',
            titleKey: 'notifications:workOrderAssigned.title',
            messageKey: 'notifications:workOrderAssigned.message',
            params: { id: workOrderId },
            link: `/dashboard/work-order-detail.html?id=${workOrderId}`
          });
        } catch (notifyErr) {
          console.error('Greška pri notifikaciji radnog naloga:', notifyErr);
        }
      }

      return res.status(201).json({ id: workOrderId });
    } catch (err) {
      await connection.rollback();
      console.error('WORK ORDER CREATE ERROR:', err);
      return res.status(500).json({
        message: 'Internal server error',
        error: process.env.NODE_ENV === 'development' ? err.message : 'Failed to save work order'
      });
    } finally {
      connection.release();
    }
  } catch (err) {
    console.error('WORK ORDER CREATE ERROR:', err);
    return res.status(500).json({
      message: 'Internal server error',
      error: process.env.NODE_ENV === 'development' ? err.message : 'Failed to save work order'
    });
  }
});

router.get('/', async (req, res) => {
  try {
    const companyId = req.companyId;
    await ensureRecurringWorkOrders(companyId); // lazy generation of due recurring work orders (never throws)
    const [rows] = await db.query(
      `SELECT w.id,
              w.status,
              w.due_date,
              w.created_at,
              w.general_comment,
              l.name AS location_name,
              l.address AS location_address,
              GROUP_CONCAT(DISTINCT COALESCE(u.full_name, u.username) SEPARATOR ',') AS assigned_user_names
       FROM work_orders w
       LEFT JOIN locations l ON w.location_id = l.id
       LEFT JOIN work_order_users wou ON w.id = wou.work_order_id AND wou.company_id = w.company_id
       LEFT JOIN users u ON wou.user_id = u.id
       WHERE w.company_id = ?
       GROUP BY w.id
       ORDER BY w.created_at DESC`,
      [companyId]
    );

    const payload = rows.map(row => ({
      ...row,
      assigned_users: row.assigned_user_names
        ? row.assigned_user_names.split(',').map(name => name.trim()).filter(Boolean)
        : []
    }));

    res.json(payload);
  } catch (err) {
    console.error('Greška pri dohvaćanju radnih naloga:', err);
    res.status(500).json({ error: 'Failed to load work orders' });
  }
});

router.patch('/bulk-status', ensureAdmin, async (req, res) => {
  const companyId = req.companyId;
  const { ids, status } = req.body;

  const allowed = ['open', 'in_progress', 'completed', 'cancelled'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: 'Invalid status', code: 'invalid_status' });
  }

  const normalizedIds = Array.isArray(ids)
    ? Array.from(new Set(ids.map(Number).filter(Number.isInteger)))
    : [];

  if (!normalizedIds.length) {
    return res.status(400).json({ error: 'ids must be a non-empty array', code: 'invalid_request' });
  }

  try {
    const [rows] = await db.query(
      `SELECT id FROM work_orders
       WHERE id IN (${normalizedIds.map(() => '?').join(',')})
         AND company_id = ?`,
      [...normalizedIds, companyId]
    );

    if (rows.length !== normalizedIds.length) {
      return res.status(403).json({ error: 'One or more work orders are invalid for this company', code: 'invalid_request' });
    }

    const [result] = await db.query(
      `UPDATE work_orders
       SET status = ?
       WHERE id IN (${normalizedIds.map(() => '?').join(',')})
         AND company_id = ?`,
      [status, ...normalizedIds, companyId]
    );

    return res.json({ affected: result.affectedRows });
  } catch (err) {
    console.error('Greška pri masovnoj promjeni statusa radnih naloga:', err);
    return res.status(500).json({ error: 'Failed to change work order statuses' });
  }
});

router.get('/:id', async (req, res) => {
  const workOrderId = req.params.id;
  try {
    const companyId = req.companyId;
    const [orders] = await db.query(
      `SELECT w.id,
              w.location_id,
              w.issued_date,
              w.due_date,
              w.general_comment,
              w.status,
              w.created_at,
              l.id AS location_ref_id,
              l.name AS location_name
       FROM work_orders w
       LEFT JOIN locations l ON w.location_id = l.id
       WHERE w.id = ?
         AND w.company_id = ?`,
      [workOrderId, companyId]
    );

    if (!orders.length) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const [items] = await db.query(
      `SELECT id, description, sort_order, is_completed
       FROM work_order_items
       WHERE work_order_id = ?
         AND company_id = ?
       ORDER BY sort_order ASC, id ASC`,
      [workOrderId, companyId]
    );

    const [elevators] = await db.query(
      `SELECT e.id, e.label AS name, ${unitTypeSql('e', await hasUnitTypeColumn())} AS unit_type
       FROM work_order_elevators woe
       INNER JOIN elevators e ON woe.elevator_id = e.id
       WHERE woe.work_order_id = ?
         AND woe.company_id = ?
       ORDER BY e.label ASC`,
      [workOrderId, companyId]
    );

    const [users] = await db.query(
      `SELECT u.id, COALESCE(u.full_name, u.username) AS name
       FROM work_order_users wou
       INNER JOIN users u ON wou.user_id = u.id
       WHERE wou.work_order_id = ?
         AND wou.company_id = ?
       ORDER BY u.full_name ASC, u.username ASC`,
      [workOrderId, companyId]
    );

    let findings = [];
    if (await hasFindingsTables()) {
      const [rows] = await db.query(
        `SELECT DISTINCT f.id, COALESCE((SELECT el.label FROM elevators el WHERE el.id = f.elevator_id AND el.company_id = f.company_id), f.elevator_label) AS elevator_label, f.severity, LEFT(f.description, 200) AS description
         FROM finding_events e
         INNER JOIN findings f ON f.id = e.finding_id AND f.company_id = e.company_id
         WHERE e.company_id = ? AND e.work_order_id = ? AND e.event_type = 'work_order_created'
         ORDER BY f.id ASC`,
        [companyId, workOrderId]
      );
      findings = rows;
    }

    const workLines = (await loadWorkLines(db, 'work_order', companyId, workOrderId)).map(serializeWorkLine);

    const responseObject = {
      id: orders[0].id,
      location_id: orders[0].location_id,
      issued_date: orders[0].issued_date,
      due_date: orders[0].due_date,
      general_comment: orders[0].general_comment,
      status: orders[0].status,
      created_at: orders[0].created_at,
      location: orders[0].location_ref_id
        ? { id: orders[0].location_ref_id, name: orders[0].location_name }
        : null,
      items,
      work_lines: workLines,
      findings,
      elevators,
      assigned_users: users
    };

    console.log('WORK ORDER DETAIL RESPONSE:', responseObject);
    return res.json(responseObject);
  } catch (err) {
    console.error('Greška pri dohvaćanju radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to load work order' });
  }
});

router.patch('/items/:itemId/toggle', async (req, res) => {
  const itemId = req.params.itemId;
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;

  try {
    const [[itemRow]] = await db.query(
      `SELECT woi.id,
              woi.is_completed,
              woi.work_order_id,
              wo.company_id
       FROM work_order_items woi
       INNER JOIN work_orders wo ON woi.work_order_id = wo.id
       WHERE woi.id = ?
         AND wo.company_id = ?
       LIMIT 1`,
      [itemId, companyId]
    );

    if (!itemRow) {
      return res.status(404).json({ error: 'Work order item not found', code: 'work_order_not_found' });
    }

    const isAdmin = await isCompanyAdmin({ userId, companyId, globalRole: req.session?.global_role });
    if (!isAdmin) {
      const [assignedRows] = await db.query(
        `SELECT 1
         FROM work_order_users
         WHERE work_order_id = ?
           AND company_id = ?
           AND user_id = ?
         LIMIT 1`,
        [itemRow.work_order_id, companyId, userId]
      );

      if (!assignedRows.length) {
        return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
      }
    }

    await db.query(
      'UPDATE work_order_items SET is_completed = NOT is_completed WHERE id = ? AND company_id = ?'
      , [itemId, companyId]
    );

    const [[updatedRow]] = await db.query(
      `SELECT id, description, sort_order, is_completed
       FROM work_order_items
       WHERE id = ? AND company_id = ?
       LIMIT 1`,
      [itemId, companyId]
    );

    await db.query(
      `INSERT INTO work_order_activity (work_order_id, company_id, user_id, type, meta)
       VALUES (?, ?, ?, 'item_toggled', ?)`,
      [itemRow.work_order_id, companyId, userId, JSON.stringify({ item_id: updatedRow.id, is_completed: Boolean(updatedRow.is_completed) })]
    );

    const [[countRow]] = await db.query(
      `SELECT COUNT(*) AS total, COALESCE(SUM(is_completed), 0) AS completed
       FROM work_order_items
       WHERE work_order_id = ?
         AND company_id = ?`,
      [itemRow.work_order_id, companyId]
    );

    let updatedStatus = null;
    if (countRow?.total > 0 && Number(countRow.total) === Number(countRow.completed)) {
      const [[currentOrderRow]] = await db.query(
        `SELECT status
         FROM work_orders
         WHERE id = ? AND company_id = ?`,
        [itemRow.work_order_id, companyId]
      );

      if (currentOrderRow && currentOrderRow.status !== 'completed') {
        await db.query(
          `UPDATE work_orders
           SET status = 'completed'
           WHERE id = ? AND company_id = ?`,
          [itemRow.work_order_id, companyId]
        );

        await db.query(
          `INSERT INTO work_order_activity (work_order_id, company_id, user_id, type, meta)
           VALUES (?, ?, ?, 'status_changed', ?)`,
          [itemRow.work_order_id, companyId, userId, JSON.stringify({ from: currentOrderRow.status, to: 'completed' })]
        );

        updatedStatus = 'completed';
      } else {
        updatedStatus = currentOrderRow?.status || null;
      }
    } else {
      const [[currentOrderRow]] = await db.query(
        `SELECT status
         FROM work_orders
         WHERE id = ? AND company_id = ?`,
        [itemRow.work_order_id, companyId]
      );
      updatedStatus = currentOrderRow?.status || null;
    }

    return res.json({
      ...updatedRow,
      work_order_status: updatedStatus
    });
  } catch (err) {
    console.error('Greška pri ažuriranju stavke radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to update work order item' });
  }
});

router.put('/:id', ensureAdmin, async (req, res) => {
  const workOrderId = req.params.id;
  const companyId = req.companyId;
  const {
    issued_date,
    due_date,
    general_comment,
    assigned_user_ids,
    elevator_ids,
    items
  } = req.body;

  const normalizedAssignedIds = Array.isArray(assigned_user_ids)
    ? Array.from(new Set(assigned_user_ids.map(Number).filter(Number.isInteger)))
    : [];
  const normalizedElevatorIds = Array.isArray(elevator_ids)
    ? Array.from(new Set(elevator_ids.map(Number).filter(Number.isInteger)))
    : [];
  const normalizedItems = Array.isArray(items) ? items : [];

  if (normalizedItems.length === 0) {
    return res.status(400).json({ error: 'At least one item is required', code: 'items_required' });
  }

  for (const item of normalizedItems) {
    if (!item?.description) {
      return res.status(400).json({ error: 'Each item requires description', code: 'item_description_required' });
    }
  }

  let workLinesInput;
  try {
    workLinesInput = await readWorkLines(req, res);
  } catch (err) {
    console.error('Greška pri ažuriranju radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to update work order' });
  }
  if (!workLinesInput) return undefined;

  const connection = await db.getConnection();
  try {
    await connection.beginTransaction();

    const [[orderRow]] = await connection.query(
      'SELECT id, location_id, status FROM work_orders WHERE id = ? AND company_id = ? LIMIT 1 FOR UPDATE',
      [workOrderId, companyId]
    );

    if (!orderRow) {
      await connection.rollback();
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    // the work / material table is read-only once the order is closed
    if (workLinesInput.lines !== undefined && ['completed', 'cancelled'].includes(orderRow.status)) {
      await connection.rollback();
      return res.status(409).json({ error: 'Work order is closed', code: 'work_order_closed' });
    }

    if (normalizedElevatorIds.length > 0) {
      const [elevatorRows] = await connection.query(
        `SELECT id FROM elevators
         WHERE id IN (${normalizedElevatorIds.map(() => '?').join(',')})
           AND company_id = ?
           AND location_id = ?`,
        [...normalizedElevatorIds, companyId, orderRow.location_id]
      );
      if (elevatorRows.length !== normalizedElevatorIds.length) {
        await connection.rollback();
        return res.status(400).json({ error: 'Invalid elevator_ids', code: 'invalid_elevators' });
      }
    }

    if (normalizedAssignedIds.length > 0) {
      const [userRows] = await connection.query(
        `SELECT id FROM users
         WHERE id IN (${normalizedAssignedIds.map(() => '?').join(',')})
           AND company_id = ?`,
        [...normalizedAssignedIds, companyId]
      );
      if (userRows.length !== normalizedAssignedIds.length) {
        await connection.rollback();
        return res.status(400).json({ error: 'Invalid assigned_user_ids', code: 'invalid_assigned_users' });
      }
    }

    await connection.query(
      `UPDATE work_orders
       SET issued_date = ?,
           due_date = ?,
           general_comment = ?
       WHERE id = ? AND company_id = ?`,
      [issued_date || null, due_date || null, general_comment || null, workOrderId, companyId]
    );

    await connection.query(
      'DELETE FROM work_order_users WHERE work_order_id = ? AND company_id = ?',
      [workOrderId, companyId]
    );
    for (const assignedUserId of normalizedAssignedIds) {
      await connection.query(
        `INSERT INTO work_order_users
          (work_order_id, company_id, user_id)
         VALUES (?, ?, ?)`,
        [workOrderId, companyId, assignedUserId]
      );
    }

    await connection.query(
      'DELETE FROM work_order_elevators WHERE work_order_id = ? AND company_id = ?',
      [workOrderId, companyId]
    );
    for (const elevatorId of normalizedElevatorIds) {
      await connection.query(
        `INSERT INTO work_order_elevators
          (work_order_id, company_id, elevator_id)
         VALUES (?, ?, ?)`,
        [workOrderId, companyId, elevatorId]
      );
    }

    const [existingItems] = await connection.query(
      `SELECT id FROM work_order_items
       WHERE work_order_id = ?
         AND company_id = ?`,
      [workOrderId, companyId]
    );
    const existingIds = existingItems.map(row => row.id);
    const payloadIds = normalizedItems
      .map(item => Number(item.id))
      .filter(Number.isInteger);

    const idsToDelete = existingIds.filter(id => !payloadIds.includes(id));
    if (idsToDelete.length) {
      await connection.query(
        `DELETE FROM work_order_items
         WHERE id IN (${idsToDelete.map(() => '?').join(',')})
           AND company_id = ?`,
        [...idsToDelete, companyId]
      );
    }

    for (let index = 0; index < normalizedItems.length; index += 1) {
      const item = normalizedItems[index];
      const sortOrder = Number.isInteger(item.sort_order) ? item.sort_order : index + 1;
      const description = item.description;

      if (item.id && existingIds.includes(Number(item.id))) {
        await connection.query(
          `UPDATE work_order_items
           SET description = ?, sort_order = ?
           WHERE id = ? AND company_id = ?`,
          [description, sortOrder, Number(item.id), companyId]
        );
      } else {
        await connection.query(
          `INSERT INTO work_order_items
            (work_order_id, company_id, description, sort_order)
           VALUES (?, ?, ?, ?)`,
          [workOrderId, companyId, description, sortOrder]
        );
      }
    }

    if (workLinesInput.lines !== undefined) {
      await replaceWorkOrderWorkLines(connection, { companyId, workOrderId, lines: workLinesInput.lines });
    }

    await connection.query(
      `INSERT INTO work_order_activity (work_order_id, company_id, user_id, type, meta)
       VALUES (?, ?, ?, 'edited', NULL)`,
      [workOrderId, companyId, req.session?.user_id ?? null]
    );

    await connection.commit();
  } catch (err) {
    await connection.rollback();
    console.error('Greška pri ažuriranju radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to update work order' });
  } finally {
    connection.release();
  }

  try {
    const [orders] = await db.query(
      `SELECT w.id,
              w.location_id,
              w.issued_date,
              w.due_date,
              w.general_comment,
              w.status,
              w.created_at,
              l.id AS location_ref_id,
              l.name AS location_name
       FROM work_orders w
       LEFT JOIN locations l ON w.location_id = l.id
       WHERE w.id = ?
         AND w.company_id = ?`,
      [workOrderId, companyId]
    );

    if (!orders.length) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const [detailItems] = await db.query(
      `SELECT id, description, sort_order, is_completed
       FROM work_order_items
       WHERE work_order_id = ?
         AND company_id = ?
       ORDER BY sort_order ASC, id ASC`,
      [workOrderId, companyId]
    );

    const [detailElevators] = await db.query(
      `SELECT e.id, e.label AS name, ${unitTypeSql('e', await hasUnitTypeColumn())} AS unit_type
       FROM work_order_elevators woe
       INNER JOIN elevators e ON woe.elevator_id = e.id
       WHERE woe.work_order_id = ?
         AND woe.company_id = ?
       ORDER BY e.label ASC`,
      [workOrderId, companyId]
    );

    const [detailUsers] = await db.query(
      `SELECT u.id, COALESCE(u.full_name, u.username) AS name
       FROM work_order_users wou
       INNER JOIN users u ON wou.user_id = u.id
       WHERE wou.work_order_id = ?
         AND wou.company_id = ?
       ORDER BY u.full_name ASC, u.username ASC`,
      [workOrderId, companyId]
    );

    return res.json({
      id: orders[0].id,
      location_id: orders[0].location_id,
      issued_date: orders[0].issued_date,
      due_date: orders[0].due_date,
      general_comment: orders[0].general_comment,
      status: orders[0].status,
      created_at: orders[0].created_at,
      location: orders[0].location_ref_id
        ? { id: orders[0].location_ref_id, name: orders[0].location_name }
        : null,
      items: detailItems,
      work_lines: (await loadWorkLines(db, 'work_order', companyId, workOrderId)).map(serializeWorkLine),
      elevators: detailElevators,
      assigned_users: detailUsers
    });
  } catch (err) {
    console.error('Greška pri dohvaćanju radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to load work order' });
  }
});

// PUT /api/work-orders/:id/items – replace ONLY the work / material table of an OPEN work order. Allowed for an admin of the
// company or for a technician ASSIGNED to this order (work_order_users); nothing else of the order can be changed here.
// Viewers are rejected by the access middleware (403 viewer_read_only), other companies get 404, unassigned technicians 403.
router.put('/:id/items', async (req, res) => {
  const workOrderId = Number(req.params.id);
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;
  if (!Number.isInteger(workOrderId) || workOrderId <= 0 || !userId || !companyId) {
    return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
  }
  if (req.body?.work_lines === undefined) {
    return res.status(400).json({ error: 'work_lines is required', code: 'invalid_request' });
  }

  let lines;
  try {
    lines = prepareWorkLines(req.body.work_lines);
  } catch (err) {
    if (err instanceof WorkLineError) return res.status(err.status).json({ error: err.message, code: err.code });
    console.error('Work lines validation failed:', err);
    return res.status(500).json({ error: 'Failed to update work order' });
  }

  let connection;
  try {
    if (!(await hasWorkLinesTable('work_order'))) {
      return res.status(503).json({ error: 'Work lines are not available yet', code: 'work_lines_unavailable' });
    }
    const [[membership]] = await db.query(
      'SELECT role FROM user_companies WHERE user_id = ? AND company_id = ? LIMIT 1',
      [userId, companyId]
    );
    const isAdmin = await isCompanyAdmin({ userId, companyId, globalRole: req.session?.global_role });
    if (!isAdmin && membership?.role !== 'technician') {
      return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();
    const [[orderRow]] = await connection.query(
      'SELECT id, status FROM work_orders WHERE id = ? AND company_id = ? LIMIT 1 FOR UPDATE',
      [workOrderId, companyId]
    );
    if (!orderRow) {
      await connection.rollback();
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }
    if (!isAdmin) {
      const [[assigned]] = await connection.query(
        'SELECT 1 AS ok FROM work_order_users WHERE work_order_id = ? AND company_id = ? AND user_id = ? LIMIT 1',
        [workOrderId, companyId, userId]
      );
      if (!assigned) {
        await connection.rollback();
        return res.status(403).json({ error: 'Forbidden', code: 'forbidden' });
      }
    }
    if (['completed', 'cancelled'].includes(orderRow.status)) {
      await connection.rollback();
      return res.status(409).json({ error: 'Work order is closed', code: 'work_order_closed' });
    }

    await replaceWorkOrderWorkLines(connection, { companyId, workOrderId, lines });
    await connection.query(
      `INSERT INTO work_order_activity (work_order_id, company_id, user_id, type, meta)
       VALUES (?, ?, ?, 'edited', ?)`,
      [workOrderId, companyId, userId, JSON.stringify({ work_lines: lines.length })]
    );
    await connection.commit();

    const saved = (await loadWorkLines(db, 'work_order', companyId, workOrderId)).map(serializeWorkLine);
    return res.json({ work_lines: saved });
  } catch (err) {
    if (connection) { try { await connection.rollback(); } catch { /* ignore */ } }
    console.error('Greška pri spremanju stavki radova radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to update work order' });
  } finally {
    if (connection) connection.release();
  }
});

router.post('/:id/attachments', uploadWorkOrderFile, async (req, res) => {
  const workOrderId = req.params.id;
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;

  if (!req.file) {
    return res.status(400).json({ error: 'Attachment file is required', code: 'attachment_required' });
  }

  // Real content decides the type (not the client's name/mimetype): images and PDF only, extension from the content
  const detectedType = sniffFileType(req.file.buffer);
  if (!detectedType) {
    return res.status(415).json({ error: 'Invalid file type', code: 'invalid_file_type' });
  }

  try {
    const [[orderRow]] = await db.query(
      'SELECT id FROM work_orders WHERE id = ? AND company_id = ? LIMIT 1',
      [workOrderId, companyId]
    );

    if (!orderRow) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const uploadsDir = path.join(__dirname, '..', 'uploads', 'work-orders');
    fs.mkdirSync(uploadsDir, { recursive: true });

    const timestamp = Date.now();
    const ext = `.${detectedType.ext}`;
    const filename = `${companyId}-${workOrderId}-${timestamp}${ext}`;
    const filePath = path.join(uploadsDir, filename);
    fs.writeFileSync(filePath, req.file.buffer);

    const storedPath = `/uploads/work-orders/${filename}`;
    await db.query(
      `INSERT INTO work_order_attachments
        (work_order_id, company_id, file_path, uploaded_by)
       VALUES (?, ?, ?, ?)`,
      [workOrderId, companyId, storedPath, userId]
    );

    await db.query(
      `INSERT INTO work_order_activity (work_order_id, company_id, user_id, type, meta)
       VALUES (?, ?, ?, 'attachment_added', ?)`,
      [workOrderId, companyId, userId, JSON.stringify({ file_path: storedPath })]
    );

    return res.status(201).json({ file_path: storedPath });
  } catch (err) {
    console.error('Greška pri spremanju priloga radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to save work order attachment' });
  }
});

router.get('/:id/attachments', async (req, res) => {
  const workOrderId = req.params.id;
  const companyId = req.companyId;

  try {
    const [[orderRow]] = await db.query(
      'SELECT id FROM work_orders WHERE id = ? AND company_id = ? LIMIT 1',
      [workOrderId, companyId]
    );

    if (!orderRow) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const [rows] = await db.query(
      `SELECT id, file_path, uploaded_by, created_at
       FROM work_order_attachments
       WHERE work_order_id = ?
         AND company_id = ?
       ORDER BY created_at DESC, id DESC`,
      [workOrderId, companyId]
    );

    return res.json(rows);
  } catch (err) {
    console.error('Greška pri dohvaćanju priloga radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to load work order attachments' });
  }
});

router.patch('/:id/status', async (req, res) => {
  const workOrderId = req.params.id;
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;
  const { status } = req.body;

  const allowed = ['open', 'in_progress', 'completed', 'cancelled'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: 'Invalid status', code: 'invalid_status' });
  }

  try {
    const [[currentRow]] = await db.query(
      `SELECT status
       FROM work_orders
       WHERE id = ? AND company_id = ?`,
      [workOrderId, companyId]
    );

    if (!currentRow) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const [result] = await db.query(
      `UPDATE work_orders
       SET status = ?
       WHERE id = ?
         AND company_id = ?`,
      [status, workOrderId, companyId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const [[row]] = await db.query(
      `SELECT id, location_id, issued_date, due_date, general_comment, status, created_at
       FROM work_orders
       WHERE id = ? AND company_id = ?`,
      [workOrderId, companyId]
    );

    await db.query(
      `INSERT INTO work_order_activity (work_order_id, company_id, user_id, type, meta)
       VALUES (?, ?, ?, 'status_changed', ?)`,
      [workOrderId, companyId, userId, JSON.stringify({ from: currentRow.status, to: status })]
    );

    return res.json(row || null);
  } catch (err) {
    console.error('Greška pri ažuriranju statusa radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to update work order status' });
  }
});

router.put('/:id/close', ensureAdmin, async (req, res) => {
  const workOrderId = req.params.id;
  const companyId = req.companyId;
  const userId = req.session?.user_id ?? null;

  try {
    const [[currentRow]] = await db.query(
      `SELECT status
       FROM work_orders
       WHERE id = ? AND company_id = ?`,
      [workOrderId, companyId]
    );

    if (!currentRow) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const [result] = await db.query(
      `UPDATE work_orders
       SET status = 'completed',
           closed_at = NOW(),
           closed_by_user_id = ?
       WHERE id = ?
         AND company_id = ?
         AND status <> 'completed'`,
      [userId, workOrderId, companyId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    await db.query(
      `INSERT INTO work_order_activity (work_order_id, company_id, user_id, type, meta)
       VALUES (?, ?, ?, 'status_changed', ?)`,
      [workOrderId, companyId, userId, JSON.stringify({ from: currentRow.status, to: 'completed' })]
    );

    return res.json({ message: 'Work order closed' });
  } catch (err) {
    console.error('Greška pri zatvaranju radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to close work order' });
  }
});

router.get('/:id/activity', async (req, res) => {
  const workOrderId = req.params.id;
  const companyId = req.companyId;

  try {
    const [[orderRow]] = await db.query(
      'SELECT id FROM work_orders WHERE id = ? AND company_id = ? LIMIT 1',
      [workOrderId, companyId]
    );

    if (!orderRow) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const [rows] = await db.query(
      `SELECT a.id,
              a.type,
              a.meta,
              a.created_at,
              u.id AS user_id,
              COALESCE(u.full_name, u.username) AS user_name
       FROM work_order_activity a
       INNER JOIN users u ON a.user_id = u.id
       WHERE a.work_order_id = ?
         AND a.company_id = ?
       ORDER BY a.created_at DESC, a.id DESC`,
      [workOrderId, companyId]
    );

    const payload = rows.map(row => ({
      id: row.id,
      type: row.type,
      meta: row.meta,
      created_at: row.created_at,
      user: {
        id: row.user_id,
        name: row.user_name
      }
    }));

    return res.json(payload);
  } catch (err) {
    console.error('Greška pri dohvaćanju aktivnosti radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to load work order activity' });
  }
});

router.get('/:id/pdf{/:name}', async (req, res) => {
  const workOrderId = req.params.id;
  const companyId = req.companyId ?? null;

  if (!companyId) {
    return res.sendStatus(404);
  }

  try {
    const [rows] = await db.query(
      'SELECT id FROM work_orders WHERE id = ? AND company_id = ?',
      [workOrderId, companyId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Work order not found', code: 'work_order_not_found' });
    }

    const pdfName = await resolvePdfName(req, res, { kind: 'workOrder', id: workOrderId, companyId });
    if (!pdfName) return;

    const result = await generatePdfForWorkOrder(workOrderId, companyId, { language: (['hr', 'en'].includes(req.query?.lang) ? req.query.lang : undefined) });
    if (fs.existsSync(result.filePath)) {
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="${pdfName}"`);
      return res.sendFile(result.filePath, { dotfiles: 'allow' });
    }
    return res.status(404).json({ error: 'PDF file not found', code: 'pdf_not_found' });
  } catch (err) {
    console.error('Greška pri generiranju PDF-a radnog naloga:', err);
    return res.status(500).json({ error: 'Failed to generate PDF' });
  }
});

module.exports = router;
