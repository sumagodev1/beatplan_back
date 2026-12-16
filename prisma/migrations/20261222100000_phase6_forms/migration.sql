-- Phase 6 module 4 (PHASE6_CONTRACT §3, §11.4): form definitions, append-only versions and submissions.

CREATE TABLE "form_definitions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "description" JSONB NOT NULL DEFAULT '{}',
    "purpose" TEXT NOT NULL DEFAULT 'custom',
    "entity_key" TEXT,
    "status" "DynamicEntityStatus" NOT NULL DEFAULT 'DRAFT',
    "published_version" INTEGER,
    "draft" JSONB NOT NULL DEFAULT '{}',
    "draft_dirty" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "form_definitions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "form_definitions_key_chk" CHECK ("key" ~ '^[a-z][a-z0-9_]{1,63}$'),
    CONSTRAINT "form_definitions_purpose_chk" CHECK ("purpose" IN ('custom', 'visit', 'task', 'claim', 'entity')),
    CONSTRAINT "form_definitions_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "form_definitions_tenant_id_id_key" ON "form_definitions"("tenant_id", "id");
CREATE UNIQUE INDEX "form_definitions_tenant_id_key_key" ON "form_definitions"("tenant_id", "key");

CREATE TABLE "form_versions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "form_id" UUID NOT NULL,
    "form_key" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "schema" JSONB NOT NULL,
    "published_by" UUID,
    "reason" TEXT NOT NULL,
    "published_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "form_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "form_versions_form_fk" FOREIGN KEY ("tenant_id", "form_id") REFERENCES "form_definitions"("tenant_id", "id")
);
CREATE UNIQUE INDEX "form_versions_tenant_id_form_key_version_key" ON "form_versions"("tenant_id", "form_key", "version");

CREATE TABLE "form_submissions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "form_key" TEXT NOT NULL,
    "form_version" INTEGER NOT NULL,
    "entity_key" TEXT,
    "record_id" UUID,
    "customer_id" UUID,
    "data" JSONB NOT NULL DEFAULT '{}',
    "submitted_by" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "client_time" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "form_submissions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "form_submissions_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "form_submissions_tenant_id_operation_id_key" ON "form_submissions"("tenant_id", "operation_id");
CREATE INDEX "form_submissions_tenant_id_form_key_created_at_idx" ON "form_submissions"("tenant_id", "form_key", "created_at");
CREATE INDEX "form_submissions_tenant_id_record_id_idx" ON "form_submissions"("tenant_id", "record_id");

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['form_definitions', 'form_versions', 'form_submissions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "form_definitions", "form_versions", "form_submissions" TO beatplan_app;
-- Published versions and submissions are history: append-only for the API role.
REVOKE UPDATE, DELETE ON TABLE "form_versions" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "form_submissions" FROM beatplan_app;

INSERT INTO "feature_catalogue" ("key", "kind", "category", "labels", "unit", "sort_order", "updated_at") VALUES
  ('max_forms', 'LIMIT', 'LIMIT', '{"en":"Custom forms"}'::jsonb, 'forms',
   (SELECT COALESCE(max("sort_order"), 0) + 1 FROM "feature_catalogue"), CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "plan_entitlements" ("id", "plan_id", "feature_key", "enabled", "limit_value")
SELECT gen_random_uuid(), p."id", 'max_forms', true,
       CASE p."key" WHEN 'PROFESSIONAL' THEN 50 WHEN 'ENTERPRISE' THEN NULL ELSE 0 END
  FROM "subscription_plans" p
 WHERE NOT EXISTS (SELECT 1 FROM "plan_entitlements" e WHERE e."plan_id" = p."id" AND e."feature_key" = 'max_forms');
