/**
 * DEMO field day (Phase 9, idempotent per day): Rahul's attendance today (check-in + event), a GPS trail with the latest
 * position, his first planned visit completed with a photo reference (offline evidence, PENDING_UPLOAD) and the second
 * checked in, two tasks from his manager (one open, one submitted), a ₹6 200 expense claim (FUEL 4 200 + MISC 2 000)
 * waiting at step 1 of 2 of rule `expense_claim_over_5000`, and a casual-leave request for next week waiting for the
 * manager (rule `leave_manager`). Rows mirror what the services write (events, history, approval requests with
 * snapshots); times later than "now" are not written. Runs as the schema owner.
 */
import type { Prisma, PrismaClient } from '../src/generated/prisma/client.js';
import { addDays, type IsoDay, startOfDayIn } from '../src/common/dates.js';

type Demo = { tenantId: string; userId: string; managerId: string; adminId: string; today: IsoDay };

const day = (d: IsoDay) => new Date(`${d}T00:00:00.000Z`);

export async function seedDemoField(db: PrismaClient, demo: Demo, k: (s: string) => string) {
  // one transaction: a failure leaves nothing half-seeded (the idempotency check reads the attendance day)
  return db.$transaction((tx) => seedIn(tx, demo, k), { timeout: 60_000 });
}

