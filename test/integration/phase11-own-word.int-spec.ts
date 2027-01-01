import { randomUUID } from 'node:crypto';
import { OutboxService } from '../../src/common/outbox/outbox.service.js';
import { OutboxDispatcher } from '../../src/notifications/outbox-dispatcher.js';
import { withTenantTx } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Labels = Record<string, string>;
type Term = { key: string; defaultLabels: Labels; labels: Labels | null; effective: Labels };
type Words = { version: number; terms: Term[] };
type Notice = { id: string; templateKey: string; titleLabels: Labels; bodyLabels: Labels };

/**
 * One order for the organization's words (P11-B225): the word it wrote only in English wins over the platform's Hindi or
 * Marathi word, in the web's words, in notices and in approvals. What is stored is what somebody typed.
 */
describeDb('Phase 11 — a word written only in English, read in Hindi or Marathi', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let field: Session;

  const get = async <T>(path: string, s: WebSession | Session = admin): Promise<T> => {
    const r = await h.http().get(`/api/v1${path}`).set(s.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as T;
  };
  const put = async (terms: Record<string, Labels | null>, version: number): Promise<Words> => {
    const r = await h
      .http()
      .put('/api/v1/admin/terminology')
      .set(admin.headers)
      .send({ terms, version, reason: 'own words' });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as Words;
  };
  const stored = async () =>
    Object.fromEntries(
      (await h.owner.tenantTerminology.findMany({ where: { tenantId: A.tenantId, deletedAt: null } })).map((r) => [
        r.key,
        r.labels as Labels,
      ]),
    );
  const send = (eventType: string, aggregateId: string, payload: Record<string, unknown>) =>
    withTenantTx(h.owner, A.tenantId, (tx) =>
      h.app
        .get(OutboxService)
        .enqueue(tx, { tenantId: A.tenantId, aggregateType: 'test', aggregateId, eventType, payload }),
    );
  const notices = async () => {
    await h.app.get(OutboxDispatcher).drain(new Date(), { tenantId: A.tenantId });
    return (await get<Notice[]>('/me/notifications')).filter((n) => n.templateKey === 'approval.decided');
  };
  const request = async () =>
    (
      await h.owner.approvalRequest.create({
        data: {
          tenantId: A.tenantId,
          ruleKey: 'own_word',
          ruleVersion: 1,
          entityKey: 'task',
          recordId: randomUUID(),
          recordVersion: 1,
          title: 'A request',
          action: 'submit',
          requesterUserId: A.adminId,
          status: 'APPROVED',
          stepCount: 1,
          decidedAt: new Date(),
        },
      })
    ).id;

  const WORDS = { task: { en: 'Job' }, customer: { en: 'Outlet', hi: 'दुकान' }, status_approved: { en: 'Signed off' } };
  let before: Words;
  let old: Notice;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'OWD');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
    await h.owner.tenantTerminology.deleteMany({ where: { tenantId: A.tenantId } });
    // a notice from before the words
    const id = await request();
    await send('approval.decided', id, { requestId: id, status: 'APPROVED' });
    old = (await notices())[0]!;
    before = await get<Words>('/admin/terminology');
    await put(WORDS, before.version);
  }, 240_000);
  afterAll(() => h?.close());

  it('GET /me/terminology, for the web and the phone: the own word first, in all languages of the answer', async () => {
    for (const s of [admin, field])
      for (const l of ['en', 'hi', 'mr'] as const) {
        const r = await get<{ terms: Labels; labels: Record<string, Labels> }>(`/me/terminology?lang=${l}`, s);
        expect([r.terms.task, r.terms.status_approved], l).toEqual(['Job', 'Signed off']);
        expect(r.terms.customer, l).toBe(l === 'hi' ? 'दुकान' : 'Outlet');
        expect(r.labels.task, l).toEqual({ en: 'Job', hi: 'Job', mr: 'Job' });
        expect(r.labels.customer, l).toEqual({ en: 'Outlet', hi: 'दुकान', mr: 'Outlet' });
        // a word nobody wrote stays the platform's
        expect(r.terms.visit, l).toBe(before.terms.find((t) => t.key === 'visit')!.defaultLabels[l]);
      }
  });

  it('the page of the words shows what is stored: an empty language stays empty, saving adds nothing', async () => {
    const page = await get<Words>('/admin/terminology');
    const task = page.terms.find((t) => t.key === 'task')!;
    expect(task.labels).toEqual({ en: 'Job' });
    expect(task.defaultLabels).toEqual(before.terms.find((t) => t.key === 'task')!.defaultLabels);
    expect(task.effective).toEqual({ en: 'Job', hi: 'Job', mr: 'Job' });
    expect(await stored()).toEqual(WORDS);
    // the form sends back what it was given, nobody changed anything: nothing is written, no new version
    const same = await put(Object.fromEntries(page.terms.map((t) => [t.key, t.labels])), page.version);
    expect(same.version).toBe(page.version);
    // one other word changed: only that one
    const next = { ...Object.fromEntries(page.terms.map((t) => [t.key, t.labels])), team: { en: 'Squad' } };
    await put(next, page.version);
    expect(await stored()).toEqual({ ...WORDS, team: { en: 'Squad' } });
  });

  it('approvals name the record with the own word, a new notice too; a notice already sent keeps its text', async () => {
    const id = await request();
    const mine = await get<{ id: string; entityLabels: Labels }[]>('/approvals/inbox?box=requested');
    expect(mine.find((x) => x.id === id)!.entityLabels).toEqual({ en: 'Job', hi: 'Job', mr: 'Job' });

    await send('approval.decided', id, { requestId: id, status: 'APPROVED' });
    const list = await notices();
    expect(list).toHaveLength(2);
    const fresh = list.find((n) => n.id !== old.id)!;
    for (const l of ['en', 'hi', 'mr']) {
      const text = `${fresh.titleLabels[l]} ${fresh.bodyLabels[l]}`;
      expect(text, l).toContain('Job');
      expect(text, l).toContain('Signed off');
    }
    expect(list.find((n) => n.id === old.id)).toMatchObject({
      titleLabels: old.titleLabels,
      bodyLabels: old.bodyLabels,
    });
    expect(old.bodyLabels.hi).not.toContain('Job');
  });
});
