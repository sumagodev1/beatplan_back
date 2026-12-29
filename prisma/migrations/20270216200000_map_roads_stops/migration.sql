-- Google Roads: what Google answered decides who has to act.
-- 1. The key was refused or its limit is reached: the whole organization waits, the Super Admin sees why.
ALTER TABLE "tenant_map_settings"
  ADD COLUMN "roads_problem" TEXT,
  ADD COLUMN "roads_problem_at" TIMESTAMPTZ(3),
  ADD COLUMN "roads_problem_key_last4" TEXT,
  ADD CONSTRAINT "tenant_map_settings_problem_ck" CHECK ("roads_problem" IS NULL OR "roads_problem" IN ('KEY_REFUSED', 'QUOTA'));

-- 2. Which run is working on a waiting day: two runs at one moment never pay for the same day twice.
ALTER TABLE "road_paths" ADD COLUMN "claimed_at" TIMESTAMPTZ(3);
