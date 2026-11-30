-- Re-runnable replacement for the invite columns of 20260214_add_user_invites.sql (that file is not re-runnable and fails where
-- is_active already exists). Staging lacked users.invite_token, which broke the user list and invitations. Safe on any DB.
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'invite_token'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN invite_token VARCHAR(255) NULL',
  'SELECT ''users.invite_token already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'invite_expires'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN invite_expires DATETIME NULL',
  'SELECT ''users.invite_expires already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SELECT COUNT(*) AS invite_columns FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME IN ('invite_token', 'invite_expires');
