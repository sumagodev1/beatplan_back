-- An index of phase 8 that 20270213100000 built again without its condition ("deleted_at" IS NULL). Before PostgreSQL has
-- statistics (right after an import) it takes an index with a condition for nearly empty and prefers it to the right
-- one: it read every planned item of the organization once per visit, and RPT-09, 11, 12 and 13 ran into their time
-- limit, also for one person.
--
-- What stays in its place, with the same columns in the same order, so every statement that used it can use the other:
--   plan_items_tenant_customer_date_live_idx -> plan_items_tenant_id_customer_id_date_idx (tenant_id, customer_id, date)
-- The same pair on "visits" stays: the last visit of a customer is read from "visits_tenant_customer_planned_live_idx"
-- alone, without the table.
--
-- Dropping an index takes a moment but waits for whoever is using the table: after 10 s it gives up. The file can be
-- run again as it is.
SET lock_timeout = '10s';
DROP INDEX IF EXISTS "plan_items_tenant_customer_date_live_idx";
RESET lock_timeout;
