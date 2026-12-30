-- Phase 11 hand-over (P11-C65).
-- 1. The records of a visit: read twice whenever a visit ends.
CREATE INDEX IF NOT EXISTS "carry_forward_records_from_visit_idx" ON "carry_forward_records"("tenant_id", "from_visit_id")
  WHERE "from_visit_id" IS NOT NULL;

-- 2. The reason typed for an exit or transfer is a personnel matter. It was copied to the history of the customers and
--    beats and to the planned work that went to a colleague, where others can read it. It stays in
--    employee_transfer_history, employee_status_history and the audit; the copies get a neutral code. Only rows an exit
--    or transfer wrote: a copy has the same transaction time as its history row, or the same text, actor and time as
--    the move. The remark of an ordinary move stays. Running it twice changes nothing.
--    One transaction: the window without FORCE is never committed on its own.
BEGIN;
-- the locks below stop all other work on these tables: rather fail and run again than wait behind a long query
SET LOCAL lock_timeout = '10s';
ALTER TABLE "employee_transfer_history" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "customer_history" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "customer_assignments" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "beat_history" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "beat_assignments" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "carry_forward_records" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "visit_events" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "exception_actions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_actions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_requests" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "devices" NO FORCE ROW LEVEL SECURITY;
-- a text changes no figure: no day is marked for the KPIs (the marks have forced RLS too, an owner without superuser
-- rights could not write them here)
ALTER TABLE "customer_history" DISABLE TRIGGER "kpi_mark_customer_history_upd";
ALTER TABLE "carry_forward_records" DISABLE TRIGGER "kpi_mark_carry_forward_records_upd";

-- a move is one transaction of at most two minutes; its history row is written near the end
CREATE TEMPORARY TABLE "moves_done" ON COMMIT DROP AS
  SELECT tenant_id, user_id, actor_user_id, reason, created_at - interval '3 minutes' AS since,
         created_at + interval '1 minute' AS until
    FROM "employee_transfer_history";
CREATE INDEX ON "moves_done" (tenant_id, user_id);
ANALYZE "moves_done";

UPDATE "beat_assignments" a SET reason = 'HANDED_OVER'
  FROM "beat_history" h
 WHERE h.tenant_id = a.tenant_id AND h.beat_id = a.beat_id AND h.created_at = a.created_at
   AND h.changes ->> 'transfer' = 'true' AND a.reason IS DISTINCT FROM 'HANDED_OVER';
UPDATE "beat_history" SET reason = 'HANDED_OVER'
 WHERE changes ->> 'transfer' = 'true' AND reason IS DISTINCT FROM 'HANDED_OVER';

WITH moved AS (
  UPDATE "customer_history" h SET reason = 'HANDED_OVER'
    FROM "moves_done" m
   WHERE h.tenant_id = m.tenant_id AND h.action = 'REASSIGNED' AND h.source = 'SYSTEM' AND h.reason = m.reason
     AND h.actor_user_id IS NOT DISTINCT FROM m.actor_user_id AND h.created_at BETWEEN m.since AND m.until
     AND h.changes @> jsonb_build_array(jsonb_build_object('field', 'assignedUserId', 'from', m.user_id))
  RETURNING h.tenant_id, h.customer_id, h.created_at)
UPDATE "customer_assignments" a SET reason = 'HANDED_OVER'
  FROM moved h WHERE a.tenant_id = h.tenant_id AND a.customer_id = h.customer_id AND a.created_at = h.created_at;

UPDATE "carry_forward_records" r SET remark = 'HANDED_OVER'
  FROM "moves_done" m
 WHERE r.tenant_id = m.tenant_id AND r.decision = 'REASSIGN' AND r.remark = m.reason
   AND r.actor_user_id IS NOT DISTINCT FROM m.actor_user_id AND r.created_at BETWEEN m.since AND m.until
   AND EXISTS (SELECT 1 FROM "visit_events" e
                WHERE e.tenant_id = r.tenant_id AND e.visit_id = r.from_visit_id AND e.kind = 'HANDED_OVER'
                  AND e.data ->> 'fromUserId' = m.user_id::text AND e.at BETWEEN m.since AND m.until);
UPDATE "exception_actions" a SET remark = NULL
  FROM "moves_done" m
 WHERE a.tenant_id = m.tenant_id AND a.reason = 'HANDED_OVER' AND a.remark = m.reason
   AND a.actor_user_id IS NOT DISTINCT FROM m.actor_user_id AND a.created_at BETWEEN m.since AND m.until;
UPDATE "approval_actions" a SET comment = NULL
  FROM "approval_requests" q, "moves_done" m
 WHERE q.id = a.request_id AND q.entity_key = 'carry_forward' AND a.action = 'CANCEL'
   AND m.tenant_id = a.tenant_id AND a.comment = m.reason
   AND a.actor_user_id IS NOT DISTINCT FROM m.actor_user_id AND a.created_at BETWEEN m.since AND m.until;
UPDATE "devices" d SET revoke_reason = 'USER_DEACTIVATED'
  FROM "moves_done" m
 WHERE d.tenant_id = m.tenant_id AND d.user_id = m.user_id AND d.status = 'REVOKED' AND d.revoke_reason = m.reason
   AND d.revoked_at BETWEEN m.since AND m.until;

DROP TABLE "moves_done";
ALTER TABLE "customer_history" ENABLE TRIGGER "kpi_mark_customer_history_upd";
ALTER TABLE "carry_forward_records" ENABLE TRIGGER "kpi_mark_carry_forward_records_upd";
ALTER TABLE "employee_transfer_history" FORCE ROW LEVEL SECURITY;
ALTER TABLE "customer_history" FORCE ROW LEVEL SECURITY;
ALTER TABLE "customer_assignments" FORCE ROW LEVEL SECURITY;
ALTER TABLE "beat_history" FORCE ROW LEVEL SECURITY;
ALTER TABLE "beat_assignments" FORCE ROW LEVEL SECURITY;
ALTER TABLE "carry_forward_records" FORCE ROW LEVEL SECURITY;
ALTER TABLE "visit_events" FORCE ROW LEVEL SECURITY;
ALTER TABLE "exception_actions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_actions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_requests" FORCE ROW LEVEL SECURITY;
ALTER TABLE "devices" FORCE ROW LEVEL SECURITY;
COMMIT;
