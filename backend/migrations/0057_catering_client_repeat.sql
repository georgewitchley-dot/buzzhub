-- caterhold.js: the client for a catering event (all optional), whether sales tax is added on top of the price, and
-- when owners and managers were reminded that the event is coming up on a year (book again, once per event).
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "client_name" TEXT NOT NULL DEFAULT '';
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "client_email" TEXT NOT NULL DEFAULT '';
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "client_phone" TEXT NOT NULL DEFAULT '';
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "client_note" TEXT NOT NULL DEFAULT '';
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "add_tax" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "repeat_warned_at" TEXT COLLATE "C";
