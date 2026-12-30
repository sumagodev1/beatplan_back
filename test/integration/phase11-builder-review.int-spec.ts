import { randomUUID } from 'node:crypto';
import { HANDED_OVER } from '../../src/contracts/system-reason.js';
import { addFixViewer } from '../fixtures/kpi-fix.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Meters = { value: string; over?: true };
type Cell = string | boolean | null | { code: string; label: string } | { id: string; name: string } | Meters;
type Answer = { columns: { key: string; type: string }[]; rows: { cells: Record<string, Cell> }[]; total: number };

const WEEK = { from: RPT.from, to: RPT.to };
const sub = 'REPORTING_SUBTREE' as const;
const BUILDER = ['portal.org.access', 'report.builder.use'];
const base = 8_000_000_000 + (Date.now() % 1_000_000_000);
const mobile = (n: number) => String(base + n);
const name = (c: Cell | undefined) => (c && typeof c === 'object' && 'name' in c ? c.name : (c as string));
const meters = (c: Cell | undefined) => {
  const m = c as Meters | null;
  return m ? `${m.value}${m.over ? '+' : ''}` : null;
};

/**
 * The security review of the builder's first head (af6496f, a27d68e): one test per point, each red without its fix.
 * M1 hand-over reason, M2 impossible dates of custom fields, S1 the customers module, S2 rows without owner in ORG,
 * S3 a NUL character, the limit of §4.2d on the check-in distance, people outside the scope as text, the rounding of a
 * position, a customer's place without the location log, task.overdue on the organization's clock.
 */
