import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { addDays, type IsoDay } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError } from '../../common/errors/app-error.js';
import type { DashboardFilter, WidgetCoverage, WidgetMyTarget, WidgetRanking } from '../../contracts/dashboards.js';
import type { FigurePeriod, KpiBreakdown, KpiValues } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { TeamLiveSummary } from '../../contracts/monitoring.js';
import { TeamLiveService } from '../../monitoring/team-live.service.js';
import { TargetsService } from '../../planning/targets.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import { compareGrants } from '../../rbac/scope.js';
import { PeriodFactsService } from '../facts/period-facts.service.js';
import { KpiBreakdownService } from '../kpi/breakdown.js';
import { FigureAccess } from '../kpi/figure-access.js';
import { type BucketKind, daysIn, type FigureDays, MAX_TREND_DAYS } from '../kpi/figure-period.js';
import { KpiValuesService } from '../kpi/values.js';
import { type Card, type CardFilters, chosenSql } from './card.js';
import { type ConfigOf, TREND_CODES } from './catalogue.js';

type Values = z.output<typeof KpiValues>;
type Period = z.output<typeof FigurePeriod>;
/** Everything a card with figures needs; the services decide the subject and the scope again (§2.8). */
export type FigureCall = {
  auth: AuthContext;
  authz: EffectiveAuthz;
  modules: ReadonlySet<string>;
  surfaces: readonly string[];
  today: IsoDay;
  period: Period;
  /** The days of `period` */
  days: FigureDays;
  filters: CardFilters;
  /** The KPIs of the card that the person may see */
  codes: string[];
  /** What figures about targets are about: the setting of the card, else the first type of the organization */
  targetType: string | null;
  /** Coverage of many people that is not stored is not waited for (the phone's page) */
  storedOnly: boolean;
};
/** `ignored`: filters that this answer did not use although the card can */
export type FigureAnswer<T> = { data: T; ignored: DashboardFilter[] };

const COVERAGE = 'coverage_pct';
/** Longer than this, a card shows weeks in place of days, or months in place of weeks: more points cannot be read. */
const DAYS_OF: Record<Exclude<BucketKind, 'MONTH'>, number> = { DAY: MAX_TREND_DAYS.DAY, WEEK: 26 * 7 };
const TILE_DAYS: typeof DAYS_OF = { DAY: 31, WEEK: 26 * 7 };
/** Points of a trend in a card about a single day: the days of a week that end with it. */
const WEEK_OF_DAYS = 7;
const COMPARISON_ROWS = 25;

const bucketOf = (days: number, first: 'DAY' | 'WEEK', limits = DAYS_OF): BucketKind =>
  first === 'DAY' && days <= limits.DAY ? 'DAY' : days <= limits.WEEK ? 'WEEK' : 'MONTH';

/** The cards that are KPIs (PHASE11_CONTRACT §3.3): the services of /kpis/… with the keys of one dashboard. */
@Injectable()
export class FigureCards {
  constructor(
    private readonly prisma: PrismaService,
    private readonly figures: KpiValuesService,
    private readonly parts: KpiBreakdownService,
    private readonly access: FigureAccess,
    private readonly coverageOf: PeriodFactsService,
    private readonly live: TeamLiveService,
    private readonly targets: TargetsService,
  ) {}

  async kpiRow(c: FigureCall): Promise<FigureAnswer<Values>> {
    const n = daysIn(c.days);
    return this.values(c, {
      codes: c.codes,
      period: c.period,
      compare: 'PREVIOUS',
      ...(n > 1 ? { bucket: bucketOf(n, 'DAY', TILE_DAYS) } : {}),
    });
  }

  async myKpis(c: FigureCall): Promise<FigureAnswer<Values>> {
    return this.values({ ...c, filters: {} }, { ...this.plain(c), subject: { kind: 'ME' }, compare: 'PREVIOUS' });
  }

  /** The period of the dashboard, but a single day is shown with the six before it. */
  async trend(c: FigureCall, q: ConfigOf<'visit_trend'>): Promise<FigureAnswer<Values>> {
    const { from, to } = c.days;
    const single = from === to;
    return this.values(c, {
      codes: TREND_CODES.filter((x) => c.codes.includes(x)),
      period: single ? { from: addDays(to, 1 - WEEK_OF_DAYS), to } : c.period,
      bucket: single ? 'DAY' : bucketOf(daysIn(c.days), q.bucket),
    });
  }

