-- Phase 6 module 3 (PHASE6_CONTRACT §2, §11.3): Entity Engine, custom fields, generated tenant permissions, data jobs.
-- Every new table: tenant_id + FORCE RLS + tenant_isolation_policy; published versions are append-only for the API role.

CREATE TYPE "DynamicEntityStatus" AS ENUM ('DRAFT', 'ACTIVE', 'INACTIVE');
CREATE TYPE "DataJobStatus" AS ENUM ('QUEUED', 'RUNNING', 'DONE', 'FAILED');

ALTER TABLE "customers" ADD COLUMN "custom_data" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "users" ADD COLUMN "custom_data" JSONB NOT NULL DEFAULT '{}';

CREATE TABLE "dynamic_entities" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "plural_labels" JSONB NOT NULL DEFAULT '{}',
    "icon" TEXT,
    "status" "DynamicEntityStatus" NOT NULL DEFAULT 'DRAFT',
    "published_version" INTEGER,
    "draft" JSONB NOT NULL DEFAULT '{}',
    "draft_dirty" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "dynamic_entities_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "dynamic_entities_key_chk" CHECK ("key" ~ '^[a-z][a-z0-9_]{1,39}$'),
    CONSTRAINT "dynamic_entities_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "dynamic_entities_tenant_id_id_key" ON "dynamic_entities"("tenant_id", "id");
CREATE UNIQUE INDEX "dynamic_entities_tenant_id_key_key" ON "dynamic_entities"("tenant_id", "key");

CREATE TABLE "dynamic_entity_versions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "entity_id" UUID NOT NULL,
    "entity_key" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "definition" JSONB NOT NULL,
    "published_by" UUID,
    "reason" TEXT NOT NULL,
    "published_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "dynamic_entity_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "dynamic_entity_versions_entity_fk" FOREIGN KEY ("tenant_id", "entity_id") REFERENCES "dynamic_entities"("tenant_id", "id")
);
CREATE UNIQUE INDEX "dynamic_entity_versions_tenant_id_entity_key_version_key" ON "dynamic_entity_versions"("tenant_id", "entity_key", "version");

CREATE TABLE "entity_records" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "entity_key" TEXT NOT NULL,
    "entity_version" INTEGER NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "data" JSONB NOT NULL DEFAULT '{}',
    "search_text" TSVECTOR,
    "node_id" UUID,
    "owner_user_id" UUID,
    "workflow_key" TEXT,
    "workflow_version" INTEGER,
    "state_key" TEXT,
    "pending_approval_request_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),
    CONSTRAINT "entity_records_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "entity_records_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "entity_records_tenant_id_id_key" ON "entity_records"("tenant_id", "id");
-- Keyset list of live records (newest change first)
CREATE INDEX "entity_records_list_idx" ON "entity_records"("tenant_id", "entity_key", "updated_at" DESC, "id" DESC) WHERE "deleted_at" IS NULL;
CREATE INDEX "entity_records_owner_idx" ON "entity_records"("tenant_id", "entity_key", "owner_user_id") WHERE "deleted_at" IS NULL;
CREATE INDEX "entity_records_node_idx" ON "entity_records"("tenant_id", "entity_key", "node_id") WHERE "deleted_at" IS NULL AND "node_id" IS NOT NULL;
CREATE INDEX "entity_records_state_idx" ON "entity_records"("tenant_id", "entity_key", "state_key") WHERE "deleted_at" IS NULL;
CREATE INDEX "entity_records_data_gin" ON "entity_records" USING GIN ("data" jsonb_path_ops);
CREATE INDEX "entity_records_search_gin" ON "entity_records" USING GIN ("search_text");

CREATE TABLE "entity_record_unique_keys" (
    "tenant_id" UUID NOT NULL,
    "entity_key" TEXT NOT NULL,
    "field_key" TEXT NOT NULL,
    "value_norm" TEXT NOT NULL,
    "record_id" UUID NOT NULL,
    CONSTRAINT "entity_record_unique_keys_pkey" PRIMARY KEY ("tenant_id", "entity_key", "field_key", "value_norm"),
    CONSTRAINT "entity_record_unique_keys_record_fk" FOREIGN KEY ("tenant_id", "record_id") REFERENCES "entity_records"("tenant_id", "id") ON DELETE CASCADE
);
CREATE INDEX "entity_record_unique_keys_tenant_id_record_id_idx" ON "entity_record_unique_keys"("tenant_id", "record_id");