async function seedIn(prisma: Prisma.TransactionClient, demo: Demo, k: (s: string) => string) {
  const { tenantId, userId: rahul, managerId, adminId, today } = demo;
  const dayId = k(`field:att:${today}`);
  // a day already there (seeded, or a real check-in) is kept as it is
  const dayExists = !!(await prisma.attendanceDay.findFirst({
    where: { tenantId, userId: rahul, date: day(today), deletedAt: null },
  }));
  const tz = (await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })).timezone;
  const now = new Date();
  const at = (hh: number, mm = 0) => new Date(startOfDayIn(today, tz).getTime() + (hh * 60 + mm) * 60_000);
  const past = (d: Date) => d.getTime() <= now.getTime();
  const home = { lat: 19.9975, lng: 73.7898 };

  // ── attendance ──
  const checkIn = at(9, 5);
  if (past(checkIn) && !dayExists) {
    await prisma.attendanceDay.create({
      data: {
        id: dayId,
        tenantId,
        userId: rahul,
        date: day(today),
        checkInAt: checkIn,
        checkInLat: home.lat,
        checkInLng: home.lng,
        checkInAccuracyM: 12,
        lateMinutes: 0,
      },
    });
    await prisma.attendanceEvent.create({
      data: {
        id: k(`field:attev:${today}`),
        tenantId,
        dayId,
        userId: rahul,
        date: day(today),
        kind: 'CHECK_IN',
        at: checkIn,
        lat: home.lat,
        lng: home.lng,
        accuracyM: 12,
        source: 'SYNC',
        actorUserId: rahul,
      },
    });
    // ── GPS trail: every 10 minutes from 09:10 until now (≤ 18:00), drifting east-north-east ──
    const rows = [];
    for (let m = 0, t = at(9, 10); past(t) && t <= at(18, 0); m++, t = new Date(t.getTime() + 10 * 60_000))
      rows.push({
        id: k(`field:gps:${today}:${m}`),
        tenantId,
        userId: rahul,
        recordedAt: t,
        recordedOn: day(today),
        lat: home.lat + m * 0.0006,
        lng: home.lng + m * 0.0011,
        accuracyM: 10 + (m % 4) * 3,
        batteryPct: Math.max(20, 96 - m),
        provider: 'FUSED',
        activity: m % 3 === 0 ? 'STILL' : 'VEHICLE',
        trigger: 'PERIODIC',
        batchId: `demo-${today}`,
      });
    if (rows.length) {
      await prisma.locationSample.createMany({ data: rows, skipDuplicates: true });
      const last = rows[rows.length - 1]!;
      const latest = {
        tenantId,
        recordedAt: last.recordedAt,
        lat: last.lat,
        lng: last.lng,
        accuracyM: last.accuracyM,
        batteryPct: last.batteryPct,
        updatedAt: now,
      };
      await prisma.locationLatest.upsert({
        where: { userId: rahul },
        create: { userId: rahul, ...latest },
        update: latest,
      });
    }
  }

  // ── visits: first completed with a photo reference, second checked in ──
  const visits = await prisma.visit.findMany({
    where: { tenantId, userId: rahul, plannedDate: day(today), status: 'PLANNED', deletedAt: null },
    orderBy: [{ sequence: 'asc' }, { id: 'asc' }],
    take: 3,
    include: { customer: { select: { lat: true, lng: true, name: true } } },
  });
  const v1 = visits[0];
  if (v1 && past(at(10, 25)) && past(checkIn)) {
    const lat = v1.customer.lat ?? home.lat;
    const lng = v1.customer.lng ?? home.lng;
    await prisma.visit.update({
      where: { id: v1.id },
      data: {
        status: 'COMPLETED',
        checkInAt: at(10, 0),
        checkInLat: lat,
        checkInLng: lng,
        checkInAccuracyM: 9,
        checkInDistanceM: 35,
        radiusResult: 'INSIDE',
        purposeCode: null,
        completedAt: at(10, 25),
        checkOutAt: at(10, 25),
        checkOutLat: lat,
        checkOutLng: lng,
        durationMin: 25,
        outcome: 'ORDER',
        productive: true,
        notes: 'Order for 12 cases',
        version: { increment: 2 },
        updatedBy: rahul,
        updatedAt: at(10, 25),
      },
    });
    const photo = k(`field:file:${v1.id}`);
    await prisma.fileMetadata.upsert({
      where: { id: photo },
      create: {
        id: photo,
        tenantId,
        purpose: 'VISIT_PHOTO',
        ownerUserId: rahul,
        parentType: 'visit',
        parentId: v1.id,
        storageKey: `${tenantId}/visit/${v1.id}/${photo}.jpg`,
        mime: 'image/jpeg',
        fileName: 'shelf.jpg',
        status: 'PENDING_UPLOAD',
        capturedAt: at(10, 20),
        captureLat: lat,
        captureLng: lng,
      },
      update: {},
    });
    const ev = (n: number, kind: string, t: Date, extra: Record<string, unknown> = {}) => ({
      id: k(`field:vev:${v1.id}:${n}`),
      tenantId,
      visitId: v1.id,
      kind,
      at: t,
      lat,
      lng,
      accuracyM: 9,
      actorUserId: rahul,
      source: 'SYNC',
      ...extra,
    });
    await prisma.visitEvent.createMany({
      data: [
        ev(1, 'CHECK_IN', at(10, 0), { fromState: 'PLANNED', toState: 'IN_PROGRESS', data: { action: 'check_in' } }),
        ev(2, 'EVIDENCE_ADDED', at(10, 20), { data: { fileIds: [photo], purpose: 'VISIT_PHOTO' } }),
        ev(3, 'COMPLETED', at(10, 25), {
          fromState: 'IN_PROGRESS',
          toState: 'COMPLETED',
          data: { action: 'complete' },
        }),
      ],
      skipDuplicates: true,
    });
    if (v1.planItemId)
      await prisma.planItem.updateMany({
        where: { OR: [{ id: v1.planItemId }, { sourceItemId: v1.planItemId }], state: { in: ['PLANNED', 'PENDING'] } },
        data: { state: 'EXECUTED', version: { increment: 1 }, updatedAt: at(10, 25) },
      });
  }
  const v2 = visits[1];
  if (v2 && past(at(11, 5)) && past(checkIn)) {
    await prisma.visit.update({
      where: { id: v2.id },
      data: {
        status: 'IN_PROGRESS',
        checkInAt: at(11, 0),
        checkInLat: v2.customer.lat ?? home.lat,
        checkInLng: v2.customer.lng ?? home.lng,
        checkInAccuracyM: 14,
        checkInDistanceM: 60,
        radiusResult: 'INSIDE',
        version: { increment: 1 },
        updatedBy: rahul,
        updatedAt: at(11, 0),
      },
    });
    await prisma.visitEvent.createMany({
      data: [
        {
          id: k(`field:vev:${v2.id}:1`),
          tenantId,
          visitId: v2.id,
          kind: 'CHECK_IN',
          at: at(11, 0),
          fromState: 'PLANNED',
          toState: 'IN_PROGRESS',
          actorUserId: rahul,
          source: 'SYNC',
          data: { action: 'check_in' },
        },
      ],
      skipDuplicates: true,
    });
  }

  // ── tasks from the manager ──
  const taskWf = await prisma.workflowDefinition.findFirst({
    where: { tenantId, key: 'task', isPublished: true },
    orderBy: { version: 'desc' },
  });
  const tasks = [
    {
      id: k(`field:task:${today}:1`),
      title: 'Shelf survey — new biscuit range',
      categoryCode: 'SURVEY',
      dueAt: new Date(at(23, 59).getTime() + 86_400_000),
      customerId: visits[2]?.customerId ?? null,
      status: 'OPEN',
      progressNote: null as string | null,
    },
    {
      id: k(`field:task:${today}:2`),
      title: 'Collect pending payment',
      categoryCode: 'COLLECTION_FOLLOW_UP',
      dueAt: at(23, 59),
      customerId: v1?.customerId ?? null,
      status: 'SUBMITTED',
      progressNote: '₹8 500 collected by cheque',
    },
  ];
  for (const t of tasks) {
    if (await prisma.task.findUnique({ where: { id: t.id } })) continue;
    await prisma.task.create({
      data: {
        ...t,
        tenantId,
        batchId: t.id,
        assigneeUserId: rahul,
        assignedByUserId: managerId,
        workflowVersion: taskWf?.version ?? 1,
      },
    });
    await prisma.taskHistory.create({
      data: { tenantId, taskId: t.id, kind: 'CREATED', toState: 'OPEN', actorUserId: managerId, source: 'WEB' },
    });
    if (t.status === 'SUBMITTED')
      await prisma.taskHistory.create({
        data: {
          tenantId,
          taskId: t.id,
          kind: 'TRANSITION',
          action: 'submit',
          fromState: 'IN_PROGRESS',
          toState: 'SUBMITTED',
          comment: t.progressNote,
          actorUserId: rahul,
          source: 'SYNC',
        },
      });
  }

  // ── approval requests (mirror of the engine: snapshot, steps, approvers) ──
  const twoUp =
    (await prisma.user.findUnique({ where: { id: managerId }, select: { reportsToUserId: true } }))?.reportsToUserId ??
    adminId;
  const names = new Map(
    (
      await prisma.user.findMany({ where: { id: { in: [rahul, managerId, twoUp] } }, select: { id: true, name: true } })
    ).map((u) => [u.id, u.name]),
  );
  const request = async (r: {
    id: string;
    ruleKey: string;
    entityKey: string;
    recordId: string;
    title: string;
    workflowKey: string;
    from: string;
    to: string;
    action: string;
    data: Record<string, unknown>;
    steps: string[];
    slaHours: number;
  }) => {
    const rule = await prisma.approvalRule.findFirst({ where: { tenantId, key: r.ruleKey } });
    const created = now;
    await prisma.approvalRequest.create({
      data: {
        id: r.id,
        tenantId,
        ruleKey: r.ruleKey,
        ruleVersion: rule?.publishedVersion ?? 1,
        entityKey: r.entityKey,
        recordId: r.recordId,
        recordVersion: 1,
        title: r.title,
        workflowKey: r.workflowKey,
        workflowVersion: 2,
        action: r.action,
        fromState: r.from,
        toState: r.to,
        requesterUserId: rahul,
        ownerUserId: rahul,
        nodeTreeKey: 'ORG_REPORTING',
        stepCount: r.steps.length,
        recordSnapshot: { id: r.recordId, title: r.title, stateKey: r.from, data: r.data } as never,
        createdAt: created,
        updatedAt: created,
      },
    });
    for (const [i, approver] of r.steps.entries()) {
      const stepId = k(`${r.id}:step:${i}`);
      await prisma.approvalStep.create({
        data: {
          id: stepId,
          tenantId,
          requestId: r.id,
          stepIndex: i,
          mode: 'ANY',
          status: i === 0 ? 'PENDING' : 'WAITING',
          startedAt: i === 0 ? created : null,
          dueAt: i === 0 ? new Date(created.getTime() + r.slaHours * 3_600_000) : null,
        },
      });
      // later steps resolve their approvers when they start (engine startStep)
      if (i > 0) continue;
      await prisma.approvalStepApprover.create({
        data: {
          id: k(`${r.id}:approver:${i}`),
          tenantId,
          requestId: r.id,
          stepId,
          userId: approver,
          status: 'PENDING',
          via: 'ROUTE',
          reason: '1 level up',
        },
      });
    }
  };

  // ── expense claim ₹6 200 → two levels up ──
  const claimId = k(`field:claim:${today}`);
  if (!(await prisma.expenseClaim.findUnique({ where: { id: claimId } }))) {
    const year = today.slice(0, 4);
    const taken = await prisma.expenseClaim.count({ where: { tenantId, number: { startsWith: `CLM-${year}-DEMO` } } });
    const number = `CLM-${year}-DEMO${String(taken + 1).padStart(2, '0')}`;
    const from = addDays(today, -6);
    const reqId = k(`field:claim-req:${today}`);
    await prisma.expenseClaim.create({
      data: {
        id: claimId,
        tenantId,
        number,
        userId: rahul,
        periodFrom: day(from),
        periodTo: day(today),
        title: 'Nashik market week',
        status: 'SUBMITTED',
        workflowVersion: 2,
        currency: 'INR',
        totalAmount: 6200,
        violationCount: 0,
        approvalRequestId: reqId,
        submittedAt: now,
      },
    });
    await prisma.expenseItem.createMany({
      data: [
        {
          id: k(`field:claim-item:${today}:1`),
          tenantId,
          claimId,
          typeCode: 'FUEL',
          date: day(addDays(today, -1)),
          amount: 4200,
          description: 'Fuel — market visits',
          distanceKm: 420,
          ratePerKm: 10,
          sortOrder: 0,
        },
        {
          id: k(`field:claim-item:${today}:2`),
          tenantId,
          claimId,
          typeCode: 'MISC',
          date: day(addDays(today, -2)),
          amount: 2000,
          description: 'Display material',
          sortOrder: 1,
        },
      ],
      skipDuplicates: true,
    });
    await prisma.expenseClaimHistory.createMany({
      data: [
        { tenantId, claimId, kind: 'CREATED', toState: 'DRAFT', actorUserId: rahul, source: 'SYNC' },
        {
          tenantId,
          claimId,
          kind: 'TRANSITION',
          action: 'submit',
          fromState: 'DRAFT',
          toState: 'SUBMITTED',
          actorUserId: rahul,
          source: 'SYNC',
          data: { approvalRequestId: reqId },
        },
      ],
    });
    await request({
      id: reqId,
      ruleKey: 'expense_claim_over_5000',
      entityKey: 'expense_claim',
      recordId: claimId,
      title: `${number} · ${names.get(rahul) ?? ''}`,
      workflowKey: 'expense_claim',
      from: 'DRAFT',
      to: 'SUBMITTED',
      action: 'submit',
      data: {
        number,
        userId: rahul,
        userName: names.get(rahul) ?? null,
        periodFrom: from,
        periodTo: today,
        totalAmount: 6200,
        currency: 'INR',
        itemCount: 2,
        violationCount: 0,
        byType: [
          { typeCode: 'FUEL', amount: 4200 },
          { typeCode: 'MISC', amount: 2000 },
        ],
      },
      steps: [managerId, twoUp],
      slaHours: 48,
    });
  }

  // ── leave request next week (1 day casual) ──
  const leaveId = k(`field:leave:${today}`);
  if (!(await prisma.leaveRequest.findUnique({ where: { id: leaveId } }))) {
    const d = addDays(today, 7);
    const reqId = k(`field:leave-req:${today}`);
    await prisma.leaveRequest.create({
      data: {
        id: leaveId,
        tenantId,
        userId: rahul,
        typeCode: 'CASUAL',
        fromDate: day(d),
        toDate: day(d),
        days: 1,
        dayList: [d],
        status: 'PENDING',
        reason: 'Family function',
        approvalRequestId: reqId,
        createdBy: rahul,
      },
    });
    await request({
      id: reqId,
      ruleKey: 'leave_manager',
      entityKey: 'leave_request',
      recordId: leaveId,
      // plain title (simulator part 2): clients compose type + days from facts / titleParts
      title: names.get(rahul) ?? '',
      workflowKey: 'leave_request',
      from: 'PENDING',
      to: 'APPROVED',
      action: 'request',
      data: {
        userId: rahul,
        userName: names.get(rahul) ?? null,
        typeCode: 'CASUAL',
        fromDate: d,
        toDate: d,
        periodStart: d,
        periodEnd: d,
        days: 1,
        amount: 1,
        reason: 'Family function',
      },
      steps: [managerId],
      slaHours: 24,
    });
  }
  return { attendanceSeeded: !dayExists && past(checkIn), visitsUpdated: Math.min(visits.length, 2), claimId, leaveId };
}
