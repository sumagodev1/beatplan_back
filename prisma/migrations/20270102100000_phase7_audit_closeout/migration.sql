-- Phase 7 requirements-audit close-out (TRACEABILITY (j); PHASE7_CONTRACT §11.9):
--   P7-B1 role_assignment_history (dated role grants, trigger on user_roles, backfill)
--   P7-B2 tenant_module_settings + feature_catalogue.policy_sections + permission org.module.manage + menu item
--   P7-S1 customer_class metadata.visitFrequency (A weekly, B fortnightly, C monthly)
--   P7-S5 customer_notes + permission customer.note.create

-- ───────────────────────────── P7-B1 role_assignment_history ─────────────────────────────
CREATE TABLE "role_assignment_history" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "valid_from" TIMESTAMPTZ(3) NOT NULL,
    "valid_to" TIMESTAMPTZ(3),
    "source" TEXT NOT NULL,
    "reason" TEXT,
    "actor_user_id" UUID,
    "ended_source" TEXT,
    "ended_reason" TEXT,
    "ended_by_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "role_assignment_history_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "role_assignment_history_tenant_id_id_key" ON "role_assignment_history"("tenant_id", "id");
CREATE INDEX "role_assignment_history_tenant_id_user_id_valid_from_idx" ON "role_assignment_history"("tenant_id", "user_id", "valid_from");
-- One open period per person + role
CREATE UNIQUE INDEX "role_assignment_history_open_key" ON "role_assignment_history"("tenant_id", "user_id", "role_id")
  WHERE "valid_to" IS NULL;
