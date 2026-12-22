-- Phase 9 module 7 (PHASE9_CONTRACT §7): tasks (one row per assignee, batch), append-only task_history, workflow
-- `task` v2 (accept → start → submit → close / return, cancel), gates mobile.tasks / mobile.task.execute, plan items
-- of source TASK / INSTRUCTION.

CREATE TABLE "tasks" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "batch_id" UUID NOT NULL,
  "title" TEXT NOT NULL,
  "description" TEXT,
  "category_code" TEXT NOT NULL,
  "priority_code" TEXT,
  "due_at" TIMESTAMPTZ(3) NOT NULL,
  "assignee_user_id" UUID NOT NULL,
  "assigned_by_user_id" UUID,
  "team_id" UUID,
  "customer_id" UUID,
  "visit_id" UUID,
  "plan_item_id" UUID,
  "territory_node_id" UUID,
  "status" TEXT NOT NULL,
  "workflow_version" INTEGER NOT NULL DEFAULT 1,
  "custom_data" JSONB NOT NULL DEFAULT '{}',
  "progress_note" TEXT,
  "approval_request_id" UUID,
  "overdue_at" TIMESTAMPTZ(3),
  "overdue_notified_at" TIMESTAMPTZ(3),
  "closed_at" TIMESTAMPTZ(3),
  "version" INTEGER NOT NULL DEFAULT 1,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deleted_at" TIMESTAMPTZ(3),
  "sync_xid" BIGINT NOT NULL DEFAULT 0,
  CONSTRAINT "tasks_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "tasks_tenant_id_id_key" ON "tasks"("tenant_id", "id");
CREATE INDEX "tasks_tenant_id_assignee_user_id_status_idx" ON "tasks"("tenant_id", "assignee_user_id", "status");
CREATE INDEX "tasks_tenant_id_assigned_by_user_id_created_at_idx" ON "tasks"("tenant_id", "assigned_by_user_id", "created_at");
CREATE INDEX "tasks_tenant_id_batch_id_idx" ON "tasks"("tenant_id", "batch_id");
CREATE INDEX "tasks_tenant_id_customer_id_idx" ON "tasks"("tenant_id", "customer_id");
CREATE INDEX "tasks_tenant_id_due_at_idx" ON "tasks"("tenant_id", "due_at") WHERE "closed_at" IS NULL AND "deleted_at" IS NULL;
CREATE INDEX "tasks_tenant_id_assignee_user_id_sync_xid_id_idx" ON "tasks"("tenant_id", "assignee_user_id", "sync_xid", "id");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assignee_fk" FOREIGN KEY ("tenant_id", "assignee_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_assigned_by_fk" FOREIGN KEY ("tenant_id", "assigned_by_user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_visit_fk" FOREIGN KEY ("tenant_id", "visit_id") REFERENCES "visits"("tenant_id", "id");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_plan_item_fk" FOREIGN KEY ("tenant_id", "plan_item_id") REFERENCES "plan_items"("tenant_id", "id");
CREATE TRIGGER "tasks_sync_xid" BEFORE INSERT OR UPDATE ON "tasks" FOR EACH ROW EXECUTE FUNCTION set_sync_xid();

