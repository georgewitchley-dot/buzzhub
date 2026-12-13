-- Round 41 (command.js): the Watchkeel link. A read-only key that lets the owner's Watchkeel Command Center show this
-- BuzzHub's numbers. Only the main location's row is used; only the key's sha256 is kept, with its last 4 characters.
CREATE TABLE IF NOT EXISTS "command_links" ("id" BIGINT PRIMARY KEY CHECK ("id" = 1), "key_hash" TEXT NOT NULL, "hint" TEXT NOT NULL, "created_by" BIGINT,
  "created_at" TEXT COLLATE "C" NOT NULL, "last_used_at" TEXT COLLATE "C");
