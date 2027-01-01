import { Injectable } from '@nestjs/common';
import { addDays, type IsoDay, todayIn } from '../../common/dates.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../hierarchy/hierarchy-sql.js';
import { PolicyService } from '../../policy/policy.service.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import { retentionCuts } from '../../tracking/tracking-policy.js';
import { FactsReader } from '../facts/facts-reader.js';
import { factsCutOf } from '../facts/retention.js';
import { type KpiFormula, measureOf, ownMeasures } from './catalogue.js';
import { type LoadedKpi, UPGRADE_RELEASE } from './definitions.js';
import { calculate, type Leaf, type LeafValue, type Score, type Term } from './figure-math.js';
import {
  type FigureClock,
  FigureReader,
  isLocation,
  type Located,
  locatedKey,
  type MeasureSum,
  type People,
  personOf,
  type Range,
  rangeKey,
  type RowsOf,
  type Scoped,
  type Sums,
  together,
  TOTAL,
  type WhoCounts,
} from './figure-reader.js';

/**
 * From formulas to values (PHASE11_CONTRACT §2.2, §2.5, §2.6): reads the sums of all asks of a request at once and
 * calculates every cell in one statement. A cell is a formula over one range for one row (or the total).
 */
export type Missing = 'BUILDING' | 'RETENTION';
/**
 * SCOPE: only people whose location data the caller may not see had a value; PARTIAL: a node target whose actual is
 * without such people (§2.8b), or ends at the depth of the caller's scope (§2.8); WEB_ONLY: only of a comparison that
 * the page of the phone leaves out (P11-K77)
 */
export type NoValue = 'NO_BASE' | 'SCOPE' | 'PARTIAL' | 'WEB_ONLY' | Missing;
export type Ask = {
  id: string;
  range: Range;
  formula: KpiFormula;
  /** Formulas of the components on the same day (COMPOSITE) */
  formulas: ReadonlyMap<string, KpiFormula | null>;
  /** Components whose module is off: they leave with their weight */
  leftOut: readonly string[];
  /** Whose rows count for a formula (a score: for each component) with location data */
  counts: WhoCounts;
  /** The period before, beside the figure */
  compared?: true;
};
export type Cell = {
  value: string | null;
  reason?: NoValue;
  numerator?: string;
  denominator?: string;
  missing?: { code: string; reason: Missing }[];
  /** Location data in this cell: the one person it comes from, a mark of the people left out (§2.8b) */
  people?: Omit<People, 'some'>;
  /** A closed value exists, but not for this caller (a node target on location data, or with a depth) */
  closedMissing?: true;
};
export type Loaded = {
  sums: Sums;
  /** Days of a range that are not there: not filled yet, or no longer kept */
  gaps: Map<string, Missing>;
  /** Coverage of these ranges comes from the stored week or month, not from the gap rule */
  stored: Set<string>;
  /** Coverage of these ranges was not calculated: the job is about to store it (`storedOnly`) */
  waiting: Set<string>;
  /** Coverage of these ranges was not calculated: it is only compared with, and the page can not wait (`storedOnly`) */
  leftOut: Set<string>;
  /** Reason of a gap for one row by its own days (§2.8a); without it the days of the range count */
  rowGap: (key: string, r: Range) => Missing | null;
};
/** First day of a row in a range; null = it has none there; undefined = the range itself. */
export type FirstDay = (key: string, r: Range) => IsoDay | null | undefined;
/** "2027-02-01" … "2027-04-30": nothing but whole calendar months. */
const wholeMonths = (r: { from: IsoDay; to: IsoDay }): boolean =>
  r.from.endsWith('-01') && addDays(r.to, 1).endsWith('-01');

export type FactsSince = {
  /** Day the organization was created: before it nothing happened, its sums are 0 */
  created: IsoDay;
  /** Day of the Phase 11 upgrade; null = the organization is younger, every day of it is complete */
  upgraded: IsoDay | null;
  /** First complete day while the days before an upgrade are being filled; null = nothing is being filled */
  complete: IsoDay | null;
  /** Older days are gone for good or will never be filled */
  oldest: IsoDay | null;
  /** First day whose facts are kept, closed copies too (`insights.factsRetentionMonths`; what was deleted stays so) */
  kept: IsoDay | null;
  /** First day whose location data is kept person by person (`gps.summaryRetentionMonths`; what was emptied stays so) */
  gps: IsoDay;
};
/** Days the backfill of an upgraded organization goes back (§2.6). */
export const BACKFILL_DAYS = 400;
const ZERO: MeasureSum = { v: '0' };
const later = <T extends IsoDay | null>(a: T, b: IsoDay | null): T | IsoDay => (b && (!a || b > a) ? b : a);

