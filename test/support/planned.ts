import type { Harness } from './harness.js';

/**
 * Puts the seeded visits of a person and day on a plan in force: `planned` is counted from the plan (P11-C78), a visit
 * without an item is not planned work.
 */
export async function planVisits(h: Harness, tenantId: string, userId: string, day: string): Promise<void> {
  const date = new Date(`${day}T00:00:00.000Z`);
  const w = await h.owner.workflowDefinition.findFirstOrThrow({ where: { tenantId, key: 'plan', isPublished: true } });
  const live = (w.definition as { states: { code: string; category: string }[] }).states.find(
    (s) => s.category === 'IN_PROGRESS',
  )!.code;
  const { nodeId } = await h.owner.nodeUserAssignment.findFirstOrThrow({
    where: { tenantId, userId, treeKey: 'ORG_REPORTING', isPrimary: true, effectiveTo: null },
  });
  const range = { tenantId, kind: 'DAY' as const, startDate: date };
  const period =
    (await h.owner.planningPeriod.findFirst({ where: range })) ??
    (await h.owner.planningPeriod.create({ data: { ...range, endDate: date } }));
  const state = { status: live, workflowVersion: w.version, publishedAt: new Date() };
  const plan = await h.owner.plan.create({
    data: { tenantId, periodId: period.id, kind: 'DAY', origin: 'OWN', ownerUserId: userId, nodeId, ...state },
  });
  for (const v of await h.owner.visit.findMany({ where: { tenantId, userId, plannedDate: date, deletedAt: null } })) {
    const item = await h.owner.planItem.create({
      data: {
        ...{ tenantId, planId: plan.id, userId, date, itemType: 'VISIT', state: 'PLANNED' },
        ...{ customerId: v.customerId, visitId: v.id },
      },
    });
    await h.owner.visit.update({ where: { id: v.id }, data: { planItemId: item.id } });
  }
}
