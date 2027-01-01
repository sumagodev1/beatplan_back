/**
 * DEMO planning data (Phase 8, idempotent per week): a month VISIT + SALES target cascaded down the DEMO reporting tree
 * to Rahul, Rahul's approved weekly plan built from his beats NSK-B1 / B2 / B3, today's published daily plan (visits
 * linked), last week's plan with a two-step carry-forward chain (missed → carried → missed → carried into this week),
 * and open MISSED / PENDING exceptions owned by his manager. Rows mirror what the planning services write (periods,
 * plan_versions, target_history, exception actions, carry-forward records). Runs as the schema owner.
 */
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { addDays, type IsoDay } from '../src/common/dates.js';
import { isoWeekday } from '../src/org-setup/org-setup.service.js';
import { periodBounds, periodLabel } from '../src/planning/period-math.js';
import { PeriodsService } from '../src/planning/periods.service.js';

type Demo = {
  tenantId: string;
  userId: string;
  managerId: string;
  adminId: string;
  today: IsoDay;
  nodeIds: Record<string, Record<string, string>>;
};

const day = (d: IsoDay) => new Date(`${d}T00:00:00.000Z`);

export async function seedDemoPlanning(prisma: PrismaClient, demo: Demo, k: (s: string) => string) {
  const { tenantId, userId: rahul, managerId, adminId, today } = demo;
  const ws = (await prisma.orgSettings.findFirst({ where: { tenantId } }))?.weekStart ?? 1;
  const week = periodBounds('WEEK', today, ws);
  const prev = periodBounds('WEEK', addDays(today, -7), ws);
  const month = periodBounds('MONTH', today, ws);
  const from = prev.start < month.start ? prev.start : month.start;
  await new PeriodsService(null as never, null as never).generateRange(
    prisma,
    tenantId,
    from,
    week.end > month.end ? week.end : month.end,
    ws,
  );
  const period = (kind: string, start: IsoDay) =>
    prisma.planningPeriod.findFirstOrThrow({ where: { tenantId, kind, startDate: day(start) } });
  const [monthP, weekP, prevP, todayP] = await Promise.all([
    period('MONTH', month.start),
    period('WEEK', week.start),
    period('WEEK', prev.start),
    period('DAY', today),
  ]);

  await seedTargets(prisma, demo, k, monthP.id);

  const weekId = k(`plan:WEEK:${week.start}`);
  const live = await prisma.plan.findFirst({
    where: { tenantId, ownerUserId: rahul, kind: 'WEEK', periodId: weekP.id, deletedAt: null },
  });
  if (live) return { weekPlanId: live.id, skipped: true };

  // Rahul's beats and their customers in route order
  const beats = await prisma.beat.findMany({
    where: { tenantId, code: { in: ['NSK-B1', 'NSK-B2', 'NSK-B3'] }, deletedAt: null },
    orderBy: { code: 'asc' },
  });
  const stops = new Map<string, string[]>();
  for (const b of beats) {
    const rows = await prisma.beatCustomer.findMany({ where: { beatId: b.id }, orderBy: { sequence: 'asc' } });
    stops.set(b.id, rows.map((r) => r.customerId).slice(0, 6));
  }
  const beatOn = (d: IsoDay) => beats.find((b) => b.preferredDays.includes(isoWeekday(d)));
  const visitWf = 1;

  type ItemSeed = {
    id: string;
    date: IsoDay;
    customerId: string;
    beatId: string | null;
    sequence: number;
    state: string;
    source: string;
    originItemId?: string | null;
    visitId?: string | null;
  };
  const createPlan = async (
    id: string,
    kind: 'WEEK' | 'DAY',
    periodId: string,
    status: string,
    items: ItemSeed[],
    extra: { parentPlanId?: string; published?: boolean; label: string },
  ) => {
    const at = new Date();
    await prisma.plan.create({
      data: {
        id,
        tenantId,
        periodId,
        kind,
        ownerUserId: rahul,
        parentPlanId: extra.parentPlanId ?? null,
        title: extra.label,
        status,
        workflowVersion: 1,
        submittedBy: kind === 'WEEK' ? rahul : null,
        submittedAt: kind === 'WEEK' ? at : null,
        approvedBy: kind === 'WEEK' ? managerId : null,
        approvedAt: kind === 'WEEK' ? at : null,
        publishedBy: extra.published ? managerId : null,
        publishedAt: extra.published ? at : null,
        createdBy: kind === 'WEEK' ? rahul : managerId,
        updatedBy: managerId,
      },
    });
    if (items.length)
      await prisma.planItem.createMany({
        data: items.map((i) => ({
          id: i.id,
          tenantId,
          planId: id,
          itemType: 'VISIT',
          userId: rahul,
          customerId: i.customerId,
          beatId: i.beatId,
          date: day(i.date),
          sequence: i.sequence,
          source: i.source,
          originItemId: i.originItemId ?? null,
          state: i.state,
          visitId: i.visitId ?? null,
          createdBy: rahul,
        })),
      });
    const actions = kind === 'WEEK' ? ['CREATED', 'SUBMITTED', 'APPROVED'] : ['GENERATED', 'PUBLISHED'];
    await prisma.planVersion.createMany({
      data: actions.map((action) => ({
        tenantId,
        planId: id,
        version: 1,
        action,
        status,
        snapshot: { seed: true, items: items.length },
        reason: 'Seed',
        actorUserId: action === 'CREATED' || action === 'SUBMITTED' ? rahul : managerId,
      })),
    });
  };
  const visit = async (
    id: string,
    customerId: string,
    d: IsoDay,
    sequence: number,
    status: string,
    reason?: string,
  ) => {
    await prisma.visit.upsert({
      where: { id },
      create: {
        id,
        tenantId,
        customerId,
        userId: rahul,
        plannedDate: day(d),
        sequence,
        status,
        workflowVersion: visitWf,
        missedReason: reason ?? null,
        createdBy: managerId,
        updatedBy: rahul,
      },
      update: {},
    });
    return id;
  };

  // ── last week: a two-step chain (Mon missed → Thu, Thu missed again → this week) + completed visits ──
  const prevId = k(`plan:WEEK:${prev.start}`);
  // a Gangapur (NSK-B2, Tue / Fri) customer visited off-beat on Mondays / Thursdays: no clash with the beat stops
  const chainCustomer = stops.get(beats[1]?.id ?? '')?.[5];
  const prevItems: ItemSeed[] = [];
  let chainA: ItemSeed | null = null;
  let chainB: ItemSeed | null = null;
  if (chainCustomer && !(await prisma.plan.findUnique({ where: { id: prevId } }))) {
    const mon = prev.start;
    const thu = addDays(prev.start, 3);
    chainA = {
      id: k(`item:${prev.start}:chainA`),
      date: mon,
      customerId: chainCustomer,
      beatId: beats[1]!.id,
      sequence: 1,
      state: 'CARRIED_FORWARD',
      source: 'GENERATED',
    };
    chainA.visitId = await visit(k(`visit:${mon}:chainA`), chainCustomer, mon, 1, 'MISSED', 'SHOP_CLOSED');
    chainB = {
      id: k(`item:${prev.start}:chainB`),
      date: thu,
      customerId: chainCustomer,
      beatId: beats[1]!.id,
      sequence: 99,
      state: 'CARRIED_FORWARD',
      source: 'CARRY_FORWARD',
      originItemId: chainA.id,
    };
    chainB.visitId = await visit(k(`visit:${thu}:chainB`), chainCustomer, thu, 99, 'MISSED', 'OWNER_ABSENT');
    prevItems.push(chainA, chainB);
    for (const [j, c] of (stops.get(beats[1]?.id ?? '') ?? []).slice(0, 4).entries()) {
      const d = addDays(prev.start, 1);
      prevItems.push({
        id: k(`item:${prev.start}:done:${j}`),
        date: d,
        customerId: c,
        beatId: beats[1]!.id,
        sequence: j + 1,
        state: 'EXECUTED',
        source: 'GENERATED',
        visitId: await visit(k(`visit:${d}:done:${j}`), c, d, j + 1, 'COMPLETED'),
      });
    }
    await createPlan(prevId, 'WEEK', prevP.id, 'IN_PROGRESS', prevItems, {
      label: periodLabel('WEEK', prev.start),
    });
  }

  // ── this week: the beats on their preferred days (today and later: PLANNED) ──
  const items: ItemSeed[] = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(week.start, i);
    const b = beatOn(d);
    if (!b) continue;
    for (const [j, c] of (stops.get(b.id) ?? []).entries())
      items.push({
        id: k(`item:${week.start}:${d}:${j}`),
        date: d,
        customerId: c,
        beatId: b.id,
        sequence: j + 1,
        state: 'PLANNED',
        source: 'GENERATED',
      });
  }
  // the chain arrives on the same weekday as its last miss; if that day has passed, today or the first later day whose
  // stops do not have the customer already (as `placeCarried`: one outlet never twice on a day, on Fridays it is a stop)
  let chainC: ItemSeed | null = null;
  if (chainA && chainB) {
    let target = addDays(chainB.date, 7);
    if (target < today) {
      target = today;
      while (target < week.end && items.some((i) => i.date === target && i.customerId === chainCustomer))
        target = addDays(target, 1);
    }
    chainC = {
      id: k(`item:${week.start}:chainC`),
      date: target,
      customerId: chainB.customerId,
      beatId: chainB.beatId,
      sequence: 99,
      state: 'PLANNED',
      source: 'CARRY_FORWARD',
      originItemId: chainA.id,
    };
    items.push(chainC);
  }
  // open exceptions: the first earlier day of this week — one stop missed, one still pending
  const earlier = items.filter((i) => i.date < today && i.source === 'GENERATED');
  const missed = earlier[0] ?? null;
  const pending = earlier[1] ?? null;
  for (const i of earlier) {
    if (i === pending) i.state = 'PENDING';
    else if (i === missed) {
      i.state = 'MISSED';
      i.visitId = await visit(
        k(`visit:${i.date}:${i.customerId}`),
        i.customerId,
        i.date,
        i.sequence,
        'MISSED',
        'SHOP_CLOSED',
      );
    } else {
      i.state = 'EXECUTED';
      i.visitId = await visit(k(`visit:${i.date}:${i.customerId}`), i.customerId, i.date, i.sequence, 'COMPLETED');
    }
  }
  await createPlan(weekId, 'WEEK', weekP.id, 'APPROVED', items, { label: periodLabel('WEEK', week.start) });

  // ── today's published daily plan (copies of today's weekly items, visits linked or created) ──
  const dayId = k(`plan:DAY:${today}`);
  const todays = items.filter((i) => i.date === today);
  const dayItems: ItemSeed[] = [];
  for (const [j, i] of todays.entries()) {
    const existing = await prisma.visit.findFirst({
      where: {
        tenantId,
        userId: rahul,
        customerId: i.customerId,
        plannedDate: day(today),
        deletedAt: null,
        status: 'PLANNED',
      },
    });
    const visitId =
      existing?.id ?? (await visit(k(`visit:${today}:plan:${i.customerId}`), i.customerId, today, j + 1, 'PLANNED'));
    // a Phase 7 seed visit taken over by the daily plan follows the plan's stop order
    if (existing && existing.sequence !== j + 1)
      await prisma.visit.update({ where: { id: existing.id }, data: { sequence: j + 1 } });
    i.visitId = visitId;
    await prisma.planItem.update({ where: { id: i.id }, data: { visitId } });
    dayItems.push({ ...i, id: k(`item:${today}:day:${j}`), sequence: j + 1, visitId });
  }
  await createPlan(dayId, 'DAY', todayP.id, 'IN_PROGRESS', dayItems, {
    parentPlanId: weekId,
    published: true,
    label: today,
  });
  // Today = the published daily plan only: Phase 7 seed visits of today that the plan did not take over are removed
  // (soft delete → sync tombstone), so stop numbers never repeat (simulator report)
  await prisma.visit.updateMany({
    where: {
      tenantId,
      userId: rahul,
      plannedDate: day(today),
      deletedAt: null,
      status: 'PLANNED',
      id: { notIn: dayItems.map((d) => d.visitId!).filter(Boolean) },
    },
    data: { deletedAt: new Date(), version: { increment: 1 }, updatedAt: new Date() },
  });
  if (dayItems.length)
    await prisma.$executeRaw`
      UPDATE plan_items d SET source_item_id = w.id
        FROM plan_items w
       WHERE d.plan_id = ${dayId}::uuid AND w.plan_id = ${weekId}::uuid AND w.customer_id = d.customer_id
         AND w.date = d.date AND w.deleted_at IS NULL`;

  // ── exceptions: the chain (actioned, with its carry-forward records) + open missed / pending ──
  if (chainA && chainB && chainC) {
    const links: [ItemSeed, ItemSeed, number, string][] = [
      [chainA, chainB, 1, 'SHOP_CLOSED'],
      [chainB, chainC, 2, 'OWNER_ABSENT'],
    ];
    for (const [fromItem, toItem, n, reason] of links) {
      const ex = await prisma.exceptionEvent.create({
        data: {
          tenantId,
          kind: 'MISSED',
          userId: rahul,
          customerId: fromItem.customerId,
          visitId: fromItem.visitId ?? null,
          planItemId: fromItem.id,
          date: day(fromItem.date),
          reasonCode: reason,
          status: 'ACTIONED',
          ownerUserId: managerId,
          source: 'SYNC',
          actionedAt: new Date(),
        },
      });
      await prisma.exceptionAction.create({
        data: {
          tenantId,
          exceptionId: ex.id,
          action: 'CARRY_FORWARD',
          params: { seed: true },
          newPlanItemId: toItem.id,
          newUserId: rahul,
          newDate: day(toItem.date),
          reason,
          actorUserId: managerId,
        },
      });
      await prisma.carryForwardRecord.create({
        data: {
          tenantId,
          originItemId: chainA.id,
          fromItemId: fromItem.id,
          toItemId: toItem.id,
          exceptionId: ex.id,
          decision: 'CARRY_FORWARD',
          customerId: fromItem.customerId,
          originalUserId: rahul,
          originalDate: day(fromItem.date),
          originalPeriodId: prevP.id,
          newUserId: rahul,
          newDate: day(toItem.date),
          newPeriodId: toItem === chainC ? weekP.id : prevP.id,
          reasonCode: reason,
          remark: n === 2 ? 'Customer asked to come next week' : 'Shop closed on Monday',
          chainCount: n,
          actorUserId: managerId,
        },
      });
    }
  }
  for (const [i, kind, reason] of [
    [missed, 'MISSED', 'SHOP_CLOSED'],
    [pending, 'PENDING', null],
  ] as const) {
    if (!i) continue;
    await prisma.exceptionEvent.create({
      data: {
        tenantId,
        kind,
        userId: rahul,
        customerId: i.customerId,
        visitId: i.visitId ?? null,
        planItemId: i.id,
        date: day(i.date),
        reasonCode: reason,
        remark: kind === 'MISSED' ? 'Shutter down at 11:30' : null,
        status: 'OPEN',
        ownerUserId: managerId,
        source: kind === 'MISSED' ? 'SYNC' : 'JOB',
      },
    });
  }
  void adminId;
  return { weekPlanId: weekId, dayPlanId: dayId, items: items.length, dayItems: dayItems.length, skipped: false };
}

