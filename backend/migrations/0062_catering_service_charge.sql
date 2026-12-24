-- caterhold.js: the service charge on a catering event (service_pct, percent of the price, part of the total owed) and
-- the suggested gratuity shown on the quote and invoice (tip_pct, not owed). 0 = none, so events made before keep their totals.
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "service_pct" DOUBLE PRECISION NOT NULL DEFAULT 0;
ALTER TABLE "catering_holds" ADD COLUMN IF NOT EXISTS "tip_pct" DOUBLE PRECISION NOT NULL DEFAULT 0;
