-- Phase 10 (PHASE10_CONTRACT §11.9.6): default approval rule for a daily plan a person made for themselves on the phone
-- (src/planning/planning-defaults.ts `plan_daily_own`). Added only where the organization has no rule with this key —
-- a rule an organization saved is never overwritten; plans a manager makes (ownPlan false) are not affected. Priority
-- -1000 (the floor): any matching rule of the organization decides first (SEC10-2 M3).
CREATE TEMP TABLE "_p10_rules" ("key" TEXT PRIMARY KEY, "labels" JSONB, "entity_key" TEXT, "definition" JSONB);
INSERT INTO "_p10_rules" VALUES
  ('plan_daily_own', '{"en":"Own daily plan — reporting manager approves","hi":"अपना दैनिक प्लान — रिपोर्टिंग मैनेजर स्वीकृत करें","mr":"स्वतःचा दैनंदिन प्लॅन — रिपोर्टिंग व्यवस्थापक मंजूर करतात"}'::jsonb, 'plan', '{"triggerActions":["submit"],"condition":{"and":[{"==":[{"var":"kind"},"DAY"]},{"==":[{"var":"ownPlan"},true]}]},"priority":-1000,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":4,"reminderHours":[2],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb);
ALTER TABLE "approval_rules" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" NO FORCE ROW LEVEL SECURITY;
INSERT INTO "approval_rules" ("id", "tenant_id", "key", "labels", "entity_key", "status", "published_version", "draft", "draft_dirty", "updated_at")
SELECT gen_random_uuid(), t."id", r."key", r."labels", r."entity_key", 'ACTIVE', 1, r."definition", false, CURRENT_TIMESTAMP
  FROM "tenants" t CROSS JOIN "_p10_rules" r
 WHERE NOT EXISTS (SELECT 1 FROM "approval_rules" x WHERE x."tenant_id" = t."id" AND x."key" = r."key");
INSERT INTO "approval_rule_versions" ("id", "tenant_id", "rule_id", "rule_key", "version", "definition", "reason")
SELECT gen_random_uuid(), ar."tenant_id", ar."id", ar."key", 1, r."definition", 'Sumago default (Phase 10)'
  FROM "approval_rules" ar JOIN "_p10_rules" r ON r."key" = ar."key"
 WHERE ar."published_version" = 1
   AND NOT EXISTS (SELECT 1 FROM "approval_rule_versions" v WHERE v."tenant_id" = ar."tenant_id" AND v."rule_key" = ar."key" AND v."version" = 1);
ALTER TABLE "approval_rules" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p10_rules";
