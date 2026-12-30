import type { IsoDay } from '../../common/dates.js';
import {
  derive,
  isDynMeasure,
  KPI_DIRECTIONS,
  type KpiDirection,
  type KpiFormula,
  type KpiPeer,
  type KpiThresholds,
  ownMeasures,
} from './catalogue.js';

/** `kpi_versions.definition.release` of the versions the Phase 11 upgrade wrote (→ `restated.on` = their created day). */
export const UPGRADE_RELEASE = 'phase-11';

export type KpiVersionView = {
  version: number;
  /** First organization day of the version; null = written before Phase 11 (no formula) */
  effectiveFrom: IsoDay | null;
  formula: KpiFormula | null;
  direction: KpiDirection;
  thresholds: KpiThresholds | null;
  plannedSource: string | null;
  changeNote: string | null;
  /** 'phase-11' on the versions written by the upgrade */
  release: string | null;
  actorUserId: string | null;
  createdAt: Date;
};
export type LoadedKpi = {
  id: string;
  code: string;
  /** With the organization's words: what every answer shows */
  labels: Record<string, string>;
  /** As stored: only for writing them again */
  storedLabels: Record<string, string>;
  unit: string;
  aggregation: string;
  active: boolean;
  sortOrder: number;
  /** Version of the row (optimistic lock); a change of labels, order or state raises it without a new definition */
  version: number;
  /** Stored JSON as published by GET /admin/kpi-definitions */
  definition: Record<string, unknown>;
  /** Ascending by version, only the last one when loaded without history */
  versions: KpiVersionView[];
};

/** Direction, thresholds and planned side of a stored definition (defaults for anything unreadable). */
export function readMeta(definition: unknown): {
  direction: KpiDirection;
  thresholds: KpiThresholds | null;
  plannedSource: string | null;
  release: string | null;
} {
  const d = (definition && typeof definition === 'object' ? definition : {}) as Record<string, unknown>;
  const t = d.thresholds as Partial<KpiThresholds> | undefined;
  return {
    direction: KPI_DIRECTIONS.includes(d.direction as never) ? (d.direction as KpiDirection) : 'NONE',
    thresholds: t && typeof t.good === 'number' && typeof t.warn === 'number' ? { good: t.good, warn: t.warn } : null,
    plannedSource: typeof d.plannedSource === 'string' ? d.plannedSource : null,
    release: typeof d.release === 'string' ? d.release : null,
  };
}

/**
 * The version of a KPI in force on a day (§2.3): the last saved version that had started by then — a later decision
 * replaces every earlier one from its first day on, also one that was scheduled. A day before the first version uses
 * the first version (there is no older rule; new organizations have only one). Versions without a formula never count.
 */
export function versionOn(versions: readonly KpiVersionView[], day: IsoDay): KpiVersionView | null {
  const usable = versions.filter((v) => v.formula && v.effectiveFrom);
  let hit: KpiVersionView | null = null;
  for (const v of usable) if (v.effectiveFrom! <= day && (!hit || v.version > hit.version)) hit = v;
  if (hit) return hit;
  return usable.reduce<KpiVersionView | null>((a, v) => (!a || v.version < a.version ? v : a), null);
}

/** Versions that decide a day from `from` on: the one in force then and the ones that start later. */
export function liveVersions(versions: readonly KpiVersionView[], from: IsoDay): KpiVersionView[] {
  const now = versionOn(versions, from);
  if (!now) return [];
  const replaced = (v: KpiVersionView) =>
    versions.some((w) => w.formula && w.version > v.version && w.effectiveFrom! <= v.effectiveFrom!);
  return versions.filter(
    (v) => v.formula && (v === now || (v.version > now.version && v.effectiveFrom! > from && !replaced(v))),
  );
}

/** Formulas of all KPIs on a day (code → formula), as `derive` and `kpiAccess` need them for a COMPOSITE. */
export const formulasOn = (kpis: readonly LoadedKpi[], day: IsoDay): Map<string, KpiFormula | null> =>
  new Map(kpis.map((k) => [k.code, versionOn(k.versions, day)?.formula ?? null]));

/** The organization's KPIs as peers of a definition that starts on `start`: every version that applies from then on. */
export const peersOf = (kpis: readonly LoadedKpi[], start: IsoDay): Map<string, KpiPeer> =>
  new Map(
    kpis.map((k) => [
      k.code,
      { unit: k.unit, active: k.active, formulas: liveVersions(k.versions, start).map((v) => v.formula!) },
    ]),
  );

/**
 * `field:` / `outcome:` measures the daily facts must hold (`kpi_daily_facts.dyn`): of every version of every active
 * KPI — an older version still answers older periods. Keys of an inactive KPI are not calculated.
 */
export function dynMeasuresOf(kpis: readonly LoadedKpi[]): string[] {
  const keys = kpis
    .filter((k) => k.active)
    .flatMap((k) => k.versions.flatMap((v) => (v.formula ? ownMeasures(v.formula) : [])));
  return [...new Set(keys.filter(isDynMeasure))].sort();
}

export const derivedOn = (k: LoadedKpi, kpis: readonly LoadedKpi[], day: IsoDay) =>
  derive(versionOn(k.versions, day)?.formula ?? null, formulasOn(kpis, day));

/** A text of organization data in a language: that language, else English, else the code. */
export const textIn = (labels: Record<string, string>, language: string, code: string): string =>
  labels[language] || labels.en || code;
