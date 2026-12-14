-- Phase 3 review fixes (billing, lifecycle, jobs, catalogue). See docs/DECISIONS_LOG.md 2026-12-14.

-- Lifecycle (C-M3 / F2 / F4): reactivation to ACTIVE needs a current subscription — a data flag on the transition.
ALTER TABLE "tenant_status_transitions" ADD COLUMN "requires_active_subscription" BOOLEAN NOT NULL DEFAULT false;
UPDATE "tenant_status_transitions" SET "requires_active_subscription" = true WHERE "to_status" = 'ACTIVE';

-- Add-ons (C-L2): at most one ACTIVE row per (subscription, add-on); quantities are added with an atomic increment.
CREATE UNIQUE INDEX "tenant_subscription_addons_active_uq" ON "tenant_subscription_addons" ("subscription_id", "addon_id")
  WHERE "status" = 'ACTIVE';

-- Catalogue (C-L6): which stored-record metric tells that a module holds data (downgrade preflight) is data.
ALTER TABLE "feature_catalogue" ADD COLUMN "usage_metric" TEXT;
UPDATE "feature_catalogue" SET "usage_metric" = 'visits' WHERE "key" IN ('visits', 'beat_planning');
UPDATE "feature_catalogue" SET "usage_metric" = 'attendance' WHERE "key" = 'attendance';
UPDATE "feature_catalogue" SET "usage_metric" = 'customers' WHERE "key" = 'customers';

-- Scheduler (S-L2 / C-M6): lease + heartbeat on RUNNING rows, retry with backoff, manual runs scoped to one tenant.
ALTER TABLE "platform_job_runs"
  ADD COLUMN "heartbeat_at" TIMESTAMPTZ(3),
  ADD COLUMN "lease_until" TIMESTAMPTZ(3),
  ADD COLUMN "attempt" INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN "next_retry_at" TIMESTAMPTZ(3),
  ADD COLUMN "scope_tenant_id" UUID,
  ADD COLUMN "reason" TEXT;

-- Idempotency records (S-L8): purged by the platform.idempotency-purge job once expired.
CREATE INDEX "platform_idempotency_records_expires_at_idx" ON "platform_idempotency_records" ("expires_at");

-- Notification templates (C-L6): user-facing text per key + locale. Platform reference data.
CREATE TABLE "notification_templates" (
    "key" TEXT NOT NULL,
    "locale" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "notification_templates_pkey" PRIMARY KEY ("key", "locale")
);

-- Hindi / Marathi texts are first drafts (placeholders acceptable, reviewed with the i18n pass).
INSERT INTO "notification_templates" ("key", "locale", "subject", "body") VALUES
  ('subscription.renewal_reminder', 'en', 'Your Beatplan subscription ends in {{daysLeft}} days',
   'The subscription of {{tenantName}} ends on {{periodEnd}}. Please contact Sumago to renew.'),
  ('subscription.renewal_reminder.one', 'en', 'Your Beatplan subscription ends in 1 day',
   'The subscription of {{tenantName}} ends on {{periodEnd}}. Please contact Sumago to renew.'),
  ('subscription.renewal_reminder', 'hi', 'आपकी Beatplan सदस्यता {{daysLeft}} दिनों में समाप्त हो रही है',
   '{{tenantName}} की सदस्यता {{periodEnd}} को समाप्त हो रही है। नवीनीकरण के लिए कृपया Sumago से संपर्क करें।'),
  ('subscription.renewal_reminder.one', 'hi', 'आपकी Beatplan सदस्यता 1 दिन में समाप्त हो रही है',
   '{{tenantName}} की सदस्यता {{periodEnd}} को समाप्त हो रही है। नवीनीकरण के लिए कृपया Sumago से संपर्क करें।'),
  ('subscription.renewal_reminder', 'mr', 'तुमची Beatplan सदस्यता {{daysLeft}} दिवसांत संपत आहे',
   '{{tenantName}} ची सदस्यता {{periodEnd}} रोजी संपत आहे. नूतनीकरणासाठी कृपया Sumago शी संपर्क साधा.'),
  ('subscription.renewal_reminder.one', 'mr', 'तुमची Beatplan सदस्यता 1 दिवसात संपत आहे',
   '{{tenantName}} ची सदस्यता {{periodEnd}} रोजी संपत आहे. नूतनीकरणासाठी कृपया Sumago शी संपर्क साधा.')
ON CONFLICT DO NOTHING;
