import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { encodeCursor } from '../../src/sync/cursor.js';
import { handoverFixture, type HandoverFixture } from '../support/handover.js';
import { createHarness, describeDb, type Harness, login, type Session } from '../support/harness.js';

type Change = { entity: string; id: string; version: number; deleted: boolean; record?: Record<string, unknown> };

/** A visit that goes to another person leaves the phone of the first one with the next incremental pull. */
describeDb('Phase 11 — pull after a hand-over', () => {
  let h: Harness;
  let F: HandoverFixture;
  let first: Session;
  let taker: Session;
  let third: Session;
  let manager: Session;
  let aWeek: string;
  let next = 0;

  const pull = async (s: Session, cursor?: string, dataset = 'visits') => {
    const changes: Change[] = [];
    let pages = 0;
    for (;;) {
      const r = await h
        .http()
        .get('/api/v1/mobile/sync/pull')
        .query({ dataset, ...(cursor ? { cursor } : {}) })
        .set(s.headers)
        .expect(200);
      const d = r.body.data as { changes: Change[]; nextCursor: string; hasMore: boolean; resetRequired: boolean };
      if (d.resetRequired) return { changes, cursor: '', reset: true, pages };
      changes.push(...d.changes);
      cursor = d.nextCursor;
      pages++;
      if (!d.hasMore) return { changes, cursor, reset: false, pages };
    }
  };
  /** what a phone holds after the changes, starting from `held` */
  const apply = (held: Set<string>, changes: Change[]) => {
    for (const c of changes)
      if (c.deleted) held.delete(c.id);
      else held.add(c.id);
    return held;
  };
  const planned = async (n: number) => {
    const out: string[] = [];
    for (let i = 0; i < n; i++)
      out.push((await F.work(aWeek, F.first, F.A.today, F.customers[next++ % F.customers.length]!)).visitId);
    return out;
  };
  const handOver = (from: string, to: string) => F.handOver(from, to).expect(200);
  const about = (changes: Change[], ids: string[]) =>
    changes.filter((c) => ids.includes(c.id)).map((c) => (c.deleted ? 'gone' : 'live'));

  beforeAll(async () => {
    h = await createHarness();
    F = await handoverFixture(h, 'P11HPULL', { customers: 60, thisWeek: true });
    await h.owner.tenant.update({
      where: { id: F.tenantId },
      data: { policyDefaults: { planning: { maxVisitsPerDay: 500 } } },
    });
    aWeek = await F.plan(F.first, 'WEEK', F.mon);
    await F.plan(F.taker, 'WEEK', F.mon);
    await F.plan(F.third, 'WEEK', F.mon);
    first = await login(h, F.A.code);
    taker = await login(h, F.A.code, F.mobiles.taker);
    third = await login(h, F.A.code, F.mobiles.third);
    manager = await login(h, F.A.code, '9876543211');
  });
  afterAll(async () => h.close());

  it('the first person gets a tombstone, the new one the visit, a manager of both keeps it', async () => {
    const [v] = await planned(1);
    const a = await pull(first);
    const b = await pull(taker);
    const c = await pull(third);
    const m = await pull(manager);
    expect(about(a.changes, [v!])).toEqual(['live']);
    await handOver(F.first, F.taker);
    const a2 = await pull(first, a.cursor);
    const gone = a2.changes.filter((x) => x.id === v);
    const { version } = await h.owner.visit.findUniqueOrThrow({ where: { id: v! } });
    expect(gone).toEqual([{ entity: 'visit', id: v, version, deleted: true }]);
    const b2 = await pull(taker, b.cursor);
    expect(b2.changes.find((x) => x.id === v)?.record).toMatchObject({ userId: F.taker });
    expect(about((await pull(manager, m.cursor)).changes, [v!])).toEqual(['live']);
    // somebody who never had it hears nothing about it
    expect((await pull(third, c.cursor)).changes).toEqual([]);
    // and a full pull has no tombstone
    expect(about((await pull(first)).changes, [v!])).toEqual([]);

    // on to the third person: the second phone lets go of it too
    await handOver(F.taker, F.third);
    expect(about((await pull(taker, b2.cursor)).changes, [v!])).toEqual(['gone']);
    expect(about((await pull(third, c.cursor)).changes, [v!])).toEqual(['live']);
  });

  it('there and back between two pulls: still theirs, and gone for the one in between', async () => {
    const [v] = await planned(1);
    const a = await pull(first);
    await handOver(F.first, F.taker);
    const b = await pull(taker);
    expect(about(b.changes, [v!])).toEqual(['live']);
    await handOver(F.taker, F.first);
    expect(about((await pull(first, a.cursor)).changes, [v!])).toEqual(['live']);
    expect(about((await pull(taker, b.cursor)).changes, [v!])).toEqual(['gone']);
  });

  it('more than one page: every visit leaves, none twice, the cursor ends at nothing new', async () => {
    const ids = await planned(34);
    const a = await pull(first);
    const held = apply(new Set(), a.changes);
    expect(ids.every((i) => held.has(i))).toBe(true);
    await handOver(F.first, F.third);
    const a2 = await pull(first, a.cursor);
    expect(a2.pages).toBeGreaterThan(3);
    expect(new Set(a2.changes.map((x) => x.id)).size).toBe(a2.changes.length);
    apply(held, a2.changes);
    expect(ids.filter((i) => held.has(i))).toEqual([]);
    expect((await pull(first, a2.cursor)).changes).toEqual([]);
  });

  it('what belongs to the visit: the planned item leaves the day with its plan, the customer stays if it is theirs', async () => {
    const [v] = await planned(1);
    const plans = await pull(first, undefined, 'plans');
    const customers = await pull(first, undefined, 'customers');
    await handOver(F.first, F.taker);
    const after = await pull(first, plans.cursor, 'plans');
    const items = after.changes.flatMap(
      (x) => (x.record?.items as { visitId: string | null; state: string }[] | undefined) ?? [],
    );
    expect(items.filter((i) => i.visitId === v && ['PLANNED', 'PENDING'].includes(i.state))).toEqual([]);
    expect(after.changes.map((x) => x.id)).toContain(aWeek);
    // only the visits were handed over, not the customers
    expect((await pull(first, customers.cursor, 'customers')).changes).toEqual([]);
  });

  it('a phone that pulled before this rule starts the visits again once, so an earlier hand-over is cured too', async () => {
    const [v] = await planned(1);
    const before = await pull(first);
    await handOver(F.first, F.taker);
    // handed over by a version that kept no trail of it: the pull cannot know
    await h.owner.visitEvent.deleteMany({ where: { visitId: v! } });
    const { cursor, changes } = await pull(first, before.cursor);
    expect(about(changes, [v!])).toEqual([]);
    const payload = JSON.parse(Buffer.from(cursor.split('.')[0]!, 'base64url').toString('utf8')) as { d: string };
    expect(payload.d).toMatch(/shape:3$/);
    const old = encodeCursor(
      { ...payload, d: payload.d.replace(/shape:3$/, 'shape:2') } as Parameters<typeof encodeCursor>[0],
      h.app.get<AppConfig>(APP_CONFIG).SYNC_CURSOR_SECRET,
    );
    expect((await pull(first, old)).reset).toBe(true);
    // the phone empties the dataset and loads it in full: without the visit, and only once
    const full = await pull(first);
    expect(about(full.changes, [v!])).toEqual([]);
    expect((await pull(first, full.cursor)).reset).toBe(false);
  });

  it('ordinary transfer to another place: visits that stay stay, visits given away leave, also for the manager', async () => {
    const root = F.A.nodeIds.ORG_REPORTING!.root!;
    const outside = (
      await F.post('/employees', {
        employeeCode: 'HO-OUT',
        name: 'Outside',
        mobile: '9822311099',
        roleKeys: ['FIELD_EMPLOYEE'],
        placement: { nodeId: root },
        reason: 'Hire',
      }).expect(200)
    ).body.data.id as string;
    const [v] = await planned(1);
    const a = await pull(first);
    const m = await pull(manager);
    expect(about(m.changes, [v!])).toEqual(['live']);
    // to somebody the manager does not see
    await handOver(F.first, outside);
    expect(about((await pull(first, a.cursor)).changes, [v!])).toEqual(['gone']);
    const m2 = await pull(manager, m.cursor);
    expect(about(m2.changes, [v!])).toEqual(['gone']);

    // the person moves: one visit is kept with KEEP, then one is given away in the same step as the move
    const [w] = await planned(1);
    const a2 = await pull(first);
    const m3 = await pull(manager);
    const move = (toNodeId: string, reassignments: object[]) =>
      F.post(`/employees/${F.first}/transfer`, { reporting: { toNodeId }, reassignments, reason: 'New area' }).expect(
        200,
      );
    await move(root, []);
    const a3 = await pull(first, a2.cursor);
    expect(about(a3.changes, [w!])).not.toContain('gone');
    // the manager's team changed: their phone loads the visits again, without this one
    expect((await pull(manager, m3.cursor)).reset).toBe(true);
    expect(about((await pull(manager)).changes, [w!])).toEqual([]);
    await move(F.A.nodeIds.ORG_REPORTING!.team!, [{ group: 'visits', mode: 'REASSIGN', toUserId: outside }]);
    expect(about((await pull(first, a3.cursor)).changes, [w!])).toEqual(['gone']);
  });
});
