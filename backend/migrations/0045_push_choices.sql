-- pushchoices.js: the kinds of phone alerts each manager or owner turned off for themselves.
CREATE TABLE IF NOT EXISTS "push_choices_off" ("user_id" BIGINT NOT NULL, "kind" TEXT NOT NULL, "at" TEXT NOT NULL, PRIMARY KEY ("user_id", "kind"));
