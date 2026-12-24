-- Phase 10 review H6: organizations created from a STANDARD template that predates later releases hold system roles
-- with fewer permissions than a fresh organization. Repair, organization by organization under the tenant policy:
-- - only system roles (is_system_role) of the STANDARD role keys, live, and never edited by a person (no role_versions
--   row with an actor): the missing keys of the current role template are ADDED (nothing is removed, custom roles and
--   edited roles are never touched); calculated channel recalculated; role version + 1, role_versions row and audit row
--   (actor NULL = Sumago release); the organization's authz_version + 1;
-- - edited system roles that miss keys are only LISTED: one audit row each (action role.repair_skipped, the missing keys
--   in metadata) for the Org Admin;
-- - safe to run twice (a repaired role misses nothing; a listed role is listed once).
-- Keys = the role templates of this release (prisma/seed-catalogue.ts STANDARD_TEMPLATE_BUNDLE.roles), generated.
CREATE TEMP TABLE "_p10_role_template" ("key" TEXT PRIMARY KEY, "keys" TEXT[] NOT NULL);
INSERT INTO "_p10_role_template" VALUES
  ('FIELD_EMPLOYEE', ARRAY['att.record.mark', 'customer.field.create', 'exp.claim.submit', 'portal.mobile.access', 'task.record.execute', 'visit.record.create', 'visit.unplanned.create']::TEXT[]),
  ('MANAGER', ARRAY['approval.inbox.view', 'approval.request.act', 'approval.request.bulk_act', 'att.correction.approve', 'att.record.mark', 'att.record.view', 'beat.record.view', 'customer.field.create', 'customer.record.verify', 'customer.record.view', 'dashboard.team.view', 'employee.record.view', 'exception.record.action', 'exception.record.view', 'exp.claim.approve', 'exp.claim.submit', 'exp.claim.view', 'geofence.record.view', 'gps.alert.view', 'gps.live.view', 'gps.timeline.view', 'hierarchy.node.view', 'issue.record.create', 'issue.record.respond', 'issue.record.view', 'leave.request.approve', 'notify.center.view', 'org.calendar.view', 'period.record.close', 'plan.change.approve', 'plan.change.request', 'plan.record.approve', 'plan.record.create', 'plan.record.edit', 'plan.record.publish', 'plan.record.submit', 'plan.record.view', 'plan.template.manage', 'portal.manager.access', 'portal.mobile.access', 'replan.record.manage', 'report.standard.view', 'target.record.allocate', 'target.record.view', 'task.record.close', 'task.record.create', 'task.record.escalate', 'task.record.execute', 'task.record.view', 'team.record.view', 'territory.node.view', 'visit.joint.create', 'visit.record.create', 'visit.record.view', 'visit.unplanned.create']::TEXT[]),
  ('ORG_ADMIN', ARRAY['approval.delegation.manage', 'approval.inbox.view', 'approval.request.act', 'approval.request.bulk_act', 'approval.rule.manage', 'att.correction.approve', 'att.record.view', 'audit.log.export', 'audit.log.view', 'beat.assignment.manage', 'beat.record.manage', 'beat.record.view', 'config.version.rollback', 'config.version.view', 'customer.duplicate.review', 'customer.note.create', 'customer.record.create', 'customer.record.deactivate', 'customer.record.edit', 'customer.record.export', 'customer.record.import', 'customer.record.reassign', 'customer.record.verify', 'customer.record.view', 'dashboard.org.view', 'dashboard.team.view', 'device.record.revoke', 'device.record.view', 'device.record.wipe', 'employee.record.create', 'employee.record.deactivate', 'employee.record.edit', 'employee.record.import', 'employee.record.transfer', 'employee.record.view', 'exception.record.action', 'exception.record.view', 'exp.claim.approve', 'exp.claim.export', 'exp.claim.view', 'exp.policy.manage', 'form.submission.create', 'form.submission.view', 'geofence.record.manage', 'geofence.record.view', 'gps.alert.view', 'gps.live.view', 'gps.timeline.view', 'hierarchy.assignment.manage', 'hierarchy.level.manage', 'hierarchy.node.manage', 'hierarchy.node.view', 'hierarchy.restructure.execute', 'integration.apikey.manage', 'integration.webhook.manage', 'issue.record.create', 'issue.record.respond', 'issue.record.view', 'leave.balance.manage', 'leave.request.approve', 'masters.list.manage', 'masters.list.view', 'notify.center.view', 'notify.channel.manage', 'notify.template.manage', 'org.calendar.manage', 'org.calendar.view', 'org.custom_field.manage', 'org.hierarchy.backdate', 'org.module.manage', 'org.policy.manage', 'org.profile.manage', 'org.profile.view', 'org.terminology.manage', 'period.record.close', 'plan.change.approve', 'plan.change.request', 'plan.record.approve', 'plan.record.create', 'plan.record.edit', 'plan.record.publish', 'plan.record.submit', 'plan.record.view', 'plan.template.manage', 'portal.org.access', 'replan.record.manage', 'report.builder.use', 'report.export.run', 'report.standard.view', 'role.record.manage', 'role.record.view', 'studio.entity.manage', 'studio.form.manage', 'studio.workflow.manage', 'target.record.allocate', 'target.record.edit', 'target.record.publish', 'target.record.view', 'task.record.close', 'task.record.create', 'task.record.escalate', 'task.record.view', 'team.record.manage', 'team.record.view', 'terminology.term.manage', 'territory.boundary.manage', 'territory.node.manage', 'territory.node.view', 'visit.record.view']::TEXT[]);

