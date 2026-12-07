'use strict';
/*
 * Unit type of a maintained unit: 'elevator' | 'escalator' (column elevators.unit_type, migration 20261206_unit_type.sql).
 * Escalators are rows of the `elevators` table, so every workflow that works for an elevator works for an escalator.
 * Until the migration ran, hasUnitTypeColumn() is false: every unit is an elevator and creating an escalator is refused (503 unit_type_unavailable).
 */
const db = require('../db');

const UNIT_TYPES = ['elevator', 'escalator'];
const DEFAULT_UNIT_TYPE = 'elevator';
const RECHECK_MS = 60 * 1000;
let cache = null; // { present, checkedAt }

const isUnitType = (value) => UNIT_TYPES.includes(value);

/** True when elevators.unit_type exists (cached; a missing column is re-checked every 60 s, a present one is remembered). */
const hasUnitTypeColumn = async () => {
  if (cache && (cache.present || Date.now() - cache.checkedAt < RECHECK_MS)) return cache.present;
  const [rows] = await db.query(
    `SELECT 1 AS ok FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND COLUMN_NAME = 'unit_type' LIMIT 1`
  );
  cache = { present: rows.length > 0, checkedAt: Date.now() };
  return cache.present;
};

/** Test helper: forget the cached column check. */
const resetUnitTypeCache = () => { cache = null; };

/** Select fragment `<alias>.unit_type` (or the constant 'elevator' while the column is missing). */
const unitTypeSql = (alias, present) => (present ? `${alias}.unit_type` : `'${DEFAULT_UNIT_TYPE}'`);

/**
 * Adds `outKey` (default `unit_type`) to every row that has an elevator id in `idKey` (one query, company-scoped). Rows without an
 * id (or whose elevator is gone) get 'elevator'. Mutates and returns `rows`.
 */
const attachUnitTypes = async (companyId, rows, { idKey = 'elevator_id', outKey = 'unit_type' } = {}) => {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const ids = [...new Set(rows.map((r) => Number(r?.[idKey])).filter((n) => Number.isInteger(n) && n > 0))];
  const types = new Map();
  if (ids.length > 0 && (await hasUnitTypeColumn())) {
    const [found] = await db.query(
      `SELECT id, unit_type FROM elevators WHERE company_id = ? AND id IN (${ids.map(() => '?').join(',')})`,
      [companyId, ...ids]
    );
    for (const f of found) types.set(Number(f.id), f.unit_type);
  }
  for (const r of rows) r[outKey] = types.get(Number(r?.[idKey])) || DEFAULT_UNIT_TYPE;
  return rows;
};

module.exports = { UNIT_TYPES, DEFAULT_UNIT_TYPE, isUnitType, hasUnitTypeColumn, resetUnitTypeCache, unitTypeSql, attachUnitTypes };
