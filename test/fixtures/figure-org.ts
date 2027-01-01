import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import type { KpiFormula } from '../../src/insights/kpi/catalogue.js';
import { InsightsFactsJob } from '../../src/jobs/insights-jobs.js';
import { DEMO_PASSWORD, type Harness, webLogin, type WebSession } from '../support/harness.js';
import { addKpiFixB3c, buildKpiFix, FIX, type KpiFix } from './kpi-fix.js';

export type Value = {
  code: string;
  value: string | null;
  reason?: string;
  trend?: { from: string; to: string; value: string | null; reason?: string }[];
  [k: string]: unknown;
};
export type Row = {
  key: { kind: string; id?: string; date?: string; name?: string; inactive?: true };
  values: Value[];
};
export type Figures = {
  subject: { kind: string; id?: string };
  period: Record<string, unknown>;
  generatedAt: string;
  asOf: string;
  restated?: { on: string; codes: string[] };
  building?: { from: string };
  items: Value[];
  omitted: { code: string; reason: string }[];
  hiddenPeople?: true;
};
export type Parts = Omit<Figures, 'items'> & { rows: Row[]; totals: Value[] };

export const D = (day: string) => new Date(`${day}T00:00:00.000Z`);
const JOINED = '2026-11-01';

/**
 * An organization of KPI-FIX with nodes and people of a test's own beside it. Their facts are written directly: the
 * specs of the requests type the parts, the specs of the job (`phase11-kpi-*`) prove how the parts come about.
 */
export async function figureOrg(h: Harness, prefix: string) {
  const send = (m: 'post' | 'patch', path: string, body: object, s: WebSession) =>
    h
      .http()
      [m](`/api/v1${path}`)
      .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const f: KpiFix = await buildKpiFix(
    h,
    prefix,
    (T) => webLogin(h, T.code, T.adminEmail, DEMO_PASSWORD),
    async (s, m, path, body) => send(m, path, body, s),
  );
  await addKpiFixB3c(h, f);
  const { tenantId } = f;
  const n: Record<string, string> = { Root: f.nodes.root, Area: f.nodes.area };
  const p: Record<string, string> = {};

  const node = async (name: string, parent: string) => {
    const treeKey = parent === 'Area' || parent.startsWith('Terr') ? 'TERRITORY' : 'ORG_REPORTING';
    const body = { treeKey, parentId: n[parent], code: `S${name}`, name, reason: 'test' };
    const r = await send('post', '/admin/hierarchy/nodes', body, f.session);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    n[name] = r.body.data.id as string;
    // the API writes the structure from the real day on; a test must not depend on when it runs
    await h.owner.hierarchyClosureHistory.updateMany({
      where: { tenantId, descendantId: n[name] },
      data: { validFrom: D(JOINED) },
    });
  };
  /** One more level at the bottom of the reporting tree. */
  const level = async (key: string) => {
    await h.owner.tenant.update({ where: { id: tenantId }, data: { maxHierarchyLevels: 6 } });
    const labels = { en: key, hi: key, mr: key };
    const body = { key, labels, reason: 'test' };
    const r = await send('post', '/admin/hierarchy/trees/ORG_REPORTING/levels', body, f.session);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
  };
  const place = (userId: string, name: string, to?: string) =>
    h.owner.nodeUserAssignment.create({
      data: {
        tenantId,
        treeKey: name === 'Area' || name.startsWith('Terr') ? 'TERRITORY' : 'ORG_REPORTING',
        nodeId: n[name]!,
        userId,
        isPrimary: true,
        effectiveFrom: D(JOINED),
        effectiveTo: to ? D(to) : null,
      },
    });
  const person = async (name: string, at: string, o: { to?: string; left?: true } = {}) => {
    const u = await h.owner.user.create({
      data: {
        tenantId,
        employeeCode: `STR-${name}`,
        name,
        mobile: `90000088${String(Object.keys(p).length).padStart(2, '0')}`,
        status: o.left ? 'INACTIVE' : 'ACTIVE',
        createdAt: new Date('2026-01-01T06:00:00Z'),
      },
    });
    p[name] = u.id;
    await place(u.id, at, o.to);
  };
  /** Written over whatever the sources say: open marks would let the next request calculate the day again. */
  const fact = async (
    name: string,
    at: string,
    day: string,
    set: object,
    edition: 'LIVE' | 'CLOSED' = 'LIVE',
  ): Promise<void> => {
    const key = { tenantId, userId: p[name]!, date: D(day), edition };
    await h.owner.kpiDirtyMark.deleteMany({ where: { tenantId, userId: p[name]! } });
    await h.owner.kpiRangeMark.deleteMany({ where: { tenantId } });
    await h.owner.kpiDailyFact.upsert({
      where: { date_tenantId_userId_edition: key },
      create: { ...key, orgNodeId: n[at]!, ...set },
      update: { orgNodeId: n[at]!, ...set },
    });
  };
  /** An own KPI with its versions: formula, first day, day it was saved. */
  const kpi = async (
    code: string,
    unit: string,
    versions: { formula: KpiFormula; from: string; saved?: string; thresholds?: object; direction?: string }[],
  ) => {
    const last = versions.at(-1)!;
    const stored = (v: (typeof versions)[number]) => ({
      formula: v.formula as object,
      direction: v.direction ?? 'UP',
      ...(v.thresholds ? { thresholds: v.thresholds } : {}),
    });
    const { id } = await h.owner.kpiDefinition.create({
      data: {
        tenantId,
        code,
        unit,
        labels: { en: code, hi: code, mr: code },
        aggregation: last.formula.kind === 'SUM' ? 'SUM' : 'RATIO',
        definition: stored(last),
        version: versions.length,
      },
    });
    for (const [i, v] of versions.entries())
      await h.owner.kpiVersion.create({
        data: {
          tenantId,
          kpiId: id,
          version: i + 1,
          definition: stored(v),
          effectiveFrom: D(v.from),
          createdAt: new Date(`${v.saved ?? '2026-11-01'}T06:00:00Z`),
        },
      });
  };

  /** Facts of KPI-FIX, then the clock of the server at "now" and the admin of the organization. */
  const start = async () => {
    await h.app
      .get(InsightsFactsJob)
      .runTenant(tenantId, { day: FIX.today, hhmm: '10:00', now: new Date(FIX.now), only: ['marks', 'period'] });
    return at(FIX.now);
  };
  const at = async (now: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(now));
    return webLogin(h, f.T.code, f.T.adminEmail, DEMO_PASSWORD);
  };
  const ask = (s: WebSession, route: 'values' | 'breakdown', body: object) =>
    h
      .http()
      .post(`/api/v1/kpis/${route}`)
      .set(s.headers)
      .send({ period: { from: FIX.from, to: FIX.to }, ...body });
  const ok = async <T>(s: WebSession, route: 'values' | 'breakdown', body: object): Promise<T> => {
    const r = await ask(s, route, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as T;
  };
  return {
    f,
    tenantId,
    n,
    p,
    send,
    node,
    level,
    place,
    person,
    fact,
    kpi,
    start,
    at,
    ask,
    values: (s: WebSession, body: object) => ok<Figures>(s, 'values', body),
    parts: (s: WebSession, body: object) => ok<Parts>(s, 'breakdown', body),
  };
}
export type FigureOrg = Awaited<ReturnType<typeof figureOrg>>;

/** The value as shown, or the reason why there is none. */
export const show = (v: Value) => v.value ?? v.reason;
