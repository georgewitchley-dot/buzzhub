-- Round 45 (binder.js, pricedesk.js): when an inspector link was first opened (the maker and owners get one push then),
-- and when a new 1 or 2 star Google review was pushed to managers and owners right away (once per review).
ALTER TABLE "binder_links" ADD COLUMN IF NOT EXISTS "first_viewed_at" TEXT COLLATE "C";
ALTER TABLE "google_reviews_seen" ADD COLUMN IF NOT EXISTS "alerted_at" TEXT COLLATE "C";
