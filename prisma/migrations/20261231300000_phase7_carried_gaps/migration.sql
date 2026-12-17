-- Phase 7 module 7 (PHASE7_CONTRACT §6 carried-in GAPS): entity record location columns (near-me filter), default
-- visit workflow v2 with the exception states (BUILD_GUIDE F.3.3) for organizations still on the seeded v1.

-- AlterTable
ALTER TABLE "entity_records" ADD COLUMN     "lat" DOUBLE PRECISION,
ADD COLUMN     "lng" DOUBLE PRECISION,
ADD COLUMN     "location_accuracy_m" DOUBLE PRECISION,
ADD COLUMN     "location_captured_at" TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "entity_records_tenant_id_entity_key_lat_lng_idx" ON "entity_records"("tenant_id", "entity_key", "lat", "lng");

-- ───────────────────────────── visit workflow v2 ─────────────────────────────
-- Only organizations whose current published visit workflow is the untouched seeded v1 (a studio change is kept).
ALTER TABLE "workflow_definitions" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "workflow_drafts" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE _visit_v2 AS
SELECT w.tenant_id, w.version
  FROM "workflow_definitions" w
 WHERE w.key = 'visit' AND w.is_published
   AND w.definition = '{"states":[{"code":"PLANNED","category":"OPEN","labels":{"en":"Planned","hi":"नियोजित","mr":"नियोजित"}},{"code":"IN_PROGRESS","category":"IN_PROGRESS","labels":{"en":"In progress","hi":"जारी","mr":"सुरू आहे"}},{"code":"COMPLETED","category":"DONE","labels":{"en":"Completed","hi":"पूर्ण","mr":"पूर्ण"}},{"code":"MISSED","category":"CANCELLED","labels":{"en":"Missed","hi":"छूट गई","mr":"चुकलेली"}}],"transitions":[{"from":"PLANNED","to":"IN_PROGRESS","action":"check_in"},{"from":"IN_PROGRESS","to":"COMPLETED","action":"complete"},{"from":"PLANNED","to":"MISSED","action":"mark_missed"}]}'::jsonb
   AND w.version = (SELECT max(x.version) FROM "workflow_definitions" x WHERE x.tenant_id = w.tenant_id AND x.key = 'visit');
UPDATE "workflow_definitions" w SET "is_published" = false
  FROM _visit_v2 t WHERE w.tenant_id = t.tenant_id AND w.key = 'visit' AND w.is_published;
INSERT INTO "workflow_definitions" ("id", "tenant_id", "key", "version", "is_published", "definition", "labels", "reason")
SELECT gen_random_uuid(), t.tenant_id, 'visit', t.version + 1, true, '{"states":[{"code":"PLANNED","category":"OPEN","labels":{"en":"Planned","hi":"नियोजित","mr":"नियोजित"}},{"code":"UNPLANNED","category":"OPEN","labels":{"en":"Unplanned","hi":"अनियोजित","mr":"अनियोजित"}},{"code":"RESCHEDULE_REQUESTED","category":"OPEN","labels":{"en":"Reschedule requested","hi":"पुनर्निर्धारण का अनुरोध","mr":"वेळ बदलण्याची विनंती"}},{"code":"IN_PROGRESS","category":"IN_PROGRESS","labels":{"en":"In progress","hi":"जारी","mr":"सुरू आहे"}},{"code":"COMPLETED","category":"DONE","labels":{"en":"Completed","hi":"पूर्ण","mr":"पूर्ण"}},{"code":"MISSED","category":"CANCELLED","labels":{"en":"Missed","hi":"छूट गई","mr":"चुकलेली"}},{"code":"CANCELLED","category":"CANCELLED","labels":{"en":"Cancelled","hi":"रद्द","mr":"रद्द"}}],"transitions":[{"from":"PLANNED","to":"IN_PROGRESS","action":"check_in"},{"from":"UNPLANNED","to":"IN_PROGRESS","action":"check_in"},{"from":"RESCHEDULE_REQUESTED","to":"IN_PROGRESS","action":"check_in"},{"from":"IN_PROGRESS","to":"COMPLETED","action":"complete"},{"from":"PLANNED","to":"MISSED","action":"mark_missed"},{"from":"PLANNED","to":"RESCHEDULE_REQUESTED","action":"request_reschedule","labels":{"en":"Request reschedule","hi":"पुनर्निर्धारण का अनुरोध करें","mr":"वेळ बदलण्याची विनंती करा"},"reasonRequired":true},{"from":"PLANNED","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"reasonRequired":true},{"from":"RESCHEDULE_REQUESTED","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"reasonRequired":true}]}'::jsonb,
       coalesce((SELECT w.labels FROM "workflow_definitions" w WHERE w.tenant_id = t.tenant_id AND w.key = 'visit'
                  AND w.version = t.version), '{}'::jsonb),
       'Phase 7: visit exception states (Unplanned, Reschedule requested, Cancelled)'
  FROM _visit_v2 t;
