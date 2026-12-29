import type { IsoDay } from '../../common/dates.js';
import { type KpiVersionView, versionOn } from './definitions.js';

/**
 * The definition a closed week was closed with (PHASE11_CONTRACT §2.7 v2.3): the highest version saved before the
 * closure that had started by the last day of the week. A later version, also one with `restateFrom`, does not touch the
 * week, so a difference between the closed value and today's comes only from data.
 */
export function versionAtClosure(
  versions: readonly KpiVersionView[],
  last: IsoDay,
  closedAt: Date | null,
): KpiVersionView | null {
  // definitions written by the upgrade, or a closure without a time, have nothing older to go back to
  const saved = closedAt ? versions.filter((v) => v.createdAt <= closedAt) : versions;
  return versionOn(saved, last) ?? versionOn(versions, last);
}
