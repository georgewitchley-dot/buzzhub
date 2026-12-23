-- Price desk (pricedesk.js): putting one dish's old price back records a price change that points at the one it undoes.
ALTER TABLE "price_changes" ADD COLUMN IF NOT EXISTS "put_back_of" BIGINT;
-- Every Google review fetched, so low reviews with no reply can be counted and reminded about once.
CREATE TABLE IF NOT EXISTS "google_reviews_seen" ("review_key" TEXT COLLATE "C" PRIMARY KEY, "author" TEXT NOT NULL DEFAULT '', "rating" BIGINT NOT NULL DEFAULT 0,
  "text" TEXT NOT NULL DEFAULT '', "posted_at" TEXT COLLATE "C" NOT NULL, "first_seen" TEXT COLLATE "C" NOT NULL, "reminded_at" TEXT COLLATE "C");
-- Staff watch (watchreports.js): the months whose summary was sent to the owners.
CREATE TABLE IF NOT EXISTS "staff_watch_months" ("month" TEXT COLLATE "C" PRIMARY KEY, "text" TEXT NOT NULL DEFAULT '', "at" TEXT COLLATE "C" NOT NULL);
