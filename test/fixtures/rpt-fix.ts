import { randomUUID } from 'node:crypto';
import type { Harness } from '../support/harness.js';
import { D, type FigureOrg, figureOrg } from './figure-org.js';
import { fixId } from './kpi-fix.js';

/** The week of RPT-FIX: no record of KPI-FIX lies in it, except single visits of A before its own week. */
export const RPT = {
  from: '2026-12-14',
  to: '2026-12-20',
  mon: '2026-12-14',
  tue: '2026-12-15',
  wed: '2026-12-16',
  thu: '2026-12-17',
  fri: '2026-12-18',
  sat: '2026-12-19',
  sun: '2026-12-20',
  /** Monday of the week before */
  before: '2026-12-07',
} as const;
export const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
/** Place of the own customer; 0.001 degrees of latitude are 111 m. */
const SHOP = { lat: 19.1, lng: 74.5 };

/**
 * RPT-FIX (PHASE11_CONTRACT §11.2): on top of KPI-FIX, with nodes and people of its own in the week of 14 December.
 *
 *   RX ─ RX1: P1, P2, Old (left)      RX2: P3
 *
 *        Mon                    Tue             Wed           Thu      Fri    Sat              Sun
 *   P1   09:00–18:00            09:40–18:00     09:00–13:00   ABSENT   –      09:00– (open)    weekly off
 *        1 visit, 1 form        LATE 40 min     HALF_DAY
 *   P2   09:00–17:00            leave           –             –        –      –                –
 *        EARLY_EXIT 60 min
 *   P3   09:00–18:00, joins the visit of P1     –             –        –      –                –
 *   Old  09:00–18:00
 *
 * The week before (7 December): Moved was in RX1 until 31 December and is in RX2 today: Monday 09:00–18:00 and 30 km;
 * P1 on the same Monday 09:00–18:00 and 5 km.
 *
 * Positions on Monday: P1 every 5 minutes 09:00–11:00 and 12:00–18:00, location off 11:05–11:50, first position 55 m
 * from the shop, last one 1.1 km away. P2 every 5 minutes 09:00–17:00, 2 mock positions, far from every customer.
 */
