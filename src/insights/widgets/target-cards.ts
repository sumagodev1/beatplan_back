import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { addMonths, type IsoDay } from '../../common/dates.js';
import type {
  DashboardFilter,
  WidgetTargetAchievement,
  WidgetTargetItem,
  WidgetTargetTrend,
} from '../../contracts/dashboards.js';
import type { TargetAchievement } from '../../contracts/planning.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../hierarchy/hierarchy-sql.js';
import { eachDay, periodBounds } from '../../planning/period-math.js';
import { achievementOf } from '../../planning/target-rules.js';
import { targetValuesSql } from '../../planning/target-workflow.js';
import { TargetsService } from '../../planning/targets.service.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import type { KpiDirection } from '../kpi/catalogue.js';
import { readMeta } from '../kpi/definitions.js';
import { judgeOf, levelOf } from '../kpi/figure-math.js';
import type { Days } from '../kpi/figure-period.js';
import { type FigureContext, type FigurePlan, FiguresService } from '../kpi/figures.service.js';
import { chosenSql } from './card.js';
import type { ConfigOf } from './catalogue.js';
import type { FigureAnswer, FigureCall } from './figure-cards.js';

type Item = z.output<typeof TargetAchievement>;
type Judged = z.output<typeof WidgetTargetItem>;
type Achievement = z.output<typeof WidgetTargetAchievement>;
type Trend = z.output<typeof WidgetTargetTrend>;
type Of = Achievement['of'];
type Period = NonNullable<Awaited<ReturnType<Tx['planningPeriod']['findFirst']>>>;
type Owner = { kind: 'NODE' | 'USER'; id: string };
/** Whose targets: one owner as it is, or the sum of several */
type Whose = { of: Of; sum: boolean; owners: (period: Period, types: readonly string[]) => Promise<Owner[]> };
/** What an answer shows of other people's location data (access log) */
type Seen = { people: Set<string>; days: Days };

const TARGET_KEY = [PERM.targetView];
const round2 = (n: number) => Math.round(n * 100) / 100;
/** A part without a value makes the sum unknown; the first of these that occurs is said (as in `FigureTargets`) */
const UNKNOWN = ['RETENTION', 'BUILDING', 'NOT_OPEN', 'SCOPE'] as const;

/**
 * The cards of targets (PHASE11_CONTRACT §3.3): `target_achievement` and `target_trend`. The subject is found as for every
 * card with figures (the organization, my node, myself), through a key of the dashboard AND `target.record.view`. The
 * values ARE those of the achievement route (`TargetsService.reportItems`, as in RPT-23): targets in force, frozen values
 * of closed weeks, hidden people, depth, reasons. What has no target of its own (a territory, a team, several filters
 * together) is the sum of the chosen people with a target who are open to the caller (§2.8).
 */
@Injectable()
export class TargetCards {
  constructor(
    private readonly figures: FiguresService,
    private readonly targets: TargetsService,
    private readonly tracking: TrackingAdminService,
  ) {}

  achievement(c: FigureCall, q: ConfigOf<'target_achievement'>): Promise<FigureAnswer<Achievement>> {
    // the week or month that the last day of the dashboard's period lies in, never one that is still to come
    const last = c.days.to > c.today && c.days.from <= c.today ? c.today : c.days.to;
    const days = (x: FigureContext): Days => this.bounds(q.periodKind, last, x);
    return this.answer(c, days, c.storedOnly, async (tx, p, whose, seen) => {
      const all = await this.targets.types(tx);
      const types = q.types.length ? q.types.filter((t) => all.has(t)) : [...all.keys()];
      const period = await this.period(tx, q.periodKind, p.days.from);
      const r = period && types.length ? await this.items(tx, p.c, whose, period, types, seen) : null;
      return {
        of: whose.of,
        periodKind: q.periodKind,
        from: p.days.from,
        to: p.days.to,
        closed: period?.status === 'CLOSED',
        ...(whose.sum ? { count: r?.count ?? 0 } : {}),
        items: types.flatMap((t) => r?.items.get(t) ?? []),
      };
    });
  }