DO $$
DECLARE
  t UUID;
  r RECORD;
  missing TEXT[];
  merged TEXT[];
  web BOOLEAN;
  mob BOOLEAN;
  chan TEXT;
  touched BOOLEAN;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    touched := FALSE;
    FOR r IN
      SELECT ro.*, tpl."keys" AS want,
             EXISTS (SELECT 1 FROM role_versions v WHERE v.role_id = ro.id AND v.actor_user_id IS NOT NULL) AS edited
        FROM roles ro JOIN "_p10_role_template" tpl ON tpl."key" = ro."key"
       WHERE ro.tenant_id = t AND ro.is_system_role AND ro.deleted_at IS NULL
       ORDER BY ro.id
       FOR UPDATE OF ro
    LOOP
      -- only keys the platform catalogue holds and that are active
      SELECT COALESCE(array_agg(k ORDER BY k), ARRAY[]::TEXT[]) INTO missing
        FROM unnest(r.want) AS k
       WHERE NOT (k = ANY(r.permission_keys))
         AND EXISTS (SELECT 1 FROM permission_catalogue p WHERE p.key = k AND p.is_active);
      CONTINUE WHEN cardinality(missing) = 0;
      IF r.edited THEN
        IF NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.entity = 'role' AND a.entity_id = r.id::text
                         AND a.action = 'role.repair_skipped' AND a.metadata -> 'missingKeys' = to_jsonb(missing)) THEN
          INSERT INTO audit_logs (id, tenant_id, actor_user_id, action, entity, entity_id, reason, metadata)
          VALUES (gen_random_uuid(), t, NULL, 'role.repair_skipped', 'role', r.id::text,
                  'Sumago release (Phase 10): system role edited by the organization — permissions of the current template not added',
                  jsonb_build_object('roleKey', r.key, 'missingKeys', to_jsonb(missing)));
        END IF;
        CONTINUE;
      END IF;
      SELECT array_agg(DISTINCT k ORDER BY k) INTO merged FROM unnest(r.permission_keys || missing) AS k;
      SELECT bool_or(p.channel IN ('WEB', 'BOTH')), bool_or(p.channel IN ('MOBILE', 'BOTH'))
        INTO web, mob
        FROM permission_catalogue p WHERE p.key = ANY(merged) AND p.is_active AND p.channel <> 'PLATFORM';
      chan := CASE WHEN web AND mob THEN 'BOTH' WHEN web THEN 'WEB' WHEN mob THEN 'MOBILE' ELSE 'NONE' END;
      UPDATE roles SET permission_keys = merged, calculated_channel = chan,
                       version = version + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = r.id;
      INSERT INTO role_versions (id, tenant_id, role_id, version, action, snapshot, actor_user_id, reason)
      SELECT gen_random_uuid(), ro.tenant_id, ro.id, ro.version, 'permissions_changed',
             jsonb_build_object(
               'key', ro.key, 'name', ro.name, 'description', ro.description, 'status', ro.status,
               'dataScope', ro.data_scope, 'scopeMaxDepth', ro.scope_max_depth,
               'permissionKeys', to_jsonb(ro.permission_keys),
               'calculatedChannel', ro.calculated_channel, 'confirmedChannel', ro.confirmed_channel,
               'policyPriority', ro.policy_priority, 'version', ro.version),
             NULL, 'Sumago release (Phase 10): missing permissions of the role template added'
        FROM roles ro WHERE ro.id = r.id;
      INSERT INTO audit_logs (id, tenant_id, actor_user_id, action, entity, entity_id, reason, before, after, metadata)
      VALUES (gen_random_uuid(), t, NULL, 'role.permissions_repaired', 'role', r.id::text,
              'Sumago release (Phase 10): missing permissions of the role template added',
              jsonb_build_object('permissionKeys', to_jsonb(r.permission_keys)),
              jsonb_build_object('permissionKeys', to_jsonb(merged)),
              jsonb_build_object('roleKey', r.key, 'addedKeys', to_jsonb(missing)));
      touched := TRUE;
    END LOOP;
    IF touched THEN
      UPDATE tenants SET authz_version = authz_version + 1 WHERE id = t;
    END IF;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END $$;
DROP TABLE "_p10_role_template";
