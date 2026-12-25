-- caterrate.js: asking clients who rated a catering event 4 or 5 for a review (once): when the ask was due (and, without
-- email, waiting) and when the email went out.
ALTER TABLE "catering_hold_feedback" ADD COLUMN IF NOT EXISTS "review_ask_at" TEXT COLLATE "C";
ALTER TABLE "catering_hold_feedback" ADD COLUMN IF NOT EXISTS "review_sent_at" TEXT COLLATE "C";
