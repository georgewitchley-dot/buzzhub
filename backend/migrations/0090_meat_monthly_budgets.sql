-- Round 63 (lane B): the "Contains meat" marker on menu items (reach.js / caterallergy.js) and the monthly spending
-- budgets per spending type (monthbudget.js; the alerts use budget_alerts from 0015).
ALTER TABLE "menu_items" ADD COLUMN IF NOT EXISTS "contains_meat" BIGINT NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS "monthly_budgets" ("category" TEXT COLLATE "C" PRIMARY KEY, "amount_cents" BIGINT NOT NULL, "updated_by" BIGINT,
  "updated_at" TEXT COLLATE "C" NOT NULL);
