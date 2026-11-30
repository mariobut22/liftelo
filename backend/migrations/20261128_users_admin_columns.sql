-- Company user management (admin): two small columns on users. Safe to re-run (MySQL 8.4 has no ADD COLUMN IF NOT EXISTS).
--  * last_seen_at  - last authenticated API activity, written at most once per ~60 s per user (backend/utils/userSessions.js);
--                    used by the admin user list ("Online" / "Last seen").
--  * session_epoch - bumped to sign a user out of ALL devices (disable, remove, "sign out everywhere", password reset). Every
--                    session remembers the epoch it was created under; a mismatch = session dead on its next request.
--                    (Sessions live in memory, not in the `sessions` table, so deleting rows there cannot end them.)
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'last_seen_at'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN last_seen_at DATETIME NULL',
  'SELECT ''users.last_seen_at already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'session_epoch'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN session_epoch INT NOT NULL DEFAULT 0',
  'SELECT ''users.session_epoch already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SELECT COUNT(*) AS new_users_columns FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('last_seen_at', 'session_epoch');