/** Weakest of several reasons: figures that are gone win over figures that are still coming (§2.2). */
const worst = (list: (Missing | null)[]): Missing | null =>
  list.includes('RETENTION') ? 'RETENTION' : list.includes('BUILDING') ? 'BUILDING' : null;

@Injectable()
export class FigureEngine {
  constructor(
    readonly reader: FigureReader,
    private readonly facts: FactsReader,
    private readonly policy: PolicyService,
    private readonly tracking: TrackingAdminService,
  ) {}

  /**
   * Since when the daily facts are complete. The upgrade wrote a version of every KPI, so its day is known without a
   * setting; the first rollover filled the day before it. The older days come with the backfill, whose frontier is stored.
   */
  async since(tx: Tx, c: FigureClock, kpis: readonly LoadedKpi[]): Promise<FactsSince> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: c.tenantId }, select: { createdAt: true } });
    let at: Date | null = null;
    for (const k of kpis)
      for (const v of k.versions) if (v.release === UPGRADE_RELEASE && (!at || v.createdAt < at)) at = v.createdAt;
    const upgraded = at && t.createdAt < at ? todayIn(c.timezone, at) : null;
    const { from, until, done, deleted, emptied } = await this.facts.filled(tx);
    // a longer time set later brings no deleted day back: the later of the two days counts
    const kept = later(factsCutOf(c.today, await this.policy.orgEffectiveIn(tx, c.tenantId)), deleted);
    const filled = upgraded && (until ?? addDays(upgraded, -BACKFILL_DAYS));
    return {
      created: todayIn(c.timezone, t.createdAt),
      upgraded,
      complete: upgraded && !done ? (from ?? addDays(upgraded, -1)) : null,
      oldest: filled && (!kept || filled > kept) ? filled : kept,
      kept,
      gps: later(retentionCuts(c.today, await this.tracking.orgPolicy(tx, c.tenantId)).summaryFrom, emptied),
    };
  }

  /** Is a part of the range not there? Days before the organization existed are no gap (§2.2 v2.3). */
  gap(s: FactsSince, r: { from: IsoDay; to: IsoDay; edition?: Range['edition'] }, today: IsoDay): Missing | null {
    const from = r.from > s.created ? r.from : s.created;
    const to = r.to < today ? r.to : today;
    if (from > to) return null;
    // the closure copied every day of the week, and the copy goes with the facts of its days
    if (r.edition === 'CLOSED') return s.kept && from < s.kept ? 'RETENTION' : null;
    if (s.oldest && from < s.oldest) return 'RETENTION';
    return s.complete && from < s.complete ? 'BUILDING' : null;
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
      waiting: new Set(),
      leftOut: new Set(),
      rowGap: (key, r) => {
        if (!ready) return 'BUILDING';
        const from = first?.(key, r);
        return from === null ? null : this.gap(since, { ...r, from: from ?? r.from }, c.today);
      },
    };
    if (!asks.length) return out;
    ready = await this.reader.structureReady(tx, scoped, rows);
    const ranges = new Map(asks.map((a) => [rangeKey(a.range), a.range]));
    const located = new Map<string, Located>();
    const used = new Map<string, Set<string>>();
    for (const a of asks) {
      const set = used.get(rangeKey(a.range)) ?? new Set<string>();
      for (const p of partsOf(a)) {
        if (p.located) located.set(p.located.id, p.located);
        else for (const m of ownMeasures(p.f)) set.add(m);
      }
      used.set(rangeKey(a.range), set);
    }
    const day = new Set<string>();
    const daily: Range[] = [];
    for (const [k, r] of ranges) {
      const gap = ready ? this.gap(since, r, c.today) : 'BUILDING';
      const keys = [...used.get(k)!];
      const period = keys.filter((m) => measureOf(m)?.grain === 'PERIOD');
      const mine = keys.filter((m) => measureOf(m)?.grain === 'DAY');
      if (gap) out.gaps.set(k, gap);
      // with a gap too: a row that began after it, or a day outside it, has its figures
      if ((mine.length || located.size) && ready) {
        daily.push(r);
        for (const m of mine) day.add(m);
      }
      if (period.length) {
        const has = ready && (await this.reader.storedPeriod(tx, r, r.edition));
        if (has) out.stored.add(k);
        // BUILDING must end: only for days that the job will store; any other range is calculated here
        const slow = !has && !gap && !!c.storedOnly && r.edition === 'LIVE' && !personOf(scoped);
        if (slow && (await this.reader.storedNext(tx, c, r))) out.waiting.add(k);
        // the figure comes first: a second calculation as long as the first is not worth the wait (P11-K77)
        else if (slow && asks.every((a) => a.compared || rangeKey(a.range) !== k)) out.leftOut.add(k);
        // with a gap: an old week or month is read when it is stored; calculating it is the work of the backfill
        else if (has || !gap) merge(out.sums, await this.reader.sums(tx, c, scoped, [r], period, rows));
      }
    }
    if (daily.length)
      merge(out.sums, await this.reader.sums(tx, c, scoped, daily, [...day], rows, [...located.values()]));
    if (daily.length) {
      const { subject } = scoped;
      const nodes =
        !rows && subject.kind === 'NODE' && subject.treeKey === REPORTING_TREE
          ? new Map([[subject.id, TOTAL]])
          : rows?.by === 'NODE' && rows.itself && rows.treeKey === REPORTING_TREE && subject.kind === 'ORG'
            ? new Map(rows.ids.map((id) => [id, id]))
            : null;
      if (nodes) await this.fromMonths(tx, since, scoped, nodes, daily, [...located.values()], out.sums);
    }
    return out;
  }

  /**
   * A long trend of a reporting node keeps its location data after the days are emptied (§2.6 v2.5), also where many nodes
   * are asked at once, each for itself (targets). `nodes`: under which key the sums of each are. All conditions belong
   * together, because the stored sums have no people whose permission could be asked:
   *   - everybody's data is open to the caller (organization scope, no depth) and nothing is filtered;
   *   - whole months that lie completely before the cut. The month of the cut still has days: its stored sum minus these
   *     days would show the deleted ones, on a quiet day those of one person.
   */
  private async fromMonths(
    tx: Tx,
    since: FactsSince,
    { filters, limit }: Scoped,
    nodes: ReadonlyMap<string, string>,
    ranges: readonly Range[],
    located: readonly Located[],
    sums: Sums,
  ): Promise<void> {
    if (limit || Object.values(filters).some(Boolean)) return;
    const open = located.filter((g) => !g.open);
    const sumsOf = (r: Range, key: string) => sums.get(rangeKey(r))?.get(key);
    const gone = (r: Range, key: string, g: Located, m: string) =>
      isLocation(m) && sumsOf(r, key)?.[locatedKey(g, m)]?.v === null;
    const keys = [...nodes.values()];
    const old = ranges.filter(
      (r) =>
        r.edition === 'LIVE' &&
        r.to < since.gps &&
        wholeMonths(r) &&
        open.some((g) => g.measures.some((m) => keys.some((key) => gone(r, key, g, m)))),
    );
    if (!old.length) return;
    const measures = [...new Set(open.flatMap((g) => g.measures.filter(isLocation)))];
    const months = await this.reader.keptMonths(tx, [...nodes.keys()], old, measures);
    for (const [node, key] of nodes)
      for (const r of old)
        for (const g of open)
          for (const m of g.measures) {
            const kept = months.get(node)?.get(rangeKey(r))?.[m];
            if (!gone(r, key, g, m) || !kept || kept.v === null) continue;
            sumsOf(r, key)![locatedKey(g, m)] = kept;
          }
  }

  /**
   * How many ranges of these asks need their coverage calculated from the visits, because no stored week or month has
   * exactly these days. `load` does this one range after the other.
   */
  async toCalculate(tx: Tx, c: FigureClock, since: FactsSince, asks: readonly Ask[]): Promise<number> {
    const ranges = new Map<string, Range>();
    for (const a of asks)
      if (a.range.edition === 'LIVE' && a.range.from <= c.today && !this.gap(since, a.range, c.today))
        if (partsOf(a).some((p) => ownMeasures(p.f).some((m) => measureOf(m)?.grain === 'PERIOD')))
          ranges.set(rangeKey(a.range), a.range);
    let n = 0;
    for (const r of ranges.values()) if (!(await this.reader.storedPeriod(tx, r, r.edition))) n++;
    return n;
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
        const parts = partsOf(a);
        const people = this.peopleOf(loaded, a, key);
        const put = (cell: Cell) => out.get(a.id)!.set(key, people ? { ...cell, people } : cell);
        if (loaded.leftOut.has(rangeKey(a.range)) && measuresOf(a).some((m) => measureOf(m)?.grain === 'PERIOD')) {
          put({ value: null, reason: 'WEB_ONLY' });
          continue;
        }
        const missing = parts.flatMap((p) => {
          const reason = this.missing(loaded, a.range, p, key);
          return reason ? [{ code: p.code, reason }] : [];
        });
        const score = a.formula.kind === 'COMPOSITE';
        const reason = worst(missing.map((x) => x.reason));
        if (reason) {
          put({ value: null, reason, ...(score ? { missing } : {}) });
          continue;
        }
        // 0 would look like a bad day, and a score without one of its parts would be another score
        if (parts.some((p) => this.onlyLeftOut(loaded, a.range, p, key))) {
          put({ value: null, reason: 'SCOPE' });
          continue;
        }
        const first = leaves.length;
        for (const p of parts) leaves.push(this.leaf(loaded, a.range, p, key));
        if (score) {
          const at = scores.push({
            scale: a.formula.scale,
            parts: parts.map((p, i) => ({ weight: p.weight, leaf: first + i })),
          });
          finish.push((v) => {
            const value = v.scores[at - 1]!;
            put(value === null ? { value, reason: 'NO_BASE' } : { value });
          });
        } else
          finish.push((v) => {
            const x = v.leaves[first]!;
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

  private people(loaded: Loaded, r: Range, p: Part, key: string): People | undefined {
    return p.located && this.sum(loaded, r, p.located.id, key).people;
  }

  /** Nobody who counts had a value, but somebody left out had one. */
  private onlyLeftOut(loaded: Loaded, r: Range, p: Part, key: string): boolean {
    const x = this.people(loaded, r, p, key);
    return !!x?.left && !x.some;
  }

  /** Who is behind the location data of a cell; undefined = the figure has none. */
  private peopleOf(loaded: Loaded, a: Ask, key: string): Cell['people'] {
    const mine = partsOf(a).filter((p) => p.located);
    if (!mine.length) return undefined;
    return together(mine.map((p) => this.people(loaded, a.range, p, key)));
  }

  private missing(loaded: Loaded, r: Range, p: Part, key: string): Missing | null {
    const gap = loaded.gaps.get(rangeKey(r)) ?? null;
    const mine = gap && loaded.rowGap(key, r);
    return worst(
      ownMeasures(p.f).map((m) => {
        // coverage looks at the visits before the period, so its gap is that of the range
        if (measureOf(m)?.grain === 'PERIOD') {
          if (loaded.stored.has(rangeKey(r))) return null;
          return loaded.waiting.has(rangeKey(r)) ? 'BUILDING' : gap;
        }
        // a period can have both: days that are still calculated and days that are gone for good (§2.2 v2.3)
        const x = this.sum(loaded, r, p.located ? locatedKey(p.located, m) : m, key);
        return x.v === null ? 'RETENTION' : (mine ?? (x.missing ? 'BUILDING' : null));
      }),
    );
  }

  private leaf(loaded: Loaded, r: Range, { f, located }: Part, key: string): Leaf {
    const terms = (w: Record<string, number> | undefined): Term[] =>
      Object.entries(w ?? {}).map(
        ([m, weight]) => [weight, this.sum(loaded, r, located ? locatedKey(located, m) : m, key).v ?? '0'] as const,
      );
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

type Part = { code: string; weight: number; f: KpiFormula; located?: Located };
/** What is calculated for an ask: its own formula, or the components that count. */
export function partsOf(a: Pick<Ask, 'formula' | 'formulas' | 'leftOut' | 'counts'>): Part[] {
  const part = (code: string, weight: number, f: KpiFormula): Part => {
    const measures = [...new Set(ownMeasures(f))].sort();
    if (!measures.some(isLocation)) return { code, weight, f };
    // one load has one opening for each set of keys, so the text of the condition tells two of them apart
    const who = a.counts?.(Prisma.sql`u`);
    const id = who ? `${who.sql}|${JSON.stringify(who.values)}` : '';
    return { code, weight, f, located: { id: `@${measures.join('+')}|${id}`, measures, open: a.counts } };
  };
  if (a.formula.kind !== 'COMPOSITE') return [part('', 1, a.formula)];
  return Object.entries(a.formula.components ?? {}).flatMap(([code, weight]) => {
    const f = a.formulas.get(code);
    return f && !a.leftOut.includes(code) ? [part(code, weight, f)] : [];
  });
}
/** Measures an ask reads: its own, or those of the components that count. */
export const measuresOf = (a: Ask): string[] => partsOf(a).flatMap((p) => ownMeasures(p.f));

function merge(into: Sums, from: Sums): void {
  for (const [range, rows] of from) {
    const r = into.get(range) ?? new Map<string, Record<string, MeasureSum>>();
    for (const [key, values] of rows) r.set(key, { ...r.get(key), ...values });
    into.set(range, r);
  }
}
