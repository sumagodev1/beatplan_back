import type { Harness } from './harness.js';

/**
 * Moves the weekly off of a test organization to the weekday that is four days after `today`: today and the days right
 * after it are working days whenever the suite runs. Answers "is this day the weekly off?".
 */
export async function weeklyOffAfter(h: Harness, tenantId: string, today: string): Promise<(day: string) => boolean> {
  const dow = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
  const off = (dow(today) + 4) % 7;
  // 1 = Monday … 7 = Sunday
  const { count } = await h.owner.weeklyOff.updateMany({ where: { tenantId }, data: { weekday: off || 7 } });
  if (!count) throw new Error('the seeded organization has no weekly off');
  return (day) => dow(day) === off;
}
