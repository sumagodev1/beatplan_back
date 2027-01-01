-- Phase 11 (P11-C102): the events of an organization that wait to be sent, oldest first. Below row-level security no
-- index serves a condition on an enum, so the status is the condition of the index itself.
-- LOCKS: events are not written while the index is built; reading goes on.
SET lock_timeout = '10s';
CREATE INDEX IF NOT EXISTS "outbox_events_waiting_idx" ON "outbox_events"("tenant_id", "created_at")
  WHERE "status" IN ('PENDING', 'FAILED');
RESET lock_timeout;
