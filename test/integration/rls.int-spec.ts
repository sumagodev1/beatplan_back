import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AuditService } from '../../src/common/audit/audit.service.js';
import { OutboxService } from '../../src/common/outbox/outbox.service.js';
import { createPrismaClient, withTenantTx } from '../../src/prisma/prisma.service.js';
import { createHarness, describeDb, type Harness, seedTestTenant } from '../support/harness.js';

describeDb('PostgreSQL FORCE RLS tenant isolation', () => {
  let h: Harness;
  let app: PrismaClient; // connects as the API role (non-owner, NOBYPASSRLS)
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let B: Awaited<ReturnType<typeof seedTestTenant>>;

  beforeAll(async () => {
    h = await createHarness();
    app = createPrismaClient(h.appUrl);
    A = await seedTestTenant(h, 'RLSA');
    B = await seedTestTenant(h, 'RLSB');
  });
  afterAll(async () => {
    await app.$disconnect();
    await h.close();
  });

  it('the API role is not superuser and cannot bypass RLS', async () => {
    const rows = await app.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const forced = await app.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname IN ('customers','visits','audit_logs','outbox_events','processed_sync_operations')
      AND relrowsecurity AND relforcerowsecurity`;
    expect(forced).toHaveLength(5);
  });

  it('without a tenant context, tenant tables return nothing — even with raw SQL', async () => {
    const r = await app.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM customers`;
    expect(Number(r[0]!.n)).toBe(0);
    expect(await app.user.count()).toBe(0);
  });

  it("tenant A's transaction cannot read tenant B's rows, even with a raw query naming B's tenant_id", async () => {
    const own = await withTenantTx(app, A.tenantId, (tx) => tx.customer.findMany());
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((c) => c.tenantId === A.tenantId)).toBe(true);

    const raw = await withTenantTx(app, A.tenantId, (tx) =>
      tx.$queryRawUnsafe<unknown[]>('SELECT * FROM customers WHERE tenant_id = $1::uuid', B.tenantId),
    );
    expect(raw).toHaveLength(0);
    const byId = await withTenantTx(app, A.tenantId, (tx) =>
      tx.$queryRawUnsafe<unknown[]>('SELECT * FROM visits WHERE id = $1::uuid', B.visitIds[0]),
    );
    expect(byId).toHaveLength(0);
  });

  it('tenant A cannot update/delete tenant B rows or insert rows labelled as B', async () => {
    const upd = await withTenantTx(app, A.tenantId, (tx) =>
      tx.customer.updateMany({ where: { id: B.customerIds[0] }, data: { name: 'hacked' } }),
    );
    expect(upd.count).toBe(0);
    const del = await withTenantTx(app, A.tenantId, (tx) =>
      tx.$executeRawUnsafe('DELETE FROM visits WHERE tenant_id = $1::uuid', B.tenantId),
    );
    expect(del).toBe(0);
    await expect(
      withTenantTx(app, A.tenantId, (tx) =>
        tx.customer.create({ data: { id: randomUUID(), tenantId: B.tenantId, name: 'smuggled' } }),
      ),
    ).rejects.toThrow(/row-level security|policy/i);
    const bCustomer = await h.owner.customer.findUnique({ where: { id: B.customerIds[0] } });
    expect(bCustomer!.name).not.toBe('hacked');
    expect(await h.owner.visit.count({ where: { tenantId: B.tenantId } })).toBe(B.visitIds.length);
  });

  it('the tenant context does not leak to the next transaction on a pooled connection', async () => {
    await withTenantTx(app, A.tenantId, (tx) => tx.customer.count());
    const r = await app.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM customers`;
    expect(Number(r[0]!.n)).toBe(0);
  });

  it('audit + outbox are written in the same transaction as the change (all or nothing)', async () => {
    const audit = new AuditService();
    const outbox = new OutboxService();
    const okId = randomUUID();
    await withTenantTx(app, A.tenantId, async (tx) => {
      await tx.customer.create({ data: { id: okId, tenantId: A.tenantId, name: 'Committed' } });
      await audit.record(tx, { tenantId: A.tenantId, action: 'customer.created', entity: 'customer', entityId: okId });
      await outbox.enqueue(tx, {
        tenantId: A.tenantId,
        aggregateType: 'customer',
        aggregateId: okId,
        eventType: 'customer.created',
        payload: {},
      });
    });
    const failId = randomUUID();
    await expect(
      withTenantTx(app, A.tenantId, async (tx) => {
        await tx.customer.create({ data: { id: failId, tenantId: A.tenantId, name: 'Rolled back' } });
        await audit.record(tx, {
          tenantId: A.tenantId,
          action: 'customer.created',
          entity: 'customer',
          entityId: failId,
        });
        await outbox.enqueue(tx, {
          tenantId: A.tenantId,
          aggregateType: 'customer',
          aggregateId: failId,
          eventType: 'customer.created',
          payload: {},
        });
        throw new Error('business failure after writes');
      }),
    ).rejects.toThrow('business failure');

    expect(await h.owner.customer.count({ where: { id: okId } })).toBe(1);
    expect(await h.owner.auditLog.count({ where: { entityId: okId } })).toBe(1);
    expect(await h.owner.outboxEvent.count({ where: { aggregateId: okId } })).toBe(1);
    expect(await h.owner.customer.count({ where: { id: failId } })).toBe(0);
    expect(await h.owner.auditLog.count({ where: { entityId: failId } })).toBe(0);
    expect(await h.owner.outboxEvent.count({ where: { aggregateId: failId } })).toBe(0);
  });

  it('the API role cannot modify audit logs (append-only)', async () => {
    await expect(
      withTenantTx(app, A.tenantId, (tx) => tx.$executeRawUnsafe("UPDATE audit_logs SET action = 'x'")),
    ).rejects.toThrow(/permission denied/i);
  });
});
