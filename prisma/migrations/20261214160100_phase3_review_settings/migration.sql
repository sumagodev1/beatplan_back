-- Phase 3 review fixes — settings slice (F9 / C-L3 / D6).
-- Roles are soft-deleted by configuration rollback (never hard-deleted), carry a row version for delta sync, and the
-- key is unique only among LIVE roles so a key can be re-created after a soft delete.
ALTER TABLE "roles" ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "roles" ADD COLUMN "deleted_at" TIMESTAMPTZ(3);

DROP INDEX IF EXISTS "roles_tenant_id_key_key";
-- Not expressible in Prisma (partial index): (tenant_id, key) unique among rows with deleted_at IS NULL.
CREATE UNIQUE INDEX "roles_tenant_key_live_uq" ON "roles" ("tenant_id", "key") WHERE "deleted_at" IS NULL;
CREATE INDEX "roles_tenant_id_key_idx" ON "roles" ("tenant_id", "key");
