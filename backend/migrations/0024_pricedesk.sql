-- Price desk (pricedesk.js): price plan batches on the existing menu price history, and the Google reviews desk
-- (the owner's Places API key, kept out of the settings every staff member can read, and which reviews were answered).
ALTER TABLE "price_changes" ADD COLUMN IF NOT EXISTS "batch" TEXT COLLATE "C";
ALTER TABLE "price_changes" ADD COLUMN IF NOT EXISTS "user_id" BIGINT;
ALTER TABLE "price_changes" ADD COLUMN IF NOT EXISTS "undone_at" TEXT COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_price_changes_batch ON price_changes(batch);
CREATE TABLE IF NOT EXISTS "pricedesk_secrets" ("name" TEXT COLLATE "C" PRIMARY KEY, "value" TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS "google_review_replies" ("review_key" TEXT COLLATE "C" PRIMARY KEY, "reply" TEXT NOT NULL DEFAULT '', "user_id" BIGINT, "at" TEXT COLLATE "C" NOT NULL);
