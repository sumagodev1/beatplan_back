-- Phase 11, P11-C49: a conflict record names what was sent and could not be stored (names, no values), and knows
-- whether an operation id comes back with the same content. Additive; rows of before: nothing named, no hash.
ALTER TABLE "visit_handover_conflicts" ADD COLUMN "not_stored" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "visit_handover_conflicts" ADD COLUMN "content_hash" TEXT;
