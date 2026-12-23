-- Phase 10 (security audit 3 note): 20270206400000 was edited in place after it had been pushed (priority 0 → -1000,
-- SEC10-2 M3). A database that ran the older text keeps the seeded `plan_daily_own` at priority 0. This brings ONLY that
-- untouched seeded default (no creator, rule row never edited, version 1 exactly the old default text) to -1000, in the
-- draft and in published version 1. A rule an organization saved or edited is never changed. Repeatable: a second run
-- finds nothing to change.
CREATE TEMP TABLE "_p10_old" ("definition" JSONB);
INSERT INTO "_p10_old" VALUES ('{"triggerActions":["submit"],"condition":{"and":[{"==":[{"var":"kind"},"DAY"]},{"==":[{"var":"ownPlan"},true]}]},"priority":0,"treeKey":"ORG_REPORTING","steps":[{"route":{"type":"LEVELS_UP","levels":1},"mode":"ANY","slaHours":4,"reminderHours":[2],"escalation":"NEXT_LEVEL"}],"delegationAllowed":true,"selfApproval":"FORBIDDEN"}'::jsonb);
ALTER TABLE "approval_rules" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" NO FORCE ROW LEVEL SECURITY;
CREATE TEMP TABLE "_p10_fix" AS
SELECT ar."id", ar."tenant_id"
  FROM "approval_rules" ar, "_p10_old" o
 WHERE ar."key" = 'plan_daily_own' AND ar."created_by" IS NULL AND ar."version" = 1 AND ar."published_version" = 1
   AND ar."draft_dirty" = false AND ar."draft" = o."definition"
   AND EXISTS (SELECT 1 FROM "approval_rule_versions" v
                WHERE v."tenant_id" = ar."tenant_id" AND v."rule_key" = ar."key" AND v."version" = 1
                  AND v."definition" = o."definition" AND v."published_by" IS NULL)
   AND NOT EXISTS (SELECT 1 FROM "approval_rule_versions" v
                    WHERE v."tenant_id" = ar."tenant_id" AND v."rule_key" = ar."key" AND v."version" > 1);
UPDATE "approval_rules" ar SET "draft" = jsonb_set(ar."draft", '{priority}', '-1000'::jsonb)
  FROM "_p10_fix" f WHERE ar."id" = f."id";
UPDATE "approval_rule_versions" v SET "definition" = jsonb_set(v."definition", '{priority}', '-1000'::jsonb)
  FROM "_p10_fix" f WHERE v."rule_id" = f."id" AND v."tenant_id" = f."tenant_id" AND v."version" = 1;
ALTER TABLE "approval_rules" FORCE ROW LEVEL SECURITY;
ALTER TABLE "approval_rule_versions" FORCE ROW LEVEL SECURITY;
DROP TABLE "_p10_fix";
DROP TABLE "_p10_old";
