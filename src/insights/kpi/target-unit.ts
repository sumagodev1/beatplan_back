import type { Tx } from '../../prisma/prisma.service.js';
import { type KpiFormula, measureOf, type MeasureType, readFormula } from './catalogue.js';

/** A KPI as far as the unit of a target measured with it goes: its unit and the formulas of all its versions. */
export type UnitSource = { unit: string; formulas: readonly (KpiFormula | null)[] };

/** KPI units whose number is only that unit when the formula adds measures of this type with weight 1 (km, minutes) */
const PLAIN_MEASURE: Readonly<Record<string, MeasureType>> = { DISTANCE: 'KM', DURATION: 'MINUTES' };
/** Measures a plain ratio may divide by: the result keeps the numerator's unit (minutes per approval) */
const PER: ReadonlySet<string> = new Set<MeasureType>(['COUNT', 'DAYS']);

/**
 * The unit a KPI's number is certainly in (P11-B191), else null. PERCENT: always (the rules of a formula fix the scale of
 * a percentage, `formulaIssues`). DISTANCE / DURATION: only when every version adds km (minutes) as they are — kind
 * SUM, or RATIO over counts or days ("minutes per approval"), scale 1, every weight 1 (above and below the line), every
 * numerator measure of that type; a version whose formula cannot be read gives no unit; an organization's own formula (`distance_km × 1000`, a
 * weight of 0.0167) can count metres or hours under the same unit, so then its number has no known unit. Any other unit
 * (CURRENCY, COUNT): null — the target type's own text keeps deciding, as before.
 */
export function plainUnit(k: UnitSource | undefined): string | null {
  if (!k) return null;
  if (k.unit === 'PERCENT') return k.unit;
  const want = PLAIN_MEASURE[k.unit];
  // a version whose formula cannot be read (old row, manual SQL) is no certainty: no known unit
  if (!want || !k.formulas.length || k.formulas.some((f) => !f)) return null;
  const formulas = k.formulas as readonly KpiFormula[];
  const plain = formulas.every((f) => {
    const top = Object.entries(f.numerator ?? {});
    const below = Object.entries(f.denominator ?? {});
    return (
      (f.kind === 'SUM' || f.kind === 'RATIO') &&
      f.scale === 1 &&
      !f.components &&
      top.length > 0 &&
      top.every(([key, w]) => w === 1 && measureOf(key)?.type === want) &&
      // "minutes per approval": a ratio over counts or days, each with weight 1, is still in the unit of its numerator
      // (a weight below the line changes the unit as well: minutes ÷ (60 × days) are hours per day)
      below.every(([key, w]) => w === 1 && PER.has(measureOf(key)?.type ?? ''))
    );
  });
  return plain ? k.unit : null;
}

/**
 * The unit of a target type as the server gives it out (targets screen, cards, notices; P11-B191): the KPI's unit when
 * its number is certainly in it (`plainUnit`), otherwise the text the organization typed (`metadata.unit`), otherwise
 * `fallback`. The stored metadata is never changed.
 */
export function targetUnit(typed: unknown, kpi: UnitSource | undefined, fallback: string): string {
  return plainUnit(kpi) ?? (typeof typed === 'string' && typed ? typed : fallback);
}

/** Unit source of a loaded KPI (every version it has). */
export const unitSourceOf = (
  k: { unit: string; versions: readonly { formula: KpiFormula | null; effectiveFrom: string | null }[] } | undefined,
): UnitSource | undefined =>
  k && { unit: k.unit, formulas: k.versions.filter((v) => v.effectiveFrom).map((v) => v.formula) };

/** Unit sources of these KPI codes (every version), for a request that has not loaded the KPIs already. */
export async function unitSources(tx: Tx, codes: readonly string[]): Promise<Map<string, UnitSource>> {
  const out = new Map<string, UnitSource>();
  if (!codes.length) return out;
  const rows = await tx.kpiDefinition.findMany({
    where: { code: { in: [...new Set(codes)] } },
    select: { id: true, code: true, unit: true },
  });
  const versions = rows.length
    ? await tx.kpiVersion.findMany({
        where: { kpiId: { in: rows.map((r) => r.id) }, effectiveFrom: { not: null } },
        select: { kpiId: true, definition: true },
        orderBy: { version: 'asc' },
      })
    : [];
  for (const r of rows)
    out.set(r.code, {
      unit: r.unit,
      formulas: versions.filter((v) => v.kpiId === r.id).map((v) => readFormula(v.definition)),
    });
  return out;
}
