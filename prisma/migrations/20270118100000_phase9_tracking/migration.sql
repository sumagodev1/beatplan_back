-- Phase 9 module 5 (PHASE9_CONTRACT §5): GPS tracking — disclosure texts by version + append-only consent log (policy
-- hash), location samples partitioned by month, latest position, daily summaries, geofence events, tracking alerts,
-- append-only location access audit; 6 gps policy fields; gate mobile.tracking.
-- Also: append-only grants for attendance_events / leave_accruals and no DELETE on correction / leave tables (the
-- default privileges grant every table SELECT, INSERT, UPDATE, DELETE).

REVOKE UPDATE, DELETE ON "attendance_events", "leave_accruals" FROM beatplan_app;
REVOKE DELETE ON "attendance_corrections", "leave_requests", "leave_balances" FROM beatplan_app;

-- ───────────────────────────── location_disclosures (platform) ─────────────────────────────
CREATE TABLE "location_disclosures" (
  "version" TEXT NOT NULL,
  "texts" JSONB NOT NULL DEFAULT '{}',
  "published_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "location_disclosures_pkey" PRIMARY KEY ("version")
);
REVOKE INSERT, UPDATE, DELETE ON "location_disclosures" FROM beatplan_app;
GRANT SELECT ON "location_disclosures" TO beatplan_app;
INSERT INTO "location_disclosures" ("version", "texts")
SELECT COALESCE((SELECT "value" #>> '{}' FROM "platform_settings" WHERE "key" = 'location_disclosure.current_version'), '2026-12-v1'),
       jsonb_build_object(
         'en', 'Beatplan collects your location while you are checked in and inside your organization''s tracking hours, even when the app is closed or not in use, to record visits, travel distance and attendance. Location is never collected outside your work window.',
         'hi', 'बीटप्लान आपकी लोकेशन केवल चेक-इन के दौरान और आपके संगठन के ट्रैकिंग समय में लेता है, ऐप बंद होने पर भी, ताकि विज़िट, यात्रा दूरी और उपस्थिति दर्ज हो सके। काम के समय के बाहर लोकेशन कभी नहीं ली जाती।',
         'mr', 'बीटप्लॅन तुमचे स्थान फक्त चेक-इन असताना आणि संस्थेच्या ट्रॅकिंग वेळेत घेते, अ‍ॅप बंद असतानाही, जेणेकरून भेटी, प्रवास अंतर आणि उपस्थिती नोंदवता येईल. कामाच्या वेळेबाहेर स्थान कधीही घेतले जात नाही.')
ON CONFLICT DO NOTHING;

-- ───────────────────────────── location_disclosure_acceptances (append-only) ─────────────────────────────
CREATE TABLE "location_disclosure_acceptances" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "disclosure_version" TEXT NOT NULL,
  "policy_hash" TEXT NOT NULL,
  "accepted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "device_id" UUID,
  "app_version" TEXT,
  "ip" TEXT,
  CONSTRAINT "location_disclosure_acceptances_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "location_disclosure_acceptances_tenant_id_user_id_accepted_at_idx" ON "location_disclosure_acceptances"("tenant_id", "user_id", "accepted_at");
ALTER TABLE "location_disclosure_acceptances" ADD CONSTRAINT "location_disclosure_acceptances_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- ───────────────────────────── location_samples (partitioned by month on recorded_on) ─────────────────────────────
CREATE TABLE "location_samples" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "recorded_at" TIMESTAMPTZ(3) NOT NULL,
  "recorded_on" DATE NOT NULL,
  "lat" DOUBLE PRECISION NOT NULL,
  "lng" DOUBLE PRECISION NOT NULL,
  "accuracy_m" DOUBLE PRECISION,
  "altitude_m" DOUBLE PRECISION,
  "speed_mps" DOUBLE PRECISION,
  "heading_deg" DOUBLE PRECISION,
  "battery_pct" INTEGER,
  "is_mock" BOOLEAN NOT NULL DEFAULT false,
  "low_accuracy" BOOLEAN NOT NULL DEFAULT false,
  "provider" TEXT,
  "activity" TEXT,
  "trigger" TEXT,
  "batch_id" TEXT,
  "device_id" UUID,
  "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "location_samples_pkey" PRIMARY KEY ("recorded_on", "id")
) PARTITION BY RANGE ("recorded_on");
CREATE INDEX "location_samples_tenant_id_user_id_recorded_at_idx" ON "location_samples"("tenant_id", "user_id", "recorded_at");
-- one sample per employee and instant (re-sent batches are counted as duplicates)
CREATE UNIQUE INDEX "location_samples_user_instant_key" ON "location_samples"("tenant_id", "user_id", "recorded_on", "recorded_at");
-- rows outside every monthly partition land here instead of failing the batch (the job creates months ahead)
CREATE TABLE "location_samples_default" PARTITION OF "location_samples" DEFAULT;
REVOKE ALL ON "location_samples_default" FROM beatplan_app;
ALTER TABLE "location_samples_default" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "location_samples_default" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "location_samples_default"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Partitions are created / dropped by the owner (the API role is not the owner): SECURITY DEFINER, fixed search_path.
-- The API reaches the rows only through the parent (RLS + FORCE on the parent); partitions are revoked from it.
CREATE FUNCTION ensure_location_partitions(p_from DATE, p_months INTEGER)
  RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  m DATE := date_trunc('month', p_from)::date;
  n INTEGER := 0;
  name TEXT;
BEGIN
  IF p_months < 1 OR p_months > 24 THEN
    RAISE EXCEPTION 'ensure_location_partitions: months out of range';
  END IF;
  FOR k IN 0 .. p_months - 1 LOOP
    name := 'location_samples_p' || to_char(m, 'YYYYMM');
    IF to_regclass(name) IS NULL THEN
      BEGIN
        EXECUTE format('CREATE TABLE %I PARTITION OF location_samples FOR VALUES FROM (%L) TO (%L)',
                       name, m, (m + INTERVAL '1 month')::date);
        EXECUTE format('REVOKE ALL ON %I FROM beatplan_app', name);
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', name);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', name);
        EXECUTE format($q$CREATE POLICY tenant_isolation_policy ON %I
          USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
          WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$q$, name);
        n := n + 1;
      EXCEPTION WHEN check_violation OR invalid_object_definition THEN
        -- the default partition already holds rows of that month: leave them there
        NULL;
      END;
    END IF;
    m := (m + INTERVAL '1 month')::date;
  END LOOP;
  RETURN n;
