-- Round 45 (command.js): the owner's sales goal for each weekday (0 = Sunday), for the goal line on Sales by the hour.
CREATE TABLE IF NOT EXISTS "command_goals" ("wd" BIGINT PRIMARY KEY, "cents" BIGINT NOT NULL);