CREATE TABLE "entity_relations" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "entity_key" TEXT NOT NULL,
    "relation_key" TEXT NOT NULL,
    "from_record_id" UUID NOT NULL,
    "to_id" UUID NOT NULL,
    "target" TEXT NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),
    CONSTRAINT "entity_relations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "entity_relations_from_fk" FOREIGN KEY ("tenant_id", "from_record_id") REFERENCES "entity_records"("tenant_id", "id")
);
CREATE INDEX "entity_relations_tenant_id_from_record_id_idx" ON "entity_relations"("tenant_id", "from_record_id");
CREATE INDEX "entity_relations_tenant_id_to_id_idx" ON "entity_relations"("tenant_id", "to_id");
CREATE UNIQUE INDEX "entity_relations_live_uq" ON "entity_relations"("tenant_id", "from_record_id", "relation_key", "to_id") WHERE "deleted_at" IS NULL;

CREATE TABLE "custom_field_schemas" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "target" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "schema" JSONB NOT NULL,
    "published_by" UUID,
    "reason" TEXT NOT NULL,
    "published_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "custom_field_schemas_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "custom_field_schemas_target_chk" CHECK ("target" IN ('customer', 'user', 'visit', 'task', 'claim', 'plan')),
    CONSTRAINT "custom_field_schemas_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "custom_field_schemas_tenant_id_target_version_key" ON "custom_field_schemas"("tenant_id", "target", "version");

CREATE TABLE "tenant_permissions" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "entity_key" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "group_key" TEXT NOT NULL DEFAULT 'records',
    "module_key" TEXT DEFAULT 'dynamic_entities',
    "labels" JSONB NOT NULL DEFAULT '{}',
    "channel" TEXT NOT NULL,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tenant_permissions_pkey" PRIMARY KEY ("id"),
    -- generated keys only (a tenant can never shadow a platform key)
    CONSTRAINT "tenant_permissions_key_chk" CHECK ("key" ~ '^entity\.[a-z][a-z0-9_]{1,39}\.(view|create|update|delete|export|import)$'),
    CONSTRAINT "tenant_permissions_channel_chk" CHECK ("channel" IN ('WEB', 'MOBILE', 'BOTH')),
    CONSTRAINT "tenant_permissions_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE UNIQUE INDEX "tenant_permissions_tenant_id_key_key" ON "tenant_permissions"("tenant_id", "key");

CREATE TABLE "data_jobs" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "entity_key" TEXT NOT NULL,
    "status" "DataJobStatus" NOT NULL DEFAULT 'QUEUED',
    "dry_run" BOOLEAN NOT NULL DEFAULT true,
    "result" JSONB NOT NULL DEFAULT '{}',
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(3),
    CONSTRAINT "data_jobs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "data_jobs_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);
CREATE INDEX "data_jobs_tenant_id_entity_key_created_at_idx" ON "data_jobs"("tenant_id", "entity_key", "created_at");

