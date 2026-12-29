import { Injectable } from '@nestjs/common';
import { addDays, type IsoDay, todayIn } from '../../common/dates.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { type KpiFormula, measureOf, ownMeasures } from './catalogue.js';
import { type LoadedKpi, UPGRADE_RELEASE } from './definitions.js';
import { calculate, type Leaf, type LeafValue, type Score, type Term } from './figure-math.js';
import {
  type FigureClock,
  FigureReader,
  isLocation,
  type MeasureSum,
  type Range,
  rangeKey,
  type RowsOf,
  type Scoped,
  type Sums,
  TOTAL,
} from './figure-reader.js';

/**
 * From formulas to values (PHASE11_CONTRACT §2.2, §2.5, §2.6): reads the sums of all asks of a request at once and
 * calculates every cell in one statement. A cell is a formula over one range for one row (or the total).
 */
export type Missing = 'BUILDING' | 'RETENTION';
/** SCOPE: only people whose location data the caller may not see had a value (§2.8b) */
export type NoValue = 'NO_BASE' | 'SCOPE' | Missing;
export type Ask = {
  id: string;
  range: Range;
  formula: KpiFormula;
  /** Formulas of the components on the same day (COMPOSITE) */
  formulas: ReadonlyMap<string, KpiFormula | null>;
  /** Components whose module is off: they leave with their weight */
  leftOut: readonly string[];
};
export type Cell = {
  value: string | null;
  reason?: NoValue;
  numerator?: string;
  denominator?: string;
  missing?: { code: string; reason: Missing }[];
};
export type Loaded = {
  sums: Sums;
  /** Days of a range that are not there: not filled yet, or no longer kept */
  gaps: Map<string, Missing>;
  /** Coverage of these ranges comes from the stored week or month, not from the gap rule */
  stored: Set<string>;
  /** Reason of a gap for one row by its own days (§2.8a); without it the days of the range count */
  rowGap: (key: string, r: Range) => Missing | null;
};
/** First day of a row in a range; null = it has none there; undefined = the range itself. */
export type FirstDay = (key: string, r: Range) => IsoDay | null | undefined;
export type FactsSince = {
  /** Day the organization was created: before it nothing happened, its sums are 0 */
  created: IsoDay;
  /** Day of the Phase 11 upgrade; null = the organization is younger, every day of it is complete */
  upgraded: IsoDay | null;
  /** First complete day after an upgrade; older days are being filled, down to `oldest` */
  complete: IsoDay | null;
  oldest: IsoDay | null;
};
/** Days the backfill of an upgraded organization goes back (§2.6). */
export const BACKFILL_DAYS = 400;
const ZERO: MeasureSum = { v: '0' };

/** Weakest of several reasons: figures that are gone win over figures that are still coming (§2.2). */
const worst = (list: (Missing | null)[]): Missing | null =>
  list.includes('RETENTION') ? 'RETENTION' : list.includes('BUILDING') ? 'BUILDING' : null;

@Injectable()
export class FigureEngine {
  constructor(readonly reader: FigureReader) {}