ALTER TABLE "role_assignment_history"
  ADD CONSTRAINT "role_assignment_history_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "role_assignment_history_role_fk" FOREIGN KEY ("tenant_id", "role_id") REFERENCES "roles"("tenant_id", "id"),
  ADD CONSTRAINT "role_assignment_history_actor_fk" FOREIGN KEY ("tenant_id", "actor_user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "role_assignment_history_ended_by_fk" FOREIGN KEY ("tenant_id", "ended_by_user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "role_assignment_history_range_chk" CHECK ("valid_to" IS NULL OR "valid_to" >= "valid_from");

-- A period is closed once; closed periods never change (append-only for every role, owner included).
CREATE FUNCTION role_assignment_history_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."valid_to" IS NOT NULL THEN
    RAISE EXCEPTION 'role_assignment_history: closed periods are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."tenant_id" <> OLD."tenant_id" OR NEW."user_id" <> OLD."user_id"
     OR NEW."role_id" <> OLD."role_id" OR NEW."valid_from" <> OLD."valid_from" OR NEW."source" <> OLD."source"
     OR NEW."reason" IS DISTINCT FROM OLD."reason" OR NEW."actor_user_id" IS DISTINCT FROM OLD."actor_user_id"
     OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'role_assignment_history: only valid_to / ended_* may be set' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER "role_assignment_history_guard" BEFORE UPDATE ON "role_assignment_history"
  FOR EACH ROW EXECUTE FUNCTION role_assignment_history_guard();

-- Every path that changes user_roles (role edit on a user, create, import, onboarding, role deactivation with
-- reassignment, seeds) writes the history here. The API names actor / reason / source per transaction with
-- set_config('app.role_actor_id' | 'app.role_reason' | 'app.role_source', …, true); unset = SYSTEM.
CREATE FUNCTION role_assignment_history_track() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_actor UUID := NULLIF(current_setting('app.role_actor_id', true), '')::uuid;
  v_reason TEXT := NULLIF(current_setting('app.role_reason', true), '');
  v_source TEXT := COALESCE(NULLIF(current_setting('app.role_source', true), ''), 'SYSTEM');
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO "role_assignment_history" ("id", "tenant_id", "user_id", "role_id", "valid_from", "source", "reason", "actor_user_id")
    VALUES (gen_random_uuid(), NEW."tenant_id", NEW."user_id", NEW."role_id", now(), v_source, v_reason, v_actor)
    ON CONFLICT ("tenant_id", "user_id", "role_id") WHERE "valid_to" IS NULL DO NOTHING;
    RETURN NEW;
  END IF;
  UPDATE "role_assignment_history"
     SET "valid_to" = greatest("valid_from", now()), "ended_source" = v_source, "ended_reason" = v_reason,
         "ended_by_user_id" = v_actor
   WHERE "tenant_id" = OLD."tenant_id" AND "user_id" = OLD."user_id" AND "role_id" = OLD."role_id" AND "valid_to" IS NULL;
  RETURN OLD;
END
$$;
CREATE TRIGGER "user_roles_history" AFTER INSERT OR DELETE ON "user_roles"
  FOR EACH ROW EXECUTE FUNCTION role_assignment_history_track();

ALTER TABLE "role_assignment_history" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "role_assignment_history" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "role_assignment_history"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON "role_assignment_history" TO beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "role_assignment_history" FROM beatplan_app;
GRANT UPDATE ("valid_to", "ended_source", "ended_reason", "ended_by_user_id") ON "role_assignment_history" TO beatplan_app;

-- Backfill: every current grant is an open period from the day it was given (user_roles.created_at).
ALTER TABLE "role_assignment_history" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "user_roles" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "role_assignment_history" ("id", "tenant_id", "user_id", "role_id", "valid_from", "source", "reason")
SELECT gen_random_uuid(), ur."tenant_id", ur."user_id", ur."role_id", ur."created_at", 'BACKFILL',
       'Grant held when dated role history started'
  FROM "user_roles" ur
 WHERE NOT EXISTS (SELECT 1 FROM "role_assignment_history" h
                    WHERE h."tenant_id" = ur."tenant_id" AND h."user_id" = ur."user_id" AND h."role_id" = ur."role_id"
                      AND h."valid_to" IS NULL);
ALTER TABLE "user_roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_assignment_history" FORCE ROW LEVEL SECURITY;

-- ───────────────────────────── P7-B2 organization module settings ─────────────────────────────
CREATE TABLE "tenant_module_settings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "module_key" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "reason" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tenant_module_settings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "tenant_module_settings_tenant_id_module_key_key" ON "tenant_module_settings"("tenant_id", "module_key");
CREATE UNIQUE INDEX "tenant_module_settings_tenant_id_id_key" ON "tenant_module_settings"("tenant_id", "id");
ALTER TABLE "tenant_module_settings"
  ADD CONSTRAINT "tenant_module_settings_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "tenant_module_settings_module_fk" FOREIGN KEY ("module_key") REFERENCES "feature_catalogue"("key"),
  ADD CONSTRAINT "tenant_module_settings_updated_by_fk" FOREIGN KEY ("tenant_id", "updated_by") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "tenant_module_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenant_module_settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "tenant_module_settings"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE ON "tenant_module_settings" TO beatplan_app;
REVOKE DELETE ON TABLE "tenant_module_settings" FROM beatplan_app;

-- Module → policy sections shown as that module's settings (data; the seed is the source).
ALTER TABLE "feature_catalogue" ADD COLUMN "policy_sections" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
UPDATE "feature_catalogue" f SET "policy_sections" = s."sections"
  FROM (VALUES ('visits', ARRAY['visit']), ('attendance', ARRAY['attendance']), ('gps_tracking', ARRAY['gps']),
               ('beat_planning', ARRAY['beat']), ('customers', ARRAY['customer']),
               ('notifications', ARRAY['notification'])) AS s("key", "sections")
 WHERE f."key" = s."key" AND cardinality(f."policy_sections") = 0;

-- ───────────────────────────── P7-S5 customer_notes ─────────────────────────────
CREATE TABLE "customer_notes" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "tenant_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "author_user_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "customer_notes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "customer_notes_tenant_id_id_key" ON "customer_notes"("tenant_id", "id");
CREATE INDEX "customer_notes_tenant_id_customer_id_created_at_idx" ON "customer_notes"("tenant_id", "customer_id", "created_at");
ALTER TABLE "customer_notes"
  ADD CONSTRAINT "customer_notes_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id"),
  ADD CONSTRAINT "customer_notes_author_fk" FOREIGN KEY ("tenant_id", "author_user_id") REFERENCES "users"("tenant_id", "id"),
  ADD CONSTRAINT "customer_notes_text_chk" CHECK (char_length("text") BETWEEN 1 AND 2000);
ALTER TABLE "customer_notes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "customer_notes" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "customer_notes"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON "customer_notes" TO beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "customer_notes" FROM beatplan_app;

