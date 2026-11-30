-- ==============================================================================================
-- Liftelo: produkcijske migracije za izdanje 2026-12b (jamstva), develop -> main.
-- Nadograđuje paket 2026-12 (docs/production-migrations-2026-12.sql). Sadrži SAMO 20261203_warranties.sql.
-- Aditivno i sigurno za ponovno pokretanje (CREATE TABLE IF NOT EXISTS). Pokreće Mario RUČNO nakon backupa baze
-- (workflow "Production migrate" još nema izbor za ovaj paket; ne dodaje se da se ne dira produkcijski workflow).
-- Bez ove migracije aplikacija radi: API jamstava odgovara 503 warranties_unavailable, pretraga/kalendar/Početna ne prikazuju jamstva.
-- ==============================================================================================

-- ---------------------------------------------------------------------------------------------
-- >>> 20261203_warranties.sql
-- ---------------------------------------------------------------------------------------------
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

-- ===== PROVJERA NAKON MIGRACIJE =====
SELECT COUNT(*) AS warranties_table_present FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'warranties';
SELECT COUNT(*) AS warranties_rows FROM warranties;
