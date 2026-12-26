-- monthpack.js (round 64): when the accountant month pack of a closed month was last emailed, to whom, and the last
-- failure (one row per month; sent_at stays NULL until one email went out).
CREATE TABLE IF NOT EXISTS "month_packs" ("month" TEXT COLLATE "C" PRIMARY KEY, "sent_at" TEXT COLLATE "C", "sent_to" TEXT NOT NULL DEFAULT '',
  "by_id" BIGINT, "by_name" TEXT, "auto" BIGINT NOT NULL DEFAULT 0, "times" BIGINT NOT NULL DEFAULT 0, "last_error" TEXT);
