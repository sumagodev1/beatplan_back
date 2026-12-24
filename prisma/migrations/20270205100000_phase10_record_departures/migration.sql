-- Phase 10 review M1: a custom record whose owner changes away from a person must leave that person's phone (sync
-- dataset entity_records sends a tombstone). One row per (record, former owner), written by a trigger on every owner
-- change (records API, phone sync, employee transfer / hand-over); the pull reads it as "was visible to me".
CREATE TABLE IF NOT EXISTS "entity_record_departures" (
  "tenant_id" UUID NOT NULL,
  "record_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "left_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "entity_record_departures_pkey" PRIMARY KEY ("tenant_id", "user_id", "record_id")
);
CREATE INDEX IF NOT EXISTS "entity_record_departures_record_idx" ON "entity_record_departures"("tenant_id", "record_id");
ALTER TABLE "entity_record_departures" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "entity_record_departures" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy ON "entity_record_departures";
CREATE POLICY tenant_isolation_policy ON "entity_record_departures"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE ON "entity_record_departures" TO beatplan_app;

CREATE OR REPLACE FUNCTION entity_record_owner_departure() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.owner_user_id IS NOT NULL AND OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id THEN
    INSERT INTO entity_record_departures (tenant_id, record_id, user_id, left_at)
    VALUES (OLD.tenant_id, OLD.id, OLD.owner_user_id, now())
    ON CONFLICT (tenant_id, user_id, record_id) DO UPDATE SET left_at = EXCLUDED.left_at;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS entity_records_owner_departure ON "entity_records";
CREATE TRIGGER entity_records_owner_departure AFTER UPDATE OF owner_user_id ON "entity_records"
  FOR EACH ROW EXECUTE FUNCTION entity_record_owner_departure();