  /**
   * Since when the daily facts are complete. The upgrade wrote a version of every KPI, so its day is known without a
   * setting; the first rollover filled the day before it. The older days come with the backfill (module B3d).
   */
  async since(tx: Tx, c: FigureClock, kpis: readonly LoadedKpi[]): Promise<FactsSince> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: c.tenantId }, select: { createdAt: true } });
    let at: Date | null = null;
    for (const k of kpis)
      for (const v of k.versions) if (v.release === UPGRADE_RELEASE && (!at || v.createdAt < at)) at = v.createdAt;
    const upgraded = at && t.createdAt < at ? todayIn(c.timezone, at) : null;
    return {
      created: todayIn(c.timezone, t.createdAt),
      upgraded,
      complete: upgraded && addDays(upgraded, -1),
      oldest: upgraded && addDays(upgraded, -BACKFILL_DAYS),
    };
  }

  /** Is a part of the range not there? Days before the organization existed are no gap (§2.2 v2.3). */
  gap(s: FactsSince, r: { from: IsoDay; to: IsoDay }, today: IsoDay): Missing | null {
    const from = r.from > s.created ? r.from : s.created;
    const to = r.to < today ? r.to : today;
    if (from > to || !s.complete || from >= s.complete) return null;
    return from < s.oldest! ? 'RETENTION' : 'BUILDING';
  }

  async load(
    tx: Tx,
    c: FigureClock,
    since: FactsSince,
    scoped: Scoped,
    asks: readonly Ask[],
    rows: RowsOf | null,
    first?: FirstDay,
  ): Promise<Loaded> {
    let ready = true;
    const out: Loaded = {
      sums: new Map(),
      gaps: new Map(),
      stored: new Set(),
      rowGap: (key, r) => {
        if (!ready) return 'BUILDING';
        if (r.edition === 'CLOSED') return null;
        const from = first?.(key, r);
        return from === null ? null : this.gap(since, { from: from ?? r.from, to: r.to }, c.today);
      },
    };
    if (!asks.length) return out;
    ready = await this.reader.structureReady(tx, scoped, rows);
    const ranges = new Map(asks.map((a) => [rangeKey(a.range), a.range]));
    const used = new Map<string, Set<string>>();
    for (const a of asks) {
      const set = used.get(rangeKey(a.range)) ?? new Set<string>();
      for (const m of measuresOf(a)) set.add(m);
      used.set(rangeKey(a.range), set);
    }
    const day = new Set<string>();
    const daily: Range[] = [];
    for (const [k, r] of ranges) {
      const gap = ready ? (r.edition === 'CLOSED' ? null : this.gap(since, r, c.today)) : 'BUILDING';
      const keys = [...used.get(k)!];
      const period = keys.filter((m) => measureOf(m)?.grain === 'PERIOD');
      const mine = keys.filter((m) => measureOf(m)?.grain === 'DAY');
      if (gap) out.gaps.set(k, gap);
      // with a gap too: a row that began after it, or a day outside it, has its figures
      if (mine.length && ready) {
        daily.push(r);
        for (const m of mine) day.add(m);
      }
      if (period.length) {
        const has = ready && (await this.reader.storedPeriod(tx, r, r.edition));
        if (has) out.stored.add(k);
        // an old week or month is read when it is stored; calculating it from its visits is the work of the backfill
        if (has || !gap) merge(out.sums, await this.reader.sums(tx, c, scoped, [r], period, rows));
      }
    }
    if (daily.length) merge(out.sums, await this.reader.sums(tx, c, scoped, daily, [...day], rows));
    return out;
  }

  /** Values of the asks for these rows (default: the total only). */
  async cells(
    tx: Tx,
    loaded: Loaded,
    asks: readonly Ask[],
    keys: readonly string[] = [TOTAL],
  ): Promise<Map<string, Map<string, Cell>>> {
    const out = new Map<string, Map<string, Cell>>(asks.map((a) => [a.id, new Map()]));
    const leaves: Leaf[] = [];
    const scores: Score[] = [];
    const finish: ((v: { leaves: LeafValue[]; scores: (string | null)[] }) => void)[] = [];
    for (const a of asks)
      for (const key of keys) {
        const put = (cell: Cell) => out.get(a.id)!.set(key, cell);
        if (this.leftOut(loaded, a, key) && !this.located(loaded, a, key).length) {
          put({ value: null, reason: 'SCOPE' });
          continue;
        }
        if (a.formula.kind === 'COMPOSITE') {
          const parts = Object.entries(a.formula.components ?? {}).flatMap(([code, weight]) => {
            const f = a.formulas.get(code);
            return f && !a.leftOut.includes(code) ? [{ code, weight, f }] : [];
          });
          const missing = parts.flatMap((p) => {
            const reason = this.missing(loaded, a.range, p.f, key);
            return reason ? [{ code: p.code, reason }] : [];
          });
          const reason = worst(missing.map((x) => x.reason));
          if (reason) {
            put({ value: null, reason, missing });
            continue;
          }
          const at = scores.length;
          scores.push({
            scale: a.formula.scale,
            parts: parts.map((p) => ({
              weight: p.weight,
              leaf: leaves.push(this.leaf(loaded, a.range, p.f, key)) - 1,
            })),
          });
          finish.push((v) => {
            const value = v.scores[at]!;
            put(value === null ? { value, reason: 'NO_BASE' } : { value });
          });
          continue;
        }
        const reason = this.missing(loaded, a.range, a.formula, key);
        if (reason) {
          put({ value: null, reason });
          continue;
        }
        const at = leaves.push(this.leaf(loaded, a.range, a.formula, key)) - 1;
        finish.push((v) => {
          const x = v.leaves[at]!;
          put({
            value: x.value,
            ...(x.value === null ? { reason: 'NO_BASE' as const } : {}),
            ...(x.d !== null ? { numerator: x.n, denominator: x.d } : {}),
          });
        });
      }
    const v = await calculate(tx, leaves, scores);
    for (const f of finish) f(v);
    return out;
  }

  private sum(loaded: Loaded, r: Range, measure: string, key: string): MeasureSum {
    return loaded.sums.get(rangeKey(r))?.get(key)?.[measure] ?? ZERO;
  }

  /** People the counted location data of a cell comes from: none, the only one, or two of several. */
  located(loaded: Loaded, a: Ask, key: string): string[] {
    const who = measuresOf(a)
      .filter(isLocation)
      .flatMap((m) => this.sum(loaded, a.range, m, key).who ?? []);
    return [...new Set(who)];
  }

  /** Did people whose location data is not counted have some in this cell? */
  leftOut(loaded: Loaded, a: Ask, key: string): boolean {
    return measuresOf(a).some((m) => isLocation(m) && this.sum(loaded, a.range, m, key).left);
  }

  private missing(loaded: Loaded, r: Range, f: KpiFormula, key: string): Missing | null {
    const gap = loaded.gaps.get(rangeKey(r)) ?? null;
    const mine = gap && loaded.rowGap(key, r);
    return worst(
      ownMeasures(f).map((m) => {
        // coverage looks at the visits before the period, so its gap is that of the range
        if (measureOf(m)?.grain === 'PERIOD') return loaded.stored.has(rangeKey(r)) ? null : gap;
        if (mine) return mine;
        const x = this.sum(loaded, r, m, key);
        return x.missing ? 'BUILDING' : x.v === null ? 'RETENTION' : null;
      }),
    );
  }

  private leaf(loaded: Loaded, r: Range, f: KpiFormula, key: string): Leaf {
    const terms = (w: Record<string, number> | undefined): Term[] =>
      Object.entries(w ?? {}).map(([m, weight]) => [weight, this.sum(loaded, r, m, key).v ?? '0'] as const);
    return { scale: f.scale, n: terms(f.numerator), ...(f.denominator ? { d: terms(f.denominator) } : {}) };
  }

  /** First day from which every figure of the answer is complete, when a part of it is still being calculated. */
  buildingFrom(loaded: Loaded, since: FactsSince, ranges: readonly Range[]): IsoDay | null {
    let from: IsoDay | null = null;
    const later = (d: IsoDay) => {
      if (!from || d > from) from = d;
    };
    for (const r of ranges) {
      if (loaded.gaps.get(rangeKey(r)) === 'BUILDING' && loaded.rowGap(TOTAL, r))
        later(since.complete && r.from < since.complete ? since.complete : addDays(r.to, 1));
      for (const row of loaded.sums.get(rangeKey(r))?.values() ?? [])
        for (const x of Object.values(row)) if (x.missing) later(addDays(x.missing, 1));
    }
    return from;
  }
}

/** Measures an ask reads: its own, or those of the components that count. */
export function measuresOf(a: Pick<Ask, 'formula' | 'formulas' | 'leftOut'>): string[] {
  if (a.formula.kind !== 'COMPOSITE') return ownMeasures(a.formula);
  return Object.keys(a.formula.components ?? {}).flatMap((code) => {
    const f = a.formulas.get(code);
    return f && !a.leftOut.includes(code) ? ownMeasures(f) : [];
  });
}

function merge(into: Sums, from: Sums): void {
  for (const [range, rows] of from) {
    const r = into.get(range) ?? new Map<string, Record<string, MeasureSum>>();
    for (const [key, values] of rows) r.set(key, { ...r.get(key), ...values });
    into.set(range, r);
  }
}
