-- Required service visits (hood cleaning, grease trap pumping, fire suppression inspection, other) are equipment rows
-- with a required_kind; a service visit can carry the vendor's certificate or report number and a photo of it
-- (stored in assets as eqcert:<event id>). Keys, fobs and alarm codes use the existing gear table (kind only).
ALTER TABLE "equipment" ADD COLUMN IF NOT EXISTS "required_kind" TEXT;
ALTER TABLE "equipment_events" ADD COLUMN IF NOT EXISTS "cert_number" TEXT;
ALTER TABLE "equipment_events" ADD COLUMN IF NOT EXISTS "has_photo" BIGINT NOT NULL DEFAULT 0;
