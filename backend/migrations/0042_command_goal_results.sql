-- Round 46 (command.js): one push a day about yesterday against its sales goal; the goal is kept as it was that day.
CREATE TABLE IF NOT EXISTS "command_goal_results" ("day" TEXT PRIMARY KEY, "goal_cents" BIGINT NOT NULL, "sales_cents" BIGINT NOT NULL, "text" TEXT NOT NULL, "at" TEXT NOT NULL);