-- ───────────────────────────── permissions, templates, menu ─────────────────────────────
INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES
  ('org.module.manage', 'org', NULL, '{"en":"Switch modules on / off within the subscription","hi":"सदस्यता के भीतर मॉड्यूल चालू / बंद करें","mr":"सदस्यतेमधील मॉड्यूल चालू / बंद करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 1120, 1, CURRENT_TIMESTAMP),
  ('customer.note.create', 'customer', 'customers', '{"en":"Add customer notes","hi":"ग्राहक नोट जोड़ें","mr":"ग्राहक टीप जोडणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 1130, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.org.access', 'org.profile.view', 'org.profile.manage', 'org.policy.manage', 'org.calendar.manage', 'org.terminology.manage', 'masters.list.view', 'masters.list.manage', 'terminology.term.manage', 'org.custom_field.manage', 'config.version.view', 'config.version.rollback', 'employee.record.view', 'employee.record.create', 'employee.record.edit', 'employee.record.deactivate', 'employee.record.import', 'role.record.view', 'role.record.manage', 'device.record.view', 'device.record.revoke', 'device.record.wipe', 'hierarchy.node.view', 'hierarchy.node.manage', 'hierarchy.level.manage', 'hierarchy.assignment.manage', 'hierarchy.restructure.execute', 'org.hierarchy.backdate', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'form.submission.view', 'form.submission.create', 'territory.node.view', 'territory.node.manage', 'customer.record.view', 'customer.record.create', 'customer.record.edit', 'customer.record.verify', 'customer.record.export', 'bpl.plan.view', 'bpl.plan.create', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'exp.claim.export', 'exp.policy.manage', 'approval.inbox.view', 'approval.request.act', 'approval.delegation.manage', 'approval.request.bulk_act', 'dashboard.org.view', 'dashboard.team.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'notify.center.view', 'notify.template.manage', 'notify.channel.manage', 'integration.webhook.manage', 'integration.apikey.manage', 'audit.log.view', 'audit.log.export', 'org.calendar.view', 'employee.record.transfer', 'team.record.view', 'team.record.manage', 'customer.record.import', 'customer.record.reassign', 'customer.record.deactivate', 'customer.duplicate.review', 'territory.boundary.manage', 'geofence.record.view', 'geofence.record.manage', 'beat.record.view', 'beat.record.manage', 'beat.assignment.manage', 'org.module.manage', 'customer.note.create']::TEXT[], "calculated_channel" = 'BOTH', "scope_max_depth" = NULL, "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'ORG_ADMIN';
-- Tenant template bundles: the ORG_ADMIN role entry gains the keys (union, order kept).
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{roles}', (
         SELECT jsonb_agg(
                  CASE WHEN r ->> 'key' = 'ORG_ADMIN' THEN
                    jsonb_set(r, '{permissionKeys}', COALESCE(r -> 'permissionKeys', '[]'::jsonb) || (
                      SELECT COALESCE(jsonb_agg(k), '[]'::jsonb) FROM unnest(ARRAY['org.module.manage', 'customer.note.create']) k
                       WHERE NOT COALESCE(r -> 'permissionKeys', '[]'::jsonb) ? k))
                  ELSE r END
                  ORDER BY ord)
           FROM jsonb_array_elements(tt."bundle" -> 'roles') WITH ORDINALITY AS t(r, ord)))
 WHERE jsonb_typeof(tt."bundle" -> 'roles') = 'array'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(tt."bundle" -> 'roles') x WHERE x ->> 'key' = 'ORG_ADMIN');
-- Existing organizations: the system ORG_ADMIN role gains the keys (WEB keys: the calculated channel is unchanged).
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p7close_role_add" ("role_id" UUID PRIMARY KEY, "add_keys" TEXT[] NOT NULL);
INSERT INTO "_p7close_role_add"
SELECT r."id", ARRAY(SELECT k FROM unnest(ARRAY['org.module.manage', 'customer.note.create']::TEXT[]) k
                      WHERE NOT k = ANY (r."permission_keys"))
  FROM "roles" r
 WHERE r."key" = 'ORG_ADMIN' AND r."is_system_role" AND r."deleted_at" IS NULL;
DELETE FROM "_p7close_role_add" WHERE cardinality("add_keys") = 0;
UPDATE "roles" r
   SET "permission_keys" = r."permission_keys" || c."add_keys", "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
  FROM "_p7close_role_add" c WHERE r."id" = c."role_id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, 'Sumago seed update: Phase 7 close-out (module settings, customer notes)'
  FROM "roles" r JOIN "_p7close_role_add" c ON c."role_id" = r."id";
