-- caterhold.js: when owners and managers were told a catering event coming up has a price but no deposit yet (once per event).
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "deposit_warned_at" TEXT COLLATE "C";
