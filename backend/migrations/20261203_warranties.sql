-- Warranties ("jamstva"): a warranty item installed on one ELEVATOR of a location (e.g. frequency drive, ropes, cabin doors).
-- The end date and the state (active / expiring soon / expired) are DERIVED from installed_on + duration_months and today's date,
-- never stored. Nothing is deleted: "removing" a warranty sets voided_at/voided_by (history stays, hidden by default).
-- elevator_id / location_id deliberately have no foreign key (elevators and locations can be deleted, the history stays;
-- elevator_label is a snapshot taken on write). Tenant isolation: every query filters by company_id.
-- Safe to re-run (CREATE TABLE IF NOT EXISTS; indexes are part of the table definition). MySQL 8.4.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario after a
-- backup. Without the migration the rest of the app keeps working (the warranties API answers 503 warranties_unavailable,
-- search/calendar/home simply show no warranties).

CREATE TABLE IF NOT EXISTS warranties (
  id INT NOT NULL AUTO_INCREMENT,
  company_id INT NOT NULL,
  location_id INT NOT NULL,
  elevator_id INT NOT NULL,
  elevator_label VARCHAR(255) NULL,
  title VARCHAR(150) NOT NULL,
  supplier VARCHAR(150) NULL,
  document_ref VARCHAR(100) NULL,
  notes TEXT NULL,
  installed_on DATE NOT NULL,
  duration_months INT NOT NULL,
  created_by INT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  voided_at TIMESTAMP NULL DEFAULT NULL,
  voided_by INT NULL,
  PRIMARY KEY (id),
  KEY idx_warranties_company_elevator (company_id, elevator_id),
  KEY idx_warranties_company_installed (company_id, installed_on),
  KEY idx_warranties_company_location (company_id, location_id),
  CONSTRAINT fk_warranties_company FOREIGN KEY (company_id) REFERENCES companies (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