END $$;

CREATE FUNCTION drop_location_partitions_before(p_before DATE)
  RETURNS INTEGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
  n INTEGER := 0;
BEGIN
  FOR r IN SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
            WHERE i.inhparent = 'location_samples'::regclass AND c.relname ~ '^location_samples_p[0-9]{6}$' LOOP
    -- a monthly partition whose last day is before p_before
    IF (to_date(substr(r.relname, 19), 'YYYYMM') + INTERVAL '1 month')::date <= p_before THEN
      EXECUTE format('DROP TABLE %I', r.relname);
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION ensure_location_partitions(DATE, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION drop_location_partitions_before(DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ensure_location_partitions(DATE, INTEGER) TO beatplan_app;
GRANT EXECUTE ON FUNCTION drop_location_partitions_before(DATE) TO beatplan_app;
-- months from a year back to two months ahead of the migration (the daily job keeps creating ahead)
SELECT ensure_location_partitions((CURRENT_DATE - INTERVAL '12 months')::date, 15);

-- ───────────────────────────── location_latest ─────────────────────────────
CREATE TABLE "location_latest" (
  "user_id" UUID NOT NULL,
  "tenant_id" UUID NOT NULL,
  "recorded_at" TIMESTAMPTZ(3) NOT NULL,
  "lat" DOUBLE PRECISION NOT NULL,
  "lng" DOUBLE PRECISION NOT NULL,
  "accuracy_m" DOUBLE PRECISION,
  "speed_mps" DOUBLE PRECISION,
  "battery_pct" INTEGER,
  "is_mock" BOOLEAN NOT NULL DEFAULT false,
  "geofence_state" JSONB NOT NULL DEFAULT '[]',
  "offline_since" TIMESTAMPTZ(3),
  "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "location_latest_pkey" PRIMARY KEY ("user_id")
);
CREATE INDEX "location_latest_tenant_id_idx" ON "location_latest"("tenant_id");
ALTER TABLE "location_latest" ADD CONSTRAINT "location_latest_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- ───────────────────────────── location_daily_summaries ─────────────────────────────
CREATE TABLE "location_daily_summaries" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "date" DATE NOT NULL,
  "first_at" TIMESTAMPTZ(3),
  "last_at" TIMESTAMPTZ(3),
  "samples" INTEGER NOT NULL DEFAULT 0,
  "distance_km" DECIMAL(9,3) NOT NULL DEFAULT 0,
  "stops" JSONB NOT NULL DEFAULT '[]',
  "moving_minutes" INTEGER NOT NULL DEFAULT 0,
  "idle_minutes" INTEGER NOT NULL DEFAULT 0,
  "mock_count" INTEGER NOT NULL DEFAULT 0,
  "gaps" JSONB NOT NULL DEFAULT '[]',
  "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "location_daily_summaries_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "location_daily_summaries_tenant_id_user_id_date_key" ON "location_daily_summaries"("tenant_id", "user_id", "date");
ALTER TABLE "location_daily_summaries" ADD CONSTRAINT "location_daily_summaries_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- ───────────────────────────── geofence_events ─────────────────────────────
CREATE TABLE "geofence_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "geofence_id" UUID,
  "customer_id" UUID,
  "name" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "at" TIMESTAMPTZ(3) NOT NULL,
  "lat" DOUBLE PRECISION NOT NULL,
  "lng" DOUBLE PRECISION NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "geofence_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "geofence_events_kind_check" CHECK ("kind" IN ('ENTER', 'EXIT'))
);
CREATE INDEX "geofence_events_tenant_id_user_id_at_idx" ON "geofence_events"("tenant_id", "user_id", "at");
ALTER TABLE "geofence_events" ADD CONSTRAINT "geofence_events_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- ───────────────────────────── tracking_alerts ─────────────────────────────
CREATE TABLE "tracking_alerts" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "kind" TEXT NOT NULL,
  "started_at" TIMESTAMPTZ(3) NOT NULL,
  "ended_at" TIMESTAMPTZ(3),
  "lat" DOUBLE PRECISION,
  "lng" DOUBLE PRECISION,
  "details" JSONB NOT NULL DEFAULT '{}',
  "notified_at" TIMESTAMPTZ(3),
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "tracking_alerts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "tracking_alerts_kind_check" CHECK ("kind" IN ('MOCK_LOCATION', 'OFFLINE', 'GPS_OFF', 'OUTSIDE_TERRITORY'))
);
CREATE INDEX "tracking_alerts_tenant_id_started_at_idx" ON "tracking_alerts"("tenant_id", "started_at");
CREATE INDEX "tracking_alerts_tenant_id_user_id_kind_idx" ON "tracking_alerts"("tenant_id", "user_id", "kind");
-- one open episode per employee and kind
CREATE UNIQUE INDEX "tracking_alerts_one_open" ON "tracking_alerts"("tenant_id", "user_id", "kind") WHERE "ended_at" IS NULL;
ALTER TABLE "tracking_alerts" ADD CONSTRAINT "tracking_alerts_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- ───────────────────────────── location_access_audit (append-only) ─────────────────────────────
CREATE TABLE "location_access_audit" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "tenant_id" UUID NOT NULL,
  "actor_user_id" UUID NOT NULL,
  "subject_user_id" UUID,
  "kind" TEXT NOT NULL,
  "range_from" DATE,
  "range_to" DATE,
  "subjects" INTEGER NOT NULL DEFAULT 1,
  "ip" TEXT,
  "channel" TEXT,
  "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "location_access_audit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "location_access_audit_kind_check" CHECK ("kind" IN ('LIVE_VIEW', 'TIMELINE_VIEW', 'DISTANCE_VIEW', 'DAY_DETAIL', 'EXPORT'))
);
CREATE INDEX "location_access_audit_tenant_id_at_idx" ON "location_access_audit"("tenant_id", "at");
CREATE INDEX "location_access_audit_tenant_id_subject_user_id_at_idx" ON "location_access_audit"("tenant_id", "subject_user_id", "at");

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['location_disclosure_acceptances', 'location_samples', 'location_latest', 'location_daily_summaries',
                           'geofence_events', 'tracking_alerts', 'location_access_audit'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation_policy ON %I
      USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
      WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)$p$, t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, DELETE ON "location_samples" TO beatplan_app;
