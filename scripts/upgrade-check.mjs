#!/usr/bin/env node
/**
 * Upgrade regression (`npm run test:upgrade`): the current migrations must apply on top of a database that already
 * holds data of an earlier release, and the current seed must run on it (twice, idempotent).
 *
 *   1. drops / creates the database `<TEST db>_upgrade` on the TEST_DATABASE_URL server (owner connection);
 *   2. checks the base release (git tag, default `phase-10`; `npm run test:upgrade` passes it) out into a temporary worktree, migrates and seeds it with
 *      that release's own code (its DEMO data, NODE_ENV=development);
 *   3. applies this tree's migrations (`prisma migrate deploy`), the API role, and the current seed twice;
 *   4. asserts: one published version per (organization, workflow), every default-only organization on the current
 *      default task / expense_claim workflow, the DEMO tenant intact, the second seed adds no rows; `customized`: a
 *      customized task workflow is kept, a customized expense_claim the code cannot run is replaced (kept in the
 *      history) and a claim in RETURNED is moved to DRAFT (review M13).
 *
 * Needs git, PostgreSQL reachable at TEST_DATABASE_URL and DATABASE_URL (API login template, as for test:int).
 * Never touches the TEST database itself or the dev database.
 * Usage: node scripts/upgrade-check.mjs [baseTag] [default|customized]
 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';

/** What the DEMO seed adds to its admin role in Phase 11 (prisma/seed-demo-upgrades.ts, PHASE11_ADMIN_KEYS). */
const DEMO_ADMIN_KEYS = ['dashboard.template.manage', 'kpi.definition.manage', 'report.data.view', 'report.view.share'];

const base = process.argv[2] ?? 'phase-10';
// scenario `customized`: before the upgrade the organization published its own task workflow (published_by set) — the
// upgrade must keep it as the published version
const customized = process.argv[3] === 'customized';
const root = path.resolve(import.meta.dirname, '..');
const ownerTest = process.env.TEST_DATABASE_URL;
const appTemplate = process.env.DATABASE_URL;
if (!ownerTest || !appTemplate) {
  console.error('[upgrade] TEST_DATABASE_URL and DATABASE_URL are required');
  process.exit(2);
}
const owner = new URL(ownerTest);
const dbName = `${owner.pathname.slice(1)}_upgrade`;
const ownerUrl = new URL(ownerTest);
ownerUrl.pathname = `/${dbName}`;
const appUrl = new URL(appTemplate);
appUrl.host = owner.host;
appUrl.pathname = `/${dbName}`;

const log = (m) => process.stdout.write(`[upgrade] ${m}\n`);
const env = {
  ...process.env,
  NODE_ENV: 'development',
  MIGRATION_DATABASE_URL: ownerUrl.toString(),
  DATABASE_URL: appUrl.toString(),
};
const run = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] }).toString();

