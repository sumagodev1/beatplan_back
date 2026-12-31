-- RPT-18 and RPT-24 ask for the approval requests and expense items of a period of the whole organization. Without
-- these, a month was found by reading every request and every item the organization ever had.
CREATE INDEX IF NOT EXISTS "approval_requests_tenant_id_created_at_idx" ON "approval_requests"("tenant_id", "created_at");
CREATE INDEX IF NOT EXISTS "expense_items_tenant_id_date_idx" ON "expense_items"("tenant_id", "date");
