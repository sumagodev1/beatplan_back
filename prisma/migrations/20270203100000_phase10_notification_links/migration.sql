-- Phase 10 step N.6 (PHASE10_CONTRACT §7.5, module B5): push transport bookkeeping + catalogue deep links.

-- 1. Push deliveries: provider message / Expo ticket id + when its receipt was read (job step pushReceipts).
ALTER TABLE "notification_deliveries" ADD COLUMN IF NOT EXISTS "provider_ref" TEXT;
ALTER TABLE "notification_deliveries" ADD COLUMN IF NOT EXISTS "receipt_checked_at" TIMESTAMPTZ(3);
CREATE INDEX IF NOT EXISTS "notification_deliveries_receipts_idx" ON "notification_deliveries"("tenant_id", "sent_at")
  WHERE "channel" = 'PUSH' AND "status" = 'SENT' AND "provider_ref" IS NOT NULL AND "receipt_checked_at" IS NULL;

-- 2. Platform catalogue mirror (src/notifications/catalogue.ts is the source): link for the events that had none.
--    Only rows still without a link; organization template overrides are separate rows and stay untouched.
UPDATE "notification_template_catalogue" SET "deep_link" = '{"route":"record","params":{"entityKey":"entityKey","id":"recordId"}}'::jsonb
 WHERE "template_key" IN ('workflow.notify', 'workflow.sla_reminder', 'workflow.sla_breached') AND "deep_link" IS NULL;
UPDATE "notification_template_catalogue" SET "deep_link" = '{"route":"plans","params":{}}'::jsonb
 WHERE "template_key" = 'assignment.new' AND "deep_link" IS NULL;
UPDATE "notification_template_catalogue" SET "deep_link" = '{"route":"targets","params":{}}'::jsonb
 WHERE "template_key" = 'target.shortfall' AND "deep_link" IS NULL;
