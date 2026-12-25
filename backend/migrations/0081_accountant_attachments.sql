-- Round 60 (lane C): the read-only 'accountant' role (security.js / accountant.go) ...
ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "users_role_check";
ALTER TABLE "users" ADD CONSTRAINT "users_role_check" CHECK (role IN ('owner','manager','staff','accountant'));
-- ... and email attachments in the sent emails log (emaillog.js): names and sizes (JSON), and their content (JSON,
-- base64) when 500 KB or less per email, so Retry can send them again.
ALTER TABLE "email_log" ADD COLUMN IF NOT EXISTS "attachments" TEXT;
ALTER TABLE "email_log" ADD COLUMN IF NOT EXISTS "attachments_data" TEXT;
