import { addDays, type IsoDay } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { derive, kpiAccess, type KpiFormula } from '../kpi/catalogue.js';
import { versionAtClosure } from '../kpi/closed-weeks.js';
import { formulasOn, type LoadedKpi, versionOn } from '../kpi/definitions.js';
import type { ClosedWeek, FigureContext } from '../kpi/figures.service.js';
import { formulaSql } from '../kpi/formula-sql.js';
import type { ColumnDef, ReportDataset, ReportDef } from './report-types.js';

type Days = { from: IsoDay; to: IsoDay };
/** A definition of a KPI with the first day of the period on which it holds; null = none holds yet */
export type KpiPart = { from: IsoDay; formula: KpiFormula | null };

/** The versions of a KPI in force on the days of a period, oldest first. */
export function kpiParts(k: LoadedKpi, days: Days, today: IsoDay): KpiPart[] {
  const out: KpiPart[] = [];
  let version: number | null | undefined;
  for (let d = days.from; d <= days.to && (d <= today || !out.length); d = addDays(d, 1)) {
    const v = versionOn(k.versions, d <= today ? d : today);
    if (version !== undefined && (v?.version ?? null) === version) continue;
    version = v?.version ?? null;
    out.push({ from: d, formula: v?.formula ?? null });
  }
  return out;
}

/** The definition of the total: that of the last day, or the one a closed week was closed with (§2.7). */
export function kpiTotal(k: LoadedKpi, days: Days, today: IsoDay, closed: ClosedWeek | null): KpiFormula | null {
  const last = days.to < today ? days.to : today;
  return (closed ? versionAtClosure(k.versions, last, closed.closedAt) : versionOn(k.versions, last))?.formula ?? null;
}

/**
 * The columns of a report for this caller and period, as far as they are KPIs. What such a column needs comes from the
 * definitions of the organization, not from the report: every key and module of every version in the period (§2.2). They
 * become keys and modules of the column, so it is left out, refused and emptied like any other column with keys of its
 * own. A KPI that is switched off, not defined, or cannot be calculated for a list of days is closed to everybody
 * (§4.2a): left out, named in `hiddenFields`, and nobody sorts or filters by it.
 */
export function withKpis(
  def: ReportDef,
  ds: ReportDataset | undefined,
  c: Pick<FigureContext, 'kpis' | 'today' | 'viewer'>,
  days: Days,
  closed: ClosedWeek | null,
): ReportDef {
  const byCode = new Map(c.kpis.map((k) => [k.code, k]));
  const last = days.to < c.today ? days.to : c.today;
  /** Keys and modules of one version; a score goes without a component whose module is off, as in the figures */
  const needsOf = (f: KpiFormula, on: IsoDay) => {
    const formulas = formulasOn(c.kpis, on);
    const a = kpiAccess(f, formulas, { permissions: { has: () => true }, modules: c.viewer.modules });
    const out = a.allowed ? a.leftOut : [];
    return derive(f, new Map([...formulas].filter(([code]) => !out.includes(code))));
  };
  const union = (lists: string[][], but: readonly string[]) =>
    [...new Set(lists.flat())].filter((x) => !but.includes(x));
  const columns = def.columns.map((col): ColumnDef => {
    const inSql = ds?.kpis?.[col.key];
    const code = col.kpi ?? inSql;
    if (!code) return col;
    const k = byCode.get(code);
    const parts = k?.active
      ? [...kpiParts(k, days, c.today), { from: last, formula: kpiTotal(k, days, c.today, closed) }]
      : [];
    const used = parts.flatMap((u) => (u.formula ? [{ from: u.from, formula: u.formula }] : []));
    const needs = used.map((u) => needsOf(u.formula, u.from));
    const plain = (f: KpiFormula) => formulaSql(f, () => Prisma.sql`NULL`) !== null;
    if (!used.length || needs.some((n) => !n.measures.length) || (inSql && !used.every((u) => plain(u.formula))))
      return { ...col, off: true };
    // the keys of the report itself are met by whatever opened it (§4.1)
    const requires = union([col.requires ?? [], ...needs.map((n) => n.requires)], def.viewKeys);
    const modules = union([col.module ? [col.module] : [], ...needs.map((n) => n.modules)], [def.module]);
    return { ...col, ...(requires.length ? { requires } : {}), ...(modules.length ? { modules } : {}) };
  });
  return { ...def, columns };
}
