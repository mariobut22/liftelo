-- ==============================================================================================
-- Liftelo: produkcijske migracije za izdanje 2026-12h (dodjela lokacija serviserima), develop -> main.
-- Nadograduje pakete 2026-12 ... 2026-12g (pokreni ih PRIJE ovog, redom). Sadrži SAMO 20261209_location_assignments.sql.
-- Dodaje novu tablicu location_assignments (samo INSERT povijest). Ne mijenja nijednu postojeću tablicu. Sigurno za ponovno pokretanje.
-- Pokreće se workflowom "Production migrate" (sql = release_2026_12h; backup je automatski) ili ručno nakon backupa baze.
-- Bez ove migracije aplikacija radi: dodjela lokacija je skrivena, sve ostalo kao prije.
-- ==============================================================================================

-- ---------------------------------------------------------------------------------------------
-- >>> 20261209_location_assignments.sql
-- ---------------------------------------------------------------------------------------------
-- Location assignments ("raspored"): the admin assigns a LOCATION (its elevators/escalators inherit) to ONE responsible technician.
-- The RMS that are due then light up for that technician as THEIR job; unassigned locations stay workable by everyone (nothing is blocked).
-- INSERT-only history: re-assigning = the current row gets ended_at/ended_by and a new row is inserted; unassigning = ended_at only.
-- Nothing is ever deleted. At most ONE active row (ended_at IS NULL) per location: enforced in code (transaction, locks the location
-- row) AND by the generated column active_location_key (= location_id while active, NULL once ended) with a UNIQUE key (NULLs never collide).
-- No foreign keys on location/user (a deleted location or removed user keeps its history; the app treats inactive assignees as unassigned).
-- Safe to re-run (CREATE TABLE IF NOT EXISTS). MySQL 8.4 / MariaDB 10.5+.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario after a backup
-- (docs/production-migrations-2026-12h.sql). Without the migration the app keeps working: the feature is hidden and the API answers
-- 503 assignments_unavailable.

CREATE TABLE IF NOT EXISTS location_assignments (
  id INT NOT NULL AUTO_INCREMENT,
  company_id INT NOT NULL,
  location_id INT NOT NULL,
  user_id INT NOT NULL,
  assigned_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ended_at TIMESTAMP NULL DEFAULT NULL,
  ended_by INT NULL,
  active_location_key INT GENERATED ALWAYS AS (CASE WHEN ended_at IS NULL THEN location_id ELSE NULL END) STORED,
  PRIMARY KEY (id),
  UNIQUE KEY uq_location_assignments_active (company_id, active_location_key),
  KEY idx_location_assignments_company_location (company_id, location_id),
  KEY idx_location_assignments_company_user (company_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
