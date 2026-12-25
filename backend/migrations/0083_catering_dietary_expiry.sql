-- caterdiet.js (round 61): dietary needs on a catering event (JSON, null when none).
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "dietary" TEXT;
-- catexpiry.js (round 61): the one "your quote ends soon" email: when, the local day, and the end day it was for.
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "quote_expiry_reminded_at" TEXT COLLATE "C";
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "quote_expiry_reminded_on" TEXT COLLATE "C";
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "quote_expiry_reminded_for" TEXT COLLATE "C";
