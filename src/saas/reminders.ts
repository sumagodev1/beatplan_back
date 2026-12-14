import { addDays, daysBetween, type IsoDay } from '../common/dates.js';

/** Default renewal reminder offsets (BUILD_GUIDE Phase 3; stored in platform_settings billing.policy). */
export const DEFAULT_REMINDER_DAYS = [30, 15, 7, 1] as const;

/** Due date of each reminder of a period that ends on `periodEnd` (inclusive last day). */
export function reminderSchedule(periodEnd: IsoDay, days: readonly number[]): { daysBefore: number; dueOn: IsoDay }[] {
  return [...new Set(days)]
    .filter((d) => d > 0)
    .sort((a, b) => b - a)
    .map((d) => ({ daysBefore: d, dueOn: addDays(periodEnd, -d) }));
}

export type ReminderDecision = { send: number | null; skip: number[] };

/**
 * Which reminder to send on `today` for a period ending on `periodEnd`. Exactly one reminder is sent per run: the
 * most recent one that is due (dueOn ≤ today) and not yet handled. Older due-but-unsent reminders (a missed run) are
 * SKIPPED so a customer never receives 30-, 15- and 7-day reminders on the same day. Nothing is sent after the period
 * has ended or before the first reminder is due.
 */
export function remindersDue(
  periodEnd: IsoDay,
  today: IsoDay,
  days: readonly number[],
  handled: ReadonlySet<number>,
): ReminderDecision {
  if (daysBetween(today, periodEnd) < 0) return { send: null, skip: [] };
  const due = reminderSchedule(periodEnd, days).filter((r) => r.dueOn <= today && !handled.has(r.daysBefore));
  if (!due.length) return { send: null, skip: [] };
  const latest = due.reduce((a, b) => (a.daysBefore < b.daysBefore ? a : b));
  return { send: latest.daysBefore, skip: due.filter((r) => r !== latest).map((r) => r.daysBefore) };
}

/** Next reminder date on or after `today` (null when none left in this period). */
export function nextReminderOn(
  periodEnd: IsoDay,
  today: IsoDay,
  days: readonly number[],
  handled: ReadonlySet<number>,
): IsoDay | null {
  const pending = reminderSchedule(periodEnd, days)
    .filter((r) => !handled.has(r.daysBefore) && r.dueOn >= today && r.dueOn <= periodEnd)
    .map((r) => r.dueOn)
    .sort();
  return pending[0] ?? null;
}
