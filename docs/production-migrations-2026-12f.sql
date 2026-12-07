-- ==============================================================================================
-- Liftelo: produkcijske migracije za izdanje 2026-12f (tip lokacije + poštanski broj + grad), develop -> main.
-- Nadograđuje pakete 2026-12 ... 2026-12e (pokreni ih PRIJE ovog, redom). Sadrži SAMO 20261207_location_type_address.sql.
-- Dodaje u tablicu locations stupce location_type ('residential' | 'company', DEFAULT 'residential'), postal_code i city (oba NULL).
-- Sve postojeće lokacije postaju 'residential'; ne mijenja nijedan postojeći stupac ni povijest. Sigurno za ponovno pokretanje.
-- Pokreće se workflowom "Production migrate" (sql = release_2026_12f; backup je automatski) ili ručno nakon backupa baze.
-- Bez ove migracije aplikacija radi: sve su lokacije stambene zgrade, PDF-ovi ispisuju samo adresu, a spremanje lokacije s novim
-- poljima vraća 503 location_type_unavailable dok se migracija ne pokrene.
-- ==============================================================================================

-- ---------------------------------------------------------------------------------------------
-- >>> 20261207_location_type_address.sql
-- ---------------------------------------------------------------------------------------------
-- Location type and postal address: a location is either a residential building ("residential", default) or a company ("company").
-- New columns on `locations` (existing: name, address, notes, contact_person, contact_phone, ...; there was NO postal code / city column):
--   location_type VARCHAR(20) NOT NULL DEFAULT 'residential'   ('residential' | 'company', validated by the application)
--   postal_code   VARCHAR(20)  NULL
--   city          VARCHAR(100) NULL
-- Every existing location becomes 'residential'; postal_code / city stay NULL (the street `address` keeps whatever it already contains).
-- The type drives the address block of the PDF documents (residential: "Stambena zgrada <name>", company: "<name>").
-- Safe to re-run (information_schema + PREPARE; no ADD COLUMN IF NOT EXISTS). MySQL 8.4 / MariaDB.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario after a backup
-- (docs/production-migrations-2026-12f.sql). Without the migration the app keeps working: every location is treated as residential, the PDFs
-- print the address only, and saving a location with the new fields returns 503 location_type_unavailable.

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'locations' AND COLUMN_NAME = 'location_type'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE locations ADD COLUMN location_type VARCHAR(20) NOT NULL DEFAULT ''residential''',
  'SELECT ''locations.location_type already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'locations' AND COLUMN_NAME = 'postal_code'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE locations ADD COLUMN postal_code VARCHAR(20) NULL',
  'SELECT ''locations.postal_code already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'locations' AND COLUMN_NAME = 'city'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE locations ADD COLUMN city VARCHAR(100) NULL',
  'SELECT ''locations.city already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Verification: counts per type (all existing rows must be 'residential')
SELECT location_type, COUNT(*) AS locations FROM locations GROUP BY location_type;

-- ===== PROVJERA NAKON MIGRACIJE =====
-- Stupci (očekivano: location_columns = 3)
SELECT COUNT(*) AS location_columns FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'locations' AND COLUMN_NAME IN ('location_type', 'postal_code', 'city');
-- Sve postojeće lokacije su stambene zgrade (očekivano: companies_ = 0 do prve lokacije tipa Firma, invalid_type = 0)
SELECT COALESCE(SUM(location_type = 'residential'), 0) AS residential, COALESCE(SUM(location_type = 'company'), 0) AS companies_, COALESCE(SUM(location_type NOT IN ('residential', 'company')), 0) AS invalid_type FROM locations;
