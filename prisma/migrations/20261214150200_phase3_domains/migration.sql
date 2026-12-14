-- Phase 3 module 4: custom domain verification state.

-- AlterTable
ALTER TABLE "tenant_domains" ADD COLUMN     "created_by" UUID,
ADD COLUMN     "last_checked_at" TIMESTAMPTZ(3),
ADD COLUMN     "last_error" TEXT,
ADD COLUMN     "status" TEXT NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "verification_method" TEXT NOT NULL DEFAULT 'DNS_TXT',
ADD COLUMN     "verification_token" TEXT;


UPDATE "tenant_domains" SET "status" = 'VERIFIED' WHERE "verified_at" IS NOT NULL;
ALTER TABLE "tenant_domains" ADD CONSTRAINT "tenant_domains_status_chk" CHECK ("status" IN ('PENDING', 'VERIFIED', 'FAILED'));
