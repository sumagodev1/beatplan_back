-- Phase 3 close-out (docs/generated/PHASE3_CLOSEOUT_CONTRACT.md E1, E3, E7).

-- E1: platform role catalogue (data; platform table, no tenant_id → no RLS). Read-only for the API role.
CREATE TABLE "platform_roles" (
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "platform_roles_pkey" PRIMARY KEY ("key")
);
INSERT INTO "platform_roles" ("key", "name", "description", "sort_order") VALUES
  ('SUPER_ADMIN', 'Super Admin', 'Full access to the platform console, including every change.', 10),
  ('PLATFORM_SUPPORT', 'Platform Support', 'Aggregate and catalogue screens; reads one organization only through a time-boxed support-access grant.', 20),
  ('PLATFORM_VIEWER', 'Platform Viewer', 'Read-only access to every Super Admin screen; no changes.', 30)
ON CONFLICT ("key") DO NOTHING;
REVOKE INSERT, UPDATE, DELETE ON TABLE "platform_roles" FROM beatplan_app;

-- E7: quota threshold alerts (tenant data: FORCE RLS + tenant_isolation_policy + platform_access for platform reads).
CREATE TABLE "quota_alerts" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "metric" TEXT NOT NULL,
    "threshold_pct" INTEGER NOT NULL,
    "usage_value" INTEGER NOT NULL,
    "limit_value" INTEGER NOT NULL,
    "period_key" TEXT NOT NULL,
    "resolved_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "quota_alerts_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "quota_alerts_tenant_metric_threshold_period_uq"
  ON "quota_alerts"("tenant_id", "metric", "threshold_pct", "period_key");
CREATE INDEX "quota_alerts_tenant_id_created_at_idx" ON "quota_alerts"("tenant_id", "created_at");
CREATE INDEX "quota_alerts_created_at_idx" ON "quota_alerts"("created_at");
ALTER TABLE "quota_alerts" ADD CONSTRAINT "quota_alerts_tenant_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id");
ALTER TABLE "quota_alerts" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "quota_alerts" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "quota_alerts"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
CREATE POLICY platform_access ON "quota_alerts"
  USING (current_setting('app.platform_access', true) = 'on')
  WITH CHECK (current_setting('app.platform_access', true) = 'on');
-- Alerts are history: never deleted by the API (resolved_at is the only change).
REVOKE DELETE ON TABLE "quota_alerts" FROM beatplan_app;

-- E7: notification text (data, en / hi / mr; hi / mr are first drafts for the i18n review).
INSERT INTO "notification_templates" ("key", "locale", "subject", "body", "updated_at") VALUES
  ('quota.threshold_reached', 'en', '{{tenantName}}: {{metricLabel}} at {{thresholdPct}}% of your plan',
   '{{tenantName}} uses {{usage}} of {{limit}} ({{metricLabel}}), {{thresholdPct}}% or more of the plan limit. Contact Sumago to upgrade before the limit is reached.', CURRENT_TIMESTAMP),
  ('quota.threshold_reached', 'hi', '{{tenantName}}: {{metricLabel}} योजना के {{thresholdPct}}% पर',
   '{{tenantName}} {{limit}} में से {{usage}} ({{metricLabel}}) उपयोग कर रहा है, जो योजना सीमा का {{thresholdPct}}% या अधिक है। सीमा तक पहुँचने से पहले अपग्रेड के लिए Sumago से संपर्क करें।', CURRENT_TIMESTAMP),
  ('quota.threshold_reached', 'mr', '{{tenantName}}: {{metricLabel}} योजनेच्या {{thresholdPct}}% वर',
   '{{tenantName}} {{limit}} पैकी {{usage}} ({{metricLabel}}) वापरत आहे, म्हणजे योजनेच्या मर्यादेच्या {{thresholdPct}}% किंवा अधिक. मर्यादा गाठण्यापूर्वी अपग्रेडसाठी Sumago शी संपर्क साधा.', CURRENT_TIMESTAMP)
ON CONFLICT ("key", "locale") DO NOTHING;

-- E3: platform system settings defaults (data; later edits are kept). Older keys security.lockout / security.password
-- stay as the fallback for the password rules platform.security does not cover.
INSERT INTO "platform_settings" ("key", "value", "version", "updated_at") VALUES
  ('billing.policy', '{"reminderDays":[30,15,7,1],"graceDays":0,"trialDays":14}', 1, CURRENT_TIMESTAMP),
  ('platform.security', '{"passwordMinLength":10,"lockoutThreshold":5,"lockoutMinutes":15,"sessionIdleMinutes":480}', 1, CURRENT_TIMESTAMP),
  ('quota.alerts', '{"thresholdsPct":[80,90,100]}', 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;
