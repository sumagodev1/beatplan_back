/**
 * DEMO history for the insights screens (Phase 11, B10): four weeks of finished field days, so that dashboards,
 * reports, targets and the people table have something to show and the web's and the phone's guides can take their
 * pictures from it. For the DEMO field people (Rahul and the manager's team of Phase 10): on each working day of
 * their own calendar an attendance day (check-in, check-out, PRESENT) and three to six completed visits at the
 * organization's customers with the organization's own outcomes, about seven of ten productive. Everything is past: nothing is
 * planned, nothing is left open, so no job carries anything forward and no exception opens.
 *
 * Rahul's last and current week belong to the planning demo (`seed-demo-planning.ts`: his weekly plans with the
 * carry-forward chain): his history ends before them. The team's history runs until yesterday.
 *
 * Stable between two seeds: the numbers of a person-day come from a hash of the person's slot and the date, never from
 * the clock or a random source; ids come from `k`; a day that already has an attendance day (seeded or real) or a visit
 * of the person is left as it is. A second run on the same day writes nothing; a run on a later day only adds the days
 * that have newly become "past". No names or places of real people: the people and customers are the demo's own.
 * Runs as the schema owner, inside one transaction per person with the organization set (FORCE RLS).
 */
import type { Prisma, PrismaClient } from '../src/generated/prisma/client.js';
import { addDays, type IsoDay, startOfDayIn } from '../src/common/dates.js';
import { CalendarDaysOff } from '../src/insights/calendar/calendar-off.js';
import { periodBounds } from '../src/planning/period-math.js';

type Demo = { tenantId: string; userId: string; managerId: string; today: IsoDay };

/** Weeks of history before the current week. */
export const INSIGHTS_DEMO_WEEKS = 4;
/** The DEMO field people by their seed slot (`user:<slot>` ids of the Phase 10 team; Rahul is the demo's own). */
const TEAM_SLOTS = ['field2', 'field3'] as const;

const day = (d: IsoDay) => new Date(`${d}T00:00:00.000Z`);

/** FNV-1a: the same text gives the same number on every machine and every run */
export function demoHash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * The shape of one person-day, from the hash alone (exported for the unit test). Outcomes are the organization's own
 * (master list `visit_outcome`, productive by its `metadata.productive`): about seven visits of ten productive.
 */
export function demoDay(slot: string, date: IsoDay, outcomes: { productive: string[]; other: string[] }) {
  const h = demoHash(`${slot}:${date}`);
  const visits = 3 + (h % 4); // 3 to 6
  const list = Array.from({ length: visits }, (_, i) => {
    const r = demoHash(`${slot}:${date}:${i}`) % 10;
    const from = (r < 7 && outcomes.productive.length) || !outcomes.other.length ? outcomes.productive : outcomes.other;
    return { code: from[r % from.length] ?? null, productive: from === outcomes.productive };
  });
  return {
    checkInMin: 9 * 60 + ((h >>> 4) % 25), // 09:00 to 09:24
    checkOutMin: 18 * 60 + ((h >>> 9) % 40), // 18:00 to 18:39
    outcomes: list,
    durations: list.map((_, i) => 15 + (demoHash(`${slot}:${date}:d${i}`) % 26)), // 15 to 40 minutes
    distancesM: list.map((_, i) => 8 + (demoHash(`${slot}:${date}:m${i}`) % 60)), // inside the radius
  };
}

export async function seedDemoInsights(prisma: PrismaClient, demo: Demo, k: (s: string) => string) {
  const { tenantId, today } = demo;
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
  const ws = (await prisma.orgSettings.findFirst({ where: { tenantId } }))?.weekStart ?? 1;
  const week = periodBounds('WEEK', today, ws);
  const from = addDays(week.start, -7 * INSIGHTS_DEMO_WEEKS);
  const prevStart = addDays(week.start, -7);
  const present = await prisma.masterValue.findFirst({
    where: { tenantId, list: { key: 'attendance_status' }, metadata: { path: ['kind'], equals: 'PRESENT' } },
    select: { code: true },
  });
  const values = await prisma.masterValue.findMany({
    where: { tenantId, list: { key: 'visit_outcome' }, active: true, deletedAt: null },
    orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    select: { code: true, metadata: true },
  });
  const isProductive = (m: unknown) => (m as { productive?: unknown } | null)?.productive === true;
  const outcomes = {
    productive: values.filter((v) => isProductive(v.metadata)).map((v) => v.code),
    other: values.filter((v) => !isProductive(v.metadata)).map((v) => v.code),
  };
  const wf = await prisma.workflowDefinition.findFirst({
    where: { tenantId, key: 'visit', isPublished: true },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const customers = await prisma.customer.findMany({
    where: { tenantId, deletedAt: null, lat: { not: null }, lng: { not: null } },
    orderBy: { code: 'asc' },
    select: { id: true, lat: true, lng: true },
  });
  if (!customers.length || !values.length) return { people: 0, days: 0, visits: 0 };

  const people: { slot: string; id: string; until: IsoDay }[] = [
    { slot: 'rahul', id: demo.userId, until: addDays(prevStart, -1) },
    ...TEAM_SLOTS.map((slot) => ({ slot, id: k(`user:${slot}`), until: addDays(today, -1) })),
  ];
  let days = 0;
  let visits = 0;
  let n = 0;
  for (const p of people) {
    n++;
    const user = await prisma.user.findUnique({ where: { id: p.id }, select: { status: true, tenantId: true } });
    if (user?.tenantId !== tenantId || user.status !== 'ACTIVE' || p.until < from) continue;
    const done = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
        return seedPerson(tx, { ...demo, timezone: tenant.timezone }, p, from, n, {
          present: present?.code ?? null,
          workflowVersion: wf?.version ?? 1,
          outcomes,
          customers,
          k,
        });
      },
      { timeout: 120_000 },
    );
    days += done.days;
    visits += done.visits;
  }
  return { people: people.length, days, visits };
}