describeDb('Phase 11 B8 — review of the report builder', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  const s: Record<string, WebSession> = {};
  const ids: Record<string, string> = {};
  let shop: string;
  let tz: string;

  beforeAll(async () => {
    h = await createHarness();
    org = await rptFix(h, 'BLR');
    const o = h.owner;
    const { tenantId } = org;
    const viewers: Record<string, Parameters<typeof addFixViewer>[2]> = {
      // the whole organization, never positions
      org: {
        name: 'Review org',
        mobile: mobile(1),
        places: [],
        grants: [
          {
            scope: 'ORG',
            keys: [
              ...BUILDER,
              'visit.record.view',
              'customer.record.view',
              'task.record.view',
              'beat.record.view',
              'plan.record.view',
            ],
          },
        ],
      },
      // every visit, positions only of RX1 (P1, P2)
      mixed: {
        name: 'Review mixed',
        mobile: mobile(2),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [
          { scope: 'ORG', keys: [...BUILDER, 'visit.record.view'] },
          { scope: sub, keys: ['gps.timeline.view'] },
        ],
      },
      // RX1 only, with positions
      lead: {
        name: 'Review lead',
        mobile: mobile(3),
        places: [['ORG_REPORTING', org.n.RX1!]],
        grants: [{ scope: sub, keys: [...BUILDER, 'visit.record.view', 'task.record.view', 'gps.timeline.view'] }],
      },
    };
    for (const [k, v] of Object.entries(viewers)) ids[k] = await addFixViewer(h, org.f, v);
    for (const [k, v] of Object.entries(viewers)) s[k] = await webLogin(h, org.f.T.code, v.mobile, DEMO_PASSWORD);
    tz = (await o.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })).timezone;

    // visits with distances (§4.2d), at a customer of their own
    shop = (
      await o.customer.create({
        data: {
          id: randomUUID(),
          tenantId,
          code: 'RVW-SHOP',
          name: 'Review shop',
          assignedUserId: org.p.P1!,
          lat: 19.1,
          lng: 74.5,
        },
      })
    ).id;
    const done = await o.visit.findFirstOrThrow({ where: { tenantId, completedAt: { not: null } } });
    const visit = (user: string, d: number, result: string, extra: object = {}) =>
      o.visit.create({
        data: {
          id: randomUUID(),
          tenantId,
          customerId: shop,
          userId: user,
          plannedDate: new Date(`${RPT.tue}T00:00:00Z`),
          status: done.status,
          workflowVersion: done.workflowVersion,
          source: 'UNPLANNED',
          checkInDistanceM: d,
          radiusResult: result,
          ...extra,
        },
      });
    ids.p1Visit = (
      await visit(org.p.P1!, 640, 'OUTSIDE', {
        checkInLat: 19.0760123,
        checkInLng: 72.8777456,
        customData: { cf_day: '2026-02-30', cf_at: '2026-02-30T10:00:00Z', cf_ok: '2026-12-15' },
      })
    ).id;
    await visit(org.p.P2!, 7420, 'OUTSIDE');
    await visit(org.p.P3!, 1001, 'OUTSIDE');
    await visit(org.p.P3!, 180, 'INSIDE');
    await visit(org.p.P3!, 201, 'OUTSIDE');
    await visit(ids.org!, 640, 'OUTSIDE');
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const api = (who: string) => ({
    get: (path: string) => h.http().get(`/api/v1${path}`).set(s[who]!.headers),
    post: (path: string, body: object) => h.http().post(`/api/v1${path}`).set(s[who]!.headers).send(body),
  });
  const post = (who: string, query: object) => api(who).post('/reports/query', { query });
  const ask = async (who: string, query: object): Promise<Answer> => {
    const r = await post(who, query);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Answer;
  };
  const visits = (x: object = {}) => ({
    dataset: 'visit',
    dateField: 'planned_date',
    period: WEEK,
    ...x,
    filters: [{ field: 'customer', op: 'eq', value: shop }, ...((x as { filters?: object[] }).filters ?? [])],
  });
  const distances = (a: Answer) =>
    a.rows.map((r) => `${name(r.cells.employee)}:${meters(r.cells.check_in_distance_m)}`).sort();
  const toggle = async (featureKey: string, work: () => Promise<void>) => {
    const off = await h.owner.tenantEntitlementOverride.create({
      data: { tenantId: org.tenantId, featureKey, enabled: false },
    });
    const bump = () =>
      h.owner.tenant.update({ where: { id: org.tenantId }, data: { entitlementVersion: { increment: 1 } } });
    await bump();
    try {
      await work();
    } finally {
      await h.owner.tenantEntitlementOverride.delete({ where: { id: off.id } });
      await bump();
    }
  };

  // ───────────────────────────── merge condition: §4.2d ─────────────────────────────

  it('§4.2d the check-in distance of other people: rounded up and limited without gps.timeline.view', async () => {
    const cols = { columns: [{ field: 'employee' }, { field: 'check_in_distance_m' }] };
    const limited = await ask('org', visits(cols));
    expect(limited.columns.find((c) => c.key === 'check_in_distance_m')?.type).toBe('meters');
    // own visit exact, INSIDE exact, 201 → 300, 640 → 700, above the limit: the limit and over
    expect(distances(limited)).toEqual(['P1:700', 'P2:1000+', 'P3:1000+', 'P3:180', 'P3:300', 'Review org:640'].sort());
    // positions of RX1 followed: P1 and P2 exact; P3 and the org viewer (outside RX1) limited
    expect(distances(await ask('mixed', visits(cols)))).toEqual(
      ['P1:640', 'P2:7420', 'P3:1000+', 'P3:180', 'P3:300', 'Review org:700'].sort(),
    );
  });

  it('§4.2d a filter, the order, MIN and MAX use the limited value; nobody adds it up or averages it', async () => {
    const cols = { columns: [{ field: 'employee' }, { field: 'check_in_distance_m' }] };
    const far = { filters: [{ field: 'check_in_distance_m', op: 'gt', value: 5000 }] };
    expect((await ask('org', visits({ ...cols, ...far }))).total).toBe(0);
    expect(distances(await ask('mixed', visits({ ...cols, ...far })))).toEqual(['P2:7420']);
    const top = await ask('org', visits({ ...cols, sort: [{ by: 'check_in_distance_m', dir: 'DESC' }] }));
    expect(top.rows.slice(0, 2).map((r) => meters(r.cells.check_in_distance_m))).toEqual(['1000+', '1000+']);
    const max = await ask('org', visits({ aggregates: [{ field: 'check_in_distance_m', fn: 'MAX' }] }));
    expect(meters(max.rows[0]!.cells['aggregate:0'])).toBe('1000+');
    expect(
      meters(
        (await ask('mixed', visits({ aggregates: [{ field: 'check_in_distance_m', fn: 'MAX' }] }))).rows[0]!.cells[
          'aggregate:0'
        ],
      ),
    ).toBe('7420');
    for (const who of ['org', 'mixed'])
      for (const fn of ['SUM', 'AVG']) {
        const r = await post(who, visits({ aggregates: [{ field: 'check_in_distance_m', fn }] }));
        expect([r.status, r.body.error?.details?.[0]?.code], `${who} ${fn}`).toEqual([400, 'AGGREGATE_NOT_ALLOWED']);
      }
  });

  it('§4.2d without the GPS module every distance is exact', async () => {
    await toggle('gps_tracking', async () => {
      const a = await ask('org', visits({ columns: [{ field: 'employee' }, { field: 'check_in_distance_m' }] }));
      expect(distances(a)).toContain('P2:7420');
      expect(distances(a)).toContain('P3:1001');
    });
  });

  // ───────────────────────────── MUST ─────────────────────────────

  it('M1 a hand-over shows HANDED_OVER as its reason, in the value, a filter and a group', async () => {
    const { tenantId } = org;
    await h.owner.carryForwardRecord.create({
      data: {
        tenantId,
        fromVisitId: ids.p1Visit!,
        decision: 'CARRY_FORWARD',
        originalUserId: org.p.P1!,
        originalDate: new Date(`${RPT.mon}T00:00:00Z`),
        newUserId: org.p.P2!,
        newDate: new Date(`${RPT.tue}T00:00:00Z`),
        reasonCode: 'SHOP_CLOSED',
        remark: HANDED_OVER,
        chainCount: 1,
      },
    });
    const q = (x: object) => ({ dataset: 'carry_forward', dateField: 'original_date', period: WEEK, ...x });
    const shown = await ask('org', q({ columns: [{ field: 'reason' }] }));
    const codes = shown.rows.map((r) => (r.cells.reason as { code: string } | null)?.code);
    expect(codes).toContain(HANDED_OVER);
    expect(codes).not.toContain('SHOP_CLOSED');
    const closed = await ask(
      'org',
      q({ columns: [{ field: 'reason' }], filters: [{ field: 'reason', op: 'eq', value: 'SHOP_CLOSED' }] }),
    );
    expect(closed.total).toBe(0);
    const grouped = await ask('org', q({ groupBy: [{ field: 'reason' }], aggregates: [{ fn: 'COUNT' }] }));
    const groups = grouped.rows.map((r) => (r.cells.reason as { code: string } | null)?.code);
    expect(groups).toContain(HANDED_OVER);
    expect(groups).not.toContain('SHOP_CLOSED');
  });

  it('M2 a custom date or time the database does not accept reads as empty, never 500', async () => {
    const { tenantId } = org;
    const last = await h.owner.customFieldSchema.findFirst({
      where: { tenantId, target: 'visit' },
      orderBy: { version: 'desc' },
    });
    await h.owner.customFieldSchema.create({
      data: {
        tenantId,
        target: 'visit',
        version: (last?.version ?? 0) + 1,
        reason: 'review M2',
        schema: {
          version: 1,
          fields: [
            { key: 'cf_day', type: 'date', labels: { en: 'Review day' } },
            { key: 'cf_at', type: 'datetime', labels: { en: 'Review moment' } },
            { key: 'cf_ok', type: 'date', labels: { en: 'Review good day' } },
          ],
        },
      },
    });
    const a = await ask(
      'org',
      visits({
        columns: [
          { field: 'employee' },
          { field: 'custom.cf_day' },
          { field: 'custom.cf_at' },
          { field: 'custom.cf_ok' },
        ],
        filters: [{ field: 'employee', op: 'eq', value: org.p.P1! }],
      }),
    );
    expect(a.rows.map((r) => [r.cells['custom.cf_day'], r.cells['custom.cf_at'], r.cells['custom.cf_ok']])).toEqual([
      [null, null, '2026-12-15'],
    ]);
    const filtered = await post(
      'org',
      visits({
        columns: [{ field: 'employee' }],
        filters: [{ field: 'custom.cf_day', op: 'gt', value: '2026-01-01' }],
      }),
    );
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
  });

  // ───────────────────────────── SHOULD ─────────────────────────────

  it('S1 with the customers module off a customer field is in no metadata, value list, filter option or answer', async () => {
    await toggle('customers', async () => {
      const meta = await api('org').get('/reports/datasets/visit');
      expect(meta.status, JSON.stringify(meta.body)).toBe(200);
      expect((meta.body.data.fields as { key: string }[]).map((f) => f.key)).not.toContain('customer');
      expect((await api('org').get('/reports/datasets/visit/values?field=customer')).status).toBe(403);
      expect((await post('org', { dataset: 'visit', columns: [{ field: 'customer' }] })).status).toBe(403);
      const opts = await api('org').get('/insights/filter-options?for=DATASET&key=visit&kind=CUSTOMER');
      expect(opts.status === 200 ? opts.body.data.available : false).toBe(false);
    });
  });

  it('S2 the whole organization also shows rows without an owner (a beat of no territory)', async () => {
    await h.owner.beat.create({ data: { tenantId: org.tenantId, code: 'RVW-NOWHERE', name: 'Beat of nowhere' } });
    const a = await ask('org', {
      dataset: 'beat',
      columns: [{ field: 'name' }],
      filters: [{ field: 'code', op: 'eq', value: 'RVW-NOWHERE' }],
    });
    expect(a.rows.map((r) => r.cells.name)).toEqual(['Beat of nowhere']);
  });

  it('S3 a NUL character in a filter value or a search answers 400', async () => {
    const r = await post(
      'org',
      visits({
        columns: [{ field: 'employee' }],
        filters: [{ field: 'radius_result', op: 'contains', value: 'a\u0000b' }],
      }),
    );
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    const t = await post('org', {
      dataset: 'beat',
      columns: [{ field: 'name' }],
      filters: [{ field: 'name', op: 'eq', value: 'x\u0000' }],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(400);
    expect((await api('org').get('/reports/datasets/beat/values?field=name&q=a%00b')).status).toBe(400);
  });

  // ───────────────────────────── low, decided ─────────────────────────────

  it('a person outside the scope in a second column is a name without id, and no value to filter by', async () => {
    const t0 = await h.owner.task.findFirstOrThrow({ where: { tenantId: org.tenantId, deletedAt: null } });
    await h.owner.task.create({
      data: {
        tenantId: org.tenantId,
        batchId: t0.batchId,
        title: 'Review task',
        categoryCode: t0.categoryCode,
        dueAt: new Date('2027-03-01T06:00:00Z'),
        assigneeUserId: org.p.P1!,
        assignedByUserId: org.p.P3!,
        status: t0.status,
      },
    });
    const q = {
      dataset: 'task',
      dateField: 'due_at',
      period: { from: '2027-03-01', to: '2027-03-01' },
      columns: [{ field: 'assignee' }, { field: 'assigned_by' }],
      filters: [{ field: 'title', op: 'eq', value: 'Review task' }],
    };
    const lead = await ask('lead', q);
    expect(lead.rows.map((r) => [name(r.cells.assignee), r.cells.assigned_by])).toEqual([['P1', 'P3']]);
    const all = await ask('org', q);
    expect(all.rows.map((r) => r.cells.assigned_by)).toEqual([{ id: org.p.P3!, name: 'P3' }]);
    const values = await api('lead').get('/reports/datasets/task/values?field=assigned_by');
    expect(values.status, JSON.stringify(values.body)).toBe(200);
    expect((values.body.data.values as { value: string }[]).map((v) => v.value)).not.toContain(org.p.P3!);
  });

  it('a position is filtered by the value it is shown with', async () => {
    const cols = { columns: [{ field: 'employee' }, { field: 'check_in_lat' }] };
    const a = await ask('lead', visits({ ...cols, filters: [{ field: 'employee', op: 'eq', value: org.p.P1! }] }));
    expect(a.rows.map((r) => r.cells.check_in_lat)).toEqual(['19.076012']);
    const same = await ask(
      'lead',
      visits({ ...cols, filters: [{ field: 'check_in_lat', op: 'eq', value: 19.076012 }] }),
    );
    expect(same.rows.map((r) => name(r.cells.employee))).toEqual(['P1']);
  });

  it("a customer's place needs no gps.timeline.view and writes no location log", async () => {
    const before = await h.owner.locationAccessAudit.count({ where: { tenantId: org.tenantId } });
    const a = await ask('org', {
      dataset: 'customer',
      columns: [{ field: 'lat' }, { field: 'lng' }],
      filters: [{ field: 'code', op: 'eq', value: 'RVW-SHOP' }],
    });
    expect(a.rows.map((r) => [r.cells.lat, r.cells.lng])).toEqual([['19.100000', '74.500000']]);
    expect(await h.owner.locationAccessAudit.count({ where: { tenantId: org.tenantId } })).toBe(before);
  });

  it("task.overdue follows the organization's day, not UTC", async () => {
    const t0 = await h.owner.task.findFirstOrThrow({ where: { tenantId: org.tenantId, deletedAt: null } });
    // one hour after the organization's midnight: today, so not overdue (UTC's midnight is later east of Greenwich)
    const [row] = await h.owner.$queryRaw<{ mid: Date }[]>`
      SELECT ((now() AT TIME ZONE ${tz})::date::timestamp AT TIME ZONE ${tz}) AS mid`;
    const due = new Date(row!.mid.getTime() + 60 * 60_000);
    await h.owner.task.create({
      data: {
        tenantId: org.tenantId,
        batchId: t0.batchId,
        title: 'Review due today',
        categoryCode: t0.categoryCode,
        dueAt: due,
        assigneeUserId: org.p.P1!,
        status: t0.status,
      },
    });
    const a = await ask('org', {
      dataset: 'task',
      dateField: 'created_at',
      period: { preset: 'TODAY' },
      columns: [{ field: 'overdue' }],
      filters: [{ field: 'title', op: 'eq', value: 'Review due today' }],
    });
    expect(a.rows.map((r) => r.cells.overdue)).toEqual([false]);
  });
});
