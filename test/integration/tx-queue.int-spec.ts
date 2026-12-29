import pg from 'pg';
import { inject, vi } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient } from '../../src/prisma/prisma.service.js';
import { describeDb } from '../support/harness.js';

const pgQuery = pg.Client.prototype.query as unknown as (...a: unknown[]) => unknown;

/** One connection answers one query at a time: `pg` 9 refuses a second one that is sent before the first is answered. */
describeDb('Queries of one transaction go to the database one after another', () => {
  let db: PrismaClient;
  let overlaps = 0;
  beforeEach(() => {
    db = createPrismaClient(inject('appUrl'), { max: 1, timeoutMs: 3_000 });
    overlaps = 0;
    const busy = new WeakMap<object, number>();
    vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...q: unknown[]) {
      const n = busy.get(this) ?? 0;
      if (n) overlaps++;
      busy.set(this, n + 1);
      const r = pgQuery.apply(this, q);
      const done = () => busy.set(this, busy.get(this)! - 1);
      void Promise.resolve(r).then(done, done);
      return r as never;
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await db.$disconnect();
  });
  const id = '00000000-0000-4000-8000-000000000000';

  it('findUnique next to other reads: no overlap, every answer belongs to its question', async () => {
    const r = await db.$transaction((tx) =>
      Promise.all([
        tx.tenant.findUnique({ where: { id } }),
        tx.$queryRaw<{ n: number }[]>`SELECT 1 AS n`,
        tx.tenant.findUnique({ where: { id }, select: { code: true } }),
        tx.$queryRaw<{ n: number }[]>`SELECT 2 AS n`,
        tx.tenant.count({ where: { id } }),
      ]),
    );
    expect(r).toEqual([null, [{ n: 1 }], null, [{ n: 2 }], 0]);
    expect(overlaps).toBe(0);
  });

  it('an error does not block the queries behind it, and the connection is usable afterwards', async () => {
    let answers: string[] = [];
    const all = db.$transaction(async (tx) => {
      const running = new Promise((go) => setTimeout(go, 50));
      const r = await Promise.allSettled([
        tx.$queryRaw`SELECT 1 / (random() * 0)::int FROM pg_sleep(0.2)`,
        running.then(() => tx.tenant.findUnique({ where: { id } })),
        running.then(() => tx.$queryRaw`SELECT 1 AS n`),
      ]);
      answers = r.map((x) => (x.status === 'rejected' ? String(x.reason) : 'ok'));
      throw new Error('rolled back');
    });
    await expect(all).rejects.toThrow('rolled back');
    // everybody gets an answer; after the error PostgreSQL refuses the rest of the transaction
    expect(answers[0]).toContain('division by zero');
    for (const behind of answers.slice(1)) expect(behind).toContain('current transaction is aborted');
    expect(await db.$queryRaw`SELECT 1 AS n`).toEqual([{ n: 1 }]);
    expect(overlaps).toBe(0);
  });

  it('the time limit of the transaction holds while queries wait, and the connection comes back clean', async () => {
    const t0 = Date.now();
    const slow = db.$transaction(
      (tx) =>
        Promise.all([
          tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${id}, true), pg_sleep(0.6)`,
          tx.tenant.findUnique({ where: { id } }),
          tx.$queryRaw`SELECT pg_sleep(0.6)::text`,
        ]).then(() => tx.$queryRaw`SELECT 1 AS n`),
      { timeout: 300 },
    );
    await expect(slow).rejects.toMatchObject({ code: 'P2028' });
    expect(Date.now() - t0).toBeLessThan(3_000);
    const [after] = await db.$queryRaw<
      { t: string | null }[]
    >`SELECT current_setting('app.current_tenant_id', true) AS t`;
    expect(after!.t || null).toBeNull();
    expect(overlaps).toBe(0);
  });
});
