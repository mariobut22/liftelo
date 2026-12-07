-- Elevator records ("servisna knjizica" = service logbook): one row = one dated record about ONE elevator that is not already an RMS
-- visit / intervention / finding / work order / warranty: annual inspection, extraordinary inspection, fire extinguisher, replaced
-- part, other. The logbook page (GET /api/elevators/:id/logbook) aggregates these with the existing tables.
-- INSERT-only history: "removing" a record sets voided_at/voided_by (never DELETE, never UPDATE of the facts).
-- valid_until (expiry) is written by the server: annual_inspection = performed_on + 12 months (month-end safe), fire_extinguisher /
-- other = entered by the user, replaced_part = NULL. The STATE (valid / expiring / expired / no_expiry) is DERIVED from valid_until and
-- today's date, never stored; a record is also "superseded" (derived) when a newer record of the same kind exists.
-- elevator_id / location_id / intervention_id / finding_id deliberately have no foreign key (elevators and locations can be deleted,
-- the history stays; elevator_label is a snapshot taken on write). Tenant isolation: every query filters by company_id.
-- Safe to re-run (CREATE TABLE IF NOT EXISTS; indexes are part of the table definition). MySQL 8.4 / MariaDB.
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

SELECT TABLE_NAME, COUNT(*) AS columns_count FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'elevator_records' GROUP BY TABLE_NAME;
