import { Prisma } from '../../generated/prisma/client.js';
import { type KpiFormula, measureOf } from './catalogue.js';

/**
 * The formula of a KPI for ONE daily fact, for lists of days that are filtered or sorted by it (RPT-07); `column` gives
 * the place of a measure. It is the saved definition itself, never a second formula, and gives the value of `/kpis/values`
 * for that person and day. Null for anything but a sum or percentage of daily measures: such a figure exists only in the
 * engine. Whether the caller may see it is NOT decided here (`withKpis`).
 */
export function formulaSql(
  f: KpiFormula | null | undefined,
  column: (measure: string) => Prisma.Sql,
): { value: Prisma.Sql; total: Prisma.Sql } | null {
  if (!f || (f.kind !== 'SUM' && f.kind !== 'RATIO')) return null;
  const side = (w: Record<string, number> | undefined, sum: boolean): Prisma.Sql | null => {
    const parts = Object.entries(w ?? {});
    if (!parts.length || parts.some(([m]) => measureOf(m)?.grain !== 'DAY')) return null;
    const one = ([m, n]: [string, number]) => {
      const c = column(m);
      return Prisma.sql`${String(n)}::numeric * ${sum ? Prisma.sql`COALESCE(sum(${c}), 0)` : c}`;
    };
    return Prisma.sql`(${Prisma.join(parts.map(one), ' + ')})`;
  };
  const scale = Prisma.sql`${String(f.scale)}::numeric`;
  const make = (sum: boolean): Prisma.Sql | null => {
    const n = side(f.numerator, sum);
    if (!n) return null;
    if (f.kind === 'SUM') return Prisma.sql`round(${scale} * ${n}, 2)`;
    const d = side(f.denominator, sum);
    return d && Prisma.sql`CASE WHEN ${d} > 0 THEN round(${scale} * ${n} / ${d}, 2) END`;
  };
  const [value, total] = [make(false), make(true)];
  return value && total ? { value, total } : null;
}
