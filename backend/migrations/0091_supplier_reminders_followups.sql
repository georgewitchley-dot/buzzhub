-- pofollow.js (round 63): the one reminder to confirm an emailed supplier order, and follow-ups on open credit requests.
ALTER TABLE "po_supplier_links" ADD COLUMN IF NOT EXISTS "reminded_on" TEXT COLLATE "C";
ALTER TABLE "po_supplier_links" ADD COLUMN IF NOT EXISTS "reminded_at" TEXT COLLATE "C";
ALTER TABLE "po_credit_requests" ADD COLUMN IF NOT EXISTS "followups" BIGINT NOT NULL DEFAULT 0;
ALTER TABLE "po_credit_requests" ADD COLUMN IF NOT EXISTS "last_followup_on" TEXT COLLATE "C";
