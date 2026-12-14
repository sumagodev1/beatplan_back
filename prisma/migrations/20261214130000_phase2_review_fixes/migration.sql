-- End-of-Phase-2 review fixes (DECISIONS_LOG 2026-12-14).

-- C9: an e-mail / employee code identifies at most one ACTIVE user per tenant (case-insensitive), so password login
-- by e-mail or employee code can never match two active accounts. Inactive / exited users keep their history.
CREATE UNIQUE INDEX "idx_users_active_email" ON "users" ("tenant_id", lower("email"))
  WHERE "status" = 'ACTIVE' AND "email" IS NOT NULL;
CREATE UNIQUE INDEX "idx_users_active_employee_code" ON "users" ("tenant_id", lower("employee_code"))
  WHERE "status" = 'ACTIVE';

-- login_history.user_id must belong to the same tenant (composite FK; a NULL user_id — unknown identifier — stays
-- allowed by MATCH SIMPLE).
ALTER TABLE "login_history" ADD CONSTRAINT "login_history_user_fk"
  FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");

-- Device revoke / reactivate look sessions up by device.
CREATE INDEX "sessions_tenant_id_device_id_idx" ON "sessions"("tenant_id", "device_id");
