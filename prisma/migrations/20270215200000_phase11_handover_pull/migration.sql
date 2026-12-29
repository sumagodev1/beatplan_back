-- Phase 11, P11-C49: an incremental pull asks which visits went away from a person. Only the hand-over events count, a
-- small part of all visit events. Row security keeps the person inside "data" out of the index condition, so the index
-- holds the visits only. Additive.
CREATE INDEX "visit_events_handover_idx" ON "visit_events"("tenant_id", "visit_id")
  WHERE "kind" IN ('HANDED_OVER', 'HANDED_BACK');
