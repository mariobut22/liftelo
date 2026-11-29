-- Optional e-mail verification for self-service signups (switch REQUIRE_EMAIL_VERIFICATION, default OFF).
-- Re-runnable (information_schema + PREPARE). Adds users.email_verified_at and the single-use token table email_verifications
-- (only a sha256 hash of the token is stored). Existing users are marked verified ONCE, when the column is created, so nobody
-- who signed up before this feature gets locked out when the switch is turned on; re-running never marks anyone again.
SET @col_exists := (
  SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'email_verified_at'
);
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE users ADD COLUMN email_verified_at DATETIME NULL',
  'SELECT ''users.email_verified_at already exists'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @sql := IF(@col_exists = 0,
  'UPDATE users SET email_verified_at = NOW() WHERE email_verified_at IS NULL',
  'SELECT ''existing users already backfilled'' AS info');
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS email_verifications (
  id INT NOT NULL AUTO_INCREMENT,
  user_id INT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_email_verifications_token (token_hash),
  KEY idx_email_verifications_user (user_id, used_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SELECT
  (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'email_verified_at') AS users_email_verified_at,
  (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'email_verifications') AS email_verifications_table;
