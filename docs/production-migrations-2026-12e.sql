-- ==============================================================================================
-- Liftelo: produkcijske migracije za izdanje 2026-12e (eskalatori), develop -> main.
-- Nadograđuje pakete 2026-12, 2026-12b, 2026-12c i 2026-12d (pokreni ih PRIJE ovog, redom). Sadrži SAMO 20261206_unit_type.sql.
-- Dodaje stupac unit_type ('elevator' | 'escalator', DEFAULT 'elevator') u tablicu elevators + indeks (company_id, unit_type).
-- Sva postojeća dizala ostaju dizala; ne mijenja nijedan stupac povijesti. Sigurno za ponovno pokretanje.
-- Pokreće se workflowom "Production migrate" (sql = release_2026_12e; backup je automatski) ili ručno nakon backupa baze.
-- Bez ove migracije aplikacija radi: sve se tretira kao dizalo, a dodavanje eskalatora vraća 503 unit_type_unavailable
-- (i uvoz retka s tipom eskalator) dok se migracija ne pokrene.
-- ==============================================================================================

-- ---------------------------------------------------------------------------------------------
-- >>> 20261206_unit_type.sql
-- ---------------------------------------------------------------------------------------------
-- Escalators: a maintained unit is either an elevator or an escalator. Both live in the existing `elevators` table (so RMS, interventions,
-- faults, work orders, QR labels, warranties, service logbook, search, calendar, import, export behave identically); the new column
-- `unit_type` tells them apart. Every existing row stays an elevator (DEFAULT 'elevator'). No history table changes (history is linked
-- by elevators.id since 20261205). Label uniqueness per location is unchanged (labels are unique across both types).
-- Allowed values are validated by the application ('elevator' | 'escalator'); the type is not changeable after creation.
-- Safe to re-run (information_schema + PREPARE). MySQL 8.4 / MariaDB.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario after a backup
-- (docs/production-migrations-2026-12e.sql). Without the migration the app keeps working: everything is treated as an elevator and
-- creating an escalator returns 503 unit_type_unavailable.

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND COLUMN_NAME = 'unit_type'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE elevators ADD COLUMN unit_type VARCHAR(20) NOT NULL DEFAULT ''elevator''',
  'SELECT ''elevators.unit_type already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND INDEX_NAME = 'idx_elevators_company_unit_type'
);
SET @sql := IF(@idx_exists = 0,
  'CREATE INDEX idx_elevators_company_unit_type ON elevators (company_id, unit_type)',
  'SELECT ''idx_elevators_company_unit_type already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Verification: counts per type (all existing rows must be 'elevator')
SELECT unit_type, COUNT(*) AS units FROM elevators GROUP BY unit_type;

-- ===== PROVJERA NAKON MIGRACIJE =====
-- Stupac i indeks (očekivano: unit_type_columns = 1, unit_type_index_columns = 2 = indeks na (company_id, unit_type))
SELECT COUNT(*) AS unit_type_columns FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND COLUMN_NAME = 'unit_type';
SELECT COUNT(*) AS unit_type_index_columns FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevators' AND INDEX_NAME = 'idx_elevators_company_unit_type';
-- Svi postojeći redovi moraju biti dizala (očekivano: eskalatora = 0 do prvog dodanog eskalatora)
SELECT COALESCE(SUM(unit_type = 'elevator'), 0) AS elevators, COALESCE(SUM(unit_type = 'escalator'), 0) AS escalators, COALESCE(SUM(unit_type NOT IN ('elevator', 'escalator')), 0) AS invalid_type FROM elevators;
