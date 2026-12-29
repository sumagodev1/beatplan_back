-- Map keys (Super Admin: one default, optional own keys per organization) and Google Roads lines for the day timeline.
-- The platform default lives in platform_settings ('maps.default'). Keys are stored sealed (AES-256-GCM, SecretBox).

-- 1. Own keys and the Roads switch of an organization. No row = the default keys, Roads off.
CREATE TABLE "tenant_map_settings" (
    "tenant_id" UUID NOT NULL,
    "web_key_sealed" TEXT,
    "web_key_last4" TEXT,
    "roads_key_sealed" TEXT,
    "roads_key_last4" TEXT,
    "roads_enabled" BOOLEAN NOT NULL DEFAULT false,
    "roads_daily_limit" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tenant_map_settings_pkey" PRIMARY KEY ("tenant_id"),
    CONSTRAINT "tenant_map_settings_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
    CONSTRAINT "tenant_map_settings_limit_check" CHECK ("roads_daily_limit" IS NULL OR "roads_daily_limit" BETWEEN 1 AND 100000)
);

-- 2. An employee's own answer to "may my route be sent to Google": append-only evidence, the last received row counts.
--    "at" = from when it counts: a yes from its receipt, a no from the earlier of the phone's time and its receipt.
CREATE TABLE "route_sharing_consents" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "text_version" TEXT NOT NULL,
    "accepted" BOOLEAN NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
    "device_id" UUID,
    "app_version" TEXT,
    CONSTRAINT "route_sharing_consents_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "route_sharing_consents_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE
);
CREATE INDEX "route_sharing_consents_tenant_id_user_id_received_at_idx" ON "route_sharing_consents"("tenant_id", "user_id", "received_at");

-- 3. The line on the roads of one person and day. Google allows keeping it for 30 days at most (service terms 18.3).
CREATE TABLE "road_paths" (
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "input_hash" TEXT NOT NULL,
    "segments" JSONB NOT NULL DEFAULT '[]',
    "simulated" BOOLEAN NOT NULL DEFAULT false,
    "error_code" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "requested_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "computed_at" TIMESTAMPTZ(3),
    CONSTRAINT "road_paths_pkey" PRIMARY KEY ("tenant_id", "user_id", "date"),
    CONSTRAINT "road_paths_status_check" CHECK ("status" IN ('PENDING', 'READY', 'FAILED', 'LIMIT')),
    CONSTRAINT "road_paths_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE
);
CREATE INDEX "road_paths_tenant_id_status_requested_at_idx" ON "road_paths"("tenant_id", "status", "requested_at");

-- 4. Requests sent to Google per organization and day (the daily limit).
CREATE TABLE "road_usage_daily" (
    "tenant_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "requests" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "road_usage_daily_pkey" PRIMARY KEY ("tenant_id", "date"),
    CONSTRAINT "road_usage_daily_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE
);

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenant_map_settings', 'route_sharing_consents', 'road_paths', 'road_usage_daily'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation_policy ON %I
      USING (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting(''app.current_tenant_id'', true), '''')::uuid)', t);
  END LOOP;
END
$$;
GRANT SELECT, INSERT, UPDATE ON "tenant_map_settings" TO beatplan_app;
GRANT SELECT, INSERT ON "route_sharing_consents" TO beatplan_app;
REVOKE UPDATE, DELETE ON "route_sharing_consents" FROM beatplan_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "road_paths", "road_usage_daily" TO beatplan_app;
