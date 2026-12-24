import { randomUUID } from 'node:crypto';
import { createHarness, describeDb, type Harness, platformLogin } from '../support/harness.js';

/**
 * Phase 11 first fixes (HANDOVER 3.2): the Super Admin audit log and security events filter `from` / `to` as days of
 * the platform (JOBS_TIMEZONE, default Asia/Kolkata), not UTC days.
 */
const api = '/api/v1';

describeDb('Phase 11 — platform log day filters in the platform time zone', () => {
  let h: Harness;
  let sa: Awaited<ReturnType<typeof platformLogin>>;
  const get = (path: string) => h.http().get(`${api}/platform${path}`).set(sa.headers);

  beforeAll(async () => {
    h = await createHarness();
    sa = await platformLogin(h);
  });
  afterAll(async () => h?.close());

  it('a row of 00:30 and of 23:30 platform time belong to that platform day', async () => {
    const tag = `p11.days.${randomUUID().slice(0, 8)}`;
    // 2031-03-11 00:30 IST = 2031-03-10 19:00 UTC; 2031-03-11 23:30 IST = 2031-03-11 18:00 UTC
    const early = new Date('2031-03-10T19:00:00.000Z');
    const late = new Date('2031-03-11T18:00:00.000Z');
    for (const at of [early, late]) {
      await h.owner.platformAuditLog.create({ data: { action: tag, entity: 'test', createdAt: at } });
      await h.owner.platformSecurityEvent.create({ data: { type: tag, createdAt: at } });
    }
    const audit = async (from: string, to: string) =>
      (await get(`/audit-logs?action=${tag}&from=${from}&to=${to}&pageSize=50`).expect(200)).body.data as unknown[];
    const events = async (from: string, to: string) =>
      (await get(`/security-events?type=${tag}&from=${from}&to=${to}&pageSize=50`).expect(200)).body.data as unknown[];
    // before the fix: the 00:30 row was on 2031-03-10 (its UTC day) and 2031-03-11 found only the 23:30 row
    expect(await audit('2031-03-11', '2031-03-11')).toHaveLength(2);
    expect(await audit('2031-03-10', '2031-03-10')).toHaveLength(0);
    expect(await audit('2031-03-12', '2031-03-12')).toHaveLength(0);
    expect(await events('2031-03-11', '2031-03-11')).toHaveLength(2);
    expect(await events('2031-03-10', '2031-03-10')).toHaveLength(0);
    expect(await events('2031-03-12', '2031-03-12')).toHaveLength(0);
  });
});
