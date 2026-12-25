-- caterhold.js / catfollow.js (round 57): the day the quote was first sent (its quote page link was made), the manager's own
-- valid-until date (or a renewal), and the one follow-up email for a quote nobody accepted (when, and whether it was emailed).
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "quote_sent_on" TEXT COLLATE "C";
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "quote_valid_until" TEXT COLLATE "C";
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "quote_followup_at" TEXT COLLATE "C";
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "quote_followup_emailed" BIGINT NOT NULL DEFAULT 0;
-- quotes sent before this count from the day the event was made
UPDATE "catering_holds" SET "quote_sent_on" = substr("created_at", 1, 10) WHERE "quote_token" IS NOT NULL AND "quote_sent_on" IS NULL;
