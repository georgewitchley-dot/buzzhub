-- caterhold.js: "Prep the day before" on a catering hold. Its ingredients show on the prep list the day before the event
-- instead of on the event day.
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "prep_day_before" BIGINT NOT NULL DEFAULT 0;
