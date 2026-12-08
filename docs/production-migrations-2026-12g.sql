-- ==============================================================================================
-- Liftelo: produkcijske migracije za izdanje 2026-12g (upitnik pri registraciji firme), develop -> main.
-- Nadograduje pakete 2026-12 ... 2026-12f (pokreni ih PRIJE ovog, redom). Sadrži SAMO 20261208_company_signup_profile.sql.
-- Dodaje novu tablicu company_signup_profile (jedan red po firmi, samo INSERT). Ne mijenja nijednu postojeću tablicu. Sigurno za ponovno pokretanje.
-- Pokreće se workflowom "Production migrate" (sql = release_2026_12g; backup je automatski) ili ručno nakon backupa baze.
-- Bez ove migracije aplikacija radi: firma se stvara kao i prije, odgovori upitnika se samo ne spremaju.
-- ==============================================================================================

-- ---------------------------------------------------------------------------------------------
-- >>> 20261208_company_signup_profile.sql
-- ---------------------------------------------------------------------------------------------
-- Company signup profile: answers of the welcome questionnaire shown when a company is created (one row per company, INSERT-only).
-- New table company_signup_profile:
--   company_id PK (one row per company; the application uses INSERT IGNORE, rows are never updated), elevator_band, technician_band,
--   current_tools / needs (JSON arrays stored as TEXT, validated by the application), source, source_other, phone, contact_consent,
--   created_by_user_id, created_at.
-- No foreign keys (same style as the other tables). Existing companies simply have no row.
-- Safe to re-run (CREATE TABLE IF NOT EXISTS). MySQL 8.4 / MariaDB.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario after a backup
-- (docs/production-migrations-2026-12g.sql). Without the migration company creation keeps working; the answers are just not stored.

CREATE TABLE IF NOT EXISTS company_signup_profile (
  company_id INT NOT NULL,
  elevator_band VARCHAR(20) NULL,
  technician_band VARCHAR(20) NULL,
  current_tools TEXT NULL,
  needs TEXT NULL,
  source VARCHAR(30) NULL,
  source_other VARCHAR(200) NULL,
  phone VARCHAR(40) NULL,
  contact_consent TINYINT(1) NOT NULL DEFAULT 0,
  created_by_user_id INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (company_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
