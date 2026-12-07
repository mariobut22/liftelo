'use strict';
/*
 * Location type + postal address: locations.location_type ('residential' | 'company'), locations.postal_code, locations.city
 * (migration 20261207_location_type_address.sql). The existing `address` column keeps the street address (and whatever else it already
 * contains: it is never parsed or split).
 * Until the migration ran, hasLocationTypeColumns() is false: every location is residential, the PDFs print the address only, and saving the
 * new fields is refused with 503 location_type_unavailable (the rest of the app keeps working).
 */
const db = require('../db');
const { translate } = require('./i18n/translate');

const LOCATION_TYPES = ['residential', 'company'];
const DEFAULT_LOCATION_TYPE = 'residential';
const POSTAL_CODE_MAX = 20;
const CITY_MAX = 100;
const RECHECK_MS = 60 * 1000;
let cache = null; // { present, checkedAt }

const isLocationType = (value) => LOCATION_TYPES.includes(value);

/** True when all three columns exist (cached; a missing set is re-checked every 60 s, a present one is remembered). */
const hasLocationTypeColumns = async () => {
  if (cache && (cache.present || Date.now() - cache.checkedAt < RECHECK_MS)) return cache.present;
  const [rows] = await db.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'locations' AND COLUMN_NAME IN ('location_type', 'postal_code', 'city')`
  );
  cache = { present: Number(rows[0]?.n) === 3, checkedAt: Date.now() };
  return cache.present;
};

/** Test helper: forget the cached column check. */
const resetLocationTypeCache = () => { cache = null; };

/** Select fragment ", <alias>.location_type, <alias>.postal_code, <alias>.city" (constants while the columns are missing). */
const locationTypeSql = (alias, present) => (present
  ? `${alias}.location_type, ${alias}.postal_code, ${alias}.city`
  : `'${DEFAULT_LOCATION_TYPE}' AS location_type, NULL AS postal_code, NULL AS city`);

const cleanText = (value) => (typeof value === 'string' ? value.trim() : value);

/**
 * Validates the optional new fields of a create / update body. Fields that are absent (undefined) are NOT part of the result (an update
 * from an old client or an offline draft leaves them alone); '' / null for postal_code and city clear them.
 * Returns { error: {status, body} } or { values: { location_type?, postal_code?, city? } }.
 */
const parseLocationFields = (body = {}) => {
  const values = {};
  if (body.location_type !== undefined && body.location_type !== null && body.location_type !== '') {
    if (!isLocationType(body.location_type)) {
      return { error: { status: 400, body: { error: `Invalid location type (allowed: ${LOCATION_TYPES.join(', ')})`, code: 'invalid_location_type' } } };
    }
    values.location_type = body.location_type;
  }
  if (body.postal_code !== undefined) {
    if (body.postal_code !== null && typeof body.postal_code !== 'string' && typeof body.postal_code !== 'number') {
      return { error: { status: 400, body: { error: 'Invalid postal code', code: 'postal_code_too_long' } } };
    }
    const postal = body.postal_code === null ? '' : String(cleanText(String(body.postal_code)));
    if (postal.length > POSTAL_CODE_MAX) {
      return { error: { status: 400, body: { error: `Postal code is too long (max ${POSTAL_CODE_MAX})`, code: 'postal_code_too_long' } } };
    }
    values.postal_code = postal || null;
  }
  if (body.city !== undefined) {
    if (body.city !== null && typeof body.city !== 'string') {
      return { error: { status: 400, body: { error: 'Invalid city', code: 'city_too_long' } } };
    }
    const city = body.city === null ? '' : cleanText(body.city);
    if (city.length > CITY_MAX) {
      return { error: { status: 400, body: { error: `City is too long (max ${CITY_MAX})`, code: 'city_too_long' } } };
    }
    values.city = city || null;
  }
  return { values };
};

/**
 * True when the parsed values carry something that only the new columns can store (a type other than the default, or a postal code /
 * city). The defaults ('residential', no postal code, no city) are harmless without the migration: the forms always send them, so they
 * must not turn every location save into an error before the migration ran.
 */
const needsColumns = (values) => (values.location_type !== undefined && values.location_type !== DEFAULT_LOCATION_TYPE)
  || (values.postal_code !== undefined && values.postal_code !== null)
  || (values.city !== undefined && values.city !== null);

const nonEmpty = (v) => (typeof v === 'string' ? v.trim() : '');

/**
 * Address block of a document header (PDFs). Returns up to 3 lines:
 *   1. bold: residential = "<prefix> <name>" (hr "Stambena zgrada", en "Residential building"), company = the name only
 *   2. street address (`address`, printed as stored)
 *   3. "<postal code> <city>" (only what exists)
 * Missing parts are left out (never an empty line, never "null"). Without the new columns the type is residential but NO prefix is added
 * (location_type undefined = columns missing / unknown location): the name and the address are printed as they are.
 */
const formatLocationBlock = (location, language) => {
  const name = nonEmpty(location?.name);
  const address = nonEmpty(location?.address);
  const postal = nonEmpty(location?.postal_code);
  const city = nonEmpty(location?.city);
  const lines = [];
  const type = location?.location_type;
  const prefix = type === 'residential' ? translate('pdf-common:locationPrefix.residential', language) : '';
  const first = [prefix, name].filter(Boolean).join(' ');
  if (first) lines.push({ text: first, bold: true });
  if (address) lines.push({ text: address, bold: false });
  const third = [postal, city].filter(Boolean).join(' ');
  if (third) lines.push({ text: third, bold: false });
  return lines;
};

/** Location row for a document header, company-scoped: { name, address, location_type?, postal_code, city } or null. */
const loadLocationForHeader = async (companyId, locationId) => {
  if (!locationId) return null;
  const present = await hasLocationTypeColumns();
  const [rows] = await db.query(
    `SELECT l.name, l.address${present ? ', l.location_type, l.postal_code, l.city' : ''} FROM locations l WHERE l.id = ? AND l.company_id = ? LIMIT 1`,
    [locationId, companyId]
  );
  return rows[0] || null;
};

module.exports = {
  LOCATION_TYPES, DEFAULT_LOCATION_TYPE, POSTAL_CODE_MAX, CITY_MAX, isLocationType, hasLocationTypeColumns, resetLocationTypeCache,
  locationTypeSql, parseLocationFields, needsColumns, formatLocationBlock, loadLocationForHeader
};
