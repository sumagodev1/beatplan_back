import { seedDemoRoles, seedTenant } from '../../prisma/seed-demo.js';
import { createHarness, describeDb, type Harness, uniqueCode } from '../support/harness.js';

/**
 * `npm run prisma:seed` must be re-runnable on an existing dev database (2026-12-16 fix). Besides a plain double run,
 * this replays what a dev database looks like after later migrations back-filled the organization: master lists /
 * values, terminology, default workflows and roles that exist under ids the seed did not choose. Every seed write
 * goes by the natural key (tenant + key / code), so the second run updates instead of colliding.
 */
describeDb('seed is idempotent (runs twice, also after migration back-fills)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h.close());

  it('seedTenant + demo roles twice, with rows re-created under other ids in between', async () => {
    const code = uniqueCode('SEED');
    const input = {
      code,
      name: `Tenant ${code}`,
      mobile: '9876500001',
      employeeCode: 'S-1',
      employeeName: 'Seed User',
    };
    const first = await seedTenant(h.owner, input);
    await seedDemoRoles(h.owner, first.tenantId);
    const t = first.tenantId;
    const counts = async () => ({
      lists: await h.owner.masterList.count({ where: { tenantId: t } }),
      values: await h.owner.masterValue.count({ where: { tenantId: t } }),
      terms: await h.owner.tenantTerminology.count({ where: { tenantId: t } }),
      workflows: await h.owner.workflowDefinition.count({ where: { tenantId: t } }),
      roles: await h.owner.role.count({ where: { tenantId: t, deletedAt: null } }),
      customers: await h.owner.customer.count({ where: { tenantId: t } }),
    });
    const before = await counts();

    // What a back-filling migration leaves behind: the same natural keys under random ids.
    await h.owner.$transaction(async (tx) => {
      const list = await tx.masterList.findFirstOrThrow({ where: { tenantId: t, key: 'visit_purpose' } });
      const values = await tx.masterValue.findMany({ where: { tenantId: t, listId: list.id } });
      await tx.masterValue.deleteMany({ where: { tenantId: t, listId: list.id } });
      await tx.masterList.delete({ where: { id: list.id } });
      const copy = await tx.masterList.create({
        data: {
          tenantId: t,
          key: list.key,
          labels: list.labels as object,
          isSystem: list.isSystem,
          allowCustom: list.allowCustom,
          sortOrder: list.sortOrder,
        },
      });
      for (const v of values) {
        await tx.masterValue.create({
          data: {
            tenantId: t,
            listId: copy.id,
            code: v.code,
            labels: v.labels as object,
            metadata: v.metadata as object,
            color: v.color,
            sortOrder: v.sortOrder,
            isSystem: v.isSystem,
          },
        });
      }
      await tx.$executeRaw`UPDATE master_values SET id = gen_random_uuid()
        WHERE tenant_id = ${t}::uuid AND parent_value_id IS NULL
          AND id NOT IN (SELECT parent_value_id FROM master_values WHERE parent_value_id IS NOT NULL)`;
      await tx.$executeRaw`UPDATE tenant_terminology SET id = gen_random_uuid() WHERE tenant_id = ${t}::uuid`;
      await tx.$executeRaw`UPDATE workflow_definitions SET id = gen_random_uuid() WHERE tenant_id = ${t}::uuid`;
    });

    const second = await seedTenant(h.owner, input);
    await seedDemoRoles(h.owner, first.tenantId);
    expect(second.tenantId).toBe(first.tenantId);
    expect(second.customerIds).toEqual(first.customerIds);
    expect(await counts()).toEqual(before);
    // A third plain run changes nothing either.
    await seedTenant(h.owner, input);
    expect(await counts()).toEqual(before);
  });
});