  /** `type` null = the organization has no type of target */
  trend(c: FigureCall, q: ConfigOf<'target_trend'>, type: string | null): Promise<FigureAnswer<Trend>> {
    const days = (x: FigureContext): Days => ({
      from: this.bounds('MONTH', addMonths(x.today, 1 - q.months), x).from,
      to: this.bounds('MONTH', x.today, x).to,
    });
    // coverage of many months is never waited for: each month with a target is stored by the job
    return this.answer(c, days, true, async (tx, p, whose, seen) => {
      const info = type === null ? undefined : (await this.targets.types(tx)).get(type);
      const points: Trend['points'] = [];
      for (const from of info ? eachDay(p.days.from, p.days.to).filter((d) => d.endsWith('-01')) : []) {
        const period = await this.period(tx, 'MONTH', from);
        const r = period && (await this.items(tx, p.c, whose, period, [type!], seen));
        const item = r?.items.get(type!);
        points.push({
          from,
          to: this.bounds('MONTH', from, p.c).to,
          target: item?.target ?? null,
          actual: item?.actual ?? null,
          gap: item?.gap ?? null,
          achievementPct: item?.achievementPct ?? null,
          ...(item ? {} : { reason: 'NO_BASE' as const }),
          ...(item?.reason ? { reason: item.reason } : {}),
          ...(item?.hiddenPeople ? { hiddenPeople: true as const } : {}),
          ...(item ? { direction: item.direction } : {}),
          ...(item?.level ? { level: item.level } : {}),
        });
      }
      return { of: whose.of, type: info ?? null, points };
    });
  }

  // ───────────────────────────── one answer ─────────────────────────────

  private answer<T>(
    c: FigureCall,
    daysOf: (x: FigureContext) => Days,
    storedOnly: boolean,
    work: (tx: Tx, p: FigurePlan, whose: Whose, seen: Seen) => Promise<T>,
  ): Promise<FigureAnswer<T>> {
    const { customerId: _, ...filters } = c.filters;
    return this.figures.answer(
      c.auth,
      c.authz,
      c.modules,
      (tx, x) => {
        x.storedOnly = storedOnly;
        // no figure is named: the subject and the filters are opened by the key of targets alone
        return this.figures.plan(
          tx,
          x,
          { codes: [], filters, period: daysOf(x) },
          { card: 'VALUES', also: TARGET_KEY },
        );
      },
      async (tx, p) => {
        const seen: Seen = { people: new Set(), days: { from: p.days.from, to: p.days.to } };
        const data = await work(tx, p, await this.whose(tx, p), seen);
        await this.log(tx, p, seen);
        return { data, ignored: p.subject.own ? (Object.keys(c.filters) as DashboardFilter[]) : [] };
      },
      { surfaces: c.surfaces },
    );
  }

  private async whose(tx: Tx, p: FigurePlan): Promise<Whose> {
    const { subject, view, own } = p.subject;
    const given = Object.entries<string | undefined>(p.filters).flatMap(([k, v]) =>
      v === undefined ? [] : [[k, v] as const],
    );
    const one = (of: Of, owner: Owner): Whose => ({ of, sum: false, owners: () => Promise.resolve([owner]) });
    if (subject.kind === 'USER')
      return one({ kind: own ? 'ME' : 'USER', id: subject.id, name: view.name }, { kind: 'USER', id: subject.id });
    const [filter, id] = given.length === 1 ? given[0]! : [null, ''];
    if (filter === 'userId') {
      const u = await this.figures.access.subject(tx, p.c.auth, { kind: 'USER', id });
      return one({ kind: u.own ? 'ME' : 'USER', id, name: u.view.name }, { kind: 'USER', id });
    }
    const reporting = subject.kind === 'ORG' || subject.treeKey === REPORTING_TREE;
    if (filter === 'nodeId' && reporting) {
      const n = await this.figures.access.subject(tx, p.c.auth, { kind: 'NODE', id });
      return one({ kind: 'NODE', id, name: n.view.name }, { kind: 'NODE', id });
    }
    if (!given.length && subject.kind === 'NODE' && reporting)
      return one({ kind: 'NODE', id: subject.id, name: view.name }, { kind: 'NODE', id: subject.id });
    if (!given.length && subject.kind === 'ORG') {
      const top = await tx.hierarchyNode.findMany({
        where: { treeKey: REPORTING_TREE, parentId: null, deletedAt: null },
        orderBy: { id: 'asc' },
        select: { id: true },
      });
      const owners = top.map((n) => ({ kind: 'NODE' as const, id: n.id }));
      return { of: { kind: 'ORG' }, sum: owners.length > 1, owners: () => Promise.resolve(owners) };
    }
    return { of: { kind: 'PEOPLE' }, sum: true, owners: (period, types) => this.people(tx, p, period, types) };
  }

