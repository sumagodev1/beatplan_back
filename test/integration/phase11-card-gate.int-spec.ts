import { vi } from 'vitest';
import { PERM } from '../../src/rbac/permission-keys.js';
import { CardGate } from '../../src/insights/card-gate.js';
import { figureOrg, type FigureOrg } from '../fixtures/figure-org.js';
import { addFixViewer, FIX, FIX_MANAGER_KEYS } from '../fixtures/kpi-fix.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const RUNNING = 4;
const SERVER = 8;
const WAITING = 26;
const period = { from: FIX.from, to: FIX.to };

/** One person with many slow cards holds up nobody else (P11-K81). Slow = the table of the figures is locked. */
describeDb('Phase 11 — how many cards are calculated at once', () => {
  let h: Harness;
  let o: FigureOrg;
  const s: Record<string, WebSession | Session> = {};

  const get = (who: string, path: string) => h.http().get(`/api/v1${path}`).set(s[who]!.headers);
  const post = (who: string, path: string, body: object = {}) =>
    h.http().post(`/api/v1${path}`).set(s[who]!.headers).send(body);
  const cards = async (who: string) =>
    (await get(who, '/dashboards/MANAGER').expect(200)).body.data.widgets as { id: string; widget: string }[];
  const ask = { codes: ['completed_visits'], subject: { kind: 'ORG' }, period };

  beforeAll(async () => {
    h = await createHarness({
      CARD_RUNS_PER_PERSON: String(RUNNING),
      CARD_RUNS_MAX: String(SERVER),
      CARD_WAITING_PER_PERSON: String(WAITING),
      // longer than the lock of the test on a busy machine
      CARD_WAIT_MS: '60000',
    });
    o = await figureOrg(h, 'GATE');
    const keys = [
      ...FIX_MANAGER_KEYS,
      'dashboard.org.view',
      'portal.mobile.access',
      'kpi.definition.manage',
      PERM.territoryView,
    ];
    for (const [who, mobile] of [
      ['busy', '9000007901'],
      ['other', '9000007902'],
      ['busy2', '9000007903'],
    ] as const) {
      await addFixViewer(h, o.f, { name: who, mobile, places: [], grants: [{ scope: 'ORG', keys }] });
    }
    await o.start();
    s.busy = await webLogin(h, o.f.T.code, '9000007901', DEMO_PASSWORD);
    s.busy2 = await webLogin(h, o.f.T.code, '9000007903', DEMO_PASSWORD);
    s.other = await webLogin(h, o.f.T.code, '9000007902', DEMO_PASSWORD);
    s.phone = await login(h, o.f.T.code, '9000007901');
  }, 300_000);
  afterAll(async () => {
    vi.useRealTimers();
    await h?.close();
  });

  type Answer = { status: number; body: { error: unknown }; headers: Record<string, string> };
  const median = (xs: number[]) => Math.round([...xs].sort((x, y) => x - y)[Math.floor(xs.length / 2)]!);
  /** Another person opens their dashboard, with `card` also a card of it. Returns the milliseconds of each answer. */
  const asBefore = (card?: string) =>
    Promise.all(
      [
        () => get('other', '/dashboards'),
        () => get('other', '/dashboards/MANAGER'),
        ...(card ? [() => post('other', `/dashboards/widgets/${card}/data`)] : []),
      ].map(async (one) => {
        const t0 = performance.now();
        const r = await one();
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        return performance.now() - t0;
      }),
    );
  /**
   * `asks` are sent while `table` is locked. `running` of them wait for the table, each with a connection, and no more
   * of them has one; for 4 seconds (longer than a request waits for a free connection) another person has their pages in
   * the usual time. `card`: a quick card that this person gets as well. Returns the answers after the lock.
   */
  const whileLocked = async (table: string, asks: (() => PromiseLike<Answer>)[], running: number, card?: string) => {
    const usual: number[] = [];
    for (let i = 0; i < 8; i++) usual.push(...(await asBefore(card)));
    let unlock!: () => void;
    const held = new Promise<void>((r) => (unlock = r));
    let locked!: () => void;
    const ready = new Promise<void>((r) => (locked = r));
    const lock = h.owner.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
        locked();
        await held;
      },
      { timeout: 60_000 },
    );
    await ready;
    /** Connections of the server: those that wait for the table, and all that are in use. */
    const connections = async () => {
      const [r] = await h.owner.$queryRaw<{ slow: number; used: number }[]>`
        SELECT count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM pg_locks l WHERE l.pid = a.pid AND NOT l.granted AND l.relation = ${table}::regclass
               ))::int AS slow, count(*)::int AS used
          FROM pg_stat_activity a
         WHERE datname = current_database() AND usename = ${new URL(h.appUrl).username} AND state <> 'idle'`;
      return r!;
    };
    let answers: Promise<Answer[]>;
    const meanwhile: number[] = [];
    let used = 0;
    try {
      answers = Promise.all(asks.map((ask) => ask()));
      await vi.waitFor(async () => expect((await connections()).slow).toBeGreaterThanOrEqual(running), {
        timeout: 20_000,
        interval: 100,
      });
      // time for one more to come, if nothing held it back
      await new Promise((r) => setTimeout(r, 1000));
      expect((await connections()).slow).toBe(running);
      // the clock of the tests stands still, this one goes on
      const until = performance.now() + 4000;
      while (performance.now() < until) {
        const [now, ms] = await Promise.all([connections(), asBefore(card)]);
        expect(now.slow).toBe(running);
        used = Math.max(used, now.used);
        meanwhile.push(...ms);
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      unlock();
      await lock;
    }
    process.stdout.write(
      `[gate] ${table}: ${running} slow; another person, median (longest) ms: before ${median(usual)} ` +
        `(${Math.round(Math.max(...usual))}), meanwhile ${median(meanwhile)} (${Math.round(Math.max(...meanwhile))}), ` +
        `${meanwhile.length} answers; at most ${used} of 20 connections in use\n`,
    );
    expect(median(meanwhile)).toBeLessThan(5 * median(usual) + 200);
    // a request that found no connection would have waited 3 seconds
    expect(Math.max(...meanwhile)).toBeLessThan(2500);
    return answers;
  };
  const times = (n: number, ask: (i: number) => PromiseLike<Answer>) =>
    Array.from({ length: n }, (_, i) => () => ask(i));

  it('30 slow cards and figures of one person wait in turn, and another person has every page as before', async () => {
    const list = await cards('busy');
    const slow = list.find((w) => w.widget === 'visit_trend')!;
    // two more than may run and wait
    const all = await whileLocked(
      'kpi_daily_facts',
      times(RUNNING + WAITING + 2, (i) =>
        i % 2 ? post('busy', '/kpis/values', ask) : post('busy', `/dashboards/widgets/${slow.id}/data`),
      ),
      RUNNING,
      list.find((w) => w.widget === 'approvals_waiting')!.id,
    );
    const refused = all.filter((r) => r.status !== 200);
    expect(refused).toHaveLength(2);
    for (const r of refused) {
      expect(r.status).toBe(429);
      expect(r.body.error).toMatchObject({
        code: 'RATE_LIMITED',
        retryable: true,
        details: { reason: 'TOO_MANY_RUNNING', scope: 'PERSON', max: RUNNING, retryAfterSeconds: 5 },
      });
      expect(r.headers['retry-after']).toBe('5');
    }
  }, 120_000);

  it('two people fill all places but the one kept for other organizations: a third has the pages, and the card comes when a place is free', async () => {
    const quick = (await cards('other')).find((w) => w.widget === 'approvals_waiting')!;
    const mine: { status?: number } = {};
    let third!: Promise<unknown>;
    const all = await whileLocked(
      'kpi_daily_facts',
      times(30, (i) => {
        if (i === 29)
          third = new Promise((r) => setTimeout(r, 1500)).then(async () => {
            mine.status = 0;
            mine.status = (await post('other', `/dashboards/widgets/${quick.id}/data`)).status;
          });
        return post(i % 2 ? 'busy' : 'busy2', '/kpis/values', ask);
      }),
      SERVER - 1,
    );
    expect(all.map((r) => r.status)).toEqual(all.map(() => 200));
    await third;
    expect(mine.status).toBe(200);
  }, 120_000);

  const calendar = () => `/insights/calendar?from=${FIX.from}&to=${FIX.to}&nodeId=${o.n.Root}&layers=completed_visits`;
  const map = '/insights/map?layers=territories';

  it('so do 30 slow calendars of one person', async () => {
    const all = await whileLocked(
      'kpi_daily_facts',
      times(RUNNING + WAITING, () => get('busy', calendar())),
      RUNNING,
    );
    expect(all.map((r) => r.status)).toEqual(all.map(() => 200));
  }, 120_000);

  it('and 30 slow maps', async () => {
    const all = await whileLocked(
      'territory_boundaries',
      times(RUNNING + WAITING, () => get('busy', map)),
      RUNNING,
    );
    expect(all.map((r) => r.status)).toEqual(all.map(() => 200));
  }, 120_000);

  it('every way to a figure passes the gate once per card', async () => {
    const run = vi.spyOn(h.app.get(CardGate), 'run');
    const passes = async (n: number, call: PromiseLike<{ status: number; body: unknown }>) => {
      run.mockClear();
      const r = await call;
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(run).toHaveBeenCalledTimes(n);
      return r.body as { data: { data: unknown[] } };
    };
    const parts = { ...ask, by: 'PEOPLE' };
    const [card] = await cards('busy');
    await passes(1, post('busy', `/dashboards/widgets/${card!.id}/data`));
    await passes(1, post('busy', '/kpis/values', ask));
    await passes(1, post('busy', '/kpis/breakdown', parts));
    await passes(1, post('phone', '/mobile/kpis/values', ask));
    await passes(1, post('phone', '/mobile/kpis/breakdown', parts));
    const formula = { kind: 'SUM', numerator: { completed_visits: 1 } };
    const draft = { formula, unit: 'COUNT', subject: ask.subject, period };
    await passes(1, post('busy', '/admin/kpi-definitions/preview', draft));
    const day = `date=${FIX.from}&nodeId=${o.n.Root}&layer=completed_visits`;
    await passes(1, get('busy', calendar()));
    await passes(1, get('phone', calendar().replace('/insights', '/mobile')));
    await passes(1, get('busy', `/insights/calendar/day?${day}`));
    await passes(1, get('phone', `/mobile/calendar/day?${day}`));
    await passes(1, get('busy', map));
    await passes(1, get('phone', map.replace('/insights', '/mobile')));
    await passes(1, get('busy', `/admin/targets/achievement?nodeId=${o.n.Root}&date=${FIX.from}`));
    await passes(1, get('phone', `/mobile/targets/me?date=${FIX.from}`));
    run.mockClear();
    const page = await get('phone', '/mobile/dashboard').expect(200);
    expect(page.body.data.data.length).toBeGreaterThan(1);
    expect(run).toHaveBeenCalledTimes(page.body.data.data.length as number);
    run.mockRestore();
  });
});
