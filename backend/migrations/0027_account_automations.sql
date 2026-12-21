-- Each location's own switches for the account jobs in autopilot_jobs.json (scope "account"): reminders, alerts and
-- clean-ups that work on this location's guests, team and records. No row means on. Its owner changes them in
-- Settings > Business > Automations. Every location's schema has its own copy.
CREATE TABLE IF NOT EXISTS "autopilot_account_jobs" ("key" TEXT COLLATE "C" PRIMARY KEY, "enabled" BIGINT NOT NULL DEFAULT 1,
  "changed_by" TEXT, "changed_at" TEXT COLLATE "C");
