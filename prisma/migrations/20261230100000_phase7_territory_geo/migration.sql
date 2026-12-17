-- Phase 7 module 4 (PHASE7_CONTRACT §3): territory boundaries (+ append-only history) and geofences.

-- CreateTable
CREATE TABLE "territory_boundaries" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "node_id" UUID NOT NULL,
    "geometry" JSONB NOT NULL,
    "source" TEXT NOT NULL,
    "vertex_count" INTEGER NOT NULL,
    "area_km2" DOUBLE PRECISION NOT NULL,
    "min_lat" DOUBLE PRECISION NOT NULL,
    "min_lng" DOUBLE PRECISION NOT NULL,
    "max_lat" DOUBLE PRECISION NOT NULL,
    "max_lng" DOUBLE PRECISION NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "territory_boundaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "territory_boundary_history" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "node_id" UUID NOT NULL,
    "boundary_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "action" TEXT NOT NULL,
    "geometry" JSONB,
    "vertex_count" INTEGER,
    "reason" TEXT NOT NULL,
    "actor_user_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "territory_boundary_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "geofences" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "shape" TEXT NOT NULL,
    "center_lat" DOUBLE PRECISION,
    "center_lng" DOUBLE PRECISION,
    "radius_m" INTEGER,
    "geometry" JSONB,
    "min_lat" DOUBLE PRECISION NOT NULL,
    "min_lng" DOUBLE PRECISION NOT NULL,
    "max_lat" DOUBLE PRECISION NOT NULL,
    "max_lng" DOUBLE PRECISION NOT NULL,
    "customer_id" UUID,
    "territory_node_id" UUID,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_by" UUID,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMPTZ(3),

    CONSTRAINT "geofences_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "territory_boundaries_tenant_id_min_lat_max_lat_idx" ON "territory_boundaries"("tenant_id", "min_lat", "max_lat");

-- CreateIndex
CREATE UNIQUE INDEX "territory_boundaries_tenant_id_id_key" ON "territory_boundaries"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "territory_boundary_history_tenant_id_node_id_created_at_idx" ON "territory_boundary_history"("tenant_id", "node_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "territory_boundary_history_tenant_id_id_key" ON "territory_boundary_history"("tenant_id", "id");

-- CreateIndex
CREATE INDEX "geofences_tenant_id_min_lat_max_lat_idx" ON "geofences"("tenant_id", "min_lat", "max_lat");

-- CreateIndex
CREATE INDEX "geofences_tenant_id_customer_id_idx" ON "geofences"("tenant_id", "customer_id");

-- CreateIndex
CREATE INDEX "geofences_tenant_id_updated_at_id_idx" ON "geofences"("tenant_id", "updated_at", "id");

-- CreateIndex
CREATE UNIQUE INDEX "geofences_tenant_id_id_key" ON "geofences"("tenant_id", "id");


-- ───────────────────────────── constraints ─────────────────────────────
ALTER TABLE "territory_boundaries"
  ADD CONSTRAINT "territory_boundaries_node_fk" FOREIGN KEY ("tenant_id", "node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "territory_boundaries_source_chk" CHECK ("source" IN ('GEOJSON', 'KML', 'DRAWN')),
  ADD CONSTRAINT "territory_boundaries_bbox_chk" CHECK ("min_lat" <= "max_lat" AND "min_lng" <= "max_lng");
-- One live boundary per node.
CREATE UNIQUE INDEX "territory_boundaries_node_live_key" ON "territory_boundaries"("tenant_id", "node_id") WHERE "deleted_at" IS NULL;
ALTER TABLE "territory_boundary_history"
  ADD CONSTRAINT "territory_boundary_history_node_fk" FOREIGN KEY ("tenant_id", "node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "territory_boundary_history_boundary_fk" FOREIGN KEY ("tenant_id", "boundary_id") REFERENCES "territory_boundaries"("tenant_id", "id") ON DELETE CASCADE,
  ADD CONSTRAINT "territory_boundary_history_action_chk" CHECK ("action" IN ('SAVED', 'REMOVED'));
ALTER TABLE "geofences"
  ADD CONSTRAINT "geofences_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "geofences_customer_fk" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id"),
  ADD CONSTRAINT "geofences_node_fk" FOREIGN KEY ("tenant_id", "territory_node_id") REFERENCES "hierarchy_nodes"("tenant_id", "id")
    ON DELETE SET NULL ("territory_node_id"),
  ADD CONSTRAINT "geofences_shape_chk" CHECK (
    ("shape" = 'CIRCLE' AND "center_lat" IS NOT NULL AND "center_lng" IS NOT NULL AND "radius_m" BETWEEN 50 AND 5000)
    OR ("shape" = 'POLYGON' AND "geometry" IS NOT NULL));
CREATE UNIQUE INDEX "geofences_code_live_key" ON "geofences"("tenant_id", lower("code")) WHERE "deleted_at" IS NULL;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['territory_boundaries', 'territory_boundary_history', 'geofences'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_policy ON %I USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)',
      t);
  END LOOP;
END
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "territory_boundaries", "territory_boundary_history", "geofences" TO beatplan_app;
-- Boundaries and geofences are soft-deleted; boundary history is append-only.
REVOKE DELETE ON TABLE "territory_boundaries", "geofences" FROM beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "territory_boundary_history" FROM beatplan_app;

-- ───────────────────────────── organization profile (tenant side, I.2) ─────────────────────────────
ALTER TABLE "tenants" ADD COLUMN "tax_id" TEXT, ADD COLUMN "website" TEXT,
  ADD COLUMN "profile_version" INTEGER NOT NULL DEFAULT 1;