  /** Coverage % with its two counts; with a customer the answer is about this customer alone. */
  async coverage(c: FigureCall): Promise<FigureAnswer<z.output<typeof WidgetCoverage>>> {
    const { data: figures, ignored } = await this.values(c, { ...this.plain(c), compare: 'PREVIOUS' });
    const item = figures.items.find((i) => i.code === COVERAGE) ?? null;
    const id = ignored.length ? undefined : c.filters.customerId;
    if (id && item) {
      const n = await this.customer(c, id);
      const { code, label, unit, direction, definitionVersion } = item;
      const value: Values['items'][number] = {
        ...{ code, label, unit, direction, definitionVersion },
        value: n.due ? (n.visited ? '100.00' : '0.00') : null,
        ...(n.due ? {} : { reason: 'NO_BASE' as const }),
        numerator: n.visited ? '1.00' : '0.00',
        denominator: n.due ? '1.00' : '0.00',
      };
      const covered = Number(n.visited);
      const due = Number(n.due);
      return {
        data: { figures: { ...figures, items: [value] }, value, covered, due, notVisited: due - covered },
        ignored,
      };
    }
    const count = (x: string | undefined) => (x === undefined ? null : Math.round(Number(x)));
    const covered = count(item?.numerator);
    const due = count(item?.denominator);
    const notVisited = covered === null || due === null ? null : due - covered;
    return { data: { figures, value: item, covered, due, notVisited }, ignored };
  }

  /** Due and visited of one customer; one whose person does not pass the other filters is not due here. */
  private customer(c: FigureCall, id: string): Promise<{ due: boolean; visited: boolean }> {
    return this.prisma.withTenant(c.auth.tenantId, async (tx) => {
      const scopes = c.surfaces.map((s) => this.access.scope.visible(c.auth, [s, PERM.customerView], 'all'));
      let open = false;
      for (const v of scopes) open ||= await this.access.filtersOpen(tx, v, c.filters, c.today);
      if (!open) throw new AppError('NOT_FOUND', 'Not found');
      const last = c.days.to < c.today ? c.days.to : c.today;
      const n = await this.coverageOf.customerCoverage(tx, c.auth.tenantId, c.days, last, id);
      const { customerId: _, ...others } = c.filters;
      if (n.due && Object.keys(others).length) {
        const person = Prisma.sql`${n.userId}::uuid`;
        const [r] = await tx.$queryRaw<{ ok: boolean | null }[]>`SELECT ${chosenSql(others, person, c.today)} AS ok`;
        if (!r?.ok) return { due: false, visited: false };
      }
      return { due: n.due, visited: n.due && n.visited };
    });
  }

  /**
   * The nodes below the chosen node of the tree, else below the top: an organization with one top node is compared by the
   * nodes under it (§3.2 "level 1").
   */
  async comparison(
    c: FigureCall,
    q: ConfigOf<'node_comparison'>,
    page: number,
  ): Promise<z.output<typeof KpiBreakdown>> {
    const { nodeId, territoryNodeId, ...people } = this.figureFilters(c.filters);
    const territory = q.tree === TERRITORY_TREE;
    const chosen = territory ? territoryNodeId : nodeId;
    const other = territory ? { nodeId } : { territoryNodeId };
    const filters = Object.fromEntries(Object.entries({ ...people, ...other }).filter(([, v]) => v)) as CardFilters;
    const ask = async (under: string | null) => {
      const { belowBase: _, ...data } = await this.breakdown(
        c,
        {
          codes: c.codes,
          period: c.period,
          by: 'CHILD_NODES',
          ...(under ? { subject: { kind: 'NODE', id: under } } : {}),
          ...(Object.keys(filters).length ? { filters } : {}),
          page,
          pageSize: COMPARISON_ROWS,
        },
        { topTree: territory ? 'TERRITORY' : 'ORG_REPORTING' },
      );
      return data;
    };
    if (chosen) {
      const n = await this.prisma.withTenant(c.auth.tenantId, (tx) => this.access.node(tx, chosen));
      if (n?.treeKey !== q.tree) throw new AppError('NOT_FOUND', 'Not found');
      return ask(chosen);
    }
    const top = await this.onlyTop(c, q.tree);
    if (top)
      try {
        return await ask(top);
      } catch (e) {
        // the top is above my scope: my own node is the start
        if (!(e instanceof AppError) || e.code !== 'NOT_FOUND') throw e;
      }
    return ask(null);
  }

  private onlyTop(c: FigureCall, tree: string): Promise<string | null> {
    return this.prisma.withTenant(c.auth.tenantId, async (tx) => {
      const tops = await tx.hierarchyNode.findMany({
        where: { treeKey: tree, parentId: null, deletedAt: null },
        select: { id: true },
        take: 2,
      });
      return tops.length === 1 ? tops[0]!.id : null;
    });
  }