  /** The people of the choice, as placed today, with a target in force of one of these types, who are open to the caller. */
  private async people(tx: Tx, p: FigurePlan, period: Period, types: readonly string[]): Promise<Owner[]> {
    const { c, subject: s, filters } = p;
    const opening = await this.figures.access.open(tx, c.auth, c.surfaces, TARGET_KEY, s, filters, c.today);
    if (!opening) return [];
    const id = Prisma.sql`x.id`;
    const at = s.subject;
    const below =
      at.kind === 'NODE'
        ? chosenSql(at.treeKey === REPORTING_TREE ? { nodeId: at.id } : { territoryNodeId: at.id }, id, c.today)
        : Prisma.sql`TRUE`;
    const which = Prisma.sql`t.period_id = ${period.id}::uuid AND t.type_code = ANY(${[...types]}::text[])`;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT x.id::text AS id FROM (${targetValuesSql('USER', null, which)}) x
       WHERE ${this.figures.access.scope.figureUserSql(opening.visible, id, c.today)}
         AND ${chosenSql(filters, id, c.today)} AND ${below}
       ORDER BY 1`;
    return rows.map((r) => ({ kind: 'USER' as const, id: r.id }));
  }

  /** The items of one week or month by type; a type without a target in force has none. */
  private async items(
    tx: Tx,
    c: FigureContext,
    whose: Whose,
    period: Period,
    types: readonly string[],
    seen: Seen,
  ): Promise<{ items: Map<string, Judged>; count: number }> {
    const owners = await whose.owners(period, types);
    const r = await this.targets.reportItems(tx, c, period, owners, types, {
      surfaces: c.surfaces,
      also: TARGET_KEY,
      silent: true,
    });
    for (const id of whose.of.kind === 'PEOPLE' ? this.alone(c, r, types) : r.located) seen.people.add(id);
    const lists = [...r.values.values()].map((v) => v.items as Item[]);
    const items = new Map<string, Judged>();
    for (const t of types) {
      const parts = lists.flatMap((l) => l.filter((i) => i.typeCode === t));
      if (!parts.length) continue;
      const direction = this.direction(c, period, parts[0]!.type.kpiKey);
      const item = explained(whose.sum ? sumOfTargets(parts, direction) : parts[0]!);
      items.set(t, { ...item, ...this.judged(c, period, item.achievementPct, direction) });
    }
    return { items, count: lists.length };
  }

  /**
   * Of a sum of people only the one who stands alone behind it is shown, as for a node (`FiguresService.noteShown`): the
   * caller knows their own part, and who adds nothing leaves the others' parts as they are.
   */
  private alone(c: FigureContext, r: Awaited<ReturnType<TargetsService['reportItems']>>, types: readonly string[]) {
    return types.flatMap((t) => {
      const others = r.located.filter((id) => id !== c.auth.userId);
      const parts = others.map((id) => r.values.get(`USER:${id}`)?.items.find((i) => i.typeCode === t)?.actual);
      const behind = others.filter((_, i) => parts[i]);
      const shown = behind.length ? behind : others.filter((_, i) => parts[i] === 0);
      return shown.length === 1 ? shown : [];
    });
  }

  private direction(c: FigureContext, period: Period, kpiKey: string | null): KpiDirection {
    const k = c.kpis.find((x) => x.code === kpiKey);
    return k ? (this.version(c, period, k) ?? readMeta(k.definition)).direction : 'UP';
  }

  /** The judgement of the tile "Target achievement" for the same days; switched off by the organization, nobody is judged. */
  private judged(c: FigureContext, period: Period, pct: number | null, type: KpiDirection) {
    const versions = c.kpis.flatMap((k) => (k.active ? (this.version(c, period, k) ?? []) : []));
    const own = versions.find((v) => v.formula?.kind === 'TARGET' && v.formula.denominator);
    if (!own) return { direction: type === 'DOWN' ? type : ('UP' as const) };
    const { direction, thresholds } = judgeOf(own, { direction: type });
    const level = pct !== null && thresholds ? levelOf(pct.toFixed(2), thresholds, direction) : undefined;
    return { direction, ...(level ? { level } : {}) };
  }

  /** As for the tiles: a closed week keeps the definition it was closed with. */
  private version(c: FigureContext, period: Period, k: FigureContext['kpis'][number]) {
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const closed = period.kind === 'WEEK' && period.status === 'CLOSED';
    return this.figures.versionFor(c, k, {
      days: { from: day(period.startDate), to: day(period.endDate) },
      closed: closed ? { periodId: period.id, closedAt: period.closedAt, copied: false } : null,
    });
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private bounds(kind: 'WEEK' | 'MONTH', day: IsoDay, c: Pick<FigureContext, 'weekStart'>): Days {
    const b = periodBounds(kind, day, c.weekStart);
    return { from: b.start, to: b.end };
  }

  /** Never made by reading: without it nobody has a target there. */
  private period(tx: Tx, kind: 'WEEK' | 'MONTH', from: IsoDay): Promise<Period | null> {
    return tx.planningPeriod.findFirst({ where: { kind, startDate: new Date(`${from}T00:00:00Z`) } });
  }

  /** Whose location data was shown, one entry for the card (§2.8b). */
  private async log(tx: Tx, p: FigurePlan, { people, days }: Seen): Promise<void> {
    const ids = [...people].sort();
    if (!ids.length) return;
    const s = p.subject.subject;
    const named = s.kind === 'USER' ? s.id : (p.filters.userId ?? null);
    await this.tracking.access(tx, p.c.auth, 'DISTANCE_VIEW', named, days, ids.length, named ? [] : ids);
  }
}

/** An empty percentage always says why. */
const explained = (i: Item): Item => (i.achievementPct === null && !i.reason ? { ...i, reason: 'NO_BASE' } : i);

/**
 * Several targets of one type added up, by the rule of the totals of a breakdown (`FigureTargets`): averages cannot be
 * added, an unknown part makes the sum unknown, a part that is not complete makes it PARTIAL. Percentage and gap come
 * from the sums as they are sent (P11-C60, P11-B210).
 */
export function sumOfTargets(parts: readonly Item[], direction: KpiDirection): Item {
  const { typeCode, type } = parts[0]!;
  const none = { typeCode, type, target: null, planned: null, actual: null, gap: null, achievementPct: null };
  if (type.aggregation === 'AVG') return { ...none, reason: 'NO_BASE' };
  const total = (key: 'target' | 'planned' | 'actual', list = parts) => {
    const known = list.flatMap((i) => i[key] ?? []);
    return known.length ? round2(known.reduce((a, b) => a + b, 0)) : null;
  };
  const hidden = parts.some((i) => i.hiddenPeople) ? { hiddenPeople: true as const } : {};
  const old = parts.some((i) => i.closedValueAvailable === false) ? { closedValueAvailable: false as const } : {};
  const whole = parts.some((i) => i.plannedReason);
  const base: Item = {
    ...none,
    target: total('target'),
    planned: whole ? null : total('planned'),
    ...(whole ? { plannedReason: 'NO_BASE' as const } : {}),
    ...hidden,
    ...old,
  };
  const unknown = UNKNOWN.find((x) => parts.some((i) => i.reason === x));
  if (unknown) return { ...base, reason: unknown };
  // a part without a base (nothing could be counted) is no part of the comparison
  const known = parts.filter((i) => i.actual !== null);
  if (!known.length) return { ...base, reason: 'NO_BASE' };
  const target = total('target', known);
  const actual = total('actual', known);
  if (known.some((i) => i.reason === 'PARTIAL')) return { ...base, target, actual, reason: 'PARTIAL' };
  return { ...base, target, actual, ...achievementOf(target, actual, direction) };
}
