-- quoteseen.js (round 59): what the client last saw on their catering quote page (one row per event), to show
-- "What changed since you last looked" and the day they last looked.
CREATE TABLE IF NOT EXISTS "catering_quote_views" ("hold_id" BIGINT PRIMARY KEY, "base" TEXT NOT NULL, "last" TEXT NOT NULL, "viewed_on" TEXT COLLATE "C",
  "viewed_at" TEXT COLLATE "C", "changed_at" TEXT COLLATE "C", "views" BIGINT NOT NULL DEFAULT 0);
-- supplierscore.js (round 59): the supplier's answer to a price question, and the agreed prices it put on supplier contracts.
ALTER TABLE "supplier_price_questions" ADD COLUMN IF NOT EXISTS "answer" TEXT;
ALTER TABLE "supplier_price_questions" ADD COLUMN IF NOT EXISTS "answered_on" TEXT COLLATE "C";
ALTER TABLE "supplier_price_questions" ADD COLUMN IF NOT EXISTS "answered_by" BIGINT;
ALTER TABLE "supplier_price_questions" ADD COLUMN IF NOT EXISTS "answered_at" TEXT COLLATE "C";
ALTER TABLE "supplier_price_questions" ADD COLUMN IF NOT EXISTS "agreed" TEXT;
