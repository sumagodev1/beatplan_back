-- PHASE9_CONTRACT §11.13: announced-but-not-built policy flags carry an explicit attribute (clients stop parsing the
-- "(future)" label suffix). Platform table; upgrade-safe.
ALTER TABLE "policy_fields" ADD COLUMN "is_future" BOOLEAN NOT NULL DEFAULT false;
UPDATE "policy_fields" SET "is_future" = true, "updated_at" = CURRENT_TIMESTAMP
 WHERE "path" IN ('visit.customerOtp', 'attendance.faceMatch', 'tracking.routePlayback', 'tasks.autoEscalate',
                  'tasks.recurring', 'tasks.subTasks', 'notification.digest');
