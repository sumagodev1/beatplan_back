import { randomUUID } from 'node:crypto';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { inject } from 'vitest';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { KpiDefinitionsService } from '../../src/insights/kpi/kpi-definitions.service.js';
import { KPI_CATALOGUE } from '../../src/planning/planning-defaults.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { TargetsService } from '../../src/planning/targets.service.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * Phase 11 module B3a (PHASE11_CONTRACT §2.3, §11.2 B3a): KPI definitions with formulas, their versions, the upgrade of
 * the definitions of Phase 8, the measure catalogue — and the proof that today's figures do not change.
 */
const api = '/api/v1';
const FILE = 'prisma/migrations/20270208100000_phase11_kpi_definitions/migration.sql';
const NOTICE_FILE = 'prisma/migrations/20270208110000_phase11_kpi_notice/migration.sql';
type Row = {
  code: string;
  version: number;
  active: boolean;
  labels: Record<string, string>;
  formula: { kind: string; numerator?: Record<string, number>; components?: Record<string, number> } | null;
  [k: string]: unknown;
};
type Tenant = Awaited<ReturnType<typeof seedTestTenant>>;

describeDb('Phase 11 B3a — KPI definitions, versions, upgrade, measures', () => {
  let h: Harness;
  let A: Tenant;
  let B: Tenant;
  let admin: WebSession;
  let adminB: WebSession;
  let mgr: WebSession;
  let hq = '';

  const send = (m: 'post' | 'patch', path: string, body: object, s: WebSession = admin) =>
    h
      .http()
      [m](`${api}${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const get = (path: string, s: WebSession = admin) => h.http().get(`${api}${path}`).set(s.headers);
  const list = async (s: WebSession = admin) => (await get('/admin/kpi-definitions', s).expect(200)).body.data as Row[];
  const row = async (code: string, s: WebSession = admin) => (await list(s)).find((k) => k.code === code)!;
  const patch = async (code: string, body: object, s: WebSession = admin) =>
    send('patch', `/admin/kpi-definitions/${code}`, { version: (await row(code, s)).version, ...body }, s);
  const codes = (r: { body: { error: { details: { path: string; code: string }[] } } }) =>
    r.body.error.details.map((i) => `${i.path}:${i.code}`);
  const day = (offset: number) => {
    const d = new Date(`${A.today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };

  /** Runs the migration file as it is (all organizations), as the owner, in one transaction. */
  const migrate = async () => {
    const c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    try {
      await c.query('BEGIN');
      for (const file of [FILE, NOTICE_FILE]) await c.query(readFileSync(file, 'utf8'));
      await c.query('COMMIT');
    } finally {
      await c.end();
    }
  };
  /** Puts an organization back to the definitions of Phase 8: version 1 with the old keys only, no score. */
  const asPhase10 = async (t: Tenant) => {
    const where = { tenantId: t.tenantId };
    await h.owner.kpiVersion.deleteMany({ where });
    await h.owner.kpiDefinition.deleteMany({ where: { ...where, code: 'productivity_score' } });
    for (const k of KPI_CATALOGUE.filter((x) => x.code !== 'productivity_score')) {
      const d = await h.owner.kpiDefinition.update({
        where: { tenantId_code: { tenantId: t.tenantId, code: k.code } },
        data: { version: 1, active: true, unit: k.unit, definition: k.definition as Prisma.InputJsonValue },
      });
      await h.owner.kpiVersion.create({
        data: {
          tenantId: t.tenantId,
          kpiId: d.id,
          version: 1,
          definition: { unit: k.unit, aggregation: k.aggregation, ...k.definition },
        },
      });
    }
  };
  const edit = async (t: Tenant, code: string, data: Prisma.KpiDefinitionUpdateInput) =>
    h.owner.kpiDefinition.update({ where: { tenantId_code: { tenantId: t.tenantId, code } }, data });

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'KPA');
    B = await seedTestTenant(h, 'KPB');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    mgr = await webLogin(h, A.code, '9876543211');
    hq = (
      await h.owner.hierarchyNode.findFirstOrThrow({
        where: { tenantId: A.tenantId, treeKey: 'ORG_REPORTING', code: 'HQ' },
      })
    ).id;
  });
  afterAll(async () => h?.close());

  // ───────────────────────────── a closed week and an upgrade that cannot take a figure over ─────────────────────────

  it('a closed week with weekly targets of all six types keeps every value, also of a KPI that is switched off now; one notice', async () => {
    const C = await seedTestTenant(h, 'KPW');
    const adminC = await webLogin(h, C.code, C.adminEmail, DEMO_PASSWORD);
    const where = { tenantId: C.tenantId };
    const today = new Date(`${C.today}T00:00:00Z`);
    await asPhase10(C);
    // an organization's own definition nobody can translate; the KPI of the target type SALES is one of them
    for (const code of ['sales_value', 'coverage_pct'])
      await edit(C, code, { version: 2, definition: { source: 'SOMETHING_ELSE' } });
    await send('post', '/admin/planning/periods/generate', {}, adminC).expect(200);
    const week = await h.owner.planningPeriod.findFirstOrThrow({
      where: { ...where, kind: 'WEEK', startDate: { lte: today }, endDate: { gte: today } },
    });
    const types = await h.owner.masterValue.findMany({ where: { ...where, list: { key: 'target_type' } } });
    expect(types).toHaveLength(6);
    for (const t of types) {
      const r = await send('post', '/admin/targets', { periodKind: 'WEEK', typeCode: t.code, value: 50 }, adminC);
      expect(r.status, `${t.code} ${JSON.stringify(r.body)}`).toBeLessThan(300);
    }
    // only a target in force has an achievement (P11-C61)
    await h.owner.target.updateMany({ where, data: { status: 'PUBLISHED' } });
    const root = await h.owner.hierarchyNode.findFirstOrThrow({
      where: { ...where, treeKey: 'ORG_REPORTING', code: 'HQ' },
    });
    let n = 10;
    for (const s of [
      { subjectKind: 'USER', subjectId: C.userId },
      { subjectKind: 'NODE', subjectId: root.id },
    ])
      for (const k of KPI_CATALOGUE.filter((x) => x.code !== 'productivity_score'))
        await h.owner.kpiSnapshot.create({
          data: {
            ...where,
            ...s,
            periodId: week.id,
            kpiCode: k.code,
            actualValue: ++n,
            frozen: true,
            computedAt: new Date(),
          },
        });
    const show = async () => {
      const out = [];
      for (const q of [`userId=${C.userId}`, '']) {
        const d = (await get(`/admin/targets/achievement?periodKind=WEEK&date=${C.today}&${q}`, adminC).expect(200))
          .body.data as { frozen: boolean; items: unknown[]; kpis: { code: string; value: number }[] };
        out.push({ ...d, asOf: null });
      }
      return out;
    };
    const before = await show();
    expect(before.map((b) => b.frozen)).toEqual([true, true]);
    expect(before[1]!.items).toHaveLength(6);
    await migrate();
    expect(await row('sales_value', adminC)).toMatchObject({
      active: false,
      needsDefinition: true,
      targetTypes: expect.arrayContaining(['SALES']),
    });
    expect(await show()).toEqual(before);

    // one notice to the holders of kpi.definition.manage, and one audit row that names the target types
    const queued = () =>
      h.owner.outboxEvent.findMany({ where: { ...where, aggregateId: 'phase-11:kpi_definition_needed' } });
    const audits = () => h.owner.auditLog.findMany({ where: { ...where, action: 'kpi.definition_notice_queued' } });
    const adminId = (await h.owner.user.findFirstOrThrow({ where: { ...where, email: C.adminEmail } })).id;
    expect((await queued()).map((o) => (o.payload as { recipients: string[] }).recipients)).toEqual([[adminId]]);
    expect((await audits()).map((a) => a.metadata)).toEqual([
      {
        codes: ['coverage_pct', 'sales_value'],
        targetTypes: types
          .filter((t) => ['coverage_pct', 'sales_value'].includes((t.metadata as { kpiKey?: string }).kpiKey ?? ''))
          .map((t) => t.code)
          .sort(),
        recipients: 1,
        release: 'phase-11',
      },
    ]);
    await h.app.get(OutboxDispatcher).drain(new Date(), { tenantId: C.tenantId });
    const inbox = await h.owner.notification.findMany({ where: { ...where, templateKey: 'kpi.definition_needed' } });
    expect(inbox.map((x) => [x.userId, x.title])).toEqual([[adminId, 'Please define some figures again']]);
    await migrate();
    expect([(await queued()).length, (await audits()).length]).toEqual([1, 1]);
    // an organization the upgrade could take over completely gets none
    expect(
      await h.owner.outboxEvent.count({
        where: { tenantId: A.tenantId, aggregateId: 'phase-11:kpi_definition_needed' },
      }),
    ).toBe(0);
  });

  // ───────────────────────────── today's figures ─────────────────────────────

  describe('the figures of the targets API: hand-calculated, from the facts after the upgrade (B4b)', () => {
    let before: unknown;

    /** Achievement of the person, the top node and the organization, and the stored snapshots. */
    const figures = async () => {
      const targets = h.app.get(TargetsService);
      await h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) => targets.recomputeIn(tx, A.today), { timeout: 60_000 } as never);
      const out: Record<string, unknown> = {};
      for (const kind of ['MONTH', 'WEEK'])
        for (const q of [`userId=${A.userId}`, `nodeId=${hq}`, '']) {
          const r = await get(`/admin/targets/achievement?periodKind=${kind}&date=${A.today}&${q}`).expect(200);
          out[`${kind} ${q ? q.split('=')[0] : 'org'}`] = { ...r.body.data, asOf: null };
        }
      const snaps = await h.owner.kpiSnapshot.findMany({
        where: { tenantId: A.tenantId },
        orderBy: [{ periodId: 'asc' }, { subjectKind: 'asc' }, { subjectId: 'asc' }, { kpiCode: 'asc' }],
      });
      out.snapshots = snaps.map(({ periodId, subjectKind, subjectId, kpiCode, ...s }) => ({
        periodId,
        subjectKind,
        subjectId,
        kpiCode,
        values: [s.targetValue, s.plannedValue, s.actualValue, s.gap, s.achievementPct].map(
          (x) => x?.toString() ?? null,
        ),
      }));
      return out as Record<string, { kpis: { code: string; value: number | null }[] }> & { snapshots: unknown[] };
    };

    it('setup: visits, planned work, order values — and the definitions as Phase 8 left them', async () => {
      const today = new Date(`${A.today}T00:00:00Z`);
      const wf = async (key: string, code: string) => {
        const w = await h.owner.workflowDefinition.findFirstOrThrow({
          where: { tenantId: A.tenantId, key, isPublished: true },
        });
        const s = (w.definition as { states: { code: string; category: string }[] }).states.find(
          (x) => x.category === code,
        )!;
        return { status: s.code, workflowVersion: w.version };
      };
      const done = await wf('visit', 'DONE');
      const [v0, v1, v2, v3, v4] = A.visitIds as [string, string, string, string, string];
      const customerOf = new Map(
        (await h.owner.visit.findMany({ where: { id: { in: A.visitIds } } })).map((v) => [v.id, v.customerId]),
      );
      for (const [id, outcome] of [
        [v0, 'ORDER'],
        [v1, 'ORDER'],
        [v2, 'NO_ORDER'],
        [v3, 'ORDER'],
      ] as const)
        await h.owner.visit.update({
          where: { id },
          data: { ...done, outcome, completedAt: new Date(), productive: outcome === 'ORDER', plannedDate: today },
        });
      const sub = (recordId: string, data: object, minutesAgo: number) => ({
        tenantId: A.tenantId,
        formKey: 'visit_capture',
        formVersion: 1,
        entityKey: 'visit',
        recordId,
        data,
        submittedBy: A.userId,
        operationId: randomUUID(),
        createdAt: new Date(Date.now() - minutesAgo * 60_000),
      });
      await h.owner.formSubmission.createMany({
        data: [
          sub(v0, { orderValue: 1000, collectionAmount: 100, billed: 7 }, 5),
          sub(v1, { orderValue: 500 }, 9),
          sub(v1, { orderValue: 250.5, billed: 5.25 }, 4),
          sub(v4, { orderValue: 999 }, 3), // not done: never counted
        ],
      });
      await send('post', '/admin/planning/periods/generate', {}).expect(200);
      const week = await h.owner.planningPeriod.findFirstOrThrow({
        where: { tenantId: A.tenantId, kind: 'WEEK', startDate: { lte: today }, endDate: { gte: today } },
      });
      const live = await wf('plan', 'IN_PROGRESS');
      const plan = await h.owner.plan.create({
        data: { tenantId: A.tenantId, periodId: week.id, kind: 'WEEK', ownerUserId: A.userId, ...live },
      });
      const item = (state: string, visitId?: string, itemType = 'VISIT') => ({
        tenantId: A.tenantId,
        planId: plan.id,
        userId: A.userId,
        date: today,
        itemType,
        state,
        customerId: itemType === 'VISIT' ? customerOf.get(visitId ?? v4)! : null,
        visitId: visitId ?? null,
      });
      await h.owner.planItem.createMany({
        data: [
          item('EXECUTED', v0),
          item('EXECUTED', v1),
          item('EXECUTED', v2),
          item('MISSED'),
          item('PENDING'),
          item('CARRIED_FORWARD'),
          item('EXECUTED', undefined, 'ACTIVITY'),
          item('PLANNED', undefined, 'ACTIVITY'),
        ],
      });
      const t = (
        await send('post', '/admin/targets', { periodKind: 'MONTH', typeCode: 'VISIT', value: 40 }).expect(200)
      ).body.data as { id: string; version: number };
      await send('post', `/admin/targets/${t.id}/transitions`, { version: t.version, action: 'publish' }).expect(200);
      await asPhase10(A);
      // one definition the organization edited: its own field, name and place
      await edit(A, 'collection_value', {
        version: 3,
        labels: { en: 'Billed', mr: 'बिल' },
        sortOrder: 7,
        definition: { source: 'VISIT_FORM_FIELD', field: 'billed' },
      });
    });

    it('after the upgrade, from the facts: the hand-calculated figures', async () => {
      // B4b: the targets API reads the facts (FiguresService), which exist with the definitions of the upgrade
      await migrate();
      expect(await h.owner.kpiVersion.count({ where: { tenantId: A.tenantId, version: 2 } })).toBeGreaterThan(20);
      await h.app.get(InsightsFactsJob).runTenant(A.tenantId, { hhmm: '10:00', only: ['marks', 'period'] });
      const f = await figures();
      before = f;
      const inScope = await h.owner.customer.count({
        where: { tenantId: A.tenantId, assignedUserId: A.userId, deletedAt: null },
      });
      expect(inScope).toBeGreaterThan(3);
      const user = Object.fromEntries(f['MONTH userId']!.kpis.map((k) => [k.code, k.value]));
      expect(user).toMatchObject({
        planned_visits: 6, // 3 done + missed + pending + carried forward
        completed_visits: 4,
        unplanned_visits: 1,
        // §2.4: today counts planned to date, without the items still PLANNED or PENDING — 3 of 5
        visit_adherence_pct: 60,
        productive_visit_pct: 75, // 3 of 4
        coverage_pct: Math.round((4 / inScope) * 10000) / 100,
        missed_visits: 1,
        pending_visits: 1,
        // §2.4: only an item that a carry-forward decision moved on (carry_forward_records); a state alone is not one
        carry_forward_count: 0,
        order_count: 3,
        sales_value: 1250.5, // 1000 + the latest submission of the second visit
        collection_value: 12.25, // the organization's own field: 7 + 5.25
        activities_done: 1,
        attendance_pct: null,
        task_completion_pct: null,
      });
      // one row per KPI of the top node, the visit target with target 40, planned 6, actual 4, gap 36, 10 %
      expect(f.snapshots).toHaveLength(22);
      expect(f.snapshots).toContainEqual(
        expect.objectContaining({ kpiCode: 'completed_visits', values: ['40', '6', '4', '36', '10'] }),
      );
    });

    it('after an organization changes weights, thresholds and measures: the targets API follows them (B4b)', async () => {
      const half = await patch('attendance_pct', {
        formula: { kind: 'RATIO', numerator: { attended_days: 1, half_days: -0.5 }, denominator: { working_day: 1 } },
      });
      expect(half.status, JSON.stringify(half.body)).toBe(200);
      const r = await patch('productive_visit_pct', {
        formula: { kind: 'RATIO', numerator: { productive_visits: 2 }, denominator: { completed_visits: 1 } },
        thresholds: { good: 50, warn: 40 },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const after = await figures();
      const kp = (x: typeof after) => Object.fromEntries(x['MONTH userId']!.kpis.map((k) => [k.code, k.value]));
      // 2 × 3 productive of 4 completed = 150 %; every other figure as before
      expect(kp(after)).toEqual({ ...kp(before as typeof after), productive_visit_pct: 150 });
    });
  });

  // ───────────────────────────── upgrade ─────────────────────────────

  describe('upgrade of Phase 8 definitions', () => {
    it('as seeded → version 2 with the seeded formula, 400 days back; edited → translated, name, place and state kept', async () => {
      await asPhase10(B);
      await edit(B, 'sales_value', {
        version: 2,
        labels: { en: 'Net sales' },
        sortOrder: 3,
        definition: { source: 'VISIT_FORM_FIELD', field: 'netValue' },
      });
      await edit(B, 'order_count', {
        version: 4,
        active: false,
        definition: { source: 'VISIT_OUTCOME', outcome: 'FOLLOW_UP' },
      });
      await edit(B, 'missed_visits', { version: 2, definition: { source: 'PLAN_ITEMS', state: 'RESCHEDULED' } });
      await edit(B, 'expense_per_visit', { version: 2, definition: { source: 'SQL', text: 'select 1' } });
      await edit(B, 'coverage_pct', {
        version: 2,
        definition: { source: 'RATIO', numerator: 'completed_visits', denominator: 'customers_in_scope' },
      });
      await migrate();

      const all = new Map((await list(adminB)).map((k) => [k.code, k]));
      expect(all.size).toBe(KPI_CATALOGUE.length);
      const touched = ['sales_value', 'order_count', 'missed_visits', 'expense_per_visit', 'coverage_pct'];
      for (const k of KPI_CATALOGUE.filter((x) => !touched.includes(x.code) && x.code !== 'productivity_score'))
        expect(all.get(k.code), k.code).toMatchObject({
          version: 2,
          active: true,
          formula: k.formula,
          direction: k.direction,
          thresholds: k.thresholds ?? null,
          definitionVersion: 2,
          versionInForce: 2,
          effectiveFrom: day(-400),
          definition: k.definition.formula ? expect.anything() : k.definition, // the old keys are still there
        });
      expect(all.get('productivity_score')).toMatchObject({ active: false, version: 1, effectiveFrom: day(-400) });
      expect(all.get('sales_value')).toMatchObject({
        labels: { en: 'Net sales' },
        sortOrder: 3,
        version: 3,
        formula: { kind: 'SUM', numerator: { 'field:netValue': 1 }, scale: 1 },
        definition: { source: 'VISIT_FORM_FIELD', field: 'netValue' },
      });
      expect(all.get('order_count')).toMatchObject({
        active: false,
        version: 5,
        formula: { numerator: { 'outcome:FOLLOW_UP': 1 } },
      });
      expect(all.get('missed_visits')).toMatchObject({ formula: { numerator: { rescheduled_visits: 1 } } });
    });

    it('not translatable → switched off, named once in the audit trail, "please define again"', async () => {
      for (const code of ['expense_per_visit', 'coverage_pct'])
        expect(await row(code, adminB), code).toMatchObject({
          active: false,
          formula: null,
          needsDefinition: true,
          versionInForce: null,
        });
      const audits = () =>
        h.owner.auditLog.findMany({ where: { tenantId: B.tenantId, action: 'kpi.definition_upgrade_failed' } });
      expect((await audits()).map((a) => (a.metadata as { code: string }).code).sort()).toEqual([
        'coverage_pct',
        'expense_per_visit',
      ]);
      // switching it on without a formula is refused; defining it again works
      const on = await patch('expense_per_visit', { active: true }, adminB);
      expect(on.status).toBe(400);
      expect(codes(on)).toEqual(['formula:REQUIRED']);
      const seeded = KPI_CATALOGUE.find((k) => k.code === 'expense_per_visit')!.formula;
      const again = await patch('expense_per_visit', { active: true, formula: seeded }, adminB);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(again.body.data).toMatchObject({ active: true, needsDefinition: false, effectiveFrom: B.today });
    });

    it('run a second time: nothing changes', async () => {
      const state = async () => ({
        defs: await h.owner.kpiDefinition.findMany({ orderBy: { id: 'asc' } }),
        versions: await h.owner.kpiVersion.count(),
        audits: await h.owner.auditLog.count(),
        lists: await h.owner.masterList.count({ where: { key: 'ageing_bucket' } }),
        tenants: await h.owner.tenant.findMany({ select: { id: true, configVersion: true }, orderBy: { id: 'asc' } }),
      });
      const before = await state();
      await migrate();
      expect(await state()).toEqual(before);
    });

    it('the translation of every unedited definition equals the seeded formula', async () => {
      await asPhase10(B);
      // version 2 = "edited", so the translation is used although the content is the seeded one
      await h.owner.kpiDefinition.updateMany({ where: { tenantId: B.tenantId }, data: { version: 2 } });
      await migrate();
      const all = new Map((await list(adminB)).map((k) => [k.code, k]));
      for (const k of KPI_CATALOGUE) expect(all.get(k.code)!.formula, k.code).toEqual(k.formula);
    });

    it('master ageing_bucket: missing → added with three groups; a list the organization has is left alone', async () => {
      const mine = { tenantId: B.tenantId, key: 'ageing_bucket' };
      const l = await h.owner.masterList.findFirstOrThrow({ where: mine });
      await h.owner.masterValue.deleteMany({ where: { listId: l.id } });
      await h.owner.masterList.delete({ where: { id: l.id } });
      const a = await h.owner.masterList.findFirstOrThrow({ where: { ...mine, tenantId: A.tenantId } });
      await h.owner.masterValue.updateMany({
        where: { listId: a.id, code: 'D0_7' },
        data: { metadata: { fromDays: 0, toDays: 5 } },
      });
      await migrate();
      const values = async (tenantId: string) =>
        (
          await h.owner.masterValue.findMany({
            where: { list: { key: 'ageing_bucket', tenantId }, deletedAt: null },
            orderBy: { sortOrder: 'asc' },
          })
        ).map((v) => [v.code, v.metadata]);
      expect(await values(B.tenantId)).toEqual([
        ['D0_7', { fromDays: 0, toDays: 7 }],
        ['D8_30', { fromDays: 8, toDays: 30 }],
        ['D31_PLUS', { fromDays: 31, toDays: null }],
      ]);
      expect((await values(A.tenantId))[0]).toEqual(['D0_7', { fromDays: 0, toDays: 5 }]);
    });
  });

  // ───────────────────────────── API ─────────────────────────────

  describe('definitions through the API', () => {
    it('a new organization: formula in version 1, score switched off, derived fields', async () => {
      const N = await seedTestTenant(h, 'KPN');
      const s = await webLogin(h, N.code, N.adminEmail, DEMO_PASSWORD);
      const all = await list(s);
      expect(all).toHaveLength(KPI_CATALOGUE.length);
      expect(all.every((k) => k.version === 1 && k.versionInForce === 1 && k.standard)).toBe(true);
      expect(all.filter((k) => !k.active).map((k) => k.code)).toEqual(['productivity_score']);
      expect(all.find((k) => k.code === 'distance_travelled')).toMatchObject({
        requires: ['gps.timeline.view'],
        modules: ['gps_tracking'],
        measures: ['distance_km'],
        frozenAtClosure: false,
      });
    });

    it('requires, module(s) and frozenAtClosure sent by a client → 400, nothing saved', async () => {
      const before = await h.owner.kpiVersion.count({ where: { tenantId: A.tenantId } });
      const formula = { kind: 'SUM', numerator: { distance_km: 1 } };
      const own = { code: 'x_cheat', labels: { en: 'Cheat' }, unit: 'DISTANCE', formula };
      for (const extra of [{ requires: [] }, { module: 'visits' }, { modules: [] }, { frozenAtClosure: true }]) {
        expect((await patch('distance_travelled', extra)).status, JSON.stringify(extra)).toBe(400);
        await send('post', '/admin/kpi-definitions', { ...own, ...extra }).expect(400);
        await send('post', '/admin/kpi-definitions', { ...own, formula: { ...formula, ...extra } }).expect(400);
      }
      expect(await h.owner.kpiVersion.count({ where: { tenantId: A.tenantId } })).toBe(before);
      // also a stored row cannot widen access: the answer comes from the catalogue
      const def = (await row('distance_travelled')).definition as object;
      await edit(A, 'distance_travelled', {
        definition: { ...def, requires: [], module: 'visits', frozenAtClosure: true },
      });
      expect(await row('distance_travelled')).toMatchObject({
        requires: ['gps.timeline.view'],
        modules: ['gps_tracking'],
        frozenAtClosure: false,
      });
      await edit(A, 'distance_travelled', { definition: def });
    });

    it('own KPI: created from the catalogue, versioned, unique, audited', async () => {
      const body = {
        code: 'x_km_per_visit',
        labels: { en: 'Km per visit', mr: 'प्रति भेट किमी' },
        unit: 'DISTANCE',
        direction: 'DOWN',
        formula: { kind: 'RATIO', numerator: { distance_km: 1 }, denominator: { completed_visits: 1 } },
      };
      const made = (await send('post', '/admin/kpi-definitions', body).expect(200)).body.data as Row;
      expect(made).toMatchObject({
        version: 1,
        standard: false,
        formula: { scale: 1 },
        requires: ['gps.timeline.view', 'visit.record.view'],
        modules: ['gps_tracking', 'visits'],
        effectiveFrom: A.today,
        versionInForce: 1,
      });
      expect((await send('post', '/admin/kpi-definitions', body).expect(409)).body.error.code).toBe('DUPLICATE');
      await send('post', '/admin/kpi-definitions', { ...body, code: 'km_per_visit' }).expect(400);
      const bad = await send('post', '/admin/kpi-definitions', {
        ...body,
        code: 'x_bad',
        formula: { kind: 'SUM', numerator: { 'field:notThere': 1, 'outcome:NOPE': 1, nope: 1 } },
      }).expect(400);
      expect(codes(bad)).toEqual([
        'formula.numerator.field:notThere:UNKNOWN_MEASURE',
        'formula.numerator.outcome:NOPE:UNKNOWN_MEASURE',
        'formula.numerator.nope:UNKNOWN_MEASURE',
      ]);
      const audit = await h.owner.auditLog.findFirstOrThrow({
        where: { tenantId: A.tenantId, action: 'kpi.definition_created' },
      });
      expect(audit.metadata).toMatchObject({ code: 'x_km_per_visit' });
    });

    it('at most 50 own KPIs, also with two requests at the same time', async () => {
      const own = (i: number) => ({
        tenantId: A.tenantId,
        code: `x_fill_${i}`,
        labels: { en: `Fill ${i}` },
        unit: 'COUNT',
        aggregation: 'SUM',
        active: false,
      });
      await h.owner.kpiDefinition.createMany({ data: Array.from({ length: 48 }, (_, i) => own(i)) });
      const one = (code: string) =>
        send('post', '/admin/kpi-definitions', {
          code,
          labels: { en: code },
          unit: 'COUNT',
          formula: { kind: 'SUM', numerator: { completed_visits: 1 } },
        });
      const res = await Promise.all([one('x_last_a'), one('x_last_b')]);
      expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(res.find((r) => r.status === 409)!.body.error.details).toMatchObject({ reason: 'LIMIT_REACHED', max: 50 });
      await h.owner.kpiDefinition.deleteMany({ where: { tenantId: A.tenantId, code: { startsWith: 'x_fill_' } } });
    });

    it('versions: from today or later, a stale version is refused, labels alone write no new definition', async () => {
      const k = await row('approval_turnaround');
      const formula = { kind: 'RATIO', numerator: { approval_minutes: 2 }, denominator: { approvals_decided: 1 } };
      expect(codes(await patch(k.code, { formula, effectiveFrom: day(-1) }))).toEqual(['effectiveFrom:OUT_OF_RANGE']);
      expect(codes(await patch(k.code, { labels: { en: 'X' }, effectiveFrom: day(1) }))).toEqual([
        'effectiveFrom:NOTHING_TO_CHANGE',
      ]);
      const saved = (await patch(k.code, { formula, effectiveFrom: day(5), reason: 'Trial' })).body.data as Row;
      expect(saved).toMatchObject({
        version: k.version + 1,
        definitionVersion: k.version + 1,
        versionInForce: k.versionInForce,
        effectiveFrom: day(5),
      });
      const stale = await send('patch', `/admin/kpi-definitions/${k.code}`, { version: k.version, active: false });
      expect([stale.status, stale.body.error.details]).toEqual([
        409,
        { reason: 'VERSION_CONFLICT', currentVersion: k.version + 1 },
      ]);
      const count = () => h.owner.kpiVersion.count({ where: { tenantId: A.tenantId, kpiId: k.id as string } });
      const n = await count();
      const named = (await patch(k.code, { labels: { en: 'Approval time' }, sortOrder: 1 })).body.data as Row;
      expect(named).toMatchObject({ labels: { en: 'Approval time' }, definitionVersion: k.version + 1 });
      expect(await count()).toBe(n);
      const versions = (await get(`/admin/kpi-definitions/${k.code}/versions`).expect(200)).body.data;
      expect(versions[0]).toMatchObject({
        version: k.version + 1,
        inForce: false,
        effectiveFrom: day(5),
        changeNote: 'Trial',
        actor: { name: expect.any(String) },
      });
      expect(versions.filter((v: { inForce: boolean }) => v.inForce)).toHaveLength(1);
      expect(versions.at(-1)).toMatchObject({ version: 1, effectiveFrom: null, formula: null });
    });

    it('a change that is scheduled: nothing left out of a request comes from it, and it is never lost unnoticed', async () => {
      const code = 'x_scheduled';
      const old = {
        kind: 'RATIO',
        numerator: { productive_visits: 1 },
        denominator: { completed_visits: 1 },
        scale: 100,
      };
      const later = { ...old, numerator: { productive_visits: 2 } };
      await send('post', '/admin/kpi-definitions', {
        code,
        labels: { en: 'S' },
        unit: 'PERCENT',
        formula: old,
        direction: 'UP',
      }).expect(200);
      const k = await row(code);
      const t = { good: 70, warn: 40 };
      const planned = (await patch(code, { formula: later, effectiveFrom: day(20) })).body.data as Row;
      expect(planned).toMatchObject({ definitionVersion: k.version + 1, versionInForce: k.versionInForce });

      const lost = await patch(code, { thresholds: t });
      expect([lost.status, lost.body.error.code, lost.body.error.details]).toEqual([
        409,
        'CONFLICT',
        { reason: 'SCHEDULED_CHANGE', version: k.version + 1, effectiveFrom: day(20) },
      ]);
      // labels, order and state do not touch it
      const named = (await patch(code, { labels: { en: 'Productive' }, sortOrder: 7 })).body.data as Row;
      expect(named).toMatchObject({ formula: later, effectiveFrom: day(20), versionInForce: k.versionInForce });

      // only the thresholds, from today: today's formula stays, the scheduled one is dropped on request and audited
      const saved = (await patch(code, { thresholds: t, replaceScheduled: true })).body.data as Row;
      expect(saved).toMatchObject({ formula: old, thresholds: t, effectiveFrom: A.today });
      expect(saved.versionInForce).toBe(saved.version);
      const audit = await h.owner.auditLog.findFirstOrThrow({
        where: { tenantId: A.tenantId, action: 'kpi.definition_updated', entityId: k.id as string },
        orderBy: { createdAt: 'desc' },
      });
      expect(audit.metadata).toMatchObject({
        replacedScheduled: [{ version: k.version + 1, effectiveFrom: day(20) }],
      });

      // a change after the scheduled one builds on it and does not touch it
      await patch(code, { formula: later, effectiveFrom: day(20) });
      const after = (await patch(code, { thresholds: { good: 80, warn: 50 }, effectiveFrom: day(30) })).body
        .data as Row;
      expect(after).toMatchObject({ formula: later, effectiveFrom: day(30), versionInForce: saved.version });

      // both are taken back: today's definition again, without an end
      const back = (await patch(code, { replaceScheduled: true })).body.data as Row;
      expect(back).toMatchObject({ formula: old, thresholds: t, effectiveFrom: A.today });
      expect(back.versionInForce).toBe(back.version);

      // the scheduled day has begun: nothing is waiting any more, and the client is told so instead of a silent 200
      const begun = (await patch(code, { formula: later, effectiveFrom: day(5) })).body.data as Row;
      await h.owner.$executeRaw`
        UPDATE kpi_versions SET effective_from = effective_from - 7
         WHERE tenant_id = ${A.tenantId}::uuid AND kpi_id = ${k.id as string}::uuid AND version = ${begun.version}`;
      for (const more of [{}, { labels: { en: 'Renamed' } }]) {
        const r = await patch(code, { replaceScheduled: true, ...more });
        expect([r.status, codes(r)]).toEqual([400, ['replaceScheduled:NOTHING_TO_CHANGE']]);
      }
      const same = (await patch(code, {})).body.data as Row;
      expect(same).toMatchObject({ formula: later, labels: { en: 'Productive' } });
      // together with a real change it stays allowed
      expect((await patch(code, { replaceScheduled: true, formula: old })).status).toBe(200);
    });

    it('restateFrom without a formula: the formula of that day, never a scheduled one or an old one unnoticed', async () => {
      const code = 'restated';
      const base = {
        kind: 'RATIO',
        numerator: { completed_visits: 1 },
        denominator: { planned_visits: 1 },
        scale: 100,
      };
      const x = { code: `x_${code}`, labels: { en: 'R' }, unit: 'PERCENT', formula: base };
      await send('post', '/admin/kpi-definitions', x).expect(200);
      const next = { ...base, numerator: { completed_visits: 2 } };
      const month = `${day(-40).slice(0, 7)}-01`;
      const reason = 'Past months';
      await patch(x.code, { formula: next, effectiveFrom: day(9) });
      expect((await patch(x.code, { restateFrom: month, reason })).body.error.details).toMatchObject({
        reason: 'SCHEDULED_CHANGE',
      });
      const restated = (await patch(x.code, { restateFrom: month, reason, replaceScheduled: true })).body.data as Row;
      expect(restated).toMatchObject({ formula: base, effectiveFrom: month });
      // changed today: the past has another formula, so the request has to name the one it means
      await patch(x.code, { formula: next });
      const unclear = await patch(x.code, { restateFrom: month, reason });
      expect([unclear.status, codes(unclear)]).toEqual([400, ['formula:REQUIRED']]);
      expect((await patch(x.code, { restateFrom: month, reason, formula: next })).body.data).toMatchObject({
        formula: next,
        effectiveFrom: month,
      });
    });

    it('a component of a score is checked in every version that applies from the first day on', async () => {
      const ratio = {
        kind: 'RATIO',
        numerator: { completed_visits: 1 },
        denominator: { planned_visits: 1 },
        scale: 100,
      };
      const score = { kind: 'COMPOSITE', components: { attendance_pct: 100 }, scale: 1 };
      const own = (code: string, formula: object, more: object = {}) =>
        send('post', '/admin/kpi-definitions', { code, labels: { en: code }, unit: 'PERCENT', formula, ...more });
      const uses = (part: string) => ({ kind: 'COMPOSITE', components: { [part]: 100 }, scale: 1 });
      // a ratio today, a score of its own later
      await own('x_part_a', ratio).expect(200);
      expect((await patch('x_part_a', { formula: score, effectiveFrom: day(10) })).status).toBe(200);
      expect(codes(await own('x_uses_a', uses('x_part_a')))).toEqual(['formula.components.x_part_a:NOT_ALLOWED']);
      // a score today, a ratio later: usable from that day on only
      await own('x_part_b', score).expect(200);
      expect((await patch('x_part_b', { formula: ratio, effectiveFrom: day(10) })).status).toBe(200);
      expect(codes(await own('x_uses_b', uses('x_part_b')))).toEqual(['formula.components.x_part_b:NOT_ALLOWED']);
      expect((await own('x_uses_b', uses('x_part_b'), { effectiveFrom: day(10) })).status).toBe(200);
    });

    it('restateFrom: first of a month, at most 13 months back, with a reason, audited', async () => {
      const month = (back: number) => {
        const d = new Date(`${A.today.slice(0, 7)}-01T00:00:00Z`);
        d.setUTCMonth(d.getUTCMonth() - back);
        return d.toISOString().slice(0, 10);
      };
      const reason = 'Weights corrected';
      expect(codes(await patch('attendance_pct', { restateFrom: month(1) }))).toEqual(['reason:REQUIRED']);
      expect(codes(await patch('attendance_pct', { restateFrom: month(14), reason }))).toEqual([
        'restateFrom:OUT_OF_RANGE',
      ]);
      expect(codes(await patch('attendance_pct', { restateFrom: `${month(2).slice(0, 7)}-02`, reason }))).toEqual([
        'restateFrom:NOT_FIRST_OF_MONTH',
      ]);
      expect(codes(await patch('attendance_pct', { restateFrom: month(1), effectiveFrom: day(1), reason }))).toEqual([
        'effectiveFrom:NOT_ALLOWED',
      ]);
      const { formula } = await row('attendance_pct');
      const ok = await patch('attendance_pct', { restateFrom: month(13), reason, formula });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.body.data).toMatchObject({ effectiveFrom: month(13), versionInForce: ok.body.data.version });
      const audit = await h.owner.auditLog.findFirstOrThrow({
        where: { tenantId: A.tenantId, action: 'kpi.definition_restated', entityId: ok.body.data.id as string },
      });
      expect(audit).toMatchObject({ reason, metadata: { code: 'attendance_pct', effectiveFrom: month(13) } });
    });

    it('a standard KPI keeps its structure', async () => {
      const r = await patch('completed_visits', { formula: { kind: 'SUM', numerator: { missed_visits: 1 } } });
      expect(codes(r)).toEqual(['formula:STANDARD_FORMULA']);
      const t = await patch('target_achievement_pct', {
        formula: { kind: 'TARGET', numerator: { actual: 2 }, denominator: { target: 1 }, scale: 100 },
      });
      expect(codes(t)).toEqual(['formula.kind:NOT_ALLOWED']);
    });

    it('in use: a KPI of an active target type or of an active score cannot be switched off', async () => {
      const target = await patch('completed_visits', { active: false });
      expect([target.status, target.body.error.details]).toEqual([
        409,
        { reason: 'IN_USE', targetTypes: expect.arrayContaining(['VISIT']) },
      ]);
      expect((await patch('task_completion_pct', { active: false })).status).toBe(200);
      const score = await patch('productivity_score', { active: true });
      expect(codes(score)).toEqual(['formula.components.task_completion_pct:INACTIVE']);
      expect((await patch('task_completion_pct', { active: true })).status).toBe(200);
      expect((await patch('productivity_score', { active: true })).status).toBe(200);
      const part = await patch('task_completion_pct', { active: false });
      expect([part.status, part.body.error.details]).toEqual([409, { reason: 'IN_USE', kpis: ['productivity_score'] }]);
      expect((await patch('productivity_score', { active: false })).status).toBe(200);
    });

    it('measures: catalogue with the organization forms and outcomes, module marked', async () => {
      const m = (await get('/admin/kpi-definitions/measures').expect(200)).body.data;
      expect(m.measures.find((x: { key: string }) => x.key === 'distance_km')).toMatchObject({
        requires: 'gps.timeline.view',
        module: 'gps_tracking',
      });
      expect(m.measures.some((x: { key: string }) => x.key === 'actual')).toBe(false);
      expect(m.dynamic.map((x: { key: string }) => x.key)).toContain('outcome:ORDER');
      const f = await h.owner.formDefinition.create({
        data: { tenantId: A.tenantId, key: 'kpi_form', purpose: 'visit', status: 'ACTIVE', publishedVersion: 1 },
      });
      const fields = [
        { key: 'cases', type: 'number', labels: { en: 'Cases' } },
        { key: 'remark', type: 'text', labels: { en: 'Remark' } },
      ];
      await h.owner.formVersion.create({
        data: { tenantId: A.tenantId, formId: f.id, formKey: f.key, version: 1, reason: 'x', schema: { fields } },
      });
      const dyn = (await get('/admin/kpi-definitions/measures').expect(200)).body.data.dynamic as { key: string }[];
      expect(dyn.filter((x) => x.key.startsWith('field:')).map((x) => x.key)).toContain('field:cases');
      expect(dyn.some((x) => x.key === 'field:remark')).toBe(false);
      const set = await patch('sales_value', { formula: { kind: 'SUM', numerator: { 'field:cases': 1 } } });
      expect(set.status, JSON.stringify(set.body)).toBe(200);
      const other = await patch('sales_value', { formula: { kind: 'SUM', numerator: { 'field:cases': 1 } } }, adminB);
      expect(codes(other)).toEqual(['formula.numerator.field:cases:UNKNOWN_MEASURE']);
      // the facts must hold the field of the old and of the new version
      const keys = await h.app
        .get(PrismaService)
        .withTenant(A.tenantId, (tx) => h.app.get(KpiDefinitionsService).dynMeasures(tx));
      expect(keys).toEqual(
        expect.arrayContaining(['field:cases', 'field:orderValue', 'field:billed', 'outcome:ORDER']),
      );
    });
  });

  // ───────────────────────────── access ─────────────────────────────

  describe('access', () => {
    const withKeys = async (keys: string[], fn: (s: WebSession) => Promise<void>) => {
      const mgrUser = await h.owner.user.findFirstOrThrow({ where: { tenantId: A.tenantId, mobile: '9876543211' } });
      const held = await h.owner.userRole.findMany({ where: { tenantId: A.tenantId, userId: mgrUser.id } });
      const roles = await h.owner.role.findMany({ where: { id: { in: held.map((r) => r.roleId) } } });
      const bump = () => h.owner.tenant.update({ where: { id: A.tenantId }, data: { authzVersion: { increment: 1 } } });
      for (const r of roles) await h.owner.role.update({ where: { id: r.id }, data: { permissionKeys: keys } });
      await bump();
      try {
        await fn(mgr);
      } finally {
        for (const r of roles)
          await h.owner.role.update({ where: { id: r.id }, data: { permissionKeys: r.permissionKeys } });
        await bump();
      }
    };
    const kpis = async (s: WebSession, own = false) =>
      (await get(`/kpis?own=${own}`, s).expect(200)).body.data as {
        items: { code: string }[];
        omitted: { code: string; reason: string }[];
      };
    const why = (r: Awaited<ReturnType<typeof kpis>>, code: string) =>
      r.items.some((k) => k.code === code) ? 'SHOWN' : (r.omitted.find((o) => o.code === code)?.reason ?? 'ABSENT');
    const parts = ['att.record.view', 'plan.record.view', 'task.record.view', 'visit.record.view'];

    it('GET /kpis: an inactive KPI is nowhere; the score is omitted whole when one key is missing', async () => {
      expect(why(await kpis(admin), 'productivity_score')).toBe('ABSENT');
      expect((await patch('productivity_score', { active: true })).status).toBe(200);
      await withKeys(parts, async (s) => expect(why(await kpis(s), 'productivity_score')).toBe('SHOWN'));
      for (const k of parts)
        await withKeys(
          parts.filter((x) => x !== k),
          async (s) => {
            const r = await kpis(s);
            expect(why(r, 'productivity_score'), k).toBe('PERMISSION');
            expect(why(r, 'distance_travelled')).toBe('PERMISSION');
            expect(why(await kpis(s, true), 'productivity_score')).toBe('SHOWN'); // about themselves
          },
        );
    });

    it('GET /kpis: `period` marks the KPIs that cannot be split by day, also a composite that contains one', async () => {
      const withPeriod = async () => {
        const { items } = (await get('/kpis', admin).expect(200)).body.data as {
          items: { code: string; period: boolean }[];
        };
        expect(items.filter((k) => typeof k.period !== 'boolean')).toEqual([]);
        return items.filter((k) => k.period).map((k) => k.code);
      };
      expect(await withPeriod()).toEqual(['coverage_pct']);
      const code = 'x_mixed_score';
      const formula = { kind: 'COMPOSITE', components: { coverage_pct: 40, visit_adherence_pct: 60 } };
      await h
        .http()
        .post('/api/v1/admin/kpi-definitions')
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ code, labels: { en: 'Mixed' }, unit: 'PERCENT', formula })
        .expect(200);
      expect(await withPeriod()).toEqual(['coverage_pct', code]);
      expect((await patch(code, { active: false })).status).toBe(200);
    });

    it('module off → MODULE; the score loses the component; the KPI settings follow the module reports', async () => {
      const off = async (featureKey: string, fn: () => Promise<void>) => {
        const bump = () =>
          h.owner.tenant.update({ where: { id: A.tenantId }, data: { entitlementVersion: { increment: 1 } } });
        const o = await h.owner.tenantEntitlementOverride.create({
          data: { tenantId: A.tenantId, featureKey, enabled: false },
        });
        await bump();
        try {
          await fn();
        } finally {
          await h.owner.tenantEntitlementOverride.delete({ where: { id: o.id } });
          await bump();
        }
      };
      await off('tasks', async () => {
        const r = await kpis(admin);
        expect(why(r, 'task_completion_pct')).toBe('MODULE');
        expect(why(r, 'productivity_score')).toBe('SHOWN');
      });
      await off('reports', async () => {
        const r = await send('patch', '/admin/kpi-definitions/gap', { version: 1, active: true });
        expect([r.status, r.body.error.code]).toEqual([403, 'MODULE_NOT_ENABLED']);
        expect((await list()).length).toBeGreaterThan(20); // module targets still opens the list
      });
      await off('targets', async () => {
        expect((await list()).length).toBeGreaterThan(20); // the KPI settings do too
        await withKeys(['target.record.view', 'visit.record.view'], async (s) => {
          const r = await get('/admin/kpi-definitions', s);
          // a targets key alone opens nothing now (FORBIDDEN: the key of the other way in is still to be had)
          expect([r.status, r.body.error.code]).toEqual([403, 'FORBIDDEN']);
        });
      });
    });

    it('without kpi.definition.manage: read with a targets key, nothing else', async () => {
      await withKeys(['target.record.view'], async (s) => {
        expect((await list(s)).length).toBeGreaterThan(20);
        await get('/admin/kpi-definitions/measures', s).expect(403);
        await get('/admin/kpi-definitions/gap/versions', s).expect(403);
        await send('patch', '/admin/kpi-definitions/gap', { version: 1, active: false }, s).expect(403);
        await send('post', '/admin/kpi-definitions', {}, s).expect(403);
      });
    });

    it('two organizations: neither sees nor changes the KPIs of the other', async () => {
      expect((await list(adminB)).some((k) => k.code === 'x_km_per_visit')).toBe(false);
      await get('/admin/kpi-definitions/x_km_per_visit/versions', adminB).expect(404);
      await send('patch', '/admin/kpi-definitions/x_km_per_visit', { version: 1, active: false }, adminB).expect(404);
      const seen = await h.app.get(PrismaService).withTenant(B.tenantId, async (tx) => ({
        defs: await tx.kpiDefinition.count({ where: { tenantId: A.tenantId } }),
        versions: await tx.kpiVersion.count({ where: { tenantId: A.tenantId } }),
      }));
      expect(seen).toEqual({ defs: 0, versions: 0 });
    });

    it('the database: a version is never changed or deleted by the API role, a formula always has a first day', async () => {
      const prisma = h.app.get(PrismaService);
      const v = await h.owner.kpiVersion.findFirstOrThrow({ where: { tenantId: A.tenantId } });
      await expect(
        prisma.withTenant(A.tenantId, (tx) => tx.kpiVersion.update({ where: { id: v.id }, data: { changeNote: 'x' } })),
      ).rejects.toThrow();
      await expect(
        prisma.withTenant(A.tenantId, (tx) => tx.kpiVersion.delete({ where: { id: v.id } })),
      ).rejects.toThrow();
      await expect(
        h.owner.kpiVersion.create({
          data: { tenantId: A.tenantId, kpiId: v.kpiId, version: 999, definition: { formula: {} } },
        }),
      ).rejects.toThrow(/kpi_versions_formula_day_check/);
    });
  });
});
