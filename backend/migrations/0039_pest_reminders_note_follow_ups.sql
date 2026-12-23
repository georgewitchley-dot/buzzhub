-- Round 47 (backroom.js): the pest control next-visit reminders already sent, once per due date and stage
-- ('soon' = 7 days before, 'overdue-1', 'overdue-2', ... = each week it stays overdue).
CREATE TABLE IF NOT EXISTS "pest_visit_reminders" ("due" TEXT COLLATE "C" NOT NULL, "stage" TEXT COLLATE "C" NOT NULL, "at" TEXT COLLATE "C" NOT NULL,
  PRIMARY KEY ("due", "stage"));
-- Round 47 (watchreports.js): an optional "check again on" date on a manager's staff note, whether the reminder went out,
-- and whether it was marked done or dismissed (when and by whom).
ALTER TABLE "staff_watch_notes" ADD COLUMN IF NOT EXISTS "follow_up_on" TEXT COLLATE "C";
ALTER TABLE "staff_watch_notes" ADD COLUMN IF NOT EXISTS "follow_up_sent_at" TEXT COLLATE "C";
ALTER TABLE "staff_watch_notes" ADD COLUMN IF NOT EXISTS "follow_up_closed" TEXT COLLATE "C";
ALTER TABLE "staff_watch_notes" ADD COLUMN IF NOT EXISTS "follow_up_closed_at" TEXT COLLATE "C";
ALTER TABLE "staff_watch_notes" ADD COLUMN IF NOT EXISTS "follow_up_closed_by" BIGINT;
