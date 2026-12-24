-- Round 48 (command.js): a sales goal for one date (a holiday, a game day) wins over the weekday's goal.
CREATE TABLE IF NOT EXISTS "command_goal_days" ("day" TEXT PRIMARY KEY, "cents" BIGINT NOT NULL, "note" TEXT NOT NULL DEFAULT '');
