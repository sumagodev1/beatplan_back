-- Phase 4 fix round 2 (UI review H1): the Organization Admin holds every tenant WEB / BOTH key of the organization
-- portal (views behind each screen, approval actions as the approval fallback) — prisma/seed-rbac.ts ORG_ADMIN.
-- The BOTH keys make the calculated channel Web + Mobile (I.11 "Web (+ Mobile if approval permissions given)").
-- Keys are ADDED (union; nothing a tenant added is removed). The confirmed channel is NOT widened here: an ACTIVE
-- role whose confirmed channel is not BOTH moves to RECONFIRMATION_REQUIRED (F.6: widening needs the Org Admin's
-- confirmation; until then the role keeps granting its confirmed channel and the new keys work on the web).

-- 1) Platform role template (same rows as the seed).
UPDATE "role_templates"
   SET "permission_keys" = ARRAY['portal.org.access', 'org.profile.view', 'org.profile.manage', 'org.policy.manage', 'org.calendar.manage', 'org.terminology.manage', 'config.version.view', 'config.version.rollback', 'employee.record.view', 'employee.record.create', 'employee.record.edit', 'employee.record.deactivate', 'employee.record.import', 'role.record.view', 'role.record.manage', 'device.record.view', 'device.record.revoke', 'device.record.wipe', 'hierarchy.node.view', 'hierarchy.node.manage', 'hierarchy.level.manage', 'hierarchy.assignment.manage', 'hierarchy.restructure.execute', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'territory.node.view', 'territory.node.manage', 'customer.record.view', 'customer.record.create', 'customer.record.edit', 'customer.record.verify', 'customer.record.export', 'bpl.plan.view', 'bpl.plan.create', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'exp.claim.export', 'exp.policy.manage', 'approval.inbox.view', 'approval.request.act', 'approval.delegation.manage', 'dashboard.org.view', 'dashboard.team.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'notify.center.view', 'notify.template.manage', 'notify.channel.manage', 'integration.webhook.manage', 'integration.apikey.manage', 'audit.log.view']::TEXT[],
       "calculated_channel" = 'BOTH',
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'ORG_ADMIN';

-- 2) Tenant template bundles (STANDARD and blueprints): the ORG_ADMIN role entry gets the keys (union, order kept).
UPDATE "tenant_templates" tt
   SET "bundle" = jsonb_set(tt."bundle", '{roles}', (
         SELECT jsonb_agg(
                  CASE WHEN r ->> 'key' = 'ORG_ADMIN' THEN
                    jsonb_set(r, '{permissionKeys}', (
                      SELECT to_jsonb(array_agg(k ORDER BY o))
                        FROM (SELECT k, min(o) AS o FROM (
                                SELECT k, o FROM jsonb_array_elements_text(COALESCE(r -> 'permissionKeys', '[]'::jsonb)) WITH ORDINALITY AS a(k, o)
                                UNION ALL
                                SELECT k, 100000 + o FROM unnest(ARRAY['portal.org.access', 'org.profile.view', 'org.profile.manage', 'org.policy.manage', 'org.calendar.manage', 'org.terminology.manage', 'config.version.view', 'config.version.rollback', 'employee.record.view', 'employee.record.create', 'employee.record.edit', 'employee.record.deactivate', 'employee.record.import', 'role.record.view', 'role.record.manage', 'device.record.view', 'device.record.revoke', 'device.record.wipe', 'hierarchy.node.view', 'hierarchy.node.manage', 'hierarchy.level.manage', 'hierarchy.assignment.manage', 'hierarchy.restructure.execute', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'territory.node.view', 'territory.node.manage', 'customer.record.view', 'customer.record.create', 'customer.record.edit', 'customer.record.verify', 'customer.record.export', 'bpl.plan.view', 'bpl.plan.create', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'exp.claim.export', 'exp.policy.manage', 'approval.inbox.view', 'approval.request.act', 'approval.delegation.manage', 'dashboard.org.view', 'dashboard.team.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'notify.center.view', 'notify.template.manage', 'notify.channel.manage', 'integration.webhook.manage', 'integration.apikey.manage', 'audit.log.view']::TEXT[]) WITH ORDINALITY AS b(k, o)
                              ) u GROUP BY k) d))
                  ELSE r END
                  ORDER BY ord)
           FROM jsonb_array_elements(tt."bundle" -> 'roles') WITH ORDINALITY AS t(r, ord)))
 WHERE jsonb_typeof(tt."bundle" -> 'roles') = 'array'
   AND EXISTS (SELECT 1 FROM jsonb_array_elements(tt."bundle" -> 'roles') x WHERE x ->> 'key' = 'ORG_ADMIN');

-- 3) Existing organizations: the system ORG_ADMIN role (tenant data; the owner runs this with RLS lifted briefly).
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" NO FORCE ROW LEVEL SECURITY;

CREATE TEMP TABLE "_phase4_org_admin_changed" AS
SELECT r."id", r."tenant_id"
  FROM "roles" r
 WHERE r."key" = 'ORG_ADMIN' AND r."is_system_role" AND r."deleted_at" IS NULL
   AND NOT (ARRAY['portal.org.access', 'org.profile.view', 'org.profile.manage', 'org.policy.manage', 'org.calendar.manage', 'org.terminology.manage', 'config.version.view', 'config.version.rollback', 'employee.record.view', 'employee.record.create', 'employee.record.edit', 'employee.record.deactivate', 'employee.record.import', 'role.record.view', 'role.record.manage', 'device.record.view', 'device.record.revoke', 'device.record.wipe', 'hierarchy.node.view', 'hierarchy.node.manage', 'hierarchy.level.manage', 'hierarchy.assignment.manage', 'hierarchy.restructure.execute', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'territory.node.view', 'territory.node.manage', 'customer.record.view', 'customer.record.create', 'customer.record.edit', 'customer.record.verify', 'customer.record.export', 'bpl.plan.view', 'bpl.plan.create', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'exp.claim.export', 'exp.policy.manage', 'approval.inbox.view', 'approval.request.act', 'approval.delegation.manage', 'dashboard.org.view', 'dashboard.team.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'notify.center.view', 'notify.template.manage', 'notify.channel.manage', 'integration.webhook.manage', 'integration.apikey.manage', 'audit.log.view']::TEXT[] <@ r."permission_keys");

UPDATE "roles" r
   SET "permission_keys" = ARRAY(
         SELECT k FROM (
           SELECT k, min(o) AS o FROM (
             SELECT k, o FROM unnest(r."permission_keys") WITH ORDINALITY AS a(k, o)
             UNION ALL
             SELECT k, 100000 + o FROM unnest(ARRAY['portal.org.access', 'org.profile.view', 'org.profile.manage', 'org.policy.manage', 'org.calendar.manage', 'org.terminology.manage', 'config.version.view', 'config.version.rollback', 'employee.record.view', 'employee.record.create', 'employee.record.edit', 'employee.record.deactivate', 'employee.record.import', 'role.record.view', 'role.record.manage', 'device.record.view', 'device.record.revoke', 'device.record.wipe', 'hierarchy.node.view', 'hierarchy.node.manage', 'hierarchy.level.manage', 'hierarchy.assignment.manage', 'hierarchy.restructure.execute', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'approval.rule.manage', 'territory.node.view', 'territory.node.manage', 'customer.record.view', 'customer.record.create', 'customer.record.edit', 'customer.record.verify', 'customer.record.export', 'bpl.plan.view', 'bpl.plan.create', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'exp.claim.export', 'exp.policy.manage', 'approval.inbox.view', 'approval.request.act', 'approval.delegation.manage', 'dashboard.org.view', 'dashboard.team.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'notify.center.view', 'notify.template.manage', 'notify.channel.manage', 'integration.webhook.manage', 'integration.apikey.manage', 'audit.log.view']::TEXT[]) WITH ORDINALITY AS b(k, o)
           ) u GROUP BY k) d ORDER BY o),
       "calculated_channel" = 'BOTH',
       "status" = CASE
                    WHEN r."status" = 'ACTIVE' AND r."confirmed_channel" IS DISTINCT FROM 'BOTH'
                      THEN 'RECONFIRMATION_REQUIRED'::"RoleStatus"
                    ELSE r."status" END,
       "version" = r."version" + 1,
       "updated_at" = CURRENT_TIMESTAMP
  FROM "_phase4_org_admin_changed" c
 WHERE r."id" = c."id";

-- Role history (append-only): one row per changed role, same snapshot shape as the API writes.
INSERT INTO "role_versions" ("id", "tenant_id", "role_id", "version", "action", "snapshot", "actor_user_id", "reason")
SELECT gen_random_uuid(), r."tenant_id", r."id", r."version", 'permissions_changed',
       jsonb_build_object(
         'key', r."key", 'name', r."name", 'description', r."description", 'status', r."status",
         'dataScope', r."data_scope",
         'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(r."permission_keys") AS k),
         'calculatedChannel', r."calculated_channel", 'confirmedChannel', r."confirmed_channel",
         'policyPriority', r."policy_priority", 'version', r."version"),
       NULL,
       'Sumago seed update: Organization Admin view and approval permissions (Phase 4 review H1)'
  FROM "roles" r JOIN "_phase4_org_admin_changed" c ON c."id" = r."id";

ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;

-- Cached effective permissions of the changed organizations are invalid now.
UPDATE "tenants" t SET "authz_version" = t."authz_version" + 1
  FROM (SELECT DISTINCT "tenant_id" FROM "_phase4_org_admin_changed") c
 WHERE t."id" = c."tenant_id";

DROP TABLE "_phase4_org_admin_changed";
