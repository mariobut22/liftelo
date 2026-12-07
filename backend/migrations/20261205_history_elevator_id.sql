-- History is linked to an elevator by its stable ID (elevators.id), not by the label text.
-- rms_visit_items and intervention_items get a nullable `elevator_id` (the elevator_label column stays as the SNAPSHOT of the label at
-- write time); findings already had elevator_id. After this, renaming "D1" to "Dizalo 1" never detaches history (logbook, RMS due dates,
-- faults, interventions). The app resolves the id on every write (utils/elevatorLink.js) and reads by id first; rows WITHOUT an id keep
-- being matched by (location + label), so legacy / ambiguous rows still work.
--
-- BACKFILL (one-off, the ONLY update of history tables, touching ONLY the new/nullable elevator_id column, never any other column):
--   a row gets an id only when company + location + label match EXACTLY ONE elevator. No match (elevator deleted / renamed earlier) or
--   several matches (cannot happen while uniq_elevators_location_label exists; checked below) leave NULL. Matching uses an explicit
--   utf8mb4_unicode_ci collation (case/accent-insensitive like the app, and immune to a collation mismatch between tables).
--     rms_visit_items          via rms_visits.location_id (visit)
--     intervention_items       via interventions.location_id
--     findings                 via findings.location_id (elevator_id was already filled when the elevator was found at write time)
--   Findings that belong to an RMS visit / intervention that already has a signed snapshot (report_snapshots) are NOT backfilled: their
--   elevator_id is part of the signed content hash, changing it would break the verification of that signed report (they keep matching by
--   label). The item rows' elevator_id is excluded from the signed hash by the application (utils/reportSignatures.js), so item backfill is safe.
-- Safe to re-run (information_schema + PREPARE for the DDL; the backfill only touches rows where elevator_id IS NULL). MySQL 8.4 / MariaDB.
-- Apply to staging with the staging-migrate workflow AFTER the deploy of the commit finished; production is run by Mario after a backup
-- (docs/production-migrations-2026-12d.sql). Without the migration the app keeps working: it falls back to label matching everywhere.

-- ---- rms_visit_items.elevator_id
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rms_visit_items' AND COLUMN_NAME = 'elevator_id'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE rms_visit_items ADD COLUMN elevator_id INT NULL AFTER elevator_label',
  'SELECT ''rms_visit_items.elevator_id already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'rms_visit_items' AND INDEX_NAME = 'idx_rms_visit_items_company_elevator'
);
SET @sql := IF(@idx_exists = 0,
  'CREATE INDEX idx_rms_visit_items_company_elevator ON rms_visit_items (company_id, elevator_id)',
  'SELECT ''idx_rms_visit_items_company_elevator already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---- intervention_items.elevator_id
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'intervention_items' AND COLUMN_NAME = 'elevator_id'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE intervention_items ADD COLUMN elevator_id INT NULL AFTER elevator_label',
  'SELECT ''intervention_items.elevator_id already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @idx_exists := (
  SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'intervention_items' AND INDEX_NAME = 'idx_intervention_items_company_elevator'
);
SET @sql := IF(@idx_exists = 0,
  'CREATE INDEX idx_intervention_items_company_elevator ON intervention_items (company_id, elevator_id)',
  'SELECT ''idx_intervention_items_company_elevator already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---- duplicates check: (company, location, label) groups with more than one elevator. Expected 0 (unique key uniq_elevators_location_label);
-- such groups would be skipped by the backfill below (HAVING COUNT(*) = 1).
SELECT COUNT(*) AS ambiguous_elevator_label_groups FROM (
  SELECT company_id, location_id FROM elevators
  GROUP BY company_id, location_id, label COLLATE utf8mb4_unicode_ci HAVING COUNT(*) > 1
) dup;

-- ---- backfill: rms_visit_items (exactly one matching elevator in the visit's location, same company)
UPDATE rms_visit_items i
INNER JOIN rms_visits v ON v.id = i.visit_id AND v.company_id = i.company_id
INNER JOIN (
  SELECT company_id, location_id, label COLLATE utf8mb4_unicode_ci AS label_ci, MIN(id) AS elevator_id
  FROM elevators
  GROUP BY company_id, location_id, label COLLATE utf8mb4_unicode_ci
  HAVING COUNT(*) = 1
) e ON e.company_id = i.company_id AND e.location_id = v.location_id
   AND e.label_ci = i.elevator_label COLLATE utf8mb4_unicode_ci
SET i.elevator_id = e.elevator_id
WHERE i.elevator_id IS NULL;

-- ---- backfill: intervention_items
UPDATE intervention_items i
INNER JOIN interventions n ON n.id = i.intervention_id AND n.company_id = i.company_id
INNER JOIN (
  SELECT company_id, location_id, label COLLATE utf8mb4_unicode_ci AS label_ci, MIN(id) AS elevator_id
  FROM elevators
  GROUP BY company_id, location_id, label COLLATE utf8mb4_unicode_ci
  HAVING COUNT(*) = 1
) e ON e.company_id = i.company_id AND e.location_id = n.location_id
   AND e.label_ci = i.elevator_label COLLATE utf8mb4_unicode_ci
SET i.elevator_id = e.elevator_id
WHERE i.elevator_id IS NULL;

-- ---- backfill: findings (only those NOT part of an already signed report, see header)
SET @snapshots := (
  SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'report_snapshots'
);
SET @not_signed := IF(@snapshots = 0, '',
  CONCAT(
    ' AND NOT EXISTS (SELECT 1 FROM report_snapshots s WHERE s.company_id = f.company_id AND s.report_type = ''intervention''',
    ' AND f.source_type = ''intervention'' AND s.report_id = f.source_id)',
    ' AND NOT EXISTS (SELECT 1 FROM rms_visit_items ri INNER JOIN report_snapshots s ON s.company_id = ri.company_id',
    ' AND s.report_type = ''rms'' AND s.report_id = ri.visit_id',
    ' WHERE f.source_type = ''rms_visit_item'' AND ri.id = f.source_id AND ri.company_id = f.company_id)'
  ));
SET @findings_exist := (
  SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'findings'
);
SET @sql := IF(@findings_exist = 0, 'SELECT ''findings table does not exist (skipped)'' AS info',
  CONCAT(
    'UPDATE findings f INNER JOIN (',
    'SELECT company_id, location_id, label COLLATE utf8mb4_unicode_ci AS label_ci, MIN(id) AS elevator_id FROM elevators ',
    'GROUP BY company_id, location_id, label COLLATE utf8mb4_unicode_ci HAVING COUNT(*) = 1',
    ') e ON e.company_id = f.company_id AND e.location_id = f.location_id AND e.label_ci = f.elevator_label COLLATE utf8mb4_unicode_ci ',
    'SET f.elevator_id = e.elevator_id WHERE f.elevator_id IS NULL', @not_signed
  ));
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- ---- verification (production: expected NULL counts = history of deleted / renamed-earlier elevators, usually few or 0)
SELECT 'rms_visit_items' AS table_name, COUNT(*) AS total_rows, COALESCE(SUM(elevator_id IS NULL), 0) AS rows_without_elevator_id FROM rms_visit_items
UNION ALL
SELECT 'intervention_items', COUNT(*), COALESCE(SUM(elevator_id IS NULL), 0) FROM intervention_items
UNION ALL
SELECT 'findings', COUNT(*), COALESCE(SUM(elevator_id IS NULL), 0) FROM findings;
