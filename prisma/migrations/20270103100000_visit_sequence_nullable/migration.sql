-- 2026-12-17 Phase 7 follow-up: a visit created without a route position (unplanned visit) has no stop number.
-- visits.sequence becomes nullable without a default; existing rows keep their value.
ALTER TABLE "visits" ALTER COLUMN "sequence" DROP NOT NULL;
ALTER TABLE "visits" ALTER COLUMN "sequence" DROP DEFAULT;