export async function rptFix(h: Harness, prefix: string): Promise<FigureOrg & { shop: string; visit: string }> {
  const org = await figureOrg(h, prefix);
  const o = h.owner;
  const { tenantId, f, p } = org;
  const id = (name: string) => fixId(f.T.code, `rpt.${name}`);
  await org.node('RX', 'Root');
  await org.node('RX1', 'RX');
  await org.node('RX2', 'RX');
  await org.person('P1', 'RX1');
  await org.person('P2', 'RX1');
  await org.person('P3', 'RX2');
  await org.person('Old', 'RX1', { left: true });
  await org.person('Moved', 'RX1', { to: '2026-12-31' });
  await o.nodeUserAssignment.create({
    data: {
      tenantId,
      treeKey: 'ORG_REPORTING',
      nodeId: org.n.RX2!,
      userId: p.Moved!,
      isPrimary: true,
      effectiveFrom: D('2027-01-01'),
    },
  });
  const role = await o.role.findFirstOrThrow({
    where: { tenantId, deletedAt: null, permissionKeys: { has: 'att.record.mark' } },
    orderBy: { createdAt: 'asc' },
  });
  for (const n of ['P1', 'P2', 'P3', 'Old', 'Moved'])
    await o.userRole.create({ data: { tenantId, userId: p[n]!, roleId: role.id } });

  const calendar = await o.calendar.findFirstOrThrow({ where: { tenantId, isDefault: true, deletedAt: null } });
  const shift = await o.shift.create({
    data: {
      tenantId,
      calendarId: calendar.id,
      code: 'RPT',
      name: 'Day shift',
      startTime: '09:00',
      endTime: '18:00',
      graceMinutes: 10,
      breakMinutes: 0,
    },
  });
  const day = (
    who: string,
    date: string,
    status: string,
    inOut: [string, string | null] | null,
    x: { also?: string[]; late?: number; early?: number; worked?: number; source?: string; flags?: string[] } = {},
  ) =>
    o.attendanceDay.create({
      data: {
        id: id(`${who}.${date}`),
        tenantId,
        userId: p[who]!,
        date: D(date),
        shiftId: shift.id,
        expectedStart: ist(date, '09:00'),
        expectedEnd: ist(date, '18:00'),
        statusCode: status,
        statusCodes: [status, ...(x.also ?? [])],
        checkInAt: inOut ? ist(date, inOut[0]) : null,
        checkOutAt: inOut?.[1] ? ist(date, inOut[1]) : null,
        lateMinutes: x.late ?? (inOut ? 0 : null),
        earlyExitMinutes: x.early ?? null,
        workedMinutes: x.worked ?? null,
        source: x.source ?? 'SYNC',
        flags: x.flags ?? [],
      },
    });
  await day('P1', RPT.mon, 'PRESENT', ['09:00', '18:00'], { worked: 540, flags: ['OFFLINE'] });
  await day('P1', RPT.tue, 'LATE', ['09:40', '18:00'], { worked: 500, late: 40 });
  await day('P1', RPT.wed, 'HALF_DAY', ['09:00', '13:00'], { worked: 240, early: 300 });
  await day('P1', RPT.thu, 'ABSENT', null);
  await day('P1', RPT.sat, 'PRESENT', ['09:00', null]);
  await day('P1', RPT.sun, 'WEEKLY_OFF', null, { source: 'CALENDAR' });
  await day('P2', RPT.mon, 'PRESENT', ['09:00', '17:00'], { worked: 480, early: 60, also: ['EARLY_EXIT'] });
  await day('P2', RPT.tue, 'LEAVE', null, { source: 'LEAVE' });
  await day('P3', RPT.mon, 'PRESENT', ['09:00', '18:00'], { worked: 540 });
  await day('Old', RPT.mon, 'PRESENT', ['09:00', '18:00'], { worked: 540 });
  for (const [who, km] of [
    ['Moved', 30],
    ['P1', 5],
  ] as const) {
    await day(who, RPT.before, 'PRESENT', ['09:00', '18:00'], { worked: 540 });
    await o.locationDailySummary.create({
      data: {
        tenantId,
        userId: p[who]!,
        date: D(RPT.before),
        distanceKm: km,
        samples: 1,
        computedAt: ist(RPT.before, '23:30'),
      },
    });
  }
  await o.attendanceCorrection.create({
    data: {
      id: id('correction'),
      tenantId,
      userId: p.P1!,
      date: D(RPT.thu),
      kind: 'MISSED_CHECK_IN',
      reasonCode: 'FORGOT',
      status: 'PENDING',
      createdAt: ist(RPT.fri, '09:00'),
    },
  });

  // ── leave: one approved day of P2, one waiting request of P3 that reaches into the next week ──
  const [{ code: leaveType }] = await o.$queryRaw<[{ code: string }]>`
    SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
     WHERE ml.tenant_id = ${tenantId}::uuid AND ml.key = 'leave_type' AND mv.deleted_at IS NULL
     ORDER BY mv.sort_order NULLS LAST, mv.code LIMIT 1`;
  await o.leaveRequest.create({
    data: {
      id: id('leave.P2'),
      tenantId,
      userId: p.P2!,
      typeCode: leaveType,
      fromDate: D(RPT.tue),
      toDate: D(RPT.tue),
      days: 1,
      status: 'APPROVED',
      reason: 'RPT-FIX',
      decidedBy: f.T.managerId,
      decidedAt: ist(RPT.mon, '12:00'),
      createdAt: ist(RPT.mon, '10:00'),
    },
  });
  await o.leaveRequest.create({
    data: {
      id: id('leave.P3'),
      tenantId,
      userId: p.P3!,
      typeCode: leaveType,
      fromDate: D(RPT.sat),
      toDate: D('2026-12-21'),
      toHalf: 'FIRST',
      days: 1.5,
      status: 'PENDING',
      reason: 'RPT-FIX',
      createdAt: ist(RPT.fri, '10:00'),
    },
  });
  await o.leaveBalance.create({
    data: { tenantId, userId: p.P2!, typeCode: leaveType, year: 2026, opening: 5, accrued: 7, used: 1 },
  });

  // ── the visit of P1, joined by P3, with one form ──
  const shop = await o.customer.create({
    data: {
      id: id('shop'),
      tenantId,
      code: 'RPT-SHOP',
      name: 'Shop of P1',
      assignedUserId: p.P1!,
      lat: SHOP.lat,
      lng: SHOP.lng,
    },
  });
  const done = await o.visit.findFirstOrThrow({ where: { tenantId, completedAt: { not: null } } });
  const visit = await o.visit.create({
    data: {
      id: id('visit'),
      tenantId,
      customerId: shop.id,
      userId: p.P1!,
      plannedDate: D(RPT.mon),
      status: done.status,
      workflowVersion: done.workflowVersion,
      source: 'UNPLANNED',
      checkInAt: ist(RPT.mon, '10:00'),
      checkOutAt: ist(RPT.mon, '10:30'),
      completedAt: ist(RPT.mon, '10:30'),
    },
  });
  await o.visitParticipant.create({
    data: {
      tenantId,
      visitId: visit.id,
      userId: p.P3!,
      role: 'JOINT',
      joinedAt: ist(RPT.mon, '10:05'),
      leftAt: ist(RPT.mon, '10:30'),
    },
  });
  await o.formSubmission.create({
    data: {
      tenantId,
      formKey: 'visit_capture',
      formVersion: 1,
      entityKey: 'visit',
      recordId: visit.id,
      submittedBy: p.P1!,
      operationId: randomUUID(),
      clientTime: ist(RPT.mon, '10:25'),
      createdAt: ist(RPT.mon, '10:26'),
    },
  });

  // ── positions of Monday ──
  const track = async (who: string, parts: [string, string][], x: { lat: number; lng: number; mock?: number }) => {
    const times = parts.flatMap(([a, b]) => {
      const out: number[] = [];
      for (let t = ist(RPT.mon, a).getTime(); t <= ist(RPT.mon, b).getTime(); t += 5 * 60_000) out.push(t);
      return out;
    });
    const step = 0.01 / times.length;
    await o.locationSample.createMany({
      data: times.map((t, i) => ({
        tenantId,
        userId: p[who]!,
        recordedAt: new Date(t),
        recordedOn: D(RPT.mon),
        receivedAt: new Date(t + 1000),
        lat: x.lat + step * i,
        lng: x.lng,
        accuracyM: 10,
        isMock: i < (x.mock ?? 0),
      })),
    });
    return { firstAt: new Date(times[0]!), lastAt: new Date(times.at(-1)!), samples: times.length };
  };
  const summary = (who: string, t: Awaited<ReturnType<typeof track>>, km: number, x: object) =>
    o.locationDailySummary.create({
      data: {
        tenantId,
        userId: p[who]!,
        date: D(RPT.mon),
        distanceKm: km,
        computedAt: ist(RPT.mon, '23:30'),
        ...t,
        ...x,
      },
    });
  await summary(
    'P1',
    await track(
      'P1',
      [
        ['09:00', '11:00'],
        ['12:00', '18:00'],
      ],
      { lat: SHOP.lat + 0.0005, lng: SHOP.lng },
    ),
    12.5,
    { stops: [{}, {}], movingMinutes: 200, idleMinutes: 280 },
  );
  await summary('P2', await track('P2', [['09:00', '17:00']], { lat: 21, lng: 79, mock: 2 }), 7.25, {
    stops: [{}],
    movingMinutes: 100,
    idleMinutes: 380,
    mockCount: 2,
  });
  await o.trackingAlert.create({
    data: {
      tenantId,
      userId: p.P1!,
      kind: 'GPS_OFF',
      startedAt: ist(RPT.mon, '11:05'),
      endedAt: ist(RPT.mon, '11:50'),
    },
  });
  await o.locationDisclosureAcceptance.create({
    data: {
      tenantId,
      userId: p.P1!,
      disclosureVersion: '1',
      policyHash: 'rpt',
      acceptedAt: ist('2026-12-01', '09:00'),
    },
  });
  return { ...org, shop: shop.id, visit: visit.id };
}
