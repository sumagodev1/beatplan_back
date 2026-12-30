import { createHarness, DEMO_PASSWORD, describeDb, type Harness, login, webLogin } from '../support/harness.js';
import { FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
import { EMPLOYEE, LEAD, PEOPLE, yearOrg } from './year-build.js';

/** Head of the organization with the phone: their page has the coverage of everybody */
const HEAD = '9222222202';
const RUNS = Number(process.env.PERF_RUNS ?? 20);
type Headers = Record<string, string>;
type Layout = { widgets: { id: string; widget: string; usesPeriod: boolean }[] };

/**
 * Dashboards (PHASE11_CONTRACT §11.1) with two years of facts of 5 000 people: the 95th percentile of 20 requests. The
 * cards of a dashboard are asked for at once, as the web does.
 */
describeDb(`Phase 11 stress — dashboards of ${PEOPLE} people`, () => {
  let h: Harness;
  const who: Record<string, Headers> = {};
  const log = (s: string) => process.stdout.write(`[perf] phase11 dashboards ${s}\n`);
  const measure = async (what: string, limit: number, run: () => Promise<number[]>) => {
    const ms: number[] = [];
    const bad: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t0 = performance.now();
      bad.push(...(await run()).filter((x) => x !== 200));
      ms.push(Math.round(performance.now() - t0));
    }
    const sorted = [...ms].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(ms.length * 0.95) - 1]!;
    log(`${what}: first ${ms[0]}, median ${sorted[ms.length >> 1]}, p95 ${p95} ms, limit ${limit}`);
    expect(bad).toEqual([]);
    expect(p95).toBeLessThanOrEqual(limit);
  };

  const phoneHead = async (tenantId: string) => {
    if (await h.owner.user.findFirst({ where: { tenantId, mobile: HEAD } })) return;
    const role = await h.owner.role.create({
      data: {
        ...{ tenantId, key: 'LONG_HEAD', name: 'Long head', status: 'ACTIVE', dataScope: 'ORG' },
        permissionKeys: [...FIX_MANAGER_KEYS, 'dashboard.org.view', 'portal.mobile.access'],
        ...{ calculatedChannel: 'BOTH', confirmedChannel: 'BOTH' },
      },
    });
    const { passwordHash } = await h.owner.userCredential.findFirstOrThrow({ where: { tenantId } });
    const { id: userId } = await h.owner.user.create({
      data: { tenantId, employeeCode: 'HEAD', name: 'Head', mobile: HEAD, status: 'ACTIVE' },
    });
    await h.owner.userCredential.create({ data: { tenantId, userId, passwordHash } });
    await h.owner.userRole.create({ data: { tenantId, userId, roleId: role.id } });
  };

  beforeAll(async () => {
    h = await createHarness();
    const o = await yearOrg(h);
    who.organization = (await webLogin(h, o.code, o.adminEmail, DEMO_PASSWORD)).headers;
    who.manager = (await webLogin(h, o.code, LEAD, DEMO_PASSWORD)).headers;
    await phoneHead(o.tenantId);
    who.head = (await login(h, o.code, HEAD)).headers;
    who.employee = (await login(h, o.code, EMPLOYEE)).headers;
    log(o.built);
  }, 1_800_000);
  afterAll(async () => {
    await h?.close();
  });
  const get = (name: string, path: string, q: object = {}) => h.http().get(`/api/v1${path}`).query(q).set(who[name]!);

  it.each(['organization', 'manager'])('%s: ten cards at once', async (name) => {
    const { key } = ((await get(name, '/dashboards').expect(200)).body.data as { key: string }[])[0]!;
    const all = ((await get(name, `/dashboards/${key}`).expect(200)).body.data as Layout).widgets;
    // the cards over a period cost most
    const ten = [...all].sort((a, b) => Number(b.usesPeriod) - Number(a.usesPeriod)).slice(0, 10);
    const body = { period: { preset: 'THIS_MONTH' } };
    const one = async (id: string) =>
      (await h.http().post(`/api/v1/dashboards/widgets/${id}/data`).set(who[name]!).send(body)).status;
    for (const w of ten) {
      const t0 = performance.now();
      await one(w.id);
      log(`${name} ${key} ${w.widget} alone: ${Math.round(performance.now() - t0)} ms`);
    }
    await measure(`${name} ${key}, ${ten.length} cards`, 2_500, async () => Promise.all(ten.map((w) => one(w.id))));
  });

  // 300 ms is the limit for one employee; a page about everybody has the limit of a dashboard
  it.each([
    ['employee', 'EMPLOYEE', 300],
    ['head', 'BUSINESS_HEAD', 2_500],
  ] as const)('the phone of %s', async (name, key, limit) => {
    const { layout, data } = (await get(name, '/mobile/dashboard', { key }).expect(200)).body.data as {
      layout: { key: string };
      data: { error: string | null }[];
    };
    expect([layout.key, data.filter((x) => x.error)]).toEqual([key, []]);
    await measure(`/mobile/dashboard ${key}, ${data.length} cards`, limit, async () => [
      (await get(name, '/mobile/dashboard', { key })).status,
    ]);
  });

  it.each(['NODE', 'EMPLOYEE', 'CUSTOMER'])('options of the filter %s', async (kind) => {
    const { key } = ((await get('manager', '/dashboards').expect(200)).body.data as { key: string }[])[0]!;
    const q = { for: 'DASHBOARD', key, kind, q: kind === 'CUSTOMER' ? 'C 1' : 'Long 12' };
    await measure(`filter options ${kind}`, 300, async () => [
      (await get('manager', '/insights/filter-options', q)).status,
    ]);
  });
});