CREATE TABLE "task_history" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "task_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "action" TEXT,
  "from_state" TEXT,
  "to_state" TEXT,
  "comment" TEXT,
  "evidence" JSONB NOT NULL DEFAULT '{}',
  "data" JSONB NOT NULL DEFAULT '{}',
  "actor_user_id" UUID,
  "source" TEXT NOT NULL DEFAULT 'WEB',
  "operation_id" UUID,
  "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "task_history_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "task_history_kind_check" CHECK ("kind" IN ('CREATED', 'TRANSITION', 'COMMENT', 'REASSIGNED', 'UPDATED', 'PROGRESS', 'OVERDUE')),
  CONSTRAINT "task_history_source_check" CHECK ("source" IN ('WEB', 'SYNC', 'JOB', 'SYSTEM'))
);
CREATE INDEX "task_history_tenant_id_task_id_at_idx" ON "task_history"("tenant_id", "task_id", "at");
ALTER TABLE "task_history" ADD CONSTRAINT "task_history_task_fk" FOREIGN KEY ("tenant_id", "task_id") REFERENCES "tasks"("tenant_id", "id");

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['tasks', 'task_history'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation_policy ON %I
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
REVOKE DELETE ON "tasks" FROM beatplan_app;
REVOKE UPDATE, DELETE ON "task_history" FROM beatplan_app;

-- ───────────────────────────── workflow task v2 (§7) ─────────────────────────────
-- generated rows: npx tsx scripts/gen-phase9-sql.ts --part workflows --keys task
CREATE TEMP TABLE "_p9_workflows" ("key" TEXT PRIMARY KEY, "labels" JSONB, "definition" JSONB);
INSERT INTO "_p9_workflows" VALUES
  ('task', '{"en":"Task","hi":"कार्य","mr":"कार्य"}'::jsonb, '{"states":[{"code":"OPEN","category":"OPEN","labels":{"en":"Open","hi":"खुला","mr":"उघडे"},"color":"#64748B","initial":true},{"code":"ACCEPTED","category":"OPEN","labels":{"en":"Accepted","hi":"स्वीकार किया","mr":"स्वीकारले"},"color":"#64748B"},{"code":"IN_PROGRESS","category":"IN_PROGRESS","labels":{"en":"In progress","hi":"जारी","mr":"सुरू आहे"},"color":"#2563EB"},{"code":"SUBMITTED","category":"IN_PROGRESS","labels":{"en":"Submitted","hi":"जमा किया","mr":"सादर केले"},"color":"#2563EB"},{"code":"CLOSED","category":"DONE","labels":{"en":"Closed","hi":"बंद","mr":"बंद"},"color":"#16A34A","terminal":true},{"code":"CANCELLED","category":"CANCELLED","labels":{"en":"Cancelled","hi":"रद्द","mr":"रद्द"},"color":"#DC2626","terminal":true}],"transitions":[{"from":"OPEN","to":"ACCEPTED","action":"accept","labels":{"en":"Accept","hi":"स्वीकार करें","mr":"स्वीकारा"},"permissions":["task.record.execute"]},{"from":"ACCEPTED","to":"IN_PROGRESS","action":"start","labels":{"en":"Start","hi":"शुरू करें","mr":"सुरू करा"},"permissions":["task.record.execute"]},{"from":"IN_PROGRESS","to":"SUBMITTED","action":"submit","labels":{"en":"Submit","hi":"जमा करें","mr":"सादर करा"},"permissions":["task.record.execute"],"evidence":{}},{"from":"SUBMITTED","to":"CLOSED","action":"close","labels":{"en":"Close","hi":"बंद करें","mr":"बंद करा"},"permissions":["task.record.close"]},{"from":"SUBMITTED","to":"IN_PROGRESS","action":"return","labels":{"en":"Return","hi":"लौटाएँ","mr":"परत करा"},"permissions":["task.record.close"],"reasonRequired":true},{"from":"OPEN","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"permissions":["task.record.create"],"reasonRequired":true},{"from":"ACCEPTED","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"permissions":["task.record.create"],"reasonRequired":true},{"from":"IN_PROGRESS","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"permissions":["task.record.create"],"reasonRequired":true}]}'::jsonb);
ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
-- organizations without a task workflow get v1; those that never published their own version (published_by NULL on
-- every version = the Sumago default) get the v2 default as their next published version. Customized ones keep theirs.
-- an organization that already runs the Sumago default (no version published by a person) gets the new default as its
-- next version: the current default version is unpublished first (one published version per organization + key);
-- customized workflows are untouched
UPDATE "workflow_definitions" d
   SET "is_published" = false
 WHERE d."is_published"
   AND d."key" IN (SELECT w."key" FROM "_p9_workflows" w)
   AND NOT EXISTS (SELECT 1 FROM "workflow_definitions" o
                    WHERE o."tenant_id" = d."tenant_id" AND o."key" = d."key" AND o."published_by" IS NOT NULL);
INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
SELECT gen_random_uuid(), t."id", w."key",
       COALESCE((SELECT max(d."version") FROM "workflow_definitions" d WHERE d."tenant_id" = t."id" AND d."key" = w."key"), 0) + 1,
       true, w."definition", w."labels", 'Phase 9 task workflow (accept / start / submit / close / return / cancel)'
  FROM "tenants" t CROSS JOIN "_p9_workflows" w
 WHERE NOT EXISTS (SELECT 1 FROM "workflow_definitions" d
                    WHERE d."tenant_id" = t."id" AND d."key" = w."key" AND d."published_by" IS NOT NULL);
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{workflows}',
         COALESCE((SELECT jsonb_agg(e ORDER BY e->>'key') FROM jsonb_array_elements(COALESCE(tt."bundle"->'workflows', '[]'::jsonb)) e
                    WHERE e->>'key' <> 'task'), '[]'::jsonb)
         || (SELECT jsonb_build_array(jsonb_build_object('key', w."key", 'labels', w."labels", 'definition', w."definition"))
               FROM "_p9_workflows" w))
 WHERE tt."key" = 'STANDARD';
DROP TABLE "_p9_workflows";

-- ───────────────────────────── gates (generated: --part authz … --gates mobile.tasks,mobile.task.execute) ─────────────────────────────
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.tasks', ARRAY['task.record.view', 'task.record.execute']::TEXT[], 'Tasks assigned to me (pull dataset tasks)'),
  ('mobile.task.execute', ARRAY['task.record.execute']::TEXT[], 'Accept / start / submit my tasks, progress notes (sync entity task)')
ON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
