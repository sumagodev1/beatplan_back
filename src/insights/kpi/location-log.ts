import { type Ask, type FigureEngine, type Loaded, measuresOf } from './figure-engine.js';
import { isLocation } from './figure-reader.js';
import type { FigurePlan, KpiValueView, Planned } from './figures.service.js';

/**
 * Whose location data an answer shows, for the access log (PHASE11_CONTRACT §2.8b): the person asked for, the people of a
 * list, and the one person a figure of a node or team comes from. The caller's own data is not logged. Data of people
 * who are not open to the caller is never read into a sum (`Scoped.located`), so nothing has to be hidden here.
 */
export class LocationLog {
  readonly seen = new Set<string>();
  /** Somebody whose location data is not counted had some in a cell of this answer */
  leftOut = false;
  /** code|key → people behind single cells */
  private readonly sole = new Map<string, Set<string>>();
  private readonly codes = new Set<string>();
  private readonly named: string | null;

  constructor(
    private readonly engine: FigureEngine,
    private readonly p: FigurePlan,
  ) {
    const { subject } = p.subject;
    this.named = subject.kind === 'USER' ? subject.id : (p.filters.userId ?? null);
  }

  check(loaded: Loaded, item: Planned, asks: readonly Ask[], keys: readonly string[]): void {
    const mine = asks.filter((a) => measuresOf(a).some(isLocation));
    if (!mine.length) return;
    const { code } = item.kpi;
    this.codes.add(code);
    for (const key of keys)
      for (const a of mine) {
        this.leftOut ||= this.engine.leftOut(loaded, a, key);
        const who = this.engine.located(loaded, a, key);
        if (who.length !== 1) continue;
        const k = `${code}|${key}`;
        this.sole.set(k, (this.sole.get(k) ?? new Set()).add(who[0]!));
      }
  }

  /** Notes what a finished row shows. `person`: the rows are people. */
  note(key: string, values: readonly KpiValueView[], person?: (key: string) => string | null): void {
    for (const v of values) {
      if (!this.codes.has(v.code)) continue;
      const shown = [v.value, v.previous, v.current, ...(v.trend ?? []).map((t) => t.value)].some((x) => x != null);
      if (!shown) continue;
      const row = person?.(key);
      const people = this.named ? [this.named] : row ? [row] : [...(this.sole.get(`${v.code}|${key}`) ?? [])];
      for (const x of people) if (x !== this.p.c.auth.userId) this.seen.add(x);
    }
  }
}
