import { randomUUID } from 'node:crypto';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

const api = '/api/v1';
const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const isoDow = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay() || 7;

describeDb(
  'Phase 8 — first plan of a new organization: periods at once, no empty submit, reasons of an empty fill',
  () => {
    let h: Harness;
    let A: Awaited<ReturnType<typeof seedTestTenant>>;
    let admin: WebSession;
    let next = '';

    const send = (m: 'post' | 'patch' | 'put', path: string, body: object) =>
      h
        .http()
        [m](`${api}${path}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const get = (path: string) => h.http().get(`${api}${path}`).set(admin.headers);
    const gaps = async (planId: string) =>
      (await get(`/admin/plans/${planId}/impact`).expect(200)).body.data.beatGaps as unknown;

    beforeAll(async () => {
      h = await createHarness();
      A = await seedTestTenant(h, 'P8F');
      admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
      next = shift(A.today, 8 - isoDow(A.today)); // Monday of next week
    });
    afterAll(async () => h.close());

    it('the first list of periods creates the horizon (no maintenance job needed), once, for two callers together', async () => {
      const where = { tenantId: A.tenantId };
      expect(await h.owner.planningPeriod.count({ where })).toBe(0);
      const q = `/admin/planning/periods?kind=WEEK&from=${A.today}&to=${shift(A.today, 14)}`;
      const [a, b] = await Promise.all([get(q).expect(200), get(q).expect(200)]);
      for (const r of [a, b]) {
        const weeks = r.body.data as { startDate: string; endDate: string; status: string }[];
        expect(weeks.some((w) => w.startDate <= A.today && w.endDate >= A.today && w.status === 'OPEN')).toBe(true);
        expect(weeks.some((w) => w.startDate === next)).toBe(true);
      }
      const n = await h.owner.planningPeriod.count({ where });
      await get(q).expect(200);
      expect(await h.owner.planningPeriod.count({ where })).toBe(n);
    });

    it('says why nothing was filled, and refuses to submit a weekly plan without work', async () => {
      let plan = (
        await send('post', '/admin/plans', { kind: 'WEEK', date: next, ownerUserId: A.userId, generate: true }).expect(
          200,
        )
      ).body.data;
      expect(plan.items).toEqual([]);
      expect(await gaps(plan.id)).toEqual([{ code: 'NO_BEATS', beatId: null, beatName: null }]);

      // assigned, but without preferred days (what the organization's first beat looked like)
      let beat = (await send('post', '/admin/beats', { name: 'Beat 1', customerIds: [], reason: 'test' }).expect(200))
        .body.data;
      beat = (
        await send('post', `/admin/beats/${beat.id}/assignments`, {
          kind: 'USER',
          targetId: A.userId,
          effectiveFrom: A.today,
          version: beat.version,
          reason: 'test',
        }).expect(200)
      ).body.data;
      expect(await gaps(plan.id)).toEqual([{ code: 'NO_DAYS', beatId: beat.id, beatName: 'Beat 1' }]);
      await h.owner.beat.update({ where: { id: beat.id }, data: { preferredDays: [1] } });
      expect(await gaps(plan.id)).toEqual([{ code: 'NO_CUSTOMERS', beatId: beat.id, beatName: 'Beat 1' }]);
      await h.owner.beatCustomer.create({
        data: { tenantId: A.tenantId, beatId: beat.id, customerId: A.customerIds[0]!, sequence: 1 },
      });
      expect(await gaps(plan.id)).toEqual([]);
      await send('post', '/admin/holidays', { date: next, name: 'Off', typeCode: 'NATIONAL', reason: 'x' }).expect(201);
      expect(await gaps(plan.id)).toEqual([{ code: 'NO_DAY_LEFT', beatId: beat.id, beatName: 'Beat 1' }]);

      const no = await send('post', `/admin/plans/${plan.id}/transitions`, {
        action: 'submit',
        version: plan.version,
      }).expect(409);
      expect(no.body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'PLAN_EMPTY' } });
      expect((await get(`/admin/plans/${plan.id}`).expect(200)).body.data).toMatchObject({
        status: 'DRAFT',
        version: plan.version,
      });

      const day = shift(next, 1);
      plan = (
        await send('post', `/admin/plans/${plan.id}/items`, {
          version: plan.version,
          items: [{ customerId: A.customerIds[0], date: day }],
        }).expect(200)
      ).body.data;
      // an item that was removed again does not count
      const emptied = (
        await send('post', `/admin/plans/${plan.id}/items/remove`, {
          version: plan.version,
          itemIds: [plan.items[0].id],
        }).expect(200)
      ).body.data;
      await send('post', `/admin/plans/${plan.id}/transitions`, { action: 'submit', version: emptied.version }).expect(
        409,
      );
      plan = (
        await send('post', `/admin/plans/${plan.id}/items`, {
          version: emptied.version,
          items: [{ customerId: A.customerIds[0], date: day }],
        }).expect(200)
      ).body.data;
      const ok = await send('post', `/admin/plans/${plan.id}/transitions`, { action: 'submit', version: plan.version });
      expect(ok.status).toBe(200);
      expect(ok.body.data.status).not.toBe('DRAFT');
    });

    it('the phone first (it makes one month, week and day only): the manager is still offered the next weeks', async () => {
      const t = await seedTestTenant(h, 'P8FP');
      const phone = await login(h, t.code);
      await h.http().get(`${api}/mobile/plans/week-summary?date=${t.today}`).set(phone.headers).expect(200);
      const weeks = () => h.owner.planningPeriod.count({ where: { tenantId: t.tenantId, kind: 'WEEK' } });
      expect(await weeks()).toBe(1);
      const a = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
      const r = await h
        .http()
        .get(`${api}/admin/planning/periods?kind=WEEK&from=${t.today}&to=${shift(t.today, 14)}`)
        .set(a.headers)
        .expect(200);
      const starts = (r.body.data as { startDate: string }[]).map((w) => w.startDate);
      expect(starts).toContain(shift(t.today, 8 - isoDow(t.today)));
    });

    it('an empty weekly draft does not stop an employee who plans for themselves; one with work does', async () => {
      const t = await seedTestTenant(h, 'P8FO');
      const a = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
      const role = await h.owner.role.create({
        data: {
          tenantId: t.tenantId,
          key: 'SELF_PLANNER_T',
          name: 'Self planner',
          permissionKeys: ['plan.own.create'],
          status: 'ACTIVE',
          dataScope: 'OWN',
          calculatedChannel: 'MOBILE',
          confirmedChannel: 'MOBILE',
        },
      });
      await h.owner.userRole.create({ data: { tenantId: t.tenantId, userId: t.userId, roleId: role.id } });
      const phone = await login(h, t.code);
      const as = (s: { headers: Record<string, string> }, path: string, body: object) =>
        h
          .http()
          .post(`${api}${path}`)
          .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
          .send(body);
      const firstDay = async () =>
        (await h.http().get(`${api}/mobile/plans?date=${t.today}`).set(phone.headers).expect(200)).body.data.ownDay
          .firstDay as string | null;
      const day = (await firstDay())!;
      const week = (await as(a, '/admin/plans', { kind: 'WEEK', date: day, ownerUserId: t.userId }).expect(200)).body
        .data;
      expect(week.items).toEqual([]);
      expect(await firstDay()).toBe(day);
      const items = [{ customerId: t.customerIds[0] }];
      const draft = await as(phone, '/mobile/plans/day', { date: day, items, submit: false });
      expect(draft.status, JSON.stringify(draft.body)).toBe(200);
      // the manager fills the week: from now on it covers the day
      await as(a, `/admin/plans/${week.id}/items`, {
        version: week.version,
        items: [{ customerId: t.customerIds[1], date: day }],
      }).expect(200);
      expect(await firstDay()).not.toBe(day);
      const no = await as(phone, `/mobile/plans/${draft.body.data.id}/transitions`, {
        action: 'submit',
        version: draft.body.data.version,
      }).expect(409);
      expect(no.body.error.details).toMatchObject({ reason: 'WEEK_PLAN_COVERS', weekPlanId: week.id });
    });

    it('beat names only with beat.record.view; at most 20 reasons, with the total', async () => {
      const t = await seedTestTenant(h, 'P8FG');
      const a = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
      const as = (path: string, body: object) =>
        h
          .http()
          .post(`${api}${path}`)
          .set({ ...a.headers, 'Idempotency-Key': randomUUID() })
          .send(body);
      for (let i = 0; i < 22; i++) {
        const b = (await as('/admin/beats', { name: `Secret ${i}`, customerIds: [], reason: 'x' }).expect(200)).body
          .data;
        await as(`/admin/beats/${b.id}/assignments`, {
          kind: 'USER',
          targetId: t.userId,
          effectiveFrom: t.today,
          version: b.version,
          reason: 'x',
        }).expect(200);
      }
      const p = (await as('/admin/plans', { kind: 'WEEK', date: t.today, ownerUserId: t.userId }).expect(200)).body
        .data;
      const impact = async (s: WebSession) =>
        (await h.http().get(`${api}/admin/plans/${p.id}/impact`).set(s.headers).expect(200)).body.data as {
          beatGaps: { beatName: string | null }[];
          beatGapsTotal: number;
        };
      const full = await impact(a);
      expect(full.beatGaps).toHaveLength(20);
      expect(full.beatGapsTotal).toBe(22);
      expect(full.beatGaps[0]!.beatName).toMatch(/^Secret/);
      const role = await h.owner.role.findFirstOrThrow({ where: { tenantId: t.tenantId, key: 'MANAGER' } });
      await h.owner.role.update({
        where: { id: role.id },
        data: { permissionKeys: role.permissionKeys.filter((k) => !k.startsWith('beat.')) },
      });
      const m = await webLogin(h, t.code, '9876543211');
      expect(await impact(m)).toMatchObject({
        beatGaps: [{ code: 'NO_DAYS', beatId: null, beatName: null }],
        beatGapsTotal: 1,
      });
    });
  },
);
