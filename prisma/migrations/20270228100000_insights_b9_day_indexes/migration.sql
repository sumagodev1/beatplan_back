-- B9 speed (review M2, point 3): the map and the calendar ask for one day (or a few) of the whole organization.
-- Without these, a day of visits, plan items or tasks was found by reading their whole history.
CREATE INDEX IF NOT EXISTS "visits_tenant_id_planned_date_idx" ON "visits"("tenant_id", "planned_date");
CREATE INDEX IF NOT EXISTS "plan_items_tenant_id_date_idx" ON "plan_items"("tenant_id", "date");
-- tasks_tenant_id_due_at_idx is partial (open tasks only); the calendar counts done tasks of a due day as well
CREATE INDEX IF NOT EXISTS "tasks_tenant_id_due_at_any_idx" ON "tasks"("tenant_id", "due_at");
