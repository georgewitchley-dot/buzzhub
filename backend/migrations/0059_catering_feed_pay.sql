-- caterhold.js: the online pay link on a catering quote or invoice (pay_token), the online payment a catering payment
-- came from (payment_id, so it is recorded once), and the owner's secret calendar feed link (catering_feed, one row).
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "pay_token" TEXT;
ALTER TABLE "catering_hold_payments" ADD COLUMN IF NOT EXISTS "payment_id" BIGINT;
CREATE TABLE IF NOT EXISTS "catering_feed" ("id" BIGINT PRIMARY KEY, "token" TEXT NOT NULL,
  "created_at" TEXT COLLATE "C" NOT NULL DEFAULT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'));
