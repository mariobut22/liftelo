-- ==============================================================================================
-- Liftelo: produkcijske migracije za izdanje 2026-12c (servisna knjižica), develop -> main.
-- Nadograđuje pakete 2026-12 i 2026-12b. Sadrži SAMO 20261204_elevator_records.sql.
-- Aditivno i sigurno za ponovno pokretanje (CREATE TABLE IF NOT EXISTS). Pokreće se workflowom "Production migrate"
-- (sql = release_2026_12c; backup je automatski) ili ručno nakon backupa baze.
-- Bez ove migracije aplikacija radi: API zapisa dizala odgovara 503 elevator_records_unavailable, stranica servisne knjižice
-- prikazuje RMS/intervencije/kvarove/jamstva bez zapisa, pretraga/kalendar/Početna ne prikazuju rokove zapisa.
-- ==============================================================================================

-- ---------------------------------------------------------------------------------------------
-- >>> 20261204_elevator_records.sql
-- ---------------------------------------------------------------------------------------------
-- (bundle fix) CREATE TABLE IF NOT EXISTS; indexes are part of the table definition). MySQL 8.4 / MariaDB.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario after a
-- backup. Without the migration the rest of the app keeps working (the records API answers 503 elevator_records_unavailable, the
-- logbook page shows RMS / interventions / findings / warranties but no records, search/calendar/home simply show none).

CREATE TABLE IF NOT EXISTS elevator_records (
  id INT NOT NULL AUTO_INCREMENT,
  company_id INT NOT NULL,
  location_id INT NOT NULL,
  elevator_id INT NOT NULL,
  elevator_label VARCHAR(255) NULL,
  record_type VARCHAR(30) NOT NULL,
  title VARCHAR(150) NULL,
  identifier VARCHAR(100) NULL,
  notes TEXT NULL,
  performed_on DATE NOT NULL,
  valid_until DATE NULL,
  performed_by VARCHAR(150) NULL,
  document_ref VARCHAR(100) NULL,
  result VARCHAR(30) NULL,
  intervention_id INT NULL,
  finding_id INT NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  voided_at TIMESTAMP NULL DEFAULT NULL,
  voided_by INT NULL,
  PRIMARY KEY (id),
  KEY idx_elevator_records_company_elevator (company_id, elevator_id),
  KEY idx_elevator_records_company_valid (company_id, valid_until),
  KEY idx_elevator_records_company_location (company_id, location_id),
  KEY idx_elevator_records_company_type (company_id, record_type),
  CONSTRAINT fk_elevator_records_company FOREIGN KEY (company_id) REFERENCES companies (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ===== PROVJERA NAKON MIGRACIJE =====
SELECT COUNT(*) AS elevator_records_table_present FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevator_records';
SELECT COUNT(*) AS elevator_records_rows FROM elevator_records;
