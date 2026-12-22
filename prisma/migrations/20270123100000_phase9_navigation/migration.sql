-- Phase 9 module 10 — navigation + role templates (PHASE9_CONTRACT §10.1 / §10.5): Team Leader + task.record.close;
-- mobile drawer 'notifications' (drawer re-synced from prisma/seed-rbac.ts); authz_version bumped.
-- generated: npx tsx scripts/gen-phase9-sql.ts --part authz --keys task.record.close --roles TEAM_LEADER --surfaces MOBILE_DRAWER
INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES
  ('task.record.close', 'task', 'tasks', '{"en":"Close / return tasks","hi":"कार्य बंद / वापस करें","mr":"कामे बंद / परत करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 670, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
UPDATE "role_templates" SET "permission_keys" = ARRAY['portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit', 'portal.manager.access', 'dashboard.team.view', 'visit.record.view', 'att.record.view', 'task.record.create', 'task.record.close', 'plan.record.view', 'plan.record.publish', 'exception.record.view', 'issue.record.view', 'issue.record.create', 'issue.record.respond']::TEXT[], "calculated_channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP WHERE "key" = 'TEAM_LEADER';
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p9_role_add" ("role_id" UUID PRIMARY KEY);
INSERT INTO "_p9_role_add"
SELECT r."id" FROM "roles" r
 WHERE r."key" IN ('TEAM_LEADER') AND r."is_system_role" AND r."deleted_at" IS NULL
   AND NOT (r."permission_keys" @> ARRAY['task.record.close']::TEXT[]);
UPDATE "roles" r
   SET "permission_keys" = ARRAY(SELECT DISTINCT k FROM unnest(r."permission_keys" || ARRAY['task.record.close']::TEXT[]) AS k ORDER BY k),
       "version" = r."version" + 1, "updated_at" = CURRENT_TIMESTAMP
  FROM "_p9_role_add" c WHERE r."id" = c."role_id";
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope", 'scopeMaxDepth', r."scope_max_depth",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL, 'Sumago seed update (Phase 9): + task.record.close'
  FROM "roles" r JOIN "_p9_role_add" c ON c."role_id" = r."id";
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p9_role_add";
INSERT INTO "navigation_items" ("key", "surface", "parent_key", "labels", "icon", "route", "order", "permission_keys", "gate_key", "module_key", "is_active", "updated_at") VALUES
  ('profile', 'MOBILE_DRAWER', NULL, '{"en":"Profile","hi":"प्रोफ़ाइल","mr":"प्रोफाइल"}'::jsonb, 'person', 'profile', 10, ARRAY[]::TEXT[], NULL, NULL, TRUE, CURRENT_TIMESTAMP),
  ('notifications', 'MOBILE_DRAWER', NULL, '{"en":"Notifications","hi":"सूचनाएँ","mr":"सूचना"}'::jsonb, 'notifications', 'notifications', 20, ARRAY[]::TEXT[], NULL, NULL, TRUE, CURRENT_TIMESTAMP),
  ('attendance', 'MOBILE_DRAWER', NULL, '{"en":"Attendance","hi":"उपस्थिति","mr":"उपस्थिती"}'::jsonb, 'calendar', 'attendance', 30, ARRAY[]::TEXT[], 'mobile.attendance', 'attendance', TRUE, CURRENT_TIMESTAMP),
  ('approvals', 'MOBILE_DRAWER', NULL, '{"en":"Approvals","hi":"अनुमोदन","mr":"मंजुरी"}'::jsonb, 'checkmark-done', 'approvals', 40, ARRAY['approval.inbox.view']::TEXT[], NULL, 'approvals', TRUE, CURRENT_TIMESTAMP),
  ('beats', 'MOBILE_DRAWER', NULL, '{"en":"My beats","hi":"मेरे बीट","mr":"माझे बीट"}'::jsonb, 'map', 'beats', 50, ARRAY[]::TEXT[], 'mobile.beats', 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('plans', 'MOBILE_DRAWER', NULL, '{"en":"My plan","hi":"मेरा प्लान","mr":"माझा प्लॅन"}'::jsonb, 'calendar-outline', 'plans', 60, ARRAY[]::TEXT[], 'mobile.plans', 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('targets', 'MOBILE_DRAWER', NULL, '{"en":"My targets","hi":"मेरे लक्ष्य","mr":"माझे लक्ष्य"}'::jsonb, 'trophy', 'targets', 70, ARRAY[]::TEXT[], 'mobile.targets', 'targets', TRUE, CURRENT_TIMESTAMP),
  ('issues', 'MOBILE_DRAWER', NULL, '{"en":"Issues","hi":"समस्याएँ","mr":"अडचणी"}'::jsonb, 'chatbubbles', 'issues', 80, ARRAY[]::TEXT[], 'mobile.issues', 'beat_planning', TRUE, CURRENT_TIMESTAMP),
  ('language', 'MOBILE_DRAWER', NULL, '{"en":"Language","hi":"भाषा","mr":"भाषा"}'::jsonb, 'language', 'language', 90, ARRAY[]::TEXT[], NULL, NULL, TRUE, CURRENT_TIMESTAMP),
  ('security', 'MOBILE_DRAWER', NULL, '{"en":"Security","hi":"सुरक्षा","mr":"सुरक्षा"}'::jsonb, 'shield', 'security', 100, ARRAY[]::TEXT[], NULL, NULL, TRUE, CURRENT_TIMESTAMP),
  ('updates', 'MOBILE_DRAWER', NULL, '{"en":"Updates","hi":"अपडेट","mr":"अपडेट"}'::jsonb, 'download', 'updates', 110, ARRAY[]::TEXT[], NULL, NULL, TRUE, CURRENT_TIMESTAMP),
  ('about', 'MOBILE_DRAWER', NULL, '{"en":"About","hi":"जानकारी","mr":"माहिती"}'::jsonb, 'info', 'about', 120, ARRAY[]::TEXT[], NULL, NULL, TRUE, CURRENT_TIMESTAMP),
  ('logout', 'MOBILE_DRAWER', NULL, '{"en":"Log out","hi":"लॉग आउट","mr":"लॉग आउट"}'::jsonb, 'logout', 'logout', 130, ARRAY[]::TEXT[], NULL, NULL, TRUE, CURRENT_TIMESTAMP)
ON CONFLICT ("surface", "key") DO UPDATE SET "parent_key" = EXCLUDED."parent_key", "labels" = EXCLUDED."labels",
  "icon" = EXCLUDED."icon", "route" = EXCLUDED."route", "order" = EXCLUDED."order",
  "permission_keys" = EXCLUDED."permission_keys", "gate_key" = EXCLUDED."gate_key", "module_key" = EXCLUDED."module_key",
  "is_active" = TRUE, "updated_at" = CURRENT_TIMESTAMP;
-- every organization re-reads its menu and permissions (served with /auth/me + bootstrap, keyed by authz_version)
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
