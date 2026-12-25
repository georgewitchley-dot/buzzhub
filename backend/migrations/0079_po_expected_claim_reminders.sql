-- back.js / poexpect.js (round 60): the day a supplier order is expected, and when managers were told it is late.
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "expected_on" TEXT COLLATE "C";
ALTER TABLE "purchase_orders" ADD COLUMN IF NOT EXISTS "late_warned_at" TEXT COLLATE "C";
-- equipcare.js (round 60): the vendor's email on a warranty claim and the reminders emailed to them.
ALTER TABLE "equipment_claims" ADD COLUMN IF NOT EXISTS "vendor_email" TEXT;
ALTER TABLE "equipment_claims" ADD COLUMN IF NOT EXISTS "remind" BIGINT NOT NULL DEFAULT 1;
ALTER TABLE "equipment_claims" ADD COLUMN IF NOT EXISTS "reminders_sent" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "equipment_claims" ADD COLUMN IF NOT EXISTS "last_reminder_on" TEXT COLLATE "C";
