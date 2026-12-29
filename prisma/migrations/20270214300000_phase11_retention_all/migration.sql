-- Phase 11 (P11-K57): what expired without being deleted. Additive and safe to run twice.

-- Stored answers of an organization's idempotency keys: valid for 24 hours, deleted every night from now on.
CREATE INDEX IF NOT EXISTS "idempotency_records_tenant_id_expires_at_idx" ON "idempotency_records"("tenant_id", "expires_at");

-- The last position of a person goes with their raw positions, or when the person has left. Whatever the code asks for,
-- the one of somebody who works here cannot be deleted before 7 days (the smallest gps.rawRetentionDays).
GRANT DELETE ON "location_latest" TO beatplan_app;
DROP POLICY IF EXISTS location_latest_keep_policy ON "location_latest";
CREATE POLICY location_latest_keep_policy ON "location_latest" AS RESTRICTIVE FOR DELETE
  USING ("recorded_at" < CURRENT_TIMESTAMP - INTERVAL '7 days'
      OR EXISTS (SELECT 1 FROM "users" u WHERE u.id = "location_latest"."user_id" AND u.status = 'EXITED'));
