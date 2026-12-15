-- Phase 4 module 2/3 (PHASE4_CONTRACT §3, §4, §7): role lifecycle + calculated / confirmed channel, role history,
-- role templates and status transitions (platform data), authorization version, user version and location disclosure.

CREATE TYPE "RoleStatus" AS ENUM ('DRAFT', 'PENDING_CHANNEL_CONFIRMATION', 'ACTIVE', 'RECONFIRMATION_REQUIRED', 'INACTIVE');
CREATE TYPE "DataScope" AS ENUM ('OWN', 'REPORTING_SUBTREE', 'TERRITORY_SUBTREE', 'ORG');

ALTER TABLE "tenants" ADD COLUMN "authz_version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "users" ADD COLUMN "location_disclosure_accepted_at" TIMESTAMPTZ(3),
                    ADD COLUMN "location_disclosure_version" TEXT,
                    ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "roles" ADD COLUMN "description" TEXT,
                    ADD COLUMN "status" "RoleStatus" NOT NULL DEFAULT 'DRAFT',
                    ADD COLUMN "data_scope" "DataScope" NOT NULL DEFAULT 'OWN',
                    ADD COLUMN "calculated_channel" TEXT NOT NULL DEFAULT 'NONE',
                    ADD COLUMN "confirmed_channel" TEXT,
                    ADD COLUMN "confirmed_at" TIMESTAMPTZ(3),
                    ADD COLUMN "confirmed_by" UUID,
                    ADD COLUMN "template_key" TEXT,
                    ADD COLUMN "policy_priority" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "roles" ADD CONSTRAINT "roles_calculated_channel_chk" CHECK ("calculated_channel" IN ('WEB', 'MOBILE', 'BOTH', 'NONE'));
ALTER TABLE "roles" ADD CONSTRAINT "roles_confirmed_channel_chk" CHECK ("confirmed_channel" IS NULL OR "confirmed_channel" IN ('WEB', 'MOBILE', 'BOTH'));

-- Existing roles: calculated channel from the catalogue (F.6), ACTIVE with confirmed = calculated (a role without any
-- catalogue permission stays DRAFT). The owner lifts FORCE RLS for this data migration only.
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
UPDATE "roles" r SET "calculated_channel" = COALESCE((
  SELECT CASE
           WHEN bool_or(c."channel" = 'PLATFORM') THEN 'WEB'
           WHEN bool_or(c."channel" IN ('WEB', 'BOTH')) AND bool_or(c."channel" IN ('MOBILE', 'BOTH')) THEN 'BOTH'
           WHEN bool_or(c."channel" IN ('WEB', 'BOTH')) THEN 'WEB'
           WHEN bool_or(c."channel" IN ('MOBILE', 'BOTH')) THEN 'MOBILE'
           ELSE 'NONE' END
    FROM unnest(r."permission_keys") AS k JOIN "permission_catalogue" c ON c."key" = k AND c."is_active"), 'NONE');
UPDATE "roles" SET "status" = 'ACTIVE', "confirmed_channel" = "calculated_channel", "confirmed_at" = CURRENT_TIMESTAMP
 WHERE "calculated_channel" <> 'NONE';
-- Data scope of the seeded system roles (template keys of I.11); every other existing role keeps OWN.
UPDATE "roles" SET "data_scope" = 'ORG', "template_key" = 'ORG_ADMIN' WHERE "key" = 'ORG_ADMIN' AND "is_system_role";
UPDATE "roles" SET "data_scope" = 'REPORTING_SUBTREE', "template_key" = 'MANAGER' WHERE "key" = 'MANAGER' AND "is_system_role";
UPDATE "roles" SET "template_key" = 'FIELD_EMPLOYEE' WHERE "key" = 'FIELD_EMPLOYEE' AND "is_system_role";
UPDATE "roles" SET "version" = "version" + 1;
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;
ALTER TABLE "roles" DROP COLUMN "channel";

-- Template bundles: role channel is calculated now (the bundle field is ignored); drop it from stored bundles.
UPDATE "tenant_templates"
   SET "bundle" = jsonb_set("bundle", '{roles}',
       (SELECT COALESCE(jsonb_agg(r - 'channel' ORDER BY ord), '[]'::jsonb)
          FROM jsonb_array_elements("bundle" -> 'roles') WITH ORDINALITY AS t(r, ord)))
 WHERE jsonb_typeof("bundle" -> 'roles') = 'array';

-- Role history (tenant data: FORCE RLS, append-only).
CREATE TABLE "role_versions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "snapshot" JSONB NOT NULL,
    "actor_user_id" UUID,
    "reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "role_versions_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "role_versions_tenant_id_role_id_created_at_idx" ON "role_versions"("tenant_id", "role_id", "created_at");
ALTER TABLE "role_versions" ADD CONSTRAINT "role_versions_role_fk" FOREIGN KEY ("tenant_id", "role_id") REFERENCES "roles"("tenant_id", "id");
ALTER TABLE "role_versions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "role_versions" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "role_versions"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE UPDATE, DELETE ON TABLE "role_versions" FROM beatplan_app;

