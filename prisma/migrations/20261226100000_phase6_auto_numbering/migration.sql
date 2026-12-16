-- Phase 6 audit additions (2026-12-16, PHASE6_CONTRACT §11.9, P6-B7 / S01-542 / A2.3): auto-numbering of entity
-- records. One counter row per organization, entity and period (period_key 'ALL' | 'Y2026' | 'M2026-12'); the API locks
-- the row FOR UPDATE inside the record-create transaction, so parallel creates never share a number and a rolled-back
-- create gives its number back.
CREATE TABLE "entity_number_counters" (
  "id"         UUID           NOT NULL,
  "tenant_id"  UUID           NOT NULL,
  "entity_key" TEXT           NOT NULL,
  "period_key" TEXT           NOT NULL,
  "last_value" BIGINT         NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "entity_number_counters_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "entity_number_counters_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  CONSTRAINT "entity_number_counters_value_chk" CHECK ("last_value" >= 0)
);
CREATE UNIQUE INDEX "entity_number_counters_tenant_id_entity_key_period_key_key"
  ON "entity_number_counters"("tenant_id", "entity_key", "period_key");
ALTER TABLE "entity_number_counters" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "entity_number_counters" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "entity_number_counters"
  USING ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK ("tenant_id" = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
-- Counters only move forward: no DELETE for the API role.
GRANT SELECT, INSERT, UPDATE ON "entity_number_counters" TO beatplan_app;
