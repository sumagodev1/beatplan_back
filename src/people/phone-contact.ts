import { addDays, type IsoDay, todayIn } from '../common/dates.js';
import type { Tx } from '../prisma/prisma.service.js';

/** Working days of a person in [from, to], by calendar, holidays and leave (the planning module provides it). */
export type WorkingDaysProvider = (
  tx: Tx,
  tenantId: string,
  userId: string,
  from: IsoDay,
  to: IsoDay,
) => Promise<ReadonlySet<IsoDay>>;

export type PhoneContact = {
  lastContactAt: string | null;
  lastWorkReceivedAt: string | null;
  lastWorkingDay: IsoDay | null;
  devices: {
    id: string;
    platform: string;
    model: string | null;
    status: string;
    lastSeenAt: string | null;
    unsent: { operations: number; files: number; oldestAt: string | null; reportedAt: string } | null;
  }[];
  unsentAfter: 'CANNOT_BE_SENT' | 'STILL_ACCEPTED';
};
export type ContactWarning = { code: string; params: Record<string, unknown> };

/** How far back a working day is looked for (a longer leave before the exit is not a missing contact). */
const LOOK_BACK_DAYS = 31;
const MAX_DEVICES = 20;
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;
const newest = (ds: (Date | null | undefined)[]) =>
  ds.reduce<Date | null>((a, b) => (b && (!a || b > a) ? b : a), null);
const oldest = (ds: (string | null)[]) => ds.filter((x): x is string => !!x).sort()[0] ?? null;

/** The newest of `days` before `before`. */
export const lastDayBefore = (days: ReadonlySet<IsoDay>, before: IsoDay): IsoDay | null =>
  [...days]
    .filter((d) => d < before)
    .sort()
    .at(-1) ?? null;

/**
 * P11-C51: read before the exit or transfer changes anything. `lastDay` = the last working day named in the request,
 * else the person's newest working day before today.
 */
export async function phoneContact(
  tx: Tx,
  p: { tenantId: string; userId: string; today: IsoDay; lastDay?: IsoDay; workingDays: WorkingDaysProvider | null },
): Promise<Omit<PhoneContact, 'unsentAfter'>> {
  const devices = await tx.device.findMany({
    where: { userId: p.userId },
    orderBy: [{ lastSeenAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
    take: MAX_DEVICES,
  });
  const session = await tx.session.findFirst({
    where: { userId: p.userId, channel: 'MOBILE', lastSeenAt: { not: null } },
    orderBy: { lastSeenAt: 'desc' },
    select: { lastSeenAt: true },
  });
  const work = (status?: string) =>
    tx.processedSyncOperation.findFirst({
      where: { userId: p.userId, ...(status ? { status } : {}) },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
  const [any, accepted] = [await work(), await work('ACCEPTED')];
  const day =
    p.lastDay ??
    (p.workingDays
      ? lastDayBefore(
          await p.workingDays(tx, p.tenantId, p.userId, addDays(p.today, -LOOK_BACK_DAYS), addDays(p.today, -1)),
          p.today,
        )
      : null);
  return {
    lastContactAt: iso(newest([...devices.map((d) => d.lastSeenAt), session?.lastSeenAt, any?.createdAt])),
    lastWorkReceivedAt: iso(accepted?.createdAt),
    lastWorkingDay: day,
    devices: devices.map((d) => ({
      id: d.id,
      platform: d.platform,
      model: d.model,
      status: d.status,
      lastSeenAt: iso(d.lastSeenAt),
      unsent: d.unsentReportedAt
        ? {
            operations: d.unsentOperations ?? 0,
            files: d.unsentFiles ?? 0,
            oldestAt: iso(d.unsentOldestAt),
            reportedAt: d.unsentReportedAt.toISOString(),
          }
        : null,
    })),
  };
}

/** Never a refusal. Nothing for a person who never had a phone; a device whose access has ended already is not counted. */
export function contactWarnings(c: Omit<PhoneContact, 'unsentAfter'>, timezone: string): ContactWarning[] {
  const out: ContactWarning[] = [];
  const waiting = c.devices.flatMap((d) =>
    d.status === 'ACTIVE' && d.unsent && d.unsent.operations + d.unsent.files > 0 ? [d.unsent] : [],
  );
  if (waiting.length)
    out.push({
      code: 'UNSENT_WORK',
      params: {
        operations: waiting.reduce((n, u) => n + u.operations, 0),
        files: waiting.reduce((n, u) => n + u.files, 0),
        oldestAt: oldest(waiting.map((u) => u.oldestAt)),
        // the oldest report: nothing here is known better than that
        reportedAt: oldest(waiting.map((u) => u.reportedAt)),
      },
    });
  const hasPhone = c.devices.length > 0 || c.lastContactAt !== null;
  if (
    hasPhone &&
    c.lastWorkingDay &&
    (!c.lastContactAt || todayIn(timezone, new Date(c.lastContactAt)) < c.lastWorkingDay)
  )
    out.push({
      code: 'NO_CONTACT_SINCE_WORKING_DAY',
      params: { lastContactAt: c.lastContactAt, lastWorkingDay: c.lastWorkingDay },
    });
  return out;
}

/** By whether the account can still be used once the move is saved (an exit takes effect at once, whatever its date). */
export const unsentAfter = (statusAfter: string): PhoneContact['unsentAfter'] =>
  statusAfter === 'ACTIVE' ? 'STILL_ACCEPTED' : 'CANNOT_BE_SENT';
