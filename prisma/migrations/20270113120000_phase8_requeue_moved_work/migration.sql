-- Phase 8 live-test repair: moved work must never disappear (PHASE8_CONTRACT §11.10).
-- Runs once per database; idempotent (each statement only touches rows that are still lost).

-- (1) follow-ups placed in a plan that was later cancelled (the plan, not the work: no exception decided them):
-- the work waits again for the receiver's week
UPDATE "carry_forward_records" r SET "to_item_id" = NULL
  FROM "plan_items" f JOIN "plans" fp ON fp."id" = f."plan_id"
 WHERE f."id" = r."to_item_id" AND f."deleted_at" IS NULL AND f."state" = 'CANCELLED'
   AND EXISTS (SELECT 1 FROM "workflow_definitions" wd, jsonb_array_elements(wd."definition" -> 'states') s
                WHERE wd."key" = 'plan' AND wd."tenant_id" = fp."tenant_id" AND wd."version" = fp."workflow_version"
                  AND s ->> 'code' = fp."status" AND s ->> 'category' = 'CANCELLED')
   AND NOT EXISTS (SELECT 1 FROM "exception_events" e WHERE e."plan_item_id" = f."id")
   AND EXISTS (SELECT 1 FROM "plan_items" x
                WHERE x."id" = r."from_item_id" AND x."deleted_at" IS NULL
                  AND x."state" IN ('REASSIGNED', 'RESCHEDULED', 'CARRIED_FORWARD'));

-- (2) weekly items marked moved with no carry-forward record and no later follow-up of their chain: re-queued as
-- waiting work of the item's own employee and day (reason REQUEUED; the receiver of a lost reassignment is unknown)
INSERT INTO "carry_forward_records" ("id", "tenant_id", "origin_item_id", "from_item_id", "to_item_id", "exception_id",
  "decision", "customer_id", "original_user_id", "original_date", "original_period_id", "new_user_id", "new_date",
  "new_period_id", "reason_code", "remark", "chain_count", "actor_user_id", "created_at")
SELECT gen_random_uuid(), x."tenant_id", COALESCE(x."origin_item_id", x."id"), x."id", NULL, NULL,
       CASE x."state" WHEN 'REASSIGNED' THEN 'REASSIGN' WHEN 'RESCHEDULED' THEN 'RESCHEDULE' ELSE 'CARRY_FORWARD' END,
       x."customer_id", COALESCE(x."user_id", p."owner_user_id"), x."date", p."period_id",
       COALESCE(x."user_id", p."owner_user_id"), x."date", p."period_id", 'REQUEUED',
       'Re-queued: moved work had no follow-up', 1 + (SELECT count(*) FROM "carry_forward_records" r2
                                                      WHERE r2."origin_item_id" = COALESCE(x."origin_item_id", x."id")),
       NULL, CURRENT_TIMESTAMP
  FROM "plan_items" x JOIN "plans" p ON p."id" = x."plan_id"
 WHERE p."kind" = 'WEEK' AND x."deleted_at" IS NULL AND x."source_item_id" IS NULL AND x."item_type" = 'VISIT'
   AND x."state" IN ('REASSIGNED', 'RESCHEDULED', 'CARRIED_FORWARD')
   AND x."customer_id" IS NOT NULL AND x."date" IS NOT NULL AND COALESCE(x."user_id", p."owner_user_id") IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM "carry_forward_records" r WHERE r."from_item_id" = x."id")
   AND NOT EXISTS (SELECT 1 FROM "plan_items" g
                    WHERE g."origin_item_id" = COALESCE(x."origin_item_id", x."id") AND g."id" <> x."id"
                      AND g."deleted_at" IS NULL AND g."source_item_id" IS NULL AND g."created_at" > x."created_at"
                      AND g."state" <> 'CANCELLED');
