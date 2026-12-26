-- depmonth.js (round 63): a month of bank deposits marked reconciled (one row per month; undo deletes it).
CREATE TABLE IF NOT EXISTS "deposit_reconciles" ("month" TEXT COLLATE "C" PRIMARY KEY, "by_id" BIGINT, "by_name" TEXT,
  "at" TEXT COLLATE "C" NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'), "note" TEXT NOT NULL DEFAULT '',
  "diff_cents" BIGINT NOT NULL DEFAULT 0, "unexplained_cents" BIGINT NOT NULL DEFAULT 0);