-- Platform data (read-only for the API role).
CREATE TABLE "role_status_transitions" (
    "from_status" "RoleStatus" NOT NULL,
    "to_status" "RoleStatus" NOT NULL,
    "action" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    CONSTRAINT "role_status_transitions_pkey" PRIMARY KEY ("from_status", "to_status", "action")
);
REVOKE INSERT, UPDATE, DELETE ON TABLE "role_status_transitions" FROM beatplan_app;

CREATE TABLE "role_templates" (
    "key" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "data_scope" TEXT NOT NULL,
    "permission_keys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "calculated_channel" TEXT NOT NULL,
    "platform_only" BOOLEAN NOT NULL DEFAULT false,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "role_templates_pkey" PRIMARY KEY ("key")
);
REVOKE INSERT, UPDATE, DELETE ON TABLE "role_templates" FROM beatplan_app;

INSERT INTO "role_templates" ("key", "labels", "data_scope", "permission_keys", "calculated_channel", "platform_only", "sort_order", "updated_at") VALUES
  ('SUPER_ADMIN', '{"en":"Super Admin","hi":"सुपर एडमिन","mr":"सुपर ॲडमिन"}'::jsonb, 'PLATFORM', ARRAY['platform.tenant.view', 'platform.tenant.manage', 'platform.subscription.manage', 'platform.quota.manage', 'platform.release.manage', 'platform.settings.manage', 'platform.user.manage', 'platform.support.access', 'platform.audit.view']::TEXT[], 'WEB', true, 10, CURRENT_TIMESTAMP),
  ('PARTNER_ADMIN', '{"en":"Partner Admin","hi":"पार्टनर एडमिन","mr":"भागीदार ॲडमिन"}'::jsonb, 'PARTNER', ARRAY['portal.org.access', 'org.profile.view', 'employee.record.view', 'report.standard.view']::TEXT[], 'WEB', true, 20, CURRENT_TIMESTAMP),
  ('ORG_ADMIN', '{"en":"Organization Admin","hi":"संगठन एडमिन","mr":"संस्था ॲडमिन"}'::jsonb, 'ORG', ARRAY['portal.org.access', 'org.profile.view', 'org.profile.manage', 'org.policy.manage', 'org.calendar.manage', 'org.terminology.manage', 'config.version.view', 'config.version.rollback', 'employee.record.view', 'employee.record.create', 'employee.record.edit', 'employee.record.deactivate', 'employee.record.import', 'role.record.view', 'role.record.manage', 'device.record.view', 'device.record.revoke', 'device.record.wipe', 'hierarchy.node.view', 'hierarchy.node.manage', 'hierarchy.level.manage', 'hierarchy.assignment.manage', 'hierarchy.restructure.execute', 'territory.node.manage', 'customer.record.verify', 'customer.record.export', 'report.standard.view', 'report.export.run', 'audit.log.view']::TEXT[], 'WEB', false, 30, CURRENT_TIMESTAMP),
  ('BUSINESS_HEAD', '{"en":"Business Head","hi":"बिज़नेस हेड","mr":"व्यवसाय प्रमुख"}'::jsonb, 'ORG', ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'bpl.plan.view', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'portal.org.access', 'dashboard.org.view', 'report.standard.view', 'report.builder.use', 'report.export.run', 'customer.record.export']::TEXT[], 'BOTH', false, 40, CURRENT_TIMESTAMP),
  ('REGIONAL_MANAGER', '{"en":"Regional / Area Manager","hi":"क्षेत्रीय / एरिया मैनेजर","mr":"प्रादेशिक / क्षेत्र व्यवस्थापक"}'::jsonb, 'TERRITORY_SUBTREE', ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'bpl.plan.view', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'report.standard.view', 'portal.mobile.access']::TEXT[], 'BOTH', false, 50, CURRENT_TIMESTAMP),
  ('MANAGER', '{"en":"Manager","hi":"मैनेजर","mr":"व्यवस्थापक"}'::jsonb, 'REPORTING_SUBTREE', ARRAY['portal.manager.access', 'dashboard.team.view', 'employee.record.view', 'customer.record.view', 'bpl.plan.view', 'bpl.plan.approve', 'bpl.plan.reassign', 'gps.live.view', 'gps.timeline.view', 'gps.alert.view', 'att.record.view', 'att.correction.approve', 'leave.request.approve', 'visit.record.view', 'visit.joint.create', 'task.record.view', 'task.record.create', 'task.record.close', 'exp.claim.view', 'exp.claim.approve', 'approval.inbox.view', 'approval.request.act', 'notify.center.view', 'hierarchy.node.view', 'territory.node.view', 'portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit', 'report.standard.view']::TEXT[], 'BOTH', false, 60, CURRENT_TIMESTAMP),
  ('TEAM_LEADER', '{"en":"Team Leader","hi":"टीम लीडर","mr":"टीम लीडर"}'::jsonb, 'REPORTING_SUBTREE', ARRAY['portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit', 'dashboard.team.view', 'visit.record.view', 'att.record.view', 'task.record.create']::TEXT[], 'BOTH', false, 70, CURRENT_TIMESTAMP),
  ('FIELD_EMPLOYEE', '{"en":"Field Employee","hi":"फ़ील्ड कर्मचारी","mr":"फील्ड कर्मचारी"}'::jsonb, 'OWN', ARRAY['portal.mobile.access', 'att.record.mark', 'visit.record.create', 'visit.unplanned.create', 'customer.field.create', 'task.record.execute', 'exp.claim.submit']::TEXT[], 'MOBILE', false, 80, CURRENT_TIMESTAMP),
  ('DEALER', '{"en":"Dealer / Distributor","hi":"डीलर / वितरक","mr":"डीलर / वितरक"}'::jsonb, 'OWN', ARRAY['portal.employee.access', 'portal.mobile.access', 'customer.record.view', 'bpl.plan.view', 'visit.record.view', 'notify.center.view']::TEXT[], 'BOTH', false, 90, CURRENT_TIMESTAMP),
  ('AUDITOR', '{"en":"Auditor / Viewer","hi":"ऑडिटर / दर्शक","mr":"लेखापरीक्षक / दर्शक"}'::jsonb, 'ORG', ARRAY['portal.org.access', 'org.profile.view', 'config.version.view', 'employee.record.view', 'role.record.view', 'device.record.view', 'hierarchy.node.view', 'report.standard.view', 'audit.log.view']::TEXT[], 'WEB', false, 100, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "role_status_transitions" ("from_status", "to_status", "action", "labels") VALUES
  ('DRAFT'::"RoleStatus", 'PENDING_CHANNEL_CONFIRMATION'::"RoleStatus", 'permissions_changed', '{"en":"Permissions added","hi":"अनुमतियाँ जोड़ी गईं","mr":"परवानग्या जोडल्या"}'::jsonb),
  ('PENDING_CHANNEL_CONFIRMATION'::"RoleStatus", 'DRAFT'::"RoleStatus", 'permissions_changed', '{"en":"All permissions removed","hi":"सभी अनुमतियाँ हटाई गईं","mr":"सर्व परवानग्या काढल्या"}'::jsonb),
  ('ACTIVE'::"RoleStatus", 'RECONFIRMATION_REQUIRED'::"RoleStatus", 'permissions_changed', '{"en":"Login channel changed","hi":"लॉगिन चैनल बदला","mr":"लॉगिन चॅनेल बदलले"}'::jsonb),
  ('RECONFIRMATION_REQUIRED'::"RoleStatus", 'ACTIVE'::"RoleStatus", 'permissions_changed', '{"en":"Channel back to the confirmed one","hi":"चैनल पुष्टि किए गए पर वापस","mr":"चॅनेल पुष्टी केलेल्यावर परत"}'::jsonb),
  ('PENDING_CHANNEL_CONFIRMATION'::"RoleStatus", 'ACTIVE'::"RoleStatus", 'confirm_channel', '{"en":"Channel confirmed","hi":"चैनल की पुष्टि","mr":"चॅनेलची पुष्टी"}'::jsonb),
  ('RECONFIRMATION_REQUIRED'::"RoleStatus", 'ACTIVE'::"RoleStatus", 'confirm_channel', '{"en":"Channel reconfirmed","hi":"चैनल की पुनः पुष्टि","mr":"चॅनेलची पुन्हा पुष्टी"}'::jsonb),
  ('DRAFT'::"RoleStatus", 'INACTIVE'::"RoleStatus", 'deactivate', '{"en":"Deactivated","hi":"निष्क्रिय","mr":"निष्क्रिय"}'::jsonb),
  ('PENDING_CHANNEL_CONFIRMATION'::"RoleStatus", 'INACTIVE'::"RoleStatus", 'deactivate', '{"en":"Deactivated","hi":"निष्क्रिय","mr":"निष्क्रिय"}'::jsonb),
  ('ACTIVE'::"RoleStatus", 'INACTIVE'::"RoleStatus", 'deactivate', '{"en":"Deactivated","hi":"निष्क्रिय","mr":"निष्क्रिय"}'::jsonb),
  ('RECONFIRMATION_REQUIRED'::"RoleStatus", 'INACTIVE'::"RoleStatus", 'deactivate', '{"en":"Deactivated","hi":"निष्क्रिय","mr":"निष्क्रिय"}'::jsonb),
  ('INACTIVE'::"RoleStatus", 'ACTIVE'::"RoleStatus", 'activate', '{"en":"Activated","hi":"सक्रिय","mr":"सक्रिय"}'::jsonb),
  ('INACTIVE'::"RoleStatus", 'PENDING_CHANNEL_CONFIRMATION'::"RoleStatus", 'activate', '{"en":"Activated, channel to confirm","hi":"सक्रिय, चैनल की पुष्टि बाकी","mr":"सक्रिय, चॅनेल पुष्टी बाकी"}'::jsonb),
  ('INACTIVE'::"RoleStatus", 'DRAFT'::"RoleStatus", 'activate', '{"en":"Activated as draft","hi":"ड्राफ़्ट के रूप में सक्रिय","mr":"मसुदा म्हणून सक्रिय"}'::jsonb)
ON CONFLICT DO NOTHING;
