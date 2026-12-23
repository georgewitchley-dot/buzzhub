-- Owner nudges (nudges.js): one "send someone home" push a day at most, and the price changes whose result was pushed.
CREATE TABLE IF NOT EXISTS "sendhome_nudges" ("day" TEXT COLLATE "C" PRIMARY KEY, "per_person_cents" BIGINT NOT NULL DEFAULT 0, "staff" BIGINT NOT NULL DEFAULT 0,
  "text" TEXT NOT NULL DEFAULT '', "at" TEXT COLLATE "C" NOT NULL);
CREATE TABLE IF NOT EXISTS "price_result_pushes" ("change_id" BIGINT PRIMARY KEY, "name" TEXT NOT NULL DEFAULT '', "text" TEXT NOT NULL DEFAULT '', "at" TEXT COLLATE "C" NOT NULL);
