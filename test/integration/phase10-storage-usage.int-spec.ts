import { randomUUID } from 'node:crypto';
import { TenantEntitlements } from '../../src/contracts/quotas.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

/** GET /admin/entitlements must keep its own published contract once the organization has stored a file. */
describeDb('Phase 10 — entitlements answer with stored files', () => {
  let h: Harness;
  let t: Awaited<ReturnType<typeof seedTestTenant>>;
  beforeAll(async () => {
    h = await createHarness();
    t = await seedTestTenant(h, 'P10U');
  });
  afterAll(async () => h?.close());
  const answer = async () => {
    const s = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
    return (await h.http().get('/api/v1/admin/entitlements').set(s.headers).expect(200)).body.data as {
      usage: { storageGb: number };
    };
  };
  const issues = async () => {
    const p = TenantEntitlements.safeParse(await answer());
    return p.success ? [] : p.error.issues.map((i) => i.path.join('.'));
  };

  it('no file stored: the answer matches the contract', async () => {
    expect(await issues()).toEqual([]);
  });

  it('a stored photo counts in the used storage', async () => {
    await h.owner.fileMetadata.create({
      data: {
        id: randomUUID(),
        tenantId: t.tenantId,
        ownerUserId: t.userId,
        purpose: 'VISIT_PHOTO',
        mime: 'image/jpeg',
        sizeBytes: 5000,
        status: 'READY',
        storageKey: `t/${randomUUID()}.jpg`,
      },
    });
    expect((await answer()).usage.storageGb).toBeCloseTo(5000 / 1024 ** 3, 12);
  });

  // Was PRODUCT BUG P10-T5 (src/saas/usage.ts, storage_gb): `used` was a fraction of a GB, the contract says integer.
  // Fixed: `used` of storage_gb is whole GB rounded up (a started GB counts); usage.storageGb stays exact.
  it('with that photo the answer still matches the contract', async () => {
    expect(await issues()).toEqual([]);
    const a = (await answer()) as unknown as { items: { key: string; used: number | null }[] };
    expect(a.items.find((i) => i.key === 'storage_gb')?.used).toBe(1);
  });
});