UPDATE "tenants" t SET "authz_version" = t."authz_version" + 1
 WHERE EXISTS (SELECT 1 FROM "roles" r JOIN "_p7close_role_add" c ON c."role_id" = r."id" WHERE r."tenant_id" = t."id");
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p7close_role_add";
-- Menu: Administration → Module settings (siblings after it move down, as in the seed)
INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "gate_key", "module_key", "updated_at") VALUES
  ('org-modules', 'WEB_ORG', 'org.admin', '{"en":"Module settings","hi":"मॉड्यूल सेटिंग","mr":"मॉड्यूल सेटिंग्ज"}'::jsonb, 'ToggleRight', '/org/settings/modules', 50, ARRAY['org.module.manage']::TEXT[], NULL, NULL, CURRENT_TIMESTAMP)
ON CONFLICT ("surface", "key") DO UPDATE SET "parent_key" = EXCLUDED."parent_key", "labels" = EXCLUDED."labels", "icon" = EXCLUDED."icon", "route" = EXCLUDED."route", "order" = EXCLUDED."order", "permission_keys" = EXCLUDED."permission_keys", "updated_at" = CURRENT_TIMESTAMP;
UPDATE "navigation_items" SET "order" = 60, "updated_at" = CURRENT_TIMESTAMP WHERE "surface" = 'WEB_ORG' AND "key" = 'org-integrations';
UPDATE "navigation_items" SET "order" = 70, "updated_at" = CURRENT_TIMESTAMP WHERE "surface" = 'WEB_ORG' AND "key" = 'org-audit';
UPDATE "navigation_items" SET "order" = 80, "updated_at" = CURRENT_TIMESTAMP WHERE "surface" = 'WEB_ORG' AND "key" = 'org-config';

-- ───────────────────────────── P7-S1 default visit frequency by customer class ─────────────────────────────
ALTER TABLE "master_lists" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" NO FORCE ROW LEVEL SECURITY;
UPDATE "master_values" v
   SET "metadata" = COALESCE(v."metadata", '{}'::jsonb) || jsonb_build_object('visitFrequency', m."freq"),
       "updated_at" = CURRENT_TIMESTAMP
  FROM "master_lists" l, (VALUES ('A', 'WEEKLY'), ('B', 'FORTNIGHTLY'), ('C', 'MONTHLY')) AS m("code", "freq")
 WHERE l."id" = v."list_id" AND l."key" = 'customer_class' AND v."code" = m."code" AND v."is_system"
   AND NOT (COALESCE(v."metadata", '{}'::jsonb) ? 'visitFrequency');
ALTER TABLE "master_lists" FORCE ROW LEVEL SECURITY;
ALTER TABLE "master_values" FORCE ROW LEVEL SECURITY;
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{masters}', (
         SELECT jsonb_agg(
                  CASE WHEN m ->> 'key' = 'customer_class' AND jsonb_typeof(m -> 'values') = 'array' THEN
                    jsonb_set(m, '{values}', COALESCE((
                      SELECT jsonb_agg(
                               CASE WHEN x ->> 'code' IN ('A', 'B', 'C')
                                         AND NOT (COALESCE(x -> 'metadata', '{}'::jsonb) ? 'visitFrequency') THEN
                                 jsonb_set(x, '{metadata}', COALESCE(x -> 'metadata', '{}'::jsonb) || jsonb_build_object(
                                   'visitFrequency',
                                   CASE x ->> 'code' WHEN 'A' THEN 'WEEKLY' WHEN 'B' THEN 'FORTNIGHTLY' ELSE 'MONTHLY' END))
                               ELSE x END ORDER BY o)
                        FROM jsonb_array_elements(m -> 'values') WITH ORDINALITY AS y(x, o)), '[]'::jsonb))
                  ELSE m END
                  ORDER BY ord)
           FROM jsonb_array_elements(tt."bundle" -> 'masters') WITH ORDINALITY AS t(m, ord)))
 WHERE jsonb_typeof(tt."bundle" -> 'masters') = 'array'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(tt."bundle" -> 'masters') z WHERE z ->> 'key' = 'customer_class');

UPDATE "tenants" t SET "config_version" = t."config_version" + 1;