REVOKE UPDATE ON "location_samples" FROM beatplan_app;
GRANT SELECT, INSERT, UPDATE ON "location_latest", "tracking_alerts" TO beatplan_app;
REVOKE DELETE ON "location_latest", "tracking_alerts" FROM beatplan_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON "location_daily_summaries" TO beatplan_app;
GRANT SELECT, INSERT, DELETE ON "geofence_events" TO beatplan_app;
REVOKE UPDATE ON "geofence_events" FROM beatplan_app;
GRANT SELECT, INSERT ON "location_disclosure_acceptances", "location_access_audit" TO beatplan_app;
REVOKE UPDATE, DELETE ON "location_disclosure_acceptances", "location_access_audit" FROM beatplan_app;

-- ───────────────────────────── policy fields (prisma/seed-policy.ts) ─────────────────────────────
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "sort_order", "is_active", "updated_at") VALUES
  ('gps.offlineAlertMinutes', 'gps', 'number', ARRAY[]::TEXT[], 10, 240, true, 'min', '30'::jsonb, '{"en":"Alert the manager when no location for"}'::jsonb, NULL, false, 710, true, CURRENT_TIMESTAMP),
  ('gps.maxSpeedKmh', 'gps', 'number', ARRAY[]::TEXT[], 30, 500, true, 'km/h', '150'::jsonb, '{"en":"Ignore jumps faster than"}'::jsonb, NULL, false, 720, true, CURRENT_TIMESTAMP),
  ('gps.stopRadiusM', 'gps', 'number', ARRAY[]::TEXT[], 20, 500, true, 'm', '100'::jsonb, '{"en":"Stop radius"}'::jsonb, NULL, false, 730, true, CURRENT_TIMESTAMP),
  ('gps.stopMinMinutes', 'gps', 'number', ARRAY[]::TEXT[], 1, 60, true, 'min', '5'::jsonb, '{"en":"Stop after staying at least"}'::jsonb, NULL, false, 740, true, CURRENT_TIMESTAMP),
  ('gps.rawRetentionDays', 'gps', 'number', ARRAY[]::TEXT[], 7, 365, true, 'days', '90'::jsonb, '{"en":"Keep raw location points for"}'::jsonb, NULL, true, 750, true, CURRENT_TIMESTAMP),
  ('gps.summaryRetentionMonths', 'gps', 'number', ARRAY[]::TEXT[], 1, 36, true, 'months', '13'::jsonb, '{"en":"Keep daily distance summaries for"}'::jsonb, NULL, true, 760, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- ───────────────────────────── gate mobile.tracking ─────────────────────────────
INSERT INTO "permission_gates" ("key", "any_of", "description") VALUES
  ('mobile.tracking', ARRAY['att.record.mark']::TEXT[], 'GPS tracking: config, consent, sample batches (only inside the work window)')
ON CONFLICT ("key") DO UPDATE SET "any_of" = EXCLUDED."any_of", "description" = EXCLUDED."description";
-- every organization re-reads its menu and permissions (served with /auth/me + bootstrap, keyed by authz_version)
UPDATE "tenants" SET "authz_version" = "authz_version" + 1;