async function seedPerson(
  tx: Prisma.TransactionClient,
  demo: Demo & { timezone: string },
  p: { slot: string; id: string; until: IsoDay },
  from: IsoDay,
  n: number,
  o: {
    present: string | null;
    workflowVersion: number;
    outcomes: { productive: string[]; other: string[] };
    customers: { id: string; lat: number | null; lng: number | null }[];
    k: (s: string) => string;
  },
) {
  const { tenantId } = demo;
  // the person's own calendar: weekly offs (full or half) and holidays that are not optional are no field day
  const offs = await new CalendarDaysOff().person(tx, p.id, from, p.until, 'en');
  const taken = new Set(
    [
      ...(await tx.attendanceDay.findMany({
        where: { tenantId, userId: p.id, date: { gte: day(from), lte: day(p.until) } },
        select: { date: true },
      })),
      ...(await tx.visit.findMany({
        where: { tenantId, userId: p.id, plannedDate: { gte: day(from), lte: day(p.until) } },
        select: { plannedDate: true },
      })),
    ].map((r) => ('date' in r ? r.date : r.plannedDate).toISOString().slice(0, 10)),
  );
  let days = 0;
  let visits = 0;
  for (let d = from; d <= p.until; d = addDays(d, 1)) {
    if ((offs.get(d) ?? []).some((x) => !x.optional)) continue;
    if (taken.has(d)) continue;
    const s = demoDay(p.slot, d, o.outcomes);
    const midnight = startOfDayIn(d, demo.timezone).getTime();
    const at = (min: number) => new Date(midnight + min * 60_000);
    // the person's customers of the day: a window of the list that moves day by day
    const first = (demoHash(`${p.slot}:${d}:c`) + n * 7) % o.customers.length;
    const pick = (i: number) => o.customers[(first + i) % o.customers.length]!;
    const start = pick(0);

    const dayId = o.k(`ins:att:${p.slot}:${d}`);
    await tx.attendanceDay.create({
      data: {
        id: dayId,
        tenantId,
        userId: p.id,
        date: day(d),
        checkInAt: at(s.checkInMin),
        checkInLat: start.lat,
        checkInLng: start.lng,
        checkInAccuracyM: 12,
        checkOutAt: at(s.checkOutMin),
        checkOutLat: start.lat,
        checkOutLng: start.lng,
        checkOutAccuracyM: 14,
        workedMinutes: s.checkOutMin - s.checkInMin,
        lateMinutes: 0,
        ...(o.present ? { statusCode: o.present, statusCodes: [o.present] } : {}),
        createdBy: p.id,
      },
    });
    for (const [kind, min] of [
      ['CHECK_IN', s.checkInMin],
      ['CHECK_OUT', s.checkOutMin],
    ] as const)
      await tx.attendanceEvent.create({
        data: {
          id: o.k(`ins:attev:${p.slot}:${d}:${kind}`),
          tenantId,
          dayId,
          userId: p.id,
          date: day(d),
          kind,
          at: at(min),
          serverAt: at(min),
          lat: start.lat,
          lng: start.lng,
          accuracyM: 12,
          source: 'SYNC',
          actorUserId: p.id,
        },
      });

    // visits one after the other from 10:00, 75 minutes apart
    for (const [i, outcome] of s.outcomes.entries()) {
      const c = pick(i);
      const inAt = at(10 * 60 + i * 75);
      const outAt = new Date(inAt.getTime() + s.durations[i]! * 60_000);
      await tx.visit.create({
        data: {
          id: o.k(`ins:visit:${p.slot}:${d}:${i}`),
          tenantId,
          customerId: c.id,
          userId: p.id,
          plannedDate: day(d),
          sequence: i + 1,
          status: 'COMPLETED',
          workflowVersion: o.workflowVersion,
          source: 'PLANNED',
          checkInAt: inAt,
          checkInLat: c.lat,
          checkInLng: c.lng,
          checkInAccuracyM: 10,
          checkInDistanceM: s.distancesM[i]!,
          radiusResult: 'INSIDE',
          completedAt: outAt,
          checkOutAt: outAt,
          checkOutLat: c.lat,
          checkOutLng: c.lng,
          durationMin: s.durations[i]!,
          outcome: outcome.code,
          productive: outcome.productive,
          version: 3,
          createdBy: p.id,
          updatedBy: p.id,
          createdAt: inAt,
          updatedAt: outAt,
        },
      });
      visits++;
    }
    days++;
  }
  return { days, visits };
}
