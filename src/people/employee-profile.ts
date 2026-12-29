import type { MeEmployeeProfile } from '../contracts/people.js';
import { dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import type { AttendanceContext } from '../attendance/attendance-context.js';
import { officeGeofences } from '../attendance/office-geofences.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Employee self-view helpers (no DI: used by /auth/me and the mobile profile confirmation). */
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const validToday = (day: IsoDay) => ({
  effectiveFrom: { lte: dayToDate(day) },
  OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(day) } }],
});

/** The employee's own profile (/auth/me, mobile confirmation). */
export async function employeeProfileOf(
  tx: Tx,
  tenantId: string,
  userId: string,
  timezone: string,
  calendar: Pick<AttendanceContext, 'classify'>,
): Promise<MeEmployeeProfile> {
  const today = todayIn(timezone);
  const [p, user, team, terr] = await Promise.all([
    tx.employeeProfile.findUnique({ where: { tenantId_userId: { tenantId, userId } } }),
    tx.user.findUniqueOrThrow({ where: { id: userId } }),
    tx.teamMembership.findFirst({ where: { userId, isPrimary: true, ...validToday(today) } }),
    tx.nodeUserAssignment.findFirst({
      where: { userId, treeKey: TERRITORY_TREE, isPrimary: true, ...validToday(today) },
    }),
  ]);
  const [t, n, m] = await Promise.all([
    team ? tx.team.findUnique({ where: { id: team.teamId } }) : null,
    terr ? tx.hierarchyNode.findUnique({ where: { id: terr.nodeId } }) : null,
    user.reportsToUserId
      ? tx.user.findUnique({ where: { id: user.reportsToUserId }, select: { id: true, name: true } })
      : null,
  ]);
  // as attendance uses them today, so that the profile never says something else
  const shiftId = (await calendar.classify(tx, today, [userId])).get(userId)?.shift?.id;
  const shift = shiftId ? await tx.shift.findUnique({ where: { id: shiftId } }) : null;
  const offices = await officeGeofences(tx, userId, terr?.nodeId ?? null);
  return {
    departmentCode: p?.departmentCode ?? null,
    designationCode: p?.designationCode ?? null,
    gradeCode: p?.gradeCode ?? null,
    employmentTypeCode: p?.employmentTypeCode ?? null,
    joiningDate: p?.joiningDate ? dateToDay(p.joiningDate) : null,
    team: t ? { id: t.id, name: t.name } : null,
    territory: n ? { nodeId: n.id, code: n.code, name: n.name } : null,
    manager: m,
    correctionRequest: p?.correctionRequest ? correctionView(obj(p.correctionRequest)) : null,
    status: user.status,
    shift: shift
      ? {
          id: shift.id,
          code: shift.code,
          name: shift.name,
          labels: obj(shift.labels) as Record<string, string>,
          start: shift.startTime,
          end: shift.endTime,
        }
      : null,
    offices: offices.map((g) => ({ id: g.id, code: g.code, name: g.name })),
  };
}

/** Mobile confirmation with a correction request (PATCH /mobile/profile/confirm `correction`). */
/** One change of a person at a time: a repeated request (phone queue, double tap) waits and finds the first one done. */
export async function lockUser(tx: Tx, userId: string): Promise<void> {
  // NO KEY: rows that only name this person (tasks, visits, audit) can still be written meanwhile
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
}

/** The open correction request, when it is this one word for word. */
export async function correctionWaiting(
  tx: Tx,
  tenantId: string,
  userId: string,
  c: { fields: string[]; note?: string | null },
): Promise<Record<string, unknown> | null> {
  const p = await tx.employeeProfile.findUnique({ where: { tenantId_userId: { tenantId, userId } } });
  const open = obj(p?.correctionRequest);
  const same =
    open.status === 'OPEN' &&
    (open.note ?? null) === (c.note ?? null) &&
    JSON.stringify(open.fields) === JSON.stringify([...new Set(c.fields)].sort());
  return same ? open : null;
}

/** The correction request as it stands now (open, resolved or replaced by a later one). */
export async function correctionNow(tx: Tx, tenantId: string, userId: string) {
  const p = await tx.employeeProfile.findUnique({ where: { tenantId_userId: { tenantId, userId } } });
  return p?.correctionRequest ? correctionView(obj(p.correctionRequest)) : null;
}

export async function requestProfileCorrection(
  tx: Tx,
  tenantId: string,
  userId: string,
  c: { fields: string[]; note?: string | null },
  clientId: string | null = null,
) {
  const p = await tx.employeeProfile.upsert({
    where: { tenantId_userId: { tenantId, userId } },
    create: { tenantId, userId },
    update: {},
  });
  const next = {
    fields: [...new Set(c.fields)].sort(),
    note: c.note ?? null,
    requestedAt: new Date().toISOString(),
    status: 'OPEN',
    resolvedAt: null,
    resolvedBy: null,
    resolution: null,
    clientId,
  };
  await tx.employeeProfile.update({
    where: { id: p.id },
    data: { correctionRequest: next, version: { increment: 1 }, updatedAt: new Date() },
  });
  return next;
}

export function correctionView(cr: Record<string, unknown>): {
  fields: string[];
  note: string | null;
  requestedAt: string;
  status: 'OPEN' | 'RESOLVED';
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolution: string | null;
  clientId: string | null;
} {
  return {
    fields: Array.isArray(cr.fields) ? (cr.fields as string[]) : [],
    note: (cr.note as string | null) ?? null,
    requestedAt: typeof cr.requestedAt === 'string' ? cr.requestedAt : '',
    status: cr.status === 'RESOLVED' ? 'RESOLVED' : 'OPEN',
    resolvedAt: (cr.resolvedAt as string | null) ?? null,
    resolvedBy: (cr.resolvedBy as string | null) ?? null,
    resolution: (cr.resolution as string | null) ?? null,
    clientId: (cr.clientId as string | null) ?? null,
  };
}