async function admin(sql) {
  const c = new pg.Client({ connectionString: ownerTest });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

async function query(sql, params = []) {
  const c = new pg.Client({ connectionString: ownerUrl.toString() });
  await c.connect();
  try {
    return (await c.query(sql, params)).rows;
  } finally {
    await c.end();
  }
}

const counts = () =>
  query(`SELECT (SELECT count(*) FROM tenants)::int AS tenants, (SELECT count(*) FROM users)::int AS users,
                (SELECT count(*) FROM visits)::int AS visits, (SELECT count(*) FROM tasks)::int AS tasks,
                (SELECT count(*) FROM expense_claims)::int AS claims, (SELECT count(*) FROM leave_requests)::int AS leave,
                (SELECT count(*) FROM approval_requests)::int AS approvals,
                (SELECT count(*) FROM workflow_definitions)::int AS workflows,
                (SELECT count(*) FROM master_values)::int AS masters,
                (SELECT count(*) FROM approval_rules)::int AS rules`);

const work = mkdtempSync(path.join(tmpdir(), 'beatplan-upgrade-'));
const tree = path.join(work, 'base');
let failed = false;
try {
  log(`database ${dbName} (recreated)`);
  await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin(`CREATE DATABASE "${dbName}"`);

  log(`base release ${base} → ${tree}`);
  run(root, 'git', ['worktree', 'add', '--detach', tree, base]);
  symlinkSync(path.join(root, 'node_modules'), path.join(tree, 'node_modules'), 'dir');
  run(tree, 'npx', ['prisma', 'generate']);
  run(tree, 'npx', ['prisma', 'migrate', 'deploy']);
  run(tree, 'node', ['scripts/db-roles.mjs']);
  run(tree, 'npx', ['tsx', 'prisma/seed.ts']);
  const [before] = await query(`SELECT count(*)::int AS n FROM visits`);
  log(`base seeded (${before.n} visits)`);
  // Phase 10 N.16: people the organization added in the app before the upgrade are kept as they are by the seed (no
  // duplicate, no overwrite, no login or role added). From a phase-10 base the DEMO team (EMP-0002, 9876543214) already
  // exists, so the app-made people use codes / mobiles of their own.
  const appMade = await query(`
    INSERT INTO users (id, tenant_id, employee_code, full_name, mobile, updated_at)
    SELECT gen_random_uuid(), t.id, v.code, v.name, v.mobile, now()
      FROM tenants t, (VALUES ('APP-0101', 'App-made Employee', '9000000101'),
                              ('APP-0102', 'App-made Mobile Holder', '9876543299')) v(code, name, mobile)
     WHERE t.tenant_code = 'DEMO'
       AND NOT EXISTS (SELECT 1 FROM users x WHERE x.tenant_id = t.id
                        AND (lower(x.employee_code) = lower(v.code) OR x.mobile = v.mobile))
    RETURNING id::text, employee_code, full_name, mobile`);
  if (appMade.length !== 2) throw new Error(`app-made people not created: ${appMade.length}`);
  log(`app-made people: ${appMade.length}`);
  // Phase 10 review H6: an organization created from a stale template (its MANAGER role misses a key, nobody edited it)
  // and an Org Admin role a person edited (history row with an actor) that misses another key
  const [staleMgr] = await query(`
    UPDATE roles r SET permission_keys = array_remove(r.permission_keys, 'task.record.escalate')
      FROM tenants t WHERE t.id = r.tenant_id AND t.tenant_code = 'DEMO' AND r.key = 'MANAGER' AND r.is_system_role
       AND r.deleted_at IS NULL
    RETURNING r.id::text`);
  const [editedAdmin] = await query(`
    UPDATE roles r SET permission_keys = array_remove(r.permission_keys, 'leave.balance.manage'), version = r.version + 1
      FROM tenants t WHERE t.id = r.tenant_id AND t.tenant_code = 'DEMO' AND r.key = 'ORG_ADMIN' AND r.is_system_role
       AND r.deleted_at IS NULL
    RETURNING r.id::text, r.tenant_id::text, r.version`);
  await query(
    `INSERT INTO role_versions (id, tenant_id, role_id, version, action, snapshot, actor_user_id, reason)
     SELECT gen_random_uuid(), $1::uuid, $2::uuid, $3, 'permissions_changed', '{}'::jsonb,
            (SELECT u.id FROM users u WHERE u.tenant_id = $1::uuid ORDER BY u.created_at LIMIT 1), 'org edit'`,
    [editedAdmin.tenant_id, editedAdmin.id, editedAdmin.version],
  );
  log(
    'stale-template organization: MANAGER without task.record.escalate, ORG_ADMIN edited without leave.balance.manage',
  );
  // the one-time repair (Phase 10 review H6) runs as a migration; a base that already holds it cannot run it again —
  // then the upgrade must leave both roles exactly as the organization has them
  const repairInBase = existsSync(path.join(tree, 'prisma/migrations/20270205500000_phase10_system_role_repair'));
  const rolesBefore = await query(
    `SELECT id::text, permission_keys FROM roles WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [[staleMgr.id, editedAdmin.id]],
  );
  // Phase 10 §11.9.4: the DEMO organization saved its own Marathi term for `attendance` — the upgrade changes only the
  // platform default (उपस्थिती → हजेरी), never the organization's own term
  const [ownTerm] = await query(`
    INSERT INTO tenant_terminology (id, tenant_id, term_key, labels)
    SELECT gen_random_uuid(), t.id, 'attendance', '{"en":"Attendance","mr":"उपस्थिती"}'::jsonb FROM tenants t
     WHERE t.tenant_code = 'DEMO'
       AND NOT EXISTS (SELECT 1 FROM tenant_terminology x WHERE x.tenant_id = t.id AND x.term_key = 'attendance')
    RETURNING id::text`);
  log(`organization term for attendance saved: ${ownTerm ? 'yes' : 'already there'}`);
  // Phase 10 §11.9.6: in the customized scenario the organization changed the `plan_daily_own` rule the release gave it
  // (inactive, two levels up, published as its own version 2) — the migrations and the seed must keep it; otherwise the
  // default stays as it is
  let ownRule = null;
  if (customized) {
    const def =
      '{"triggerActions":["submit"],"steps":[{"route":{"type":"LEVELS_UP","levels":2},"mode":"ANY"}],"selfApproval":"FORBIDDEN"}';
    [ownRule] = await query(
      `WITH r AS (
        UPDATE approval_rules r SET status = 'INACTIVE', labels = '{"en":"Our own daily plan rule"}'::jsonb,
               published_version = r.published_version + 1, draft = $1::jsonb, draft_dirty = false, updated_at = now()
          FROM tenants t WHERE t.id = r.tenant_id AND t.tenant_code = 'DEMO' AND r.key = 'plan_daily_own'
        RETURNING r.id, r.tenant_id, r.key, r.published_version)
      INSERT INTO approval_rule_versions (id, tenant_id, rule_id, rule_key, version, definition, reason)
      SELECT gen_random_uuid(), r.tenant_id, r.id, r.key, r.published_version, $1::jsonb, 'organization rule'
        FROM r RETURNING rule_id::text AS id`,
      [def],
    );
    if (!ownRule) throw new Error('plan_daily_own not found on the base DEMO organization');
    log('scenario customized: organization changed the rule plan_daily_own before the upgrade');
  }
  let own = null;
  let ownClaim = null;
  let claimRunnable = false;
  if (customized) {
    [own] =
      await query(`UPDATE workflow_definitions d SET published_by = (SELECT u.id FROM users u WHERE u.tenant_id = d.tenant_id
                           ORDER BY u.created_at LIMIT 1)
                          WHERE d.key = 'task' AND d.is_published RETURNING d.id::text, d.version`);
    log(`scenario customized: task workflow v${own.version} published by a person`);
    // review M13: the organization also published its own expense_claim v1 (RETURNED / resubmit / export, no
    // withdraw / mark_paid) — the code cannot run it, so the upgrade must publish the default as its next version
    const [claimWf] =
      await query(`UPDATE workflow_definitions d SET published_by = (SELECT u.id FROM users u WHERE u.tenant_id = d.tenant_id
                           ORDER BY u.created_at LIMIT 1)
                          WHERE d.key = 'expense_claim' AND d.is_published RETURNING d.id::text, d.version`);
    if (claimWf) log(`scenario customized: expense_claim workflow v${claimWf.version} published by a person`);
    // Phase 10: from a phase-09 (or later) base the organization's expense_claim already carries every action the code runs —
    // then the upgrade keeps it published (like the task workflow); the M13 replacement applies to older shapes only
    if (claimWf) {
      const [r] = await query(
        `SELECT NOT EXISTS (SELECT 1 FROM unnest(ARRAY['submit','withdraw','approve','reject','mark_paid']) a(action)
                   WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d.definition -> 'transitions') x
                                      WHERE x ->> 'action' = a.action)) AS ok
           FROM workflow_definitions d WHERE d.id = $1::uuid`,
        [claimWf.id],
      );
      claimRunnable = !!r?.ok;
      ownClaim = claimWf;
    }
  }

  // Phase 11 B1 (§8.1, §8.4): the login channel of every role before the access migration; in the customized scenario the
  // DEMO organization chose its own productive rule, otherwise it has none (a Phase 10 organization)
  const p11InBase = existsSync(path.join(tree, 'prisma/migrations/20270207100000_phase11_access'));
  const chanBefore = await query(`SELECT id::text, calculated_channel FROM roles ORDER BY id`);
  if (customized)
    await query(`UPDATE tenants SET policy_settings = jsonb_set(policy_settings, '{visit}',
                   COALESCE(policy_settings -> 'visit', '{}'::jsonb) || '{"productiveRule":"OUTCOME_OR_FORM"}'::jsonb)
                  WHERE tenant_code = 'DEMO'`);
  const [ruleBefore] = await query(
    `SELECT policy_settings -> 'visit' ->> 'productiveRule' AS rule FROM tenants WHERE tenant_code = 'DEMO'`,
  );

  // Phase 11 B3a (§2.3): KPI definitions as Phase 8 left them; in the customized scenario the DEMO organization changed
  // two of them — one can be translated, one cannot
  const kpiInBase = existsSync(path.join(tree, 'prisma/migrations/20270208100000_phase11_kpi_definitions'));
  if (customized && !kpiInBase)
    await query(`
      UPDATE kpi_definitions k SET version = 2, labels = '{"en":"Net sales"}'::jsonb,
             definition = CASE k.code WHEN 'sales_value' THEN '{"source":"VISIT_FORM_FIELD","field":"netValue"}'::jsonb
                                      ELSE '{"source":"SPREADSHEET"}'::jsonb END
        FROM tenants t WHERE t.id = k.tenant_id AND t.tenant_code = 'DEMO' AND k.code IN ('sales_value', 'order_count')`);

  // visits whose state is not in the workflow version they run in: a phone's action wrote the state of the newest version
  const strayStates = `
    SELECT count(*)::int AS n FROM visits v WHERE NOT EXISTS (
      SELECT 1 FROM workflow_definitions w, jsonb_array_elements(w.definition -> 'states') s
       WHERE w.tenant_id = v.tenant_id AND w.key = 'visit' AND w.version = v.workflow_version AND s ->> 'code' = v.status)`;
  const [stray] = await query(strayStates);
  log(`visits with a state their workflow version does not have, in the base data: ${stray.n}`);
  // one that belongs to version 90 only, and one no version knows
  await query(`
    INSERT INTO workflow_definitions (id, tenant_id, key, version, is_published, definition)
    SELECT gen_random_uuid(), w.tenant_id, 'visit', 90, false,
           jsonb_set(w.definition, '{states}', (w.definition -> 'states') || '[{"code":"VISIT_DONE_90","category":"DONE"}]'::jsonb)
      FROM workflow_definitions w JOIN tenants t ON t.id = w.tenant_id
     WHERE t.tenant_code = 'DEMO' AND w.key = 'visit' AND w.is_published
    ON CONFLICT DO NOTHING`);
  const strayIds = (
    await query(`SELECT v.id::text FROM visits v JOIN tenants t ON t.id = v.tenant_id WHERE t.tenant_code = 'DEMO'
                    AND v.workflow_version <> 90 ORDER BY v.id LIMIT 2`)
  ).map((x) => x.id);
  if (strayIds.length !== 2) throw new Error('no two DEMO visits for the check of the visit states');
  await query(
    `UPDATE visits SET status = CASE WHEN id = $1::uuid THEN 'VISIT_DONE_90' ELSE 'NOWHERE' END
                WHERE id = ANY($2::uuid[])`,
    [strayIds[0], strayIds],
  );

  log('current migrations');
  process.stdout.write(run(root, 'npx', ['prisma', 'migrate', 'deploy']));
  run(root, 'node', ['scripts/db-roles.mjs']);
  const [strayNow] = await query(strayStates);
  const strayRows = await query(
    `SELECT id::text, status, workflow_version AS v FROM visits WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [strayIds],
  );
  const strayOk =
    strayNow.n >= 1 &&
    strayNow.n <= stray.n + 1 &&
    strayRows[0].v === 90 &&
    strayRows[1].status === 'NOWHERE' &&
    strayRows[1].v !== 90;
  log(`visit states after the repair: ${JSON.stringify(strayRows.map((x) => `${x.status} v${x.v}`))}`);
  // checked before the seed runs: the seed rewrites the DEMO organization's own policy layer and unedited system roles
  const p11Problems = [];
  if (!p11InBase) {
    const [ruleNow] = await query(
      `SELECT policy_settings -> 'visit' ->> 'productiveRule' AS rule FROM tenants WHERE tenant_code = 'DEMO'`,
    );
    const want = ruleBefore?.rule ?? 'OUTCOME';
    if (ruleNow?.rule !== want)
      p11Problems.push(`DEMO productive rule after the migration: ${ruleNow?.rule}, want ${want}`);
    const chanAfter = new Map(
      (await query(`SELECT id::text, calculated_channel FROM roles`)).map((r) => [r.id, r.calculated_channel]),
    );
    const moved = chanBefore.filter((r) => chanAfter.get(r.id) !== r.calculated_channel);
    if (moved.length) p11Problems.push(`role channels changed by the access migration: ${JSON.stringify(moved)}`);
    const listed = await query(
      `SELECT metadata FROM audit_logs WHERE entity_id = $1 AND action = 'role.repair_skipped'
          AND metadata ->> 'release' = 'phase-11'`,
      [editedAdmin.id],
    );
    if (listed.length !== 1 || !listed[0].metadata.missingKeys.includes('report.data.view'))
      p11Problems.push(`edited ORG_ADMIN role not listed once by the access migration: ${JSON.stringify(listed)}`);
    const [adm] = await query(`SELECT permission_keys FROM roles WHERE id = $1::uuid`, [editedAdmin.id]);
    const saved = rolesBefore.find((r) => r.id === editedAdmin.id);
    if (JSON.stringify(adm.permission_keys) !== JSON.stringify(saved?.permission_keys))
      p11Problems.push('edited ORG_ADMIN role changed by the migrations');
    const [notice] = await query(`SELECT count(*)::int AS n FROM outbox_events
                                   WHERE aggregate_id = 'phase-11:productive_rule_option'`);
    if (!notice?.n) p11Problems.push('no productive rule notice queued');
    const left = await query(`SELECT payload -> 'data' ->> 'roleId' AS role FROM outbox_events
                               WHERE aggregate_id = 'phase-11:role_permissions_not_added'`);
    if (left.length !== 1 || left[0].role !== editedAdmin.id)
      p11Problems.push(`edited ORG_ADMIN role: want one notice with a link to it: ${JSON.stringify(left)}`);
    log(`access migration (Phase 11 B1): productive rule ${ruleNow?.rule}, channels kept, edited role listed`);
  }
  if (!kpiInBase) {
    const kpis = await query(`
      SELECT t.tenant_code, k.code, k.active, k.version, k.labels ->> 'en' AS label, k.definition -> 'formula' AS formula,
             k.definition ->> 'source' AS source,
             (SELECT count(*)::int FROM kpi_versions v WHERE v.kpi_id = k.id AND v.version = k.version
                 AND v.effective_from BETWEEN current_date - 402 AND current_date - 398) AS new_versions,
             (SELECT count(*)::int FROM audit_logs a WHERE a.entity_id = k.id::text
                 AND a.action = 'kpi.definition_upgrade_failed') AS failed
        FROM kpi_definitions k JOIN tenants t ON t.id = k.tenant_id ORDER BY t.tenant_code, k.sort_order`);
    const odd = kpis.filter((k) => {
      const mine = customized && k.tenant_code === 'DEMO';
      if (mine && k.code === 'order_count') return k.active || k.formula || k.failed !== 1;
      if (mine && k.code === 'sales_value')
        return !k.formula?.numerator?.['field:netValue'] || k.label !== 'Net sales' || k.version !== 3 || !k.active;
      if (k.code === 'productivity_score') return k.active || k.new_versions !== 1;
      return (
        typeof k.formula !== 'object' || !k.formula || !k.source || !k.active || k.version !== 2 || k.new_versions !== 1
      );
    });
    const orgs = new Set(kpis.map((k) => k.tenant_code)).size;
    if (odd.length || !orgs || kpis.length !== orgs * 23)
      p11Problems.push(`KPI definitions after the migration (${kpis.length}): ${JSON.stringify(odd)}`);
    log(`KPI definitions (Phase 11 B3a): ${kpis.length} in ${orgs} organization(s), all with a formula or listed`);
  }
  p11Problems.push(...(await closureHistoryAfterMigration())); // Phase 11 B2, block at the end of this file
  log('current seed (1)');
  run(root, 'npx', ['tsx', 'prisma/seed.ts']);
  const first = (await counts())[0];
  log('current seed (2)');
  run(root, 'npx', ['tsx', 'prisma/seed.ts']);
  const second = (await counts())[0];
  log(`rows after seed 1 / 2: ${JSON.stringify(first)} / ${JSON.stringify(second)}`);

  const problems = [...p11Problems];
  problems.push(...(await closureHistoryAfterSeed())); // Phase 11 B2, block at the end of this file
  // Phase 11 B1: limits per plan, navigation correction
  const limits =
    await query(`SELECT p.key, e.limit_value FROM plan_entitlements e JOIN subscription_plans p ON p.id = e.plan_id
                               WHERE e.feature_key = 'export_rows_per_month' ORDER BY p.key`);
  if (
    JSON.stringify(limits.map((r) => [r.key, r.limit_value === null ? null : Number(r.limit_value)])) !==
    JSON.stringify([
      ['ENTERPRISE', null],
      ['GROWTH', 10000000],
      ['PROFESSIONAL', 50000000],
      ['STARTER', 1000000],
    ])
  )
    problems.push(`export_rows_per_month per plan: ${JSON.stringify(limits)}`);
  const [reports] = await query(
    `SELECT permission_keys FROM navigation_items WHERE surface = 'WEB_ORG' AND key = 'org-reports'`,
  );
  if (JSON.stringify(reports?.permission_keys) !== '["report.standard.view"]')
    problems.push(`org-reports keys: ${JSON.stringify(reports)}`);
  for (const k of Object.keys(first)) if (first[k] !== second[k]) problems.push(`second seed changed ${k}`);
  const dup = await query(`SELECT tenant_id, key, count(*) FROM workflow_definitions WHERE is_published
                            GROUP BY 1, 2 HAVING count(*) > 1`);
  if (dup.length) problems.push(`more than one published version: ${JSON.stringify(dup)}`);
  // default-only organizations (never published their own version) run the current defaults
  const stale = await query(`
    SELECT t.id, w.key FROM tenants t CROSS JOIN (VALUES ('task', 'SUBMITTED'), ('expense_claim', 'PAID')) w(key, state)
     WHERE NOT EXISTS (SELECT 1 FROM workflow_definitions d WHERE d.tenant_id = t.id AND d.key = w.key AND d.published_by IS NOT NULL)
       AND NOT EXISTS (SELECT 1 FROM workflow_definitions d, jsonb_array_elements(d.definition -> 'states') s
                        WHERE d.tenant_id = t.id AND d.key = w.key AND d.is_published AND s ->> 'code' = w.state)`);
  if (own) {
    const [now] = await query(`SELECT id::text, version FROM workflow_definitions WHERE key = 'task' AND is_published`);
    if (now?.id !== own.id) problems.push(`customized task workflow replaced: ${JSON.stringify(now)}`);
  }
  if (stale.length) problems.push(`organizations without the current default workflow: ${JSON.stringify(stale)}`);
  if (customized) {
    // review M13: every published expense_claim carries the actions the code runs; the customized version is history
    const broken = await query(`
      SELECT d.tenant_id, d.version FROM workflow_definitions d
       WHERE d.key = 'expense_claim' AND d.is_published
         AND EXISTS (SELECT 1 FROM unnest(ARRAY['submit','withdraw','approve','reject','mark_paid']) a(action)
                      WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(d.definition -> 'transitions') x
                                         WHERE x ->> 'action' = a.action))`);
    if (broken.length) problems.push(`expense_claim workflows the code cannot run: ${JSON.stringify(broken)}`);
    if (claimRunnable) {
      const [now] = await query(
        `SELECT id::text FROM workflow_definitions WHERE key = 'expense_claim' AND is_published AND id = $1::uuid`,
        [ownClaim.id],
      );
      if (!now) problems.push('customized (runnable) expense_claim workflow replaced');
    } else {
      const kept = await query(`SELECT count(*)::int AS n FROM workflow_definitions
                                 WHERE key = 'expense_claim' AND published_by IS NOT NULL AND NOT is_published`);
      if (!kept[0]?.n) problems.push('customized expense_claim version not kept in the history');
    }
    // a claim left in RETURNED (a state of the customized v1) is moved to DRAFT, where its owner edits and resubmits
    const [claim] = await query(`
      INSERT INTO expense_claims (id, tenant_id, number, user_id, period_from, period_to, status, currency)
      SELECT gen_random_uuid(), u.tenant_id, 'UPGRADE-RETURNED', u.id, CURRENT_DATE, CURRENT_DATE, 'RETURNED', 'INR'
        FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE t.tenant_code = 'DEMO' ORDER BY u.created_at LIMIT 1
      RETURNING id::text`);
    await query(`SELECT phase9_core_workflow_guard()`);
    const [after] = await query(`SELECT status FROM expense_claims WHERE id = $1`, [claim.id]);
    if (after?.status !== 'DRAFT') problems.push(`RETURNED claim not remapped: ${JSON.stringify(after)}`);
    await query(`DELETE FROM expense_claims WHERE id = $1`, [claim.id]);
  }
  const [term] = await query(`SELECT labels ->> 'mr' AS mr FROM terminology_terms WHERE key = 'attendance'`);
  if (term?.mr !== 'हजेरी') problems.push(`platform default of attendance (mr) not updated: ${term?.mr}`);
  if (ownTerm) {
    const [kept] = await query(`SELECT labels ->> 'mr' AS mr FROM tenant_terminology WHERE id = $1::uuid`, [
      ownTerm.id,
    ]);
    if (kept?.mr !== 'उपस्थिती') problems.push(`organization term for attendance changed: ${kept?.mr}`);
  }
  const dailyRules = await query(`
    SELECT r.id::text, r.status, r.labels ->> 'en' AS en, v.definition -> 'steps' -> 0 -> 'route' ->> 'levels' AS levels,
           v.definition ->> 'priority' AS priority
      FROM approval_rules r JOIN tenants t ON t.id = r.tenant_id
      LEFT JOIN approval_rule_versions v ON v.rule_id = r.id AND v.version = r.published_version
     WHERE t.tenant_code = 'DEMO' AND r.key = 'plan_daily_own'`);
  if (dailyRules.length !== 1) problems.push(`plan_daily_own rules on DEMO: ${dailyRules.length}`);
  else if (ownRule) {
    const r = dailyRules[0];
    if (r.id !== ownRule.id || r.status !== 'INACTIVE' || r.levels !== '2')
      problems.push(`organization rule plan_daily_own changed: ${JSON.stringify(r)}`);
  } else if (dailyRules[0].status !== 'ACTIVE' || dailyRules[0].levels !== '1' || dailyRules[0].priority !== '-1000')
    problems.push(`default rule plan_daily_own missing or wrong: ${JSON.stringify(dailyRules[0])}`);
  if (repairInBase) {
    // the role an organization person edited stays as saved (a role nobody edited may follow the template: seedTenant
    // rewrites the DEMO system roles nobody edited on every run); only the DEMO seed adds the four Phase 11 permissions to
    // its admin role (upgradeDemoAdminKeys), and nothing else: a permission that was taken away does not come back
    const [admAfter] = await query(`SELECT permission_keys FROM roles WHERE id = $1::uuid`, [editedAdmin.id]);
    const admBefore = rolesBefore.find((r) => r.id === editedAdmin.id);
    const want = [...new Set([...(admBefore?.permission_keys ?? []), ...DEMO_ADMIN_KEYS])].sort();
    if (JSON.stringify([...(admAfter?.permission_keys ?? [])].sort()) !== JSON.stringify(want))
      problems.push(
        `edited ORG_ADMIN role after the upgrade: ${JSON.stringify(admAfter)}, want ${JSON.stringify(want)}`,
      );
    log('role repair (Phase 10 H6) already in the base: the edited role as saved, plus the four keys of the DEMO seed');
  } else {
    // Phase 10 review H6: the unedited stale role was repaired by the migration (history + audit), the edited one listed
    // once and left as the organization saved it (also by the seed)
    const [repaired] = await query(
      `SELECT count(*)::int AS n FROM audit_logs WHERE entity_id = $1 AND action = 'role.permissions_repaired'
          AND metadata -> 'addedKeys' ? 'task.record.escalate'`,
      [staleMgr.id],
    );
    const [mgrHist] = await query(
      `SELECT count(*)::int AS n FROM role_versions WHERE role_id = $1::uuid AND actor_user_id IS NULL
          AND reason LIKE 'Sumago release (Phase 10)%'`,
      [staleMgr.id],
    );
    if (!repaired?.n || !mgrHist?.n) problems.push('stale MANAGER role not repaired with history + audit');
    const [adm] = await query(`SELECT permission_keys FROM roles WHERE id = $1::uuid`, [editedAdmin.id]);
    if (adm.permission_keys.includes('leave.balance.manage'))
      problems.push('edited ORG_ADMIN role changed by the upgrade');
    const listed = await query(
      `SELECT metadata FROM audit_logs WHERE entity_id = $1 AND action = 'role.repair_skipped'`,
      [editedAdmin.id],
    );
    if (listed.length !== 1 || !listed[0].metadata.missingKeys.includes('leave.balance.manage'))
      problems.push(`edited ORG_ADMIN role not listed once: ${JSON.stringify(listed)}`);
  }
  // Phase 10 N.16: the app-made people are kept as they were, nobody duplicated
  for (const u of appMade) {
    const [now] = await query(
      `SELECT employee_code, full_name, mobile, status::text,
              (SELECT count(*)::int FROM user_credentials c WHERE c.user_id = users.id) AS creds,
              (SELECT count(*)::int FROM user_roles r WHERE r.user_id = users.id) AS roles
         FROM users WHERE id = $1::uuid`,
      [u.id],
    );
    if (!now || now.full_name !== u.full_name || now.employee_code !== u.employee_code || now.creds || now.roles)
      problems.push(`app-made person changed by the seed: ${JSON.stringify({ before: u, now })}`);
  }
  const dupPeople = await query(`
    SELECT tenant_id, lower(employee_code) AS code, count(*)::int FROM users GROUP BY 1, 2 HAVING count(*) > 1
    UNION ALL
    SELECT tenant_id, mobile, count(*)::int FROM users WHERE status = 'ACTIVE' GROUP BY 1, 2 HAVING count(*) > 1`);
  if (dupPeople.length) problems.push(`duplicate people: ${JSON.stringify(dupPeople)}`);
  // Phase 10 N.1: every policy field labelled in hi / mr; Home and Sync pinned mobile tabs
  const unlabelled = await query(
    `SELECT path FROM policy_fields WHERE is_active AND NOT (labels ? 'hi' AND labels ? 'mr')`,
  );
  if (unlabelled.length) problems.push(`policy fields without hi / mr: ${JSON.stringify(unlabelled)}`);
  const pinned = await query(`SELECT key FROM navigation_items WHERE surface = 'MOBILE_TAB' AND pinned ORDER BY key`);
  if (pinned.map((r) => r.key).join(',') !== 'home,sync') problems.push(`pinned tabs: ${JSON.stringify(pinned)}`);
  const missing =
    await query(`SELECT t.id, w.key FROM tenants t CROSS JOIN (VALUES ('visit'), ('task'), ('expense_claim'),
       ('leave_request'), ('attendance_correction')) w(key)
     WHERE NOT EXISTS (SELECT 1 FROM workflow_definitions d WHERE d.tenant_id = t.id AND d.key = w.key AND d.is_published)`);
  if (missing.length) problems.push(`organizations without a published workflow: ${JSON.stringify(missing)}`);
  const [demo] = await query(
    `SELECT count(*)::int AS n FROM visits v JOIN tenants t ON t.id = v.tenant_id WHERE t.tenant_code = 'DEMO'`,
  );
  if (!demo || demo.n < before.n) problems.push('DEMO visits lost in the upgrade');
  if (!strayOk) problems.push(`visit states: ${strayNow.n} without a version, ${JSON.stringify(strayRows)}`);
  if (problems.length) {
    failed = true;
    for (const p of problems) log(`FAIL ${p}`);
  } else log(`OK (${customized ? 'customized' : 'default'}): ${base} + DEMO data → current migrations + seed ×2`);
} catch (e) {
  failed = true;
  log(`FAIL ${e instanceof Error ? e.message : String(e)}`);
} finally {
  try {
    run(root, 'git', ['worktree', 'remove', '--force', tree]);
  } catch {
    /* already gone */
  }
  rmSync(work, { recursive: true, force: true });
  await admin(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
}
process.exit(failed ? 1 : 0);

// ───────────── Phase 11 B2: closure history (PHASE11_CONTRACT §13.B2) — a block of its own ─────────────
/** Rows of the closure history valid today against the live closure, over all organizations. */
async function closureToday() {
  const [c] = await query(`WITH hist AS (
      SELECT c.tenant_id, c.tree_key, c.ancestor_id, c.descendant_id, c.depth
        FROM hierarchy_closure_history c JOIN tenants t ON t.id = c.tenant_id
       WHERE c.valid_from <= (now() AT TIME ZONE t.timezone)::date
         AND (c.valid_to IS NULL OR c.valid_to > (now() AT TIME ZONE t.timezone)::date)
    ), live AS (SELECT tenant_id, tree_key, ancestor_id, descendant_id, depth FROM hierarchy_closure)
    SELECT (SELECT count(*) FROM (SELECT * FROM live EXCEPT SELECT * FROM hist) x)::int AS missing,
           (SELECT count(*) FROM (SELECT * FROM hist EXCEPT SELECT * FROM live) y)::int AS extra,
           (SELECT count(*) FROM live)::int AS live`);
  return c;
}

/**
 * After the current migrations, before the seed: when the base has no closure history yet, the migration only lists
 * the trees; the fill runs afterwards in short transactions (as in `npm run prisma:migrate`) — here stopped after two
 * blocks first and then continued — and today's rows equal the live closure.
 */
async function closureHistoryAfterMigration() {
  if (existsSync(path.join(tree, 'prisma/migrations/20270207200000_phase11_closure_history'))) return [];
  const problems = [];
  const [pending] = await query(
    `SELECT count(*)::int AS trees FROM hierarchy_closure_history_fill WHERE done_at IS NULL`,
  );
  const [rowsBefore] = await query(`SELECT count(*)::int AS n FROM hierarchy_closure_history`);
  if (!pending.trees || rowsBefore.n)
    problems.push(`after the migration: ${pending.trees} trees to fill, ${rowsBefore.n} history rows (want > 0, 0)`);
  run(root, 'node', ['scripts/closure-history-fill.mjs', '--block=2', '--max-blocks=2']);
  const [mid] = await query(`SELECT sum(blocks)::int AS blocks FROM hierarchy_closure_history_fill`);
  if (mid.blocks !== 2) problems.push(`fill stopped after 2 blocks: ${JSON.stringify(mid)}`);
  run(root, 'node', ['scripts/closure-history-fill.mjs', '--block=5']);
  const [left] = await query(`SELECT count(*)::int AS n FROM hierarchy_closure_history_fill WHERE done_at IS NULL`);
  if (left.n) problems.push(`${left.n} trees left unfilled`);
  const c = await closureToday();
  if (c.missing || c.extra || !c.live)
    problems.push(`closure history after the fill differs from the live closure: ${JSON.stringify(c)}`);
  else
    log(
      `closure history fill (Phase 11 B2): ${pending.trees} trees, stopped and continued; ${c.live} live rows valid today`,
    );
  return problems;
}

/** After the seeds: today's rows still equal the live closure. */
async function closureHistoryAfterSeed() {
  const c = await closureToday();
  return c.missing || c.extra
    ? [`closure history after the seed differs from the live closure: ${JSON.stringify(c)}`]
    : [];
}
// ───────────── end Phase 11 B2 ─────────────
