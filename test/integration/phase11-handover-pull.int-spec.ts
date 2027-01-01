import { randomUUID } from 'node:crypto';
import { APP_CONFIG } from '../../src/config/config.module.js';
import type { AppConfig } from '../../src/config/config.schema.js';
import { PULL_DATASETS } from '../../src/contracts/sync.js';
import { RELOAD_SETTING } from '../../src/rbac/position-access.js';
import { encodeCursor } from '../../src/sync/cursor.js';
import { day, handoverFixture, type HandoverFixture, shift } from '../support/handover.js';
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
    expect(payload.d).toMatch(/\|pos:[^|]+\|shape:4$/);
    // the cursor of a phone of phase 10 (visits shape 2)
    const old = encodeCursor(
      { ...payload, d: payload.d.replace(/\|pos:[^|]+\|shape:4$/, '|shape:2') } as Parameters<typeof encodeCursor>[0],
      h.app.get<AppConfig>(APP_CONFIG).SYNC_CURSOR_SECRET,
    );
    // §4.2d (review of B6d): it is kept until this person's slot of the reload, so that not every phone reloads at the
    // update; at the slot it reloads once, and that cures the hand-over as well
    const was = await h.owner.platformSetting.findUnique({ where: { key: RELOAD_SETTING } });
    const since = async (at: Date) => {
      await h.owner.platformSetting.upsert({
        where: { key: RELOAD_SETTING },
        create: { key: RELOAD_SETTING, value: at.toISOString() },
        update: { value: at.toISOString() },
      });
    };
    try {
      await since(new Date(Date.now() + 3_600_000));
      expect((await pull(first, old)).reset).toBe(false);
      await since(new Date(Date.now() - 2 * 86_400_000));
      expect((await pull(first, old)).reset).toBe(true);
    } finally {
      if (was)
        await h.owner.platformSetting.update({ where: { key: RELOAD_SETTING }, data: { value: was.value as never } });
      else await h.owner.platformSetting.delete({ where: { key: RELOAD_SETTING } });
    }
    // the phone empties the dataset and loads it in full: without the visit, and only once
    const full = await pull(first);
    expect(about(full.changes, [v!])).toEqual([]);
    expect((await pull(first, full.cursor)).reset).toBe(false);
  });

  it('what hangs on the visit: form, files, notes, tasks — nothing of the new person reaches the first one', async () => {
    const [v] = await planned(1);
    const file = async (owner: string) => {
      const id = randomUUID();
      await h.owner.fileMetadata.create({
        data: {
          id,
          tenantId: F.tenantId,
          purpose: 'VISIT_PHOTO',
          ownerUserId: owner,
          parentType: 'visit',
          parentId: v!,
          storageKey: `t/${F.tenantId}/${id}`,
          mime: 'image/jpeg',
          sizeBytes: 10n,
          fileName: 'a.jpg',
          status: 'READY',
          scanStatus: 'CLEAN',
        },
      });
      return id;
    };
    const form = async (by: string, text: string) =>
      (
        await h.owner.formSubmission.create({
          data: {
            tenantId: F.tenantId,
            formKey: 'visit_capture',
            formVersion: 1,
            entityKey: 'visit',
            recordId: v!,
            data: { text },
            submittedBy: by,
            operationId: randomUUID(),
          },
        })
      ).id;
    const task = async (assignee: string, title: string) =>
      (
        await h.owner.task.create({
          data: {
            tenantId: F.tenantId,
            batchId: randomUUID(),
            title,
            categoryCode: 'SURVEY',
            dueAt: new Date(Date.now() + 86_400_000),
            assigneeUserId: assignee,
            status: (await F.wf('task', 'OPEN')).status,
            visitId: v!,
          },
        })
      ).id;
    const { id: itemId } = await h.owner.planItem.findFirstOrThrow({ where: { visitId: v!, userId: F.first } });
    const mine = {
      photo: await file(F.first),
      form: await form(F.first, 'form of A'),
      task: await task(F.first, 'Task of A'),
    };
    await h.owner.visit.update({ where: { id: v! }, data: { notes: 'note of A', formSubmissionId: mine.form } });
    const a = await pull(first);
    expect(a.changes.find((x) => x.id === v)?.record).toMatchObject({ notes: 'note of A', photoFileIds: [mine.photo] });
    const tasks = await pull(first, undefined, 'tasks');
    await handOver(F.first, F.taker);
    // the new person works on it
    const theirs = {
      photo: await file(F.taker),
      form: await form(F.taker, 'form of B'),
      task: await task(F.taker, 'Task of B'),
    };
    const done = (await F.wf('visit', 'DONE')).status;
    await h.owner.visit.update({
      where: { id: v! },
      data: { notes: 'note of B', formSubmissionId: theirs.form, status: done, checkInAt: new Date() },
    });

    // the visit: id and version, nothing else — its notes, form and files go with it
    const [gone] = (await pull(first, a.cursor)).changes.filter((x) => x.id === v);
    expect(Object.keys(gone!).sort()).toEqual(['deleted', 'entity', 'id', 'version']);
    // the own task was not handed over: it stays, with the id of the visit only; the other one never shows
    expect((await pull(first, tasks.cursor, 'tasks')).changes).toEqual([]);
    const own = (await pull(first, undefined, 'tasks')).changes;
    expect(own.map((t) => t.id)).toEqual([mine.task]);
    expect(own[0]!.record).toMatchObject({ visitId: v });
    // no dataset at all carries work of the new person; the planned item says that it went away, not how it went on
    const open: string[] = [];
    for (const dataset of PULL_DATASETS) {
      const r = await h.http().get('/api/v1/mobile/sync/pull').query({ dataset }).set(first.headers);
      // a dataset this person may not pull at all says nothing either
      if (r.status === 403) continue;
      open.push(dataset);
      const text = JSON.stringify((await pull(first, undefined, dataset)).changes);
      for (const secret of ['note of B', 'form of B', 'Task of B', theirs.photo, theirs.form, theirs.task])
        expect(text, `${dataset}: ${secret}`).not.toContain(secret);
    }
    expect(open).toEqual(expect.arrayContaining(['visits', 'plans', 'tasks', 'customers', 'attendance', 'expenses']));
    const item = async () =>
      (await pull(first, undefined, 'plans')).changes
        .flatMap(
          (p) =>
            (p.record?.items as { id: string; state: string; visitId: string | null; visitStatus: string | null }[]) ??
            [],
        )
        .filter((i) => i.id === itemId)
        .map((i) => [i.state, i.visitId, i.visitStatus]);
    expect(await item()).toEqual([['REASSIGNED', null, null]]);
    // a hand-over by an older version left the visit on the item: still not how the visit went on
    await h.owner.planItem.update({ where: { id: itemId }, data: { visitId: v! } });
    expect(await item()).toEqual([['REASSIGNED', v, null]]);
    // read on request: the own photo stays readable for whoever took it, the other one is not there
    const read = async (id: string) => (await h.http().get(`/api/v1/files/${id}`).set(first.headers)).status;
    expect(await read(mine.photo)).toBe(200);
    expect(await read(theirs.photo)).toBe(404);
    const formRead = await h.http().get(`/api/v1/forms/submissions/${theirs.form}`).set(first.headers);
    expect([403, 404]).toContain(formRead.status);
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

  it('the id of a person in capital letters is the same person', async () => {
    const [v] = await planned(1);
    const a = await pull(first);
    const b = await pull(taker);
    await handOver(F.first.toUpperCase(), F.taker.toUpperCase());
    const [event] = await h.owner.visitEvent.findMany({ where: { visitId: v! } });
    expect(event!.data).toMatchObject({ fromUserId: F.first, toUserId: F.taker });
    expect(about((await pull(first, a.cursor)).changes, [v!])).toEqual(['gone']);
    expect(about((await pull(taker, b.cursor)).changes, [v!])).toEqual(['live']);
  });

  it('back-dated exit of somebody whose only visit goes away: the phone of the manager loses it too', async () => {
    const yesterday = shift(F.A.today, -1);
    const hire = async (n: number) =>
      (
        await F.post('/employees', {
          employeeCode: `HO-L${n}`,
          name: `Leaver ${n}`,
          mobile: `982231120${n}`,
          roleKeys: ['FIELD_EMPLOYEE'],
          placement: { nodeId: n === 9 ? F.A.nodeIds.ORG_REPORTING!.root! : F.A.nodeIds.ORG_REPORTING!.team! },
          reason: 'Hire',
        }).expect(200)
      ).body.data.id as string;
    const [leaver, outside] = [await hire(1), await hire(9)];
    const w = await F.work(await F.plan(leaver, 'WEEK', F.mon), leaver, F.A.today, F.customers[0]!);
    const m = await pull(manager);
    expect(about(m.changes, [w.visitId])).toEqual(['live']);
    await F.post(`/employees/${leaver}/exit`, {
      kind: 'EXIT',
      lastWorkingDay: yesterday,
      reassignments: [{ group: 'visits', mode: 'REASSIGN', toUserId: outside }],
      reason: 'Left',
    }).expect(200);
    // the person is not in the team any more, so no tombstone names them: the phone loads its visits again
    expect((await pull(manager, m.cursor)).reset).toBe(true);
    expect(about((await pull(manager)).changes, [w.visitId])).toEqual([]);
  });

  it('the one full load after the release: pages of 200, interrupted and changed on the way, ends at the truth', async () => {
    const config = h.app.get<AppConfig>(APP_CONFIG) as { SYNC_PULL_PAGE_SIZE: number };
    const before = config.SYNC_PULL_PAGE_SIZE;
    config.SYNC_PULL_PAGE_SIZE = 200;
    try {
      const many = Array.from({ length: 1050 }, () => randomUUID());
      const row = (id: string, i: number) => ({
        id,
        tenantId: F.tenantId,
        customerId: F.customers[i % F.customers.length]!,
        userId: F.first,
        plannedDate: day(shift(F.A.today, i % 30)),
        ...F.visitOpen,
      });
      // most of them from one transaction (the same place in the order: pages split by the id), the rest one by one
      await h.owner.visit.createMany({ data: many.slice(0, 1000).map(row) });
      for (const [i, id] of many.slice(1000).entries()) await h.owner.visit.create({ data: row(id, i) });
      const page = async (cursor?: string) => {
        const r = await h
          .http()
          .get('/api/v1/mobile/sync/pull')
          .query({ dataset: 'visits', ...(cursor ? { cursor } : {}) })
          .set(first.headers)
          .expect(200);
        return r.body.data as { changes: Change[]; nextCursor: string; hasMore: boolean };
      };
      const held = new Set<string>();
      const p1 = await page();
      expect(p1.changes).toHaveLength(200);
      expect(p1.hasMore).toBe(true);
      apply(held, p1.changes);
      const p2 = await page(p1.nextCursor);
      // the answer of page 2 got lost: asked again, the same rows
      expect((await page(p1.nextCursor)).changes).toEqual(p2.changes);
      apply(held, p2.changes);
      // on the way one visit that is loaded and one that is not yet go to somebody else, one comes in
      const loaded = p1.changes.find((c) => (many as string[]).includes(c.id) && !c.deleted)!.id;
      const seen = new Set([...p1.changes, ...p2.changes].map((c) => c.id));
      const waiting = many.find((id) => !seen.has(id))!;
      for (const id of [loaded, waiting]) {
        await h.owner.visit.update({ where: { id }, data: { userId: F.taker, version: { increment: 1 } } });
        await h.owner.visitEvent.create({
          data: {
            tenantId: F.tenantId,
            visitId: id,
            kind: 'HANDED_OVER',
            source: 'WEB',
            data: { fromUserId: F.first, toUserId: F.taker },
          },
        });
      }
      const added = randomUUID();
      await h.owner.visit.create({ data: row(added, 1) });
      // goes on from the cursor it kept
      const rest = await pull(first, p2.nextCursor);
      expect(rest.reset).toBe(false);
      expect(new Set(rest.changes.map((c) => c.id)).size).toBe(rest.changes.length);
      apply(held, rest.changes);
      const truth = await h.owner.visit.findMany({
        where: { tenantId: F.tenantId, userId: F.first, deletedAt: null },
        select: { id: true },
      });
      expect(truth.length).toBeGreaterThan(1040);
      expect([...held].sort()).toEqual(truth.map((t) => t.id).sort());
      expect(held.has(added)).toBe(true);
      // started again from nothing: the same end
      expect([...apply(new Set(), (await pull(first)).changes)].sort()).toEqual([...held].sort());
    } finally {
      config.SYNC_PULL_PAGE_SIZE = before;
      await h.owner.visit.updateMany({
        where: { tenantId: F.tenantId, userId: F.first, planItemId: null },
        data: { deletedAt: new Date() },
      });
    }
  });
});
