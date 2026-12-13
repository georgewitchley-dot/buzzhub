-- Round 41 (command.js): Command Center sign-in. Owners and managers can set their own email and password to sign in
-- from anywhere at /command. The email is unique among the people who have one.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "login_email" TEXT COLLATE "C";
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pw_hash" TEXT;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pw_set_at" TEXT COLLATE "C";
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_login_email ON users(login_email) WHERE login_email IS NOT NULL;