/**
 * A realistic month: VISIT (completed visits) and SALES targets at the country node, cascaded India → West Zone →
 * Maharashtra → Nashik Area → Nashik Team 1 → Rahul; published by the admin. Idempotent per month.
 */
async function seedTargets(prisma: PrismaClient, demo: Demo, k: (s: string) => string, periodId: string) {
  const n = demo.nodeIds.ORG_REPORTING ?? {};
  if (!n.root || !n.west || !n.mh || !n.nsk || !n.nskt1) return;
  const plan: { type: string; total: number; split: [string, number][][] }[] = [
    {
      type: 'VISIT',
      total: 2400,
      split: [
        [
          [n.west, 1500],
          [n.north!, 900],
        ],
        [
          [n.mh, 1000],
          [n.gj!, 500],
        ],
        [
          [n.nsk, 600],
          [n.pune!, 400],
        ],
        [
          [n.nskt1, 350],
          [n.nskt2!, 250],
        ],
      ],
    },
    {
      type: 'SALES',
      total: 6_000_000,
      split: [
        [
          [n.west, 3_600_000],
          [n.north!, 2_400_000],
        ],
        [
          [n.mh, 2_400_000],
          [n.gj!, 1_200_000],
        ],
        [
          [n.nsk, 1_400_000],
          [n.pune!, 1_000_000],
        ],
        [
          [n.nskt1, 800_000],
          [n.nskt2!, 600_000],
        ],
      ],
    },
  ];
  for (const t of plan) {
    const id = k(`target:${periodId}:${t.type}`);
    if (await prisma.target.findUnique({ where: { id } })) continue;
    if (
      await prisma.target.findFirst({
        where: { tenantId: demo.tenantId, periodId, nodeId: n.root, typeCode: t.type, deletedAt: null },
      })
    )
      continue;
    await prisma.target.create({
      data: {
        id,
        tenantId: demo.tenantId,
        periodId,
        nodeId: n.root,
        typeCode: t.type,
        value: t.total,
        status: 'PUBLISHED',
        notes: 'Seed: monthly plan',
        publishedBy: demo.adminId,
        publishedAt: new Date(),
        createdBy: demo.adminId,
        updatedBy: demo.adminId,
      },
    });
    await prisma.targetHistory.createMany({
      data: [
        { action: 'CREATED', after: { value: t.total, typeCode: t.type, nodeId: n.root } },
        { action: 'PUBLISHED', after: { status: 'PUBLISHED' } },
      ].map((h) => ({ tenantId: demo.tenantId, targetId: id, actorUserId: demo.adminId, reason: 'Seed', ...h })),
    });
    // each level: the first node of the previous level is split further
    let parent: string | null = null;
    for (const [lvl, rows] of t.split.entries()) {
      let first: string | null = null;
      for (const [nodeId, value] of rows) {
        const aid = k(`alloc:${id}:${nodeId}`);
        await prisma.targetAllocation.create({
          data: {
            id: aid,
            tenantId: demo.tenantId,
            targetId: id,
            parentAllocationId: parent,
            nodeId,
            value,
            createdBy: demo.adminId,
            updatedBy: demo.adminId,
          },
        });
        first ??= aid;
        void lvl;
      }
      parent = first;
    }
    // Nashik Team 1's share → Rahul (placed on the team)
    const teamShare = k(`alloc:${id}:${n.nskt1}`);
    const own = t.split.at(-1)![0]![1];
    await prisma.targetAllocation.create({
      data: {
        id: k(`alloc:${id}:user:${demo.userId}`),
        tenantId: demo.tenantId,
        targetId: id,
        parentAllocationId: teamShare,
        userId: demo.userId,
        value: own,
        createdBy: demo.managerId,
        updatedBy: demo.managerId,
      },
    });
    await prisma.targetHistory.create({
      data: {
        tenantId: demo.tenantId,
        targetId: id,
        action: 'ALLOCATED',
        after: { levels: t.split.length + 1 },
        reason: 'Seed',
        actorUserId: demo.managerId,
      },
    });
  }
}
