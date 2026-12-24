-- wastewatch.js: the payroll weeks owners and managers were told that waste ran over Settings' waste_alert_pct
-- (one phone alert per week), with the percentage, the total and the alert text.
CREATE TABLE IF NOT EXISTS "waste_alerts" ("week" TEXT COLLATE "C" PRIMARY KEY, "pct" DOUBLE PRECISION NOT NULL, "total_cents" BIGINT NOT NULL, "text" TEXT NOT NULL, "at" TEXT COLLATE "C" NOT NULL);