-- ───────────────────────────── RLS ─────────────────────────────
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['dynamic_entities', 'dynamic_entity_versions', 'entity_records', 'entity_record_unique_keys',
                           'entity_relations', 'custom_field_schemas', 'tenant_permissions', 'data_jobs'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "dynamic_entities", "dynamic_entity_versions", "entity_records",
  "entity_record_unique_keys", "entity_relations", "custom_field_schemas", "tenant_permissions", "data_jobs" TO beatplan_app;
-- Published definitions are history: append-only for the API role.
REVOKE UPDATE, DELETE ON TABLE "dynamic_entity_versions" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "custom_field_schemas" FROM beatplan_app;
-- Records are soft-deleted only.
REVOKE DELETE ON TABLE "entity_records" FROM beatplan_app;

-- ───────────────────────────── catalogue rows ─────────────────────────────
-- Permission groups (generated: scripts/gen-rbac-sql.ts groups) — adds `records`, keeps the seed order.
INSERT INTO "permission_groups" ("key", "labels", "sort_order", "updated_at") VALUES
  ('portal', '{"en":"Portal access","hi":"पोर्टल एक्सेस","mr":"पोर्टल प्रवेश"}'::jsonb, 10, CURRENT_TIMESTAMP),
  ('org', '{"en":"Organization configuration","hi":"संगठन कॉन्फ़िगरेशन","mr":"संस्था संरचना"}'::jsonb, 20, CURRENT_TIMESTAMP),
  ('employee', '{"en":"Employees, roles & devices","hi":"कर्मचारी, भूमिकाएँ और डिवाइस","mr":"कर्मचारी, भूमिका आणि डिव्हाइस"}'::jsonb, 30, CURRENT_TIMESTAMP),
  ('hierarchy', '{"en":"Hierarchy engine","hi":"पदानुक्रम इंजन","mr":"पदानुक्रम इंजिन"}'::jsonb, 40, CURRENT_TIMESTAMP),
  ('studio', '{"en":"Metadata studio","hi":"मेटाडेटा स्टूडियो","mr":"मेटाडेटा स्टुडिओ"}'::jsonb, 50, CURRENT_TIMESTAMP),
  ('records', '{"en":"Custom records","hi":"कस्टम रिकॉर्ड","mr":"कस्टम नोंदी"}'::jsonb, 60, CURRENT_TIMESTAMP),
  ('customer', '{"en":"Territory & customers","hi":"क्षेत्र और ग्राहक","mr":"क्षेत्र आणि ग्राहक"}'::jsonb, 70, CURRENT_TIMESTAMP),
  ('bpl', '{"en":"Beat plans","hi":"बीट प्लान","mr":"बीट प्लॅन"}'::jsonb, 80, CURRENT_TIMESTAMP),
  ('gps', '{"en":"GPS & live location","hi":"GPS और लाइव लोकेशन","mr":"GPS आणि थेट स्थान"}'::jsonb, 90, CURRENT_TIMESTAMP),
  ('att', '{"en":"Attendance & leave","hi":"उपस्थिति और छुट्टी","mr":"उपस्थिती आणि रजा"}'::jsonb, 100, CURRENT_TIMESTAMP),
  ('visit', '{"en":"Visits","hi":"विज़िट","mr":"भेटी"}'::jsonb, 110, CURRENT_TIMESTAMP),
  ('task', '{"en":"Tasks & activities","hi":"कार्य और गतिविधियाँ","mr":"कामे आणि उपक्रम"}'::jsonb, 120, CURRENT_TIMESTAMP),
  ('exp', '{"en":"Expenses & claims","hi":"खर्च और दावे","mr":"खर्च आणि दावे"}'::jsonb, 130, CURRENT_TIMESTAMP),
  ('approval', '{"en":"Approvals","hi":"अनुमोदन","mr":"मंजुरी"}'::jsonb, 140, CURRENT_TIMESTAMP),
  ('report', '{"en":"Insights & reports","hi":"इनसाइट और रिपोर्ट","mr":"माहिती आणि अहवाल"}'::jsonb, 150, CURRENT_TIMESTAMP),
  ('notify', '{"en":"Notifications","hi":"सूचनाएँ","mr":"सूचना"}'::jsonb, 160, CURRENT_TIMESTAMP),
  ('integration', '{"en":"Integrations","hi":"इंटीग्रेशन","mr":"एकत्रीकरण"}'::jsonb, 170, CURRENT_TIMESTAMP),
  ('audit', '{"en":"Audit","hi":"ऑडिट","mr":"लेखापरीक्षण"}'::jsonb, 180, CURRENT_TIMESTAMP),
  ('platform', '{"en":"Platform administration","hi":"प्लेटफ़ॉर्म प्रशासन","mr":"प्लॅटफॉर्म प्रशासन"}'::jsonb, 190, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO UPDATE SET "labels" = EXCLUDED."labels", "sort_order" = EXCLUDED."sort_order";

INSERT INTO "feature_catalogue" ("key", "kind", "category", "labels", "unit", "sort_order", "updated_at") VALUES
  ('max_custom_entities', 'LIMIT', 'LIMIT', '{"en":"Custom entities"}'::jsonb, 'entities',
   (SELECT COALESCE(max("sort_order"), 0) + 1 FROM "feature_catalogue"), CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "plan_entitlements" ("id", "plan_id", "feature_key", "enabled", "limit_value")
SELECT gen_random_uuid(), p."id", 'max_custom_entities', true,
       CASE p."key" WHEN 'PROFESSIONAL' THEN 20 WHEN 'ENTERPRISE' THEN NULL ELSE 0 END
  FROM "subscription_plans" p
 WHERE NOT EXISTS (SELECT 1 FROM "plan_entitlements" e WHERE e."plan_id" = p."id" AND e."feature_key" = 'max_custom_entities');
