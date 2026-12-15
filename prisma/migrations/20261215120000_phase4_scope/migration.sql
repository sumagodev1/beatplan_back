-- Phase 4 §5 — interim data-scope source until the Phase 5 hierarchy closure table: users.reports_to_user_id.
-- Same tenant (composite FK), never self; cycles are refused by the API (400 details.reason CYCLE).
ALTER TABLE "users" ADD COLUMN "reports_to_user_id" UUID;
ALTER TABLE "users" ADD CONSTRAINT "users_reports_to_not_self" CHECK ("reports_to_user_id" IS NULL OR "reports_to_user_id" <> "id");
ALTER TABLE "users" ADD CONSTRAINT "users_reports_to_fk" FOREIGN KEY ("tenant_id", "reports_to_user_id") REFERENCES "users"("tenant_id", "id");
CREATE INDEX "users_tenant_id_reports_to_user_id_idx" ON "users"("tenant_id", "reports_to_user_id");
