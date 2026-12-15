-- Phase 4 review fixes (PHASE4_SECURITY_AUDIT / PHASE4_CODE_REVIEW_BACK, 2026-12-15).

-- M14: every "holders of a role" query filters user_roles by role.
CREATE INDEX "user_roles_tenant_id_role_id_idx" ON "user_roles"("tenant_id", "role_id");

-- M4: sync cursors of scoped datasets bind to (scope, users.scope_version) instead of a hash of the whole visible set.
ALTER TABLE "users" ADD COLUMN "scope_version" INTEGER NOT NULL DEFAULT 1;

-- M16: the organization policy has its own optimistic version (unrelated config changes no longer conflict).
ALTER TABLE "tenants" ADD COLUMN "policy_version" INTEGER NOT NULL DEFAULT 1;

-- M5: any-of permission gates (sync push / pull + navigation share them) and navigation surfaces are platform data.
CREATE TABLE "permission_gates" (
    "key" TEXT NOT NULL,
    "any_of" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "description" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "permission_gates_pkey" PRIMARY KEY ("key")
);
REVOKE INSERT, UPDATE, DELETE ON TABLE "permission_gates" FROM beatplan_app;
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.customers', ARRAY['customer.record.view', 'customer.field.create', 'visit.record.create']::TEXT[], 'Outlets list / customers pull'),
  ('mobile.visits', ARRAY['visit.record.view', 'visit.record.create']::TEXT[], 'Today / visits pull'),
  ('mobile.attendance', ARRAY['att.record.view', 'att.record.mark']::TEXT[], 'Attendance / pull'),
  ('mobile.customer.create', ARRAY['customer.field.create', 'customer.record.create']::TEXT[], 'Add outlet (push CREATE)'),
  ('mobile.customer.edit', ARRAY['customer.record.edit', 'customer.field.create']::TEXT[], 'Edit outlet (push UPDATE / DELETE / ACTION)'),
  ('mobile.visit.create', ARRAY['visit.record.create', 'visit.unplanned.create']::TEXT[], 'Start a visit (push CREATE)'),
  ('mobile.visit.edit', ARRAY['visit.record.create']::TEXT[], 'Visit steps (push UPDATE / ACTION)'),
  ('mobile.attendance.mark', ARRAY['att.record.mark']::TEXT[], 'Mark attendance (push)')
ON CONFLICT ("key") DO NOTHING;

CREATE TABLE "navigation_surfaces" (
    "key" TEXT NOT NULL,
    "access_permission_key" TEXT NOT NULL,
    "max_items" INTEGER,
    "overflow_surface" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "navigation_surfaces_pkey" PRIMARY KEY ("key")
);
REVOKE INSERT, UPDATE, DELETE ON TABLE "navigation_surfaces" FROM beatplan_app;
INSERT INTO "navigation_surfaces" ("key", "access_permission_key", "max_items", "overflow_surface", "sort_order") VALUES
  ('WEB_ORG', 'portal.org.access', NULL, NULL, 10),
  ('WEB_MANAGER', 'portal.manager.access', NULL, NULL, 20),
  ('WEB_EMPLOYEE', 'portal.employee.access', NULL, NULL, 30),
  ('MOBILE_TAB', 'portal.mobile.access', 4, 'MOBILE_DRAWER', 40),
  ('MOBILE_DRAWER', 'portal.mobile.access', NULL, NULL, 50)
ON CONFLICT ("key") DO NOTHING;

-- The surface list is the table now (no CHECK copy of it).
ALTER TABLE "navigation_items" DROP CONSTRAINT IF EXISTS "navigation_items_surface_check";
ALTER TABLE "navigation_items" ADD CONSTRAINT "navigation_items_surface_fkey"
  FOREIGN KEY ("surface") REFERENCES "navigation_surfaces"("key");
ALTER TABLE "navigation_items" ADD COLUMN "gate_key" TEXT;
ALTER TABLE "navigation_items" ADD CONSTRAINT "navigation_items_gate_key_fkey"
  FOREIGN KEY ("gate_key") REFERENCES "permission_gates"("key");
UPDATE "navigation_items" SET "gate_key" = 'mobile.visits', "permission_keys" = ARRAY[]::TEXT[]
  WHERE "surface" = 'MOBILE_TAB' AND "key" = 'today';
UPDATE "navigation_items" SET "gate_key" = 'mobile.customers', "permission_keys" = ARRAY[]::TEXT[]
  WHERE "surface" = 'MOBILE_TAB' AND "key" = 'outlets';
UPDATE "navigation_items" SET "gate_key" = 'mobile.attendance', "permission_keys" = ARRAY[]::TEXT[]
  WHERE "surface" = 'MOBILE_DRAWER' AND "key" = 'attendance';

-- L3: same-state edits are rows of the state machine; M8: plan / module change recalculation.
INSERT INTO "role_status_transitions" ("from_status", "to_status", "action", "labels") VALUES
  ('DRAFT', 'DRAFT', 'permissions_changed', '{"en":"Edited","hi":"संपादित","mr":"संपादित"}'::jsonb),
  ('PENDING_CHANNEL_CONFIRMATION', 'PENDING_CHANNEL_CONFIRMATION', 'permissions_changed', '{"en":"Edited","hi":"संपादित","mr":"संपादित"}'::jsonb),
  ('ACTIVE', 'ACTIVE', 'permissions_changed', '{"en":"Edited","hi":"संपादित","mr":"संपादित"}'::jsonb),
  ('RECONFIRMATION_REQUIRED', 'RECONFIRMATION_REQUIRED', 'permissions_changed', '{"en":"Edited","hi":"संपादित","mr":"संपादित"}'::jsonb),
  ('INACTIVE', 'INACTIVE', 'permissions_changed', '{"en":"Edited","hi":"संपादित","mr":"संपादित"}'::jsonb),
  ('ACTIVE', 'RECONFIRMATION_REQUIRED', 'modules_changed', '{"en":"Plan changed, channel to reconfirm","hi":"प्लान बदला, चैनल की पुनः पुष्टि","mr":"प्लॅन बदलला, चॅनेल पुन्हा पुष्टी"}'::jsonb),
  ('RECONFIRMATION_REQUIRED', 'ACTIVE', 'modules_changed', '{"en":"Plan changed, channel back to confirmed","hi":"प्लान बदला, चैनल पुष्टि पर वापस","mr":"प्लॅन बदलला, चॅनेल पुष्टीवर परत"}'::jsonb)
ON CONFLICT DO NOTHING;

-- M10: policy_fields is the one upper bound of the device limit (the Phase 1–3 security policy allowed 20).
UPDATE "policy_fields" SET "max_value" = 20 WHERE "path" = 'device.maxDevicesPerUser';