-- An untouched studio draft follows the new version.
UPDATE "workflow_drafts" d SET "definition" = '{"states":[{"code":"PLANNED","category":"OPEN","labels":{"en":"Planned","hi":"नियोजित","mr":"नियोजित"}},{"code":"UNPLANNED","category":"OPEN","labels":{"en":"Unplanned","hi":"अनियोजित","mr":"अनियोजित"}},{"code":"RESCHEDULE_REQUESTED","category":"OPEN","labels":{"en":"Reschedule requested","hi":"पुनर्निर्धारण का अनुरोध","mr":"वेळ बदलण्याची विनंती"}},{"code":"IN_PROGRESS","category":"IN_PROGRESS","labels":{"en":"In progress","hi":"जारी","mr":"सुरू आहे"}},{"code":"COMPLETED","category":"DONE","labels":{"en":"Completed","hi":"पूर्ण","mr":"पूर्ण"}},{"code":"MISSED","category":"CANCELLED","labels":{"en":"Missed","hi":"छूट गई","mr":"चुकलेली"}},{"code":"CANCELLED","category":"CANCELLED","labels":{"en":"Cancelled","hi":"रद्द","mr":"रद्द"}}],"transitions":[{"from":"PLANNED","to":"IN_PROGRESS","action":"check_in"},{"from":"UNPLANNED","to":"IN_PROGRESS","action":"check_in"},{"from":"RESCHEDULE_REQUESTED","to":"IN_PROGRESS","action":"check_in"},{"from":"IN_PROGRESS","to":"COMPLETED","action":"complete"},{"from":"PLANNED","to":"MISSED","action":"mark_missed"},{"from":"PLANNED","to":"RESCHEDULE_REQUESTED","action":"request_reschedule","labels":{"en":"Request reschedule","hi":"पुनर्निर्धारण का अनुरोध करें","mr":"वेळ बदलण्याची विनंती करा"},"reasonRequired":true},{"from":"PLANNED","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"reasonRequired":true},{"from":"RESCHEDULE_REQUESTED","to":"CANCELLED","action":"cancel","labels":{"en":"Cancel","hi":"रद्द करें","mr":"रद्द करा"},"reasonRequired":true}]}'::jsonb, "dirty" = false, "version" = d.version + 1, "updated_at" = now()
  FROM _visit_v2 t WHERE d.tenant_id = t.tenant_id AND d.key = 'visit' AND d.definition = '{"states":[{"code":"PLANNED","category":"OPEN","labels":{"en":"Planned","hi":"नियोजित","mr":"नियोजित"}},{"code":"IN_PROGRESS","category":"IN_PROGRESS","labels":{"en":"In progress","hi":"जारी","mr":"सुरू आहे"}},{"code":"COMPLETED","category":"DONE","labels":{"en":"Completed","hi":"पूर्ण","mr":"पूर्ण"}},{"code":"MISSED","category":"CANCELLED","labels":{"en":"Missed","hi":"छूट गई","mr":"चुकलेली"}}],"transitions":[{"from":"PLANNED","to":"IN_PROGRESS","action":"check_in"},{"from":"IN_PROGRESS","to":"COMPLETED","action":"complete"},{"from":"PLANNED","to":"MISSED","action":"mark_missed"}]}'::jsonb;
UPDATE "tenants" x SET "config_version" = x."config_version" + 1 FROM _visit_v2 t WHERE x.id = t.tenant_id;
ALTER TABLE "workflow_drafts" FORCE ROW LEVEL SECURITY;
ALTER TABLE "workflow_definitions" FORCE ROW LEVEL SECURITY;
DROP TABLE _visit_v2;

-- ───────────────────────────── beats delta follows team membership ─────────────────────────────
-- The `beats` pull is ordered by beats.updated_at (§11.6). A team membership that starts, ends or moves changes which
-- beats a person has through that team without touching the beat — so any membership write touches the beats that
-- are (or were) assigned to the team(s) involved. The per-user pull then sends the record (gained) or a tombstone
-- (lost). Ended memberships stay as rows; a membership deleted before it started leaves a team_membership_removals
-- row so the beat stays a candidate for that person. Beat version is not bumped (no admin edit conflict).
CREATE TABLE "team_membership_removals" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "team_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "removed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "team_membership_removals_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "team_membership_removals_tenant_id_user_id_idx" ON "team_membership_removals"("tenant_id", "user_id");
ALTER TABLE "team_membership_removals"
  ADD CONSTRAINT "team_membership_removals_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE,
  ADD CONSTRAINT "team_membership_removals_team_fk" FOREIGN KEY ("tenant_id", "team_id") REFERENCES "teams"("tenant_id", "id"),
  ADD CONSTRAINT "team_membership_removals_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE;
ALTER TABLE "team_membership_removals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "team_membership_removals" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "team_membership_removals"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
GRANT SELECT, INSERT ON "team_membership_removals" TO beatplan_app;
REVOKE UPDATE, DELETE ON TABLE "team_membership_removals" FROM beatplan_app;

CREATE OR REPLACE FUNCTION beats_touch_for_team_membership() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO "team_membership_removals" ("id", "tenant_id", "team_id", "user_id")
    VALUES (gen_random_uuid(), OLD.tenant_id, OLD.team_id, OLD.user_id);
  END IF;
  UPDATE "beats" b SET "updated_at" = now()
   WHERE b.deleted_at IS NULL
     AND b.updated_at < now()
     AND EXISTS (SELECT 1 FROM "beat_assignments" ba
                  WHERE ba.beat_id = b.id AND ba.kind = 'TEAM'
                    AND ba.team_id IN (
                      CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE NEW.team_id END,
                      CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE OLD.team_id END));
  RETURN NULL;
END $$;
CREATE TRIGGER "team_memberships_touch_beats"
  AFTER INSERT OR DELETE OR UPDATE OF "team_id", "user_id", "effective_from", "effective_to" ON "team_memberships"
  FOR EACH ROW EXECUTE FUNCTION beats_touch_for_team_membership();
