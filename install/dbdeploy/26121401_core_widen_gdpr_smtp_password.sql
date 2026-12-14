-- The SMTP password of the GDPR alert e-mails is stored encrypted, which takes more room than the
-- password itself. Idempotent: also run as Flyway on the servers.
ALTER TABLE `melis_core_gdpr_delete_emails_smtp`
  MODIFY `mgdpr_smtp_password` VARCHAR(1024) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL;
