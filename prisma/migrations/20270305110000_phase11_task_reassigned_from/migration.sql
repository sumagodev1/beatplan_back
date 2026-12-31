-- Phase 11 (P11-C102): who a task was taken away from, asked by every phone at each sync. As a column, because below
-- row-level security no index serves a condition with ->> ; it replaces the index on the expression.
-- LOCKS: adding the column writes the table anew; nobody reads or writes the history of tasks meanwhile.
SET lock_timeout = '10s';
ALTER TABLE "task_history" ADD COLUMN IF NOT EXISTS "reassigned_from" TEXT
  GENERATED ALWAYS AS (CASE WHEN "kind" = 'REASSIGNED' THEN "data" ->> 'fromUserId' END) STORED;
CREATE INDEX IF NOT EXISTS "task_history_tenant_reassigned_from_idx" ON "task_history"("tenant_id", "reassigned_from")
  WHERE "reassigned_from" IS NOT NULL;
DROP INDEX IF EXISTS "task_history_reassigned_from_idx";
RESET lock_timeout;
