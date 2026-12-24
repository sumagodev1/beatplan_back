import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { lockUser } from '../../src/people/employee-profile.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { outsideTx } from '../../src/prisma/tx-scope.js';
import { DisclosureService } from '../../src/rbac/disclosure.service.js';
import { TrackingService } from '../../src/tracking/tracking.service.js';
import { createHarness, describeDb, type Harness, login, seedTestTenant, type Session } from '../support/harness.js';

const api = '/api/v1';

/** What the phone keeps in a queue and sends again until an answer comes: a repetition changes nothing. */
describeDb('Consent and profile confirmation sent more than once', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let s: Session;

  const send = (method: 'post' | 'patch', path: string, body: object, key?: string) =>
    h
      .http()
      [method](`${api}/mobile${path}`)
      .set({ ...s.headers, ...(key ? { 'Idempotency-Key': key } : {}) })
      .send(body);
  const audits = (action: string) => h.owner.auditLog.count({ where: { tenantId: A.tenantId, action } });
  const consents = () =>
    h.owner.locationDisclosureAcceptance.findMany({ where: { userId: A.userId }, orderBy: { acceptedAt: 'asc' } });

  beforeEach(async () => {
    A = await seedTestTenant(h, 'PQR');
    s = await login(h, A.code);
    await h.owner.locationDisclosureAcceptance.deleteMany({ where: { tenantId: A.tenantId } });
    await h.owner.user.update({
      where: { id: A.userId },
      data: { locationDisclosureAcceptedAt: null, locationDisclosureVersion: null, profileConfirmedAt: null },
    });
  });
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('tracking consent: one record with the time of the first request, also for ten at the same moment', async () => {
    const config = (await h.http().get(`${api}/mobile/tracking/config`).set(s.headers).expect(200)).body.data;
    const c = config.consent as { disclosureVersion: string | null; policyHash: string };
    const body = { disclosureVersion: c.disclosureVersion ?? 'v1', policyHash: c.policyHash };
    // the first request takes its time between reading the state and writing the record
    const tracking = h.app.get(TrackingService);
    const record = tracking.record.bind(tracking);
    vi.spyOn(tracking, 'record').mockImplementationOnce(async (...a) => {
      await new Promise((done) => setTimeout(done, 400));
      return record(...a);
    });
    const at = await Promise.all(Array.from({ length: 10 }, () => send('post', '/tracking/consent', body)));
    expect(at.map((r) => r.status)).toEqual(Array.from({ length: 10 }, () => 200));
    const [first, ...more] = await consents();
    expect(more).toEqual([]);
    // later, with a key and without one
    const key = randomUUID();
    for (const k of [key, key, undefined])
      expect((await send('post', '/tracking/consent', body, k).expect(200)).body.data).toMatchObject({
        accepted: true,
        acceptedAt: first!.acceptedAt.toISOString(),
      });
    expect((await consents()).map((x) => x.id)).toEqual([first!.id]);
    expect(await audits('tracking.consent_accepted')).toBe(1);
    const u = await h.owner.user.findUniqueOrThrow({ where: { id: A.userId } });
    expect(u.locationDisclosureAcceptedAt).toEqual(first!.acceptedAt);
  });

  it('location disclosure: the same through the older route', async () => {
    const version = await h.app.get(DisclosureService).currentVersion();
    const body = { accepted: true, textVersion: version ?? 'v1' };
    const r = await Promise.all(Array.from({ length: 10 }, () => send('post', '/me/location-disclosure', body)));
    expect(r.map((x) => x.status)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(new Set(r.map((x) => x.body.data.acceptedAt as string)).size).toBe(1);
    expect(await consents()).toHaveLength(1);
  });

  it('location disclosure: the same text under a changed tracking policy is a new consent', async () => {
    const version = await h.app.get(DisclosureService).currentVersion();
    const body = { accepted: true, textVersion: version ?? 'v1' };
    const agree = async () => (await send('post', '/me/location-disclosure', body).expect(200)).body.data as object;
    const accepted = async () =>
      (await h.http().get(`${api}/mobile/tracking/config`).set(s.headers).expect(200)).body.data.consent
        .accepted as boolean;
    const a = await agree();
    expect(await agree()).toEqual(a);
    const t = await h.owner.tenant.findUniqueOrThrow({ where: { id: A.tenantId } });
    const pd = (t.policyDefaults ?? {}) as Record<string, object>;
    await h.owner.tenant.update({
      where: { id: A.tenantId },
      data: {
        policyDefaults: { ...pd, gps: { ...pd.gps, trackingEnd: '17:11' } },
        configVersion: { increment: 1 },
      },
    });
    expect(await accepted()).toBe(false);
    const b = await agree();
    expect(b).not.toEqual(a);
    expect(await accepted()).toBe(true);
    expect(await agree()).toEqual(b);
    const rows = await consents();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.policyHash)).size).toBe(2);
  });

  it('while a person is locked, rows that name this person can still be written', async () => {
    await h.app.get(PrismaService).withTenant(A.tenantId, async (tx) => {
      await lockUser(tx, A.userId);
      await outsideTx(() =>
        h.owner.$transaction(async (other) => {
          await other.$executeRaw`SET LOCAL lock_timeout = '1s'`;
          // what an INSERT with a foreign key on this person asks for
          await other.$queryRaw`SELECT 1 FROM users WHERE id = ${A.userId}::uuid FOR KEY SHARE`;
        }),
      );
    });
  });

  it('profile confirmation: one confirmation, one correction request, told once', async () => {
    const body = { name: 'Asha K', correction: { fields: ['manager', 'designationCode'], note: 'Please check' } };
    const r = await Promise.all(Array.from({ length: 5 }, () => send('patch', '/profile/confirm', body)));
    expect(r.map((x) => x.status)).toEqual(Array.from({ length: 5 }, () => 200));
    const again = await send('patch', '/profile/confirm', body, randomUUID()).expect(200);
    for (const x of r) expect(x.body.data).toEqual(again.body.data);
    expect(await audits('user.profile_confirmed')).toBe(1);
    const told = { tenantId: A.tenantId, eventType: 'employee.correction_requested' };
    expect(await h.owner.outboxEvent.count({ where: told })).toBe(1);
    // something new is still something new
    await send('patch', '/profile/confirm', { correction: { fields: ['manager'], note: 'Other' } }).expect(200);
    expect(await h.owner.outboxEvent.count({ where: told })).toBe(2);
  });

  it('a late repetition with its key does not bring the old name back', async () => {
    const key = randomUUID();
    await send('patch', '/profile/confirm', { name: 'Typed offline' }, key).expect(200);
    await h.owner.user.update({ where: { id: A.userId }, data: { name: 'Corrected by HR' } });
    await send('patch', '/profile/confirm', { name: 'Typed offline' }, key).expect(200);
    expect((await h.owner.user.findUniqueOrThrow({ where: { id: A.userId } })).name).toBe('Corrected by HR');
  });
});