  /** People by one KPI, best or last first. They are named, so the key of people or of attendance must open them too. */
  async ranking(
    c: FigureCall,
    q: ConfigOf<'ranking'>,
    /** Keys that open names here: held, with their module on */
    names: readonly string[],
    downIsGood: boolean,
    page: number,
  ): Promise<z.output<typeof WidgetRanking>> {
    const [also] = [...names].sort((a, b) => compareGrants(this.access.scope.grantOf(b), this.access.scope.grantOf(a)));
    const filters = this.figureFilters(c.filters);
    const best = q.direction === 'FIRST';
    // a figure about targets in an organization without a type of target: an empty list, not everybody without a figure
    const nothing = !c.codes.length;
    const data = await this.breakdown(
      c,
      {
        codes: c.codes,
        period: c.period,
        by: 'PEOPLE',
        ...(nothing
          ? {}
          : {
              sort: {
                by: 'VALUE' as const,
                code: q.code,
                dir: best === downIsGood ? ('ASC' as const) : ('DESC' as const),
              },
            }),
        ...(Object.keys(filters).length ? { filters } : {}),
        page,
        pageSize: q.length,
      },
      { minBase: q.minBase, also: also ? [also] : [] },
    );
    if (nothing)
      return { ...data, rows: [], belowBase: 0, minBase: q.minBase, pagination: { ...data.pagination, total: 0 } };
    return { ...data, minBase: q.minBase };
  }

  /** People below me in the field now; for somebody whom nobody reports to, everybody in the scope of the dashboard. */
  async teamLive(
    c: FigureCall,
    card: Pick<Card, 'people'>,
    /** Keys whose scope holds the filters: a block of another one is not open, which is not 0 */
    keys: ReadonlySet<string>,
    depth: number,
  ): Promise<z.output<typeof TeamLiveSummary>> {
    const reports = await this.prisma.withTenant(c.auth.tenantId, (tx) =>
      tx.user.findFirst({
        where: { reportsToUserId: c.auth.userId, status: 'ACTIVE', id: { not: c.auth.userId } },
        select: { id: true },
      }),
    );
    return this.live.summary(c.auth, c.authz, { depth }, { only: card.people, keys, everybody: !reports });
  }

  /** My targets of the week or month: a week when the period is one, else the month its last day lies in. */
  async myTarget(c: FigureCall): Promise<z.output<typeof WidgetMyTarget>> {
    const { auth, authz, modules } = c;
    const last = c.days.to > c.today && c.days.from <= c.today ? c.today : c.days.to;
    const periodKind = c.days.kind === 'WEEK' ? ('WEEK' as const) : ('MONTH' as const);
    const r = await this.targets.mine({ auth, authz, modules }, { periodKind, date: last });
    return {
      periodKind,
      from: r.periodStart,
      to: r.periodEnd,
      items: r.items.flatMap(({ type, target, planned, actual, gap, achievementPct }) =>
        target === null ? [] : [{ type, target, planned, actual, gap, achievementPct }],
      ),
    };
  }

  // ───────────────────────────── the services of the figures ─────────────────────────────

  private plain(c: FigureCall) {
    return { codes: c.codes, period: c.period };
  }

  private type({ targetType }: FigureCall) {
    return targetType ? { targetType } : {};
  }

  private figureFilters({ customerId: _, ...f }: CardFilters): Omit<CardFilters, 'customerId'> {
    return f;
  }

  private async values(c: FigureCall, input: Parameters<KpiValuesService['values']>[3]): Promise<FigureAnswer<Values>> {
    const filters = this.figureFilters(c.filters);
    const given = Object.keys(c.filters) as DashboardFilter[];
    const data = await this.figures.values(
      c.auth,
      c.authz,
      c.modules,
      { ...input, ...this.type(c), ...(Object.keys(filters).length ? { filters } : {}) },
      { card: true, surfaces: c.surfaces, storedOnly: c.storedOnly },
    );
    return { data, ignored: data.subject.kind === 'ME' ? given : [] };
  }

  private breakdown(
    c: FigureCall,
    input: Parameters<KpiBreakdownService['breakdown']>[3],
    o: Parameters<KpiBreakdownService['breakdown']>[4],
  ) {
    return this.parts.breakdown(
      c.auth,
      c.authz,
      c.modules,
      { ...input, ...this.type(c) },
      {
        card: true,
        surfaces: c.surfaces,
        storedOnly: c.storedOnly,
        ...o,
      },
    );
  }
}
