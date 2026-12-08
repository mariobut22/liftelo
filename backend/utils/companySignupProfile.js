// Welcome questionnaire answers stored once per company (table company_signup_profile, INSERT-only).
// All answers are optional; invalid values (not in the allowed lists) are rejected with 400 invalid_profile.
const db = require('../db');

const ELEVATOR_BANDS = ['up_to_50', '51_200', '201_500', '500_plus'];
const TECHNICIAN_BANDS = ['1_2', '3_5', '6_15', '16_plus'];
const TOOLS = ['paper', 'excel', 'other_software', 'nothing'];
const NEEDS = ['rms', 'interventions', 'faults', 'pdf_signature', 'client_portal', 'other'];
const SOURCES = ['google', 'recommendation', 'social', 'other'];

const oneOf = (value, list) => (value === null || value === undefined || value === '' ? null : list.includes(value) ? value : undefined);
const manyOf = (value, list) => {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const out = [];
  for (const v of value) {
    if (typeof v !== 'string' || !list.includes(v)) return undefined;
    if (!out.includes(v)) out.push(v);
  }
  return out;
};

// Returns { value } (normalised, or null when nothing was sent) or { error: 'invalid_profile' }.
const parseProfile = (raw) => {
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'invalid_profile' };
  const elevatorBand = oneOf(raw.elevator_band, ELEVATOR_BANDS);
  const technicianBand = oneOf(raw.technician_band, TECHNICIAN_BANDS);
  const source = oneOf(raw.source, SOURCES);
  const tools = manyOf(raw.current_tools, TOOLS);
  const needs = manyOf(raw.needs, NEEDS);
  if ([elevatorBand, technicianBand, source, tools, needs].includes(undefined)) return { error: 'invalid_profile' };
  const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
  const phone = text(raw.phone, 40);
  if (phone && !/^[0-9+()\-./\s]{5,40}$/.test(phone)) return { error: 'invalid_profile' };
  return {
    value: {
      elevator_band: elevatorBand,
      technician_band: technicianBand,
      current_tools: tools,
      needs,
      source,
      source_other: source === 'other' ? text(raw.source_other, 200) : null,
      phone,
      contact_consent: raw.contact_consent === true ? 1 : 0,
    },
  };
};

// One row per company: INSERT IGNORE (the primary key is company_id), never updated. Missing table (migration not applied) = skipped.
// Returns true when a row was stored.
const insertProfile = async (conn, { companyId, userId, profile }) => {
  if (!profile) return false;
  try {
    const [result] = await conn.query(
      `INSERT IGNORE INTO company_signup_profile
         (company_id, elevator_band, technician_band, current_tools, needs, source, source_other, phone, contact_consent, created_by_user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId, profile.elevator_band, profile.technician_band,
        JSON.stringify(profile.current_tools || []), JSON.stringify(profile.needs || []),
        profile.source, profile.source_other, profile.phone, profile.contact_consent, userId || null,
      ]
    );
    return result.affectedRows > 0;
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') return false; // migration 20261208_company_signup_profile.sql not applied yet
    throw err;
  }
};

const parseList = (value) => {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const mapProfileRow = (r) => ({
  elevator_band: r.elevator_band,
  technician_band: r.technician_band,
  current_tools: parseList(r.current_tools),
  needs: parseList(r.needs),
  source: r.source,
  source_other: r.source_other,
  phone: r.phone,
  contact_consent: Number(r.contact_consent) === 1,
  created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at || null,
});

// Superadmin only. One company (detail) or all companies (list, keyed by company id). Missing table = null / empty map.
const getProfileForCompany = async (companyId) => {
  try {
    const [rows] = await db.query('SELECT * FROM company_signup_profile WHERE company_id = ? LIMIT 1', [companyId]);
    return rows.length ? mapProfileRow(rows[0]) : null;
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') return null;
    throw err;
  }
};

const getProfilesByCompany = async () => {
  try {
    const [rows] = await db.query('SELECT * FROM company_signup_profile');
    return new Map(rows.map((r) => [Number(r.company_id), mapProfileRow(r)]));
  } catch (err) {
    if (err.code === 'ER_NO_SUCH_TABLE') return new Map();
    throw err;
  }
};

module.exports = { parseProfile, insertProfile, getProfileForCompany, getProfilesByCompany, ELEVATOR_BANDS, TECHNICIAN_BANDS, TOOLS, NEEDS, SOURCES };
