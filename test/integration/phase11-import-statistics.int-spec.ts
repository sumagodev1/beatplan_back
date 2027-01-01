import { vi } from 'vitest';
import { ImportRunner } from '../../src/imports/import-runner.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
} from '../support/harness.js';

/** P11-K84: PostgreSQL collects statistics after an import of one organization, also in a large table. */
describeDb('Phase 11 — statistics after an import', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  /** Changed rows of a table with `rows` rows after which PostgreSQL analyzes it */
  const after = async (table: string, rows: number): Promise<number> => {
    const [r] = await h.owner.$queryRaw<{ n: number }[]>`
      SELECT (COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                         WHERE option_name = 'autovacuum_analyze_threshold'),
                       current_setting('autovacuum_analyze_threshold'))::float8
              + ${rows}::float8 * COALESCE((SELECT option_value FROM pg_options_to_table(c.reloptions)
                                             WHERE option_name = 'autovacuum_analyze_scale_factor'),
                                           current_setting('autovacuum_analyze_scale_factor'))::float8)::float8 AS n
        FROM pg_class c WHERE c.oid = ${`public.${table}`}::regclass`;
    return r!.n;
  };

  it.each([
    'customers',
    'customer_assignments',
    'customer_history',
    'users',
    'employee_profiles',
    'user_roles',
    'node_user_assignments',
    'beats',
    'beat_customers',
    'beat_assignments',
    'hierarchy_nodes',
    'hierarchy_node_history',
    'hierarchy_closure',
    'hierarchy_closure_history',
  ])('%s: a new organization is noticed in a large table, and a small table is not forgotten', async (table) => {
    expect(await after(table, 1_000_000)).toBeLessThan(6_000);
    expect(await after(table, 0)).toBeLessThan(100);
  });

  it.each(['visits', 'plan_items'])('%s changes all day: not counted again every minute', async (table) => {
    expect(await after(table, 1_000_000)).toBeGreaterThan(50_000);
  });

  describe('at the end of a large import', () => {
    const vacuum = (how: string) => h.owner.$executeRawUnsafe(`ALTER TABLE customers ${how}`);
    const expected = async () => {
      const [r] = await h.owner.$queryRaw<{ n: number }[]>`
        SELECT reltuples::float8 AS n FROM pg_class WHERE oid = 'public.customers'::regclass`;
      return r!.n;
    };

    it('the statistics are there when the job says DONE', async () => {
      const t = await seedTestTenant(h, 'IMPSTAT');
      const admin = await webLogin(h, t.code, t.adminEmail, DEMO_PASSWORD);
      // PostgreSQL itself doesn't look meanwhile
      await vacuum('SET (autovacuum_enabled = off)');
      try {
        await h.owner.$executeRaw`ANALYZE customers`;
        const before = await expected();
        const send = async (rows: string[], partial = false, as = 'DONE') => {
          const r = await h
            .http()
            .post(`/api/v1/admin/imports/customer?fileName=a.csv&mode=COMMIT&partial=${partial}`)
            .set(admin.headers)
            .set('Content-Type', 'text/csv')
            .send(Buffer.from(['customer_code,name', ...rows].join('\n')));
          expect(r.status, JSON.stringify(r.body)).toBe(202);
          await h.app.get(ImportRunner).idle();
          const { status } = await h.owner.importJob.findUniqueOrThrow({ where: { id: r.body.data.id } });
          expect(status).toBe(as);
        };
        // a few rows are left to PostgreSQL
        await send(['S-1,Small 1', 'S-2,Small 2']);
        expect(await expected()).toBe(before);
        await send(Array.from({ length: 1_200 }, (_, i) => `L-${i},Shop ${i}`));
        expect(await expected()).toBe(before + 1_202);
        // in parts, each saved by itself
        await send(
          Array.from({ length: 1_200 }, (_, i) => `P-${i},Shop ${i}`),
          true,
        );
        expect(await expected()).toBe(before + 2_402);
        // one row without a name: nothing is saved, and the table is left alone
        await send([...Array.from({ length: 1_200 }, (_, i) => `R-${i},Shop ${i}`), 'R-X,'], false, 'FAILED');
        expect(await expected()).toBe(before + 2_402);
        expect(await h.owner.customer.count({ where: { tenantId: t.tenantId, code: { startsWith: 'R-' } } })).toBe(0);
      } finally {
        await vacuum('RESET (autovacuum_enabled)');
      }
    }, 120_000);

    it('reads and writes go on meanwhile, and a second one does not wait', async () => {
      const t = await seedTestTenant(h, 'IMPLOCK');
      const prisma = h.app.get(PrismaService);
      const fill = () => h.owner.$executeRaw`
        INSERT INTO customers (id, tenant_id, code, name, updated_at)
        SELECT gen_random_uuid(), ${t.tenantId}::uuid, gen_random_uuid(), 'Shop', now() FROM generate_series(1, 3000)`;
      await vacuum('SET (autovacuum_enabled = off)');
      try {
        await fill();
        await h.owner.$executeRaw`SELECT pg_stat_force_next_flush()`;
        await h.owner.$transaction(
          async (tx) => {
            // as the application's role, in a transaction that stays open: its lock on the table too
            await tx.$executeRaw`SET LOCAL ROLE beatplan_app`;
            const ask = () => tx.$queryRaw<{ t: string[] }[]>`SELECT import_analyze() AS t`;
            await vi.waitFor(async () => expect((await ask())[0]!.t).toContain('customers'), { timeout: 15_000 });
            await prisma.withTenant(
              t.tenantId,
              async (other) => {
                await other.$executeRaw`SET LOCAL lock_timeout = '2s'`;
                const n = await other.customer.count();
                expect(n).toBeGreaterThanOrEqual(3_000);
                expect(await other.customer.updateMany({ data: { name: 'Changed' } })).toEqual({ count: n });
                await other.$queryRaw`SELECT import_analyze()`;
              },
              { timeoutMs: 20_000 },
            );
          },
          { timeout: 60_000 },
        );
      } finally {
        await vacuum('RESET (autovacuum_enabled)');
      }
    }, 120_000);
  });
});
