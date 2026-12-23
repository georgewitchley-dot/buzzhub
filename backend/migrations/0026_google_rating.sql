-- Google rating trend (pricedesk.js): one snapshot of the Google rating and review count a day, saved whenever the
-- reviews desk fetches from Google.
CREATE TABLE IF NOT EXISTS "google_rating_days" ("day" TEXT COLLATE "C" PRIMARY KEY, "rating" DOUBLE PRECISION NOT NULL, "count" BIGINT NOT NULL DEFAULT 0);
