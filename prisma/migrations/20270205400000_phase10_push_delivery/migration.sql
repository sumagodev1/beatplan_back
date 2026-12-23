-- Phase 10 review H2 / M4 / M8, security audit L2.

-- Hint windows (review M4 / H2): one row per (organization, person, hint); user_id 00000000-… = every person of the
-- organization (config.changed). An event sets due_at (now, or the end of the 30 s window after the last send: the
-- trailing hint); the hint worker claims due rows across API instances (UPDATE … SKIP LOCKED) and sends them outside
-- the notification worker. cursor_token_id resumes a broadcast cut by its time budget.
CREATE TABLE IF NOT EXISTS "push_hint_marks" (
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "hint" TEXT NOT NULL,
  "last_sent_at" TIMESTAMPTZ(3),
  "due_at" TIMESTAMPTZ(3),
  "cursor_token_id" UUID,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "push_hint_marks_pkey" PRIMARY KEY ("tenant_id", "user_id", "hint")
);
CREATE INDEX IF NOT EXISTS "push_hint_marks_due_idx" ON "push_hint_marks"("due_at") WHERE "due_at" IS NOT NULL;
ALTER TABLE "push_hint_marks" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "push_hint_marks" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "push_hint_marks";
CREATE POLICY tenant_isolation_policy ON "push_hint_marks"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON "push_hint_marks" TO beatplan_app;

-- organizations with a due hint (ids only, like notification_work_tenants)
CREATE OR REPLACE FUNCTION push_hint_due_tenants(p_now TIMESTAMPTZ, p_limit INTEGER)
  RETURNS TABLE (tenant_id UUID) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT m."tenant_id" FROM "push_hint_marks" m WHERE m."due_at" <= p_now LIMIT p_limit
$$;
REVOKE ALL ON FUNCTION push_hint_due_tenants(TIMESTAMPTZ, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION push_hint_due_tenants(TIMESTAMPTZ, INTEGER) TO beatplan_app;

-- Expo receipts (review M8): last read attempt, so receipts that never arrive rotate to the back of the queue.
-- Nullable, no default: a catalogue-only change on a large table.
ALTER TABLE "notification_deliveries" ADD COLUMN IF NOT EXISTS "receipt_attempt_at" TIMESTAMPTZ(3);

-- Security audit L2: errors stored before this release may quote an Expo push token; masked organization by
-- organization under the tenant policy (no table lock; only rows that quote a token are written).
DO $$
DECLARE t UUID;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    UPDATE notification_deliveries
       SET last_error = regexp_replace(last_error, 'Expo(nent)?PushToken\[[^]]*\]', 'ExponentPushToken[…]', 'g')
     WHERE last_error LIKE '%PushToken[%'
       AND regexp_replace(last_error, 'Expo(nent)?PushToken\[[^]]*\]', 'ExponentPushToken[…]', 'g') <> last_error;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END $$;
