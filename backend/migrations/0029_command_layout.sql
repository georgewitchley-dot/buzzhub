-- Round 42 (command.js): each person's own Command Center layout (which sections show, in what order).
-- The Watchkeel link key (0025) is no longer used; its table is left in place.
CREATE TABLE IF NOT EXISTS "command_layouts" ("user_id" BIGINT PRIMARY KEY, "sections" TEXT NOT NULL, "updated_at" TEXT COLLATE "C" NOT NULL);
