-- Phase 11 (P11-C102): the search for a customer's code read every customer of the organization. Below a row-level
-- security policy an index serves only conditions whose functions and operators are leakproof, and upper / btrim are not.
-- So the finished value is a column, by the rule of the database alone, for every writer (web, phone, import, seed).
-- The unique index customers_code_norm_key on the same expression stays as it is: this index is for the search only.
-- LOCKS: adding the column writes the table anew. Meanwhile nobody reads or writes customers, nor anything that names one
-- (visits, plans, tasks): 28 s with 1 000 000 customers. So run it at a quiet time. The index then blocks writing for 1 s.
-- It waits at most 10 s for the lock (SET, not SET LOCAL: Prisma runs each statement on its own); it may run again.
-- Not filled in steps: each UPDATE would give the customer a new sync_xid, and every phone would load all of them again.
SET lock_timeout = '10s';
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "code_norm" TEXT GENERATED ALWAYS AS (upper(btrim("code"))) STORED;
CREATE INDEX IF NOT EXISTS "customers_tenant_code_norm_idx" ON "customers"("tenant_id", "code_norm");
RESET lock_timeout;
