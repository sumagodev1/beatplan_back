import { fieldWorkOpenedAt, localInstant } from '../attendance/attendance-rules.js';
import { addDays, dayToDate, type IsoDay, startOfDayIn } from '../common/dates.js';
import { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { expectedIntervalSec, type TrackingMode, type TrackPolicy } from './tracking-policy.js';

/**
 * Tracking compliance (expected and tracked minutes of a person's day), one shared set-based query for the compliance
 * screen (`TrackingAdminService.compliance`) and the daily facts (PHASE11_CONTRACT §2.4, B3c). The rule values are
 * stored with each daily fact (`tracking_rule`), so a later policy change does not alter a past day.
 */
export type ComplianceRule = {
  mode: TrackingMode;
  intervalSec: number;
  fieldWorkStep: boolean;
  /** HH:MM: before it nothing is taken on this day (hours over midnight that began on a day off, `closedMornings`) */
  notBefore?: string;
};
export const complianceRuleOf = (p: TrackPolicy, notBefore?: string): ComplianceRule => ({
  mode: p.mode,
  intervalSec: expectedIntervalSec(p),
  fieldWorkStep: p.fieldWorkStep,
  ...(notBefore ? { notBefore } : {}),
});
/**
 * No position for longer than this is a gap: three times the expected interval, at least a quarter of an hour. The
 * timeline of a day (§5.2 of phase 9) and report RPT-07 use the same rule.
 */
const GAP = { intervals: 3, leastSec: 15 * 60 };
export const gapLimitSec = (intervalSec: number): number => Math.max(GAP.intervals * intervalSec, GAP.leastSec);
export const gapLimitSql = (intervalSec: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`GREATEST(${GAP.intervals}::int * ${intervalSec}, ${GAP.leastSec}::int)`;
export type ComplianceInput = { userId: string; day: IsoDay; rule: ComplianceRule };
export type Compliance = { expected: number; tracked: number };

/**
 * Expected minutes = from the opening of the field-work window (check-in, or the start of field work with that step)
 * to the check-out (else `now`), inside the day; tracked = the gaps between the samples inside that window, each at
 * most twice the expected interval, plus the time after the last sample (same cap), never more than expected. A day
 * without check-in or with tracking DISABLED: 0 and 0. Hours in which nothing is taken (`notBefore`) are not expected. Key `${userId}|${day}`.
 */
export async function complianceMany(
  tx: Tx,
  tz: string,
  today: IsoDay,
  now: Date,
  inputs: readonly ComplianceInput[],
): Promise<Map<string, Compliance>> {
  const out = new Map<string, Compliance>();
  if (!inputs.length) return out;
  const days = await tx.attendanceDay.findMany({
    where: {
      deletedAt: null,
      OR: inputs.map((i) => ({ userId: i.userId, date: dayToDate(i.day) })),
    },
    select: {
      userId: true,
      date: true,
      checkInAt: true,
      checkOutAt: true,
      fieldWorkStartedAt: true,
      source: true,
      flags: true,
    },
  });
  const dayOf = new Map(days.map((d) => [`${d.userId}|${d.date.toISOString().slice(0, 10)}`, d]));
  const w = {
    key: [] as string[],
    user: [] as string[],
    s: [] as Date[],
    e: [] as Date[],
    to: [] as Date[],
    cap: [] as number[],
  };
  for (const i of inputs) {
    const k = `${i.userId}|${i.day}`;
    out.set(k, { expected: 0, tracked: 0 });
    const d = dayOf.get(k);
    const begun = d ? fieldWorkOpenedAt(d, i.rule.fieldWorkStep, today) : null;
    if (!d || !begun || i.rule.mode === 'DISABLED') continue;
    const first = i.rule.notBefore ? localInstant(i.day, i.rule.notBefore, tz) : begun;
    const opened = first > begun ? first : begun;
    const from = startOfDayIn(i.day, tz);
    const to = startOfDayIn(addDays(i.day, 1), tz);
    const end = new Date(Math.min((d.checkOutAt ?? now).getTime(), to.getTime()));
    const expected = Math.max(0, Math.round((end.getTime() - opened.getTime()) / 60_000));
    out.set(k, { expected, tracked: 0 });
    w.key.push(k);
    w.user.push(i.userId);
    w.s.push(new Date(Math.max(opened.getTime(), from.getTime())));
    w.e.push(end);
    w.to.push(to);
    w.cap.push(2 * i.rule.intervalSec * 1000);
  }
  if (!w.key.length) return out;
  const rows = await tx.$queryRaw<{ k: string; gaps: number; last_ms: number | null }[]>`
    WITH w AS (
      SELECT * FROM unnest(${w.key}::text[], ${w.user}::uuid[], ${w.s}::timestamptz[], ${w.e}::timestamptz[],
                           ${w.to}::timestamptz[], ${w.cap}::bigint[]) AS w(k, user_id, s, e, day_end, cap)),
    x AS (
      SELECT w.k, w.e, w.cap, ls.recorded_at AS t,
             lag(ls.recorded_at) OVER (PARTITION BY w.k ORDER BY ls.recorded_at) AS prev
        FROM w JOIN location_samples ls ON ls.user_id = w.user_id
             AND ls.recorded_on BETWEEN (w.s::date - 1) AND (w.e::date + 1)
             AND ls.recorded_at >= w.s AND ls.recorded_at <= w.e AND ls.recorded_at < w.day_end)
    SELECT k,
           round(COALESCE(sum(LEAST(extract(epoch FROM t - prev) * 1000, cap)) FILTER (WHERE prev IS NOT NULL), 0)
                 / 60000)::int AS gaps,
           round(LEAST(max(cap), extract(epoch FROM max(e) - max(t)) * 1000) / 60000)::int AS last_ms
      FROM x GROUP BY k`;
  for (const r of rows) {
    const c = out.get(r.k)!;
    c.tracked = Math.min(c.expected, Number(r.gaps) + Number(r.last_ms ?? 0));
  }
  return out;
}
