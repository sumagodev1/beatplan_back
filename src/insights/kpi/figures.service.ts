import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { addDays, dateToDay, type IsoDay, todayIn } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import type { KpiBreakdownRequest, KpiValues, KpiValuesRequest } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import { OrgSetupService } from '../../org-setup/org-setup.service.js';
import { type MasterEntry, masterValues } from '../../planning/planning-masters.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import type { Visible } from '../../rbac/scope.service.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import { FactsService } from '../facts/facts.service.js';
import { derive, type KpiFormula, kpiAccess, type KpiUnit, measureOf, type Viewer } from './catalogue.js';
import { type KpiVersionView, type LoadedKpi, textIn, versionOn } from './definitions.js';
import { FigureAccess, type NamedSubject, type Opening, SURFACE_KEYS } from './figure-access.js';
import {
  type Ask,
  type Cell,
  type FactsSince,
  FigureEngine,
  type FirstDay,
  type Loaded,
  measuresOf,
} from './figure-engine.js';
import { changes, compareDec, judgeOf, levelOf } from './figure-math.js';
import { type Days, type FigureDays, figureDays, previousDays } from './figure-period.js';
import {
  type FigureClock,
  type Filters,
  type Range,
  rangeKey,
  type RowsOf,
  type Scoped,
  TOTAL,
  WHOLE_PERIOD,
  type WhoCounts,
} from './figure-reader.js';
import { KpiDefinitionsService } from './kpi-definitions.service.js';
import { versionAtClosure } from './closed-weeks.js';
import { FigureTargets, type TargetRows, type TargetType, targetTypeOf } from './figure-targets.js';
import { unitSourceOf } from './target-unit.js';

type Values = z.output<typeof KpiValues>;
export type KpiValueView = Values['items'][number];
export type Omitted = Values['omitted'][number];
export type AskInput = Pick<
  z.output<typeof KpiValuesRequest>,
  'codes' | 'subject' | 'filters' | 'period' | 'compare' | 'targetType'
>;
export type BreakdownInput = z.output<typeof KpiBreakdownRequest>;

/** People whose open marks a request calculates itself (§2.6 "On demand"). */
const REFRESH_PEOPLE = 200;
/** The caller of a calculation that nobody asked for */
const NOBODY = '00000000-0000-0000-0000-000000000000';
/** The closure itself turns pending work into carried work: a difference is no late data (§2.7). */
export const SETTLED_BY_CLOSURE = 'pending_visits';

/**
 * A narrower view of the figures for one caller (the calendar's layers, §7.1): only these view keys as surfaces, and
 * KPIs that are not definitions of the organization (the layers' measures) known as well.
 *
 * `alsoKeys`: keys that every figure needs besides its own (files of RPT-14, 16, 17 and 23: the export keys, §4.2c,
 * §6.1, P11-C84). They go into the opening of each figure, so their scope narrows everything that follows from it: the
 * rows, the totals, a node's own figures and `hiddenPeople`. The caller's own figures need no key, as on the screen.
 */
export type FigureOptions = {
  surfaces?: readonly string[];
  kpis?: readonly LoadedKpi[];
  alsoKeys?: readonly string[];
};

export type FigureContext = FigureClock & {
  auth: AuthContext;
  now: Date;
  weekStart: number;
  currency: string;
  language: string;
  kpis: LoadedKpi[];
  since: FactsSince;
  viewer: Viewer;
  surfaces: string[];
  /** Keys every figure needs besides its own (`FigureOptions.alsoKeys`); empty for the screens */
  alsoKeys: string[];
  /** Only inside a report whose rows are figures (RPT-14, 16, 17, 23), never from a request */
  report?: ReportKeys;
};
/**
 * What the opening of a report means for its figures (§4.1, P11-B204). `viewKeys`: a figure opened by its own keys needs
 * those of the report as well. `standIn`: a complete set of keys (`report.standard.view`, `report.data.view`) that opens
 * a figure in place of all of them, in its own scope; null when the report or the caller has none. Location data keeps
 * its own key in any case (`NEVER_STOOD_IN`).
 */
export type ReportKeys = { viewKeys: readonly string[]; standIn: readonly string[] | null };
/** Keys that nothing takes the place of */
export const NEVER_STOOD_IN: readonly string[] = [PERM.gpsTimelineView];
/** The keys of one figure: its own (null = the caller lacks one), and the set that stands in for them (null = none) */
export type FigureWays = { own: readonly string[] | null; standIn: readonly string[] | null };
export type ClosedWeek = { periodId: string; closedAt: Date | null; copied: boolean };
/** One range of a request with the week it is, when that week is closed. */
type Spot = { days: Days; closed: ClosedWeek | null; formulas?: ReadonlyMap<string, KpiFormula | null> };
/** One KPI of an answer: what to ask, and how its ranges are called. */
export type Planned = {
  kpi: LoadedKpi;
  version: KpiVersionView;
  main: Spot;
  previous: { spot: Spot; formula: KpiFormula } | null;
  trend: Spot[];
  opening: Opening;
  /** A KPI of kind TARGET: the KPI of the target type */
  type: TargetType | null;
  period: boolean;
  /** Set by `evaluate` */
  asks?: Ask[];
};
export type FigurePlan = {
  c: FigureContext;
  days: FigureDays & { periodId?: string };
  /** All ranges of the answer; `closed` are the closed weeks among them */
  asked: Days[];
  closed: Map<string, ClosedWeek>;
  subject: NamedSubject;
  filters: Filters;
  items: Planned[];
  omitted: Omitted[];
};

type Spots = { main: Spot; part: Spot | null; whole: Spot | null; trend: Spot[] };
export type PlanOptions = {
  trend?: (d: FigureDays) => Days[];
  /** Set when the request splits by day, to the path of that field: coverage (and a score with it) has no days … */
  noPeriods?: string;
  /** … and in a breakdown a target has none either */
  byDay?: string;
  /**
   * A card of a dashboard (§3.3): when only my own figures are open it shows them without the filters, which it names as
   * not used. PARTS needs somebody or something below the subject, so myself is never tried.
   */
  card?: 'VALUES' | 'PARTS';
  /** Keys that the subject and the rows need on top of the keys of each figure (a card that names people) */
  also?: readonly string[];
  /**
   * The people of the answer were checked by the caller (rows of a report): used instead of an opening of the subject.
   * No key is looked at again here, so whoever hands it in must have opened it with ALL keys of the figure and the answer.
   * As a function: the opening of all rows for these keys of a figure (`FigureAccess.openMany`), null = closed to them.
   */
  opening?: Opening | ((ways: FigureWays) => Opening | null);
  /**
   * A report whose rows are figures, never from a request: its own openings, and the tree of its rows (null = people).
   * When no asked figure is open where the report is, the report keeps its subject and every figure says SCOPE: the
   * scope of one figure's key never turns the rows into a refusal, or into another tree.
   */
  rows?: { open: readonly Visible[]; tree: string | null };
};

const spotKey = (d: Days) => `${d.from}|${d.to}`;

/**
 * Figures of the organization (PHASE11_CONTRACT §2, §8.2a): what both routes share — the period, the subject, who may see
 * it, the version of each definition, closed weeks, the period before, and the finished value.
 */
@Injectable()
export class FiguresService {
  constructor(
    readonly prisma: PrismaService,
    private readonly definitions: KpiDefinitionsService,
    private readonly org: OrgSetupService,
    readonly access: FigureAccess,
    readonly engine: FigureEngine,
    private readonly facts: FactsService,
    private readonly targets: FigureTargets,
    private readonly tracking: TrackingAdminService,
  ) {}

  // ───────────────────────────── the request ─────────────────────────────

  /**
   * One answer: the plan, then the people with open changes (each group in a transaction of its own), then the figures.
   * The figures, the marks behind `asOf` and the closed weeks come from ONE state of the database: when the job finishes in
   * between, the answer has neither its new numbers nor their time. A week that was closed since the plan changes versions
   * and rights, so the plan is made again in that state.
   */
  async answer<T, P extends FigurePlan = FigurePlan>(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    make: (tx: Tx, c: FigureContext) => Promise<P>,
    work: (tx: Tx, p: P) => Promise<T>,
    opts: FigureOptions = {},
  ): Promise<T> {
    const open = async (tx: Tx, now: Date) => make(tx, await this.context(tx, auth, authz, modules, now, opts));
    const plan = await this.prisma.withTenant(auth.tenantId, (tx) => open(tx, new Date()));
    await this.refresh(plan);
    const now = new Date(); // before the state is taken: `asOf` never claims more than it holds
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const closed = await this.closedWeeks(tx, plan.asked);
        const same = isDeepStrictEqual(closed, plan.closed);
        return work(tx, same ? { ...plan, c: { ...plan.c, now } } : await open(tx, now));
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }

  /** Language of the texts of an answer: the person's own, else that of the organization. */
  async languageOf(tx: Tx, auth: AuthContext): Promise<string> {
    const u = await tx.user.findUnique({ where: { id: auth.userId }, select: { language: true } });
    return u?.language ?? (await this.org.settingsOf(tx, auth.tenantId)).defaultLanguage;
  }

  async context(
    tx: Tx,
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    now: Date,
    opts: FigureOptions = {},
  ): Promise<FigureContext> {
    const s = await this.org.settingsOf(tx, auth.tenantId);
    const clock: FigureClock = {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      today: todayIn(s.timezone, now),
      timezone: s.timezone,
    };
    const kpis = await this.definitions.load(tx);
    return {
      ...clock,
      auth,
      now,
      weekStart: s.weekStart,
      currency: s.currency,
      language: await this.languageOf(tx, auth),
      kpis: [...kpis, ...(opts.kpis ?? [])],
      // `since` of the organization's own definitions (the layers' measures are facts that are always there)
      since: await this.engine.since(tx, clock, kpis),
      viewer: { permissions: authz.permissions, modules },
      surfaces: opts.surfaces ? [...opts.surfaces] : this.access.surfaces(authz.permissions),
      alsoKeys: [...new Set(opts.alsoKeys ?? [])].sort(),
    };
  }

  /** Period of the request; a `periodId` must be a week or month of this organization. */
  async days(
    tx: Tx,
    c: Pick<FigureContext, 'today' | 'weekStart'>,
    input: AskInput['period'],
  ): Promise<FigureDays & { periodId?: string }> {
    if (!('periodId' in input)) return figureDays(input, c.today, c.weekStart);
    const p = await tx.planningPeriod.findUnique({ where: { id: input.periodId } });
    if (!p) throw new AppError('NOT_FOUND', 'Period not found');
    if (p.kind === 'DAY') throw invalid('Choose a week or a month', [{ path: 'period.periodId', code: 'NOT_ALLOWED' }]);
    const stored = { from: dateToDay(p.startDate), to: dateToDay(p.endDate) };
    return { ...figureDays(input, c.today, c.weekStart, stored), kind: p.kind as 'WEEK' | 'MONTH', periodId: p.id };
  }

  /** Closed weeks among these ranges, and whether the closure kept a copy of their facts. */
  async closedWeeks(tx: Tx, ranges: readonly Days[]): Promise<Map<string, ClosedWeek>> {
    const out = new Map<string, ClosedWeek>();
    if (!ranges.length) return out;
    const rows = await tx.$queryRaw<
      { id: string; from: string; to: string; closed_at: Date | null; copied: boolean }[]
    >`
      SELECT p.id::text, p.start_date::text AS "from", p.end_date::text AS "to", p.closed_at,
             EXISTS (SELECT 1 FROM kpi_daily_facts f WHERE f.edition = 'CLOSED'
                        AND f.date BETWEEN p.start_date AND p.end_date) AS copied
        FROM planning_periods p
        JOIN unnest(${ranges.map((r) => r.from)}::date[], ${ranges.map((r) => r.to)}::date[]) AS r(d0, d1)
          ON r.d0 = p.start_date AND r.d1 = p.end_date
       WHERE p.kind = 'WEEK' AND p.status = 'CLOSED'`;
    for (const r of rows) out.set(spotKey(r), { periodId: r.id, closedAt: r.closed_at, copied: r.copied });
    return out;
  }

  /** The closed week that these days are exactly, if any. */
  async closedWeek(tx: Tx, d: Days): Promise<ClosedWeek | null> {
    return (await this.closedWeeks(tx, [d])).get(spotKey(d)) ?? null;
  }

  /**
   * The definition in force on the last day of a range, or today when that day is still to come (§2.3 v2.5: a version
   * saved for Thursday changes nothing before Thursday); of a closed week the one it was closed with (§2.7).
   */
  versionFor(c: FigureContext, k: LoadedKpi, s: Spot): KpiVersionView | null {
    const last = s.days.to < c.today ? s.days.to : c.today;
    return s.closed ? versionAtClosure(k.versions, last, s.closed.closedAt) : versionOn(k.versions, last);
  }

  formulasFor(c: FigureContext, s: Spot): ReadonlyMap<string, KpiFormula | null> {
    s.formulas ??= new Map(c.kpis.map((k) => [k.code, this.versionFor(c, k, s)?.formula ?? null]));
    return s.formulas;
  }

  /**
   * For the closure of a week (§2.7), not for a request: the figures of whole nodes or people, with the definitions the
   * week is closed with. They come from the CLOSED facts; a figure of which the closure keeps no copy (location data, tasks, new
   * customers …) from the live ones, which are then the values at the closure. Nobody is looking, so there is no scope, no key and no access log: the caller
   * must not show them to anybody without the checks of `plan`. To be called in the transaction that closed the week,
   * after its facts were copied. `id|code` → value; null = no value.
   */
  async closedValues(
    tx: Tx,
    tenantId: string,
    periodId: string,
    kind: 'NODE' | 'USER',
    ids: readonly string[],
    kpiCodes: readonly string[],
    modules: ReadonlySet<string>,
  ): Promise<Map<string, string | null>> {
    const keys = [...new Set(ids)];
    const out = new Map<string, string | null>(keys.flatMap((id) => kpiCodes.map((code) => [`${id}|${code}`, null])));
    const p = await tx.planningPeriod.findUnique({ where: { id: periodId } });
    if (!p || p.kind !== 'WEEK' || p.status !== 'CLOSED') throw new Error('Not a closed week');
    const days = { from: dateToDay(p.startDate), to: dateToDay(p.endDate) };
    const { timezone } = await this.org.settingsOf(tx, tenantId);
    const c = { tenantId, actorId: NOBODY, today: todayIn(timezone, new Date()), timezone };
    const kpis = await this.definitions.load(tx);
    const last = days.to < c.today ? days.to : c.today;
    const formulas = new Map(
      kpis.map((k) => [k.code, versionAtClosure(k.versions, last, p.closedAt)?.formula ?? null]),
    );
    const periodic = new Set<string>();
    const asks = [...new Set(kpiCodes)].flatMap((code): Ask[] => {
      const formula = formulas.get(code);
      const d = derive(formula ?? null, formulas);
      if (!formula) return [];
      const a = kpiAccess(formula, formulas, { permissions: new Set(), modules, own: true });
      if (!a.allowed) return [];
      if (d.period && d.frozenAtClosure) periodic.add(code);
      const range: Range = { ...days, edition: d.frozenAtClosure ? 'CLOSED' : 'LIVE' };
      return [{ id: code, range, formula, formulas, leftOut: a.leftOut, counts: null }];
    });
    if (!asks.length || !keys.length) return out;
    const rows: RowsOf =
      kind === 'NODE' ? { by: 'NODE', treeKey: REPORTING_TREE, ids: keys } : { by: 'USER', ids: keys };
    // the days before a person came are no gap of theirs, as in the rows of a request (`TargetFigures.many`)
    const starts = kind === 'USER' ? await this.engine.reader.startsOf(tx, { kind }, keys) : null;
    const first: FirstDay | undefined =
      starts === null
        ? undefined
        : (key, d) => {
            const start = starts.get(key);
            return start && start > d.from ? (start > d.to ? null : start) : d.from;
          };
    const scoped: Scoped = { subject: { kind: 'ORG' }, filters: {}, limit: null };
    const loaded = await this.engine.load(tx, c, await this.engine.since(tx, c, kpis), scoped, asks, rows, first);
    for (const [code, cells] of await this.engine.cells(tx, loaded, asks, keys))
      if (!periodic.has(code) || loaded.stored.has(rangeKey({ ...days, edition: 'CLOSED' })))
        for (const [id, cell] of cells) out.set(`${id}|${code}`, cell.value);
    return out;
  }

  /**
   * Everything that is decided before a figure is calculated (§8.3): codes, period, subject, permissions, scope. Unknown
   * or not allowed ids answer 404 here.
   */
  async plan(tx: Tx, c: FigureContext, input: AskInput, o: PlanOptions): Promise<FigurePlan> {
    const byCode = new Map(c.kpis.map((k) => [k.code, k]));
    const unknown = input.codes.flatMap((code, i) =>
      byCode.has(code) ? [] : [{ path: `codes.${i}`, code: 'UNKNOWN_KPI', params: { code } }],
    );
    if (unknown.length) throw invalid('Unknown figure', unknown);
    const days = await this.days(tx, c, input.period);
    const before = input.compare ? previousDays(days, c.today) : null;
    const points = o.trend?.(days) ?? [];
    const asked = [days, ...(before ? [before.part, before.whole] : []), ...points];
    const closed = await this.closedWeeks(tx, asked);
    const spot = (d: Days): Spot => ({ days: { from: d.from, to: d.to }, closed: closed.get(spotKey(d)) ?? null });
    const spots: Spots = {
      main: spot(days),
      part: before && spot(before.part),
      whole: before && spot(before.whole),
      // the days of exactly one closed week are its frozen days, so they add up to its closed figure (§2.7)
      trend: points.map((d) => {
        const own = spot(d);
        const week = o.noPeriods ? closed.get(spotKey(days)) : undefined;
        return week?.copied ? { ...own, closed: week } : own;
      }),
    };
    const types = await masterValues(tx, 'target_type');
    const filtered = Object.values(input.filters ?? {}).some((x) => x !== undefined);
    const wanted = input.subject
      ? [input.subject]
      : (await this.access.candidates(tx, c.auth, c.surfaces, c.today)).filter(
          // a person's figures take no filter: with one, myself is only tried when nothing else can be
          (s, _i, all) => s.kind !== 'ME' || (o.card !== 'PARTS' && !(filtered && all.length > 1)),
        );
    const { rows } = o;
    const tries = !rows
      ? wanted.map((s) => ({ s, bare: false }))
      : [
          ...wanted.filter((s) => s.kind !== 'ME').map((s) => ({ s, bare: false })),
          ...wanted.filter((s) => s.kind !== 'ME').map((s) => ({ s, bare: true })),
          ...wanted.filter((s) => s.kind === 'ME').map((s) => ({ s, bare: false })),
        ];
    for (const { s, bare } of tries) {
      // before the id is looked up: without a key nobody learns whether it exists
      const own = s.kind === 'ME' || (s.kind === 'USER' && s.id === c.auth.userId);
      if (!own && !c.surfaces.length)
        throw new AppError('FORBIDDEN', 'You do not have access to this function', {
          permission: PERM.reportStandardView,
          anyOf: SURFACE_KEYS,
        });
      const subject = await this.access.subject(tx, c.auth, s);
      const at = subject.subject;
      if (rows?.tree && at.kind === 'NODE' && at.treeKey !== rows.tree) continue;
      // a report narrowed to myself, when only I am open to me, is my own row (P11-B205 point 4)
      const myself = !!rows && subject.own && onlyPerson(input.filters, c.auth.userId);
      const chosen = (o.card && subject.own) || myself ? undefined : input.filters;
      const { filters, error } = this.access.filters(chosen, subject);
      if (bare) {
        let open = false;
        for (const v of rows!.open) open ||= await this.access.covers(tx, v, at, filters, c.today);
        if (!open) continue;
      }
      const r = await this.itemsFor(tx, c, input, o, { subject, filters, spots, types, bare });
      if (r && error) throw error;
      if (r) return { c, days, asked, closed, subject, filters, ...r };
    }
    throw new AppError('NOT_FOUND', 'Not found');
  }

  /** The figures of one subject that the caller may see; null = the subject or a filter is not in their scope. */
  private async itemsFor(
    tx: Tx,
    c: FigureContext,
    input: AskInput,
    o: PlanOptions,
    {
      subject,
      filters,
      spots,
      types,
      bare,
    }: {
      subject: NamedSubject;
      filters: Filters;
      spots: Spots;
      types: ReadonlyMap<string, MasterEntry>;
      /** The subject is open by the report (`PlanOptions.rows`), also when none of the figures is */
      bare: boolean;
    },
  ): Promise<{ items: Planned[]; omitted: Omitted[] } | null> {
    const byCode = new Map(c.kpis.map((k) => [k.code, k]));
    const { main, trend } = spots;
    const omitted: Omitted[] = [];
    const items: Planned[] = [];
    const openings = new Map<string, Opening | null>();
    let asked = 0;
    // a rule of the request that is broken is only said when the subject and the filters are in scope: an id outside
    // answers like an unknown one (§8.3)
    let broken: AppError | null = null;
    for (const code of input.codes) {
      const kpi = byCode.get(code)!;
      const version = this.versionFor(c, kpi, main);
      if (!kpi.active) omitted.push({ code, reason: 'INACTIVE' });
      else if (!version?.formula) omitted.push({ code, reason: 'NOT_DEFINED' });
      if (!kpi.active || !version?.formula) continue;
      let type: TargetType | null = null;
      if (version.formula.kind === 'TARGET') {
        if (o.byDay)
          broken ??= invalid('A target belongs to a whole week or month', [
            { path: o.byDay, code: 'NOT_ALLOWED', params: { code } },
          ]);
        if (!input.targetType)
          broken ??= invalid('Choose the type of target', [{ path: 'targetType', code: 'REQUIRED', params: { code } }]);
        const found = types.get(input.targetType ?? '');
        const directionOf = (code: string) => {
          const k = byCode.get(code);
          return k && this.versionFor(c, k, main)?.direction;
        };
        if (found) type = targetTypeOf(found, types.values(), (code) => unitSourceOf(byCode.get(code)), directionOf);
        else
          broken ??= invalid('Unknown type of target', [
            { path: 'targetType', code: 'NOT_IN_LIST', params: { list: 'target_type' } },
          ]);
      }
      const formulas = this.formulasFor(c, main);
      const typeKpi = type ? byCode.get(type.kpiKey) : undefined;
      const derived = derive(typeKpi ? (formulas.get(typeKpi.code) ?? null) : version.formula, formulas);
      // a card shows several figures side by side: one without days, and coverage at all (a long trend of it is refused,
      // P11-K71), has no small trend; the others keep theirs
      const flat = !!o.card && (derived.period || (!!o.noPeriods && !!type));
      if (o.noPeriods && derived.period && !flat)
        broken ??= invalid('This figure exists only for whole weeks and months', [
          { path: o.noPeriods, code: 'NOT_ALLOWED', params: { code } },
        ]);
      const usesWhole = derived.period || derived.measures.some((m) => WHOLE_PERIOD.has(m));
      const prev = usesWhole ? spots.whole : spots.part;
      // every version of the answer must be allowed: an older one can need other keys (§13.B3a)
      const used: { formula: KpiFormula; formulas: ReadonlyMap<string, KpiFormula | null> }[] = [];
      for (const s of [main, ...(prev ? [prev] : []), ...(flat ? [] : trend)]) {
        const f = this.versionFor(c, kpi, s)?.formula;
        const on = this.formulasFor(c, s);
        if (f) used.push({ formula: f, formulas: on });
        const of = typeKpi && on.get(typeKpi.code);
        if (of) used.push({ formula: of, formulas: on });
      }
      const holds = (k: string) => c.viewer.permissions.has(k);
      const refusedTo = (has: (key: string) => boolean, more: readonly string[]) => [
        ...used
          .map((u) => kpiAccess(u.formula, u.formulas, { ...c.viewer, permissions: { has }, own: subject.own }))
          .flatMap((a) => (a.allowed ? [] : [a.reason])),
        // a key the caller does not hold would count as OWN in the opening: refused instead, own figures too
        ...(more.every(holds) ? [] : ['PERMISSION' as const]),
      ];
      const refused = refusedTo(holds, [...c.alsoKeys, ...(subject.own ? [] : (c.report?.viewKeys ?? []))]);
      const stands = subject.own ? null : (c.report?.standIn ?? null);
      const stood =
        stands && !refusedTo((k) => !NEVER_STOOD_IN.includes(k) || holds(k), [...c.alsoKeys, ...stands]).length;
      if (refused.length && !stood) {
        omitted.push({ code, reason: refused.includes('MODULE') ? 'MODULE' : 'PERMISSION' });
        continue;
      }
      const requires = [
        ...new Set([
          ...(o.also ?? []),
          ...used.flatMap((u) =>
            u.formula.kind === 'COMPOSITE'
              ? this.scoreKeys(c, u.formula, u.formulas)
              : derive(u.formula, u.formulas).requires,
          ),
          ...(c.report?.viewKeys ?? []),
          ...c.alsoKeys,
        ]),
      ].sort();
      const kept = [...(o.also ?? []), ...c.alsoKeys, ...requires.filter((k) => NEVER_STOOD_IN.includes(k))];
      const ways: FigureWays = {
        own: refused.length ? null : requires,
        standIn: stood ? [...new Set([...stands, ...kept])].sort() : null,
      };
      asked++;
      const key = JSON.stringify(ways);
      let opening = openings.get(key);
      if (opening === undefined) {
        opening =
          typeof o.opening === 'function'
            ? o.opening(ways)
            : (o.opening ??
              (await this.access.open(tx, c.auth, c.surfaces, ways.own, subject, filters, c.today, ways.standIn)));
        openings.set(key, opening);
      }
      if (!opening) {
        omitted.push({ code, reason: 'SCOPE' });
        continue;
      }
      const earlier = prev && this.versionFor(c, kpi, prev)?.formula;
      items.push({
        kpi,
        version,
        main,
        previous: prev && earlier ? { spot: prev, formula: earlier } : null,
        trend: flat ? [] : trend,
        opening,
        type,
        period: derived.period,
      });
    }
    // nothing of it is in the caller's scope, or nothing could be asked and the subject itself is not
    const least = [...(o.also ?? []), ...c.alsoKeys];
    const seen = bare
      ? true
      : asked
        ? items.length > 0
        : (typeof o.opening === 'function'
            ? o.opening({ own: least, standIn: null })
            : await this.access.open(tx, c.auth, c.surfaces, least, subject, filters, c.today)) !== null;
    if (seen && broken) throw broken;
    return seen ? { items, omitted } : null;
  }

  /** Keys of the components that count: one whose module is off for the organization needs none. */
  private scoreKeys(c: FigureContext, f: KpiFormula, formulas: ReadonlyMap<string, KpiFormula | null>): string[] {
    const a = kpiAccess(f, formulas, { ...c.viewer, own: true });
    const out = a.allowed ? a.leftOut : [];
    return Object.keys(f.components ?? {})
      .filter((x) => !out.includes(x))
      .flatMap((x) => derive(formulas.get(x) ?? null, formulas).requires);
  }

  // ───────────────────────────── fresh facts (§2.6 "On demand") ─────────────────────────────

  scopedOf(p: FigurePlan, item: Planned): Scoped {
    return { subject: p.subject.subject, filters: p.filters, limit: item.opening.limit };
  }

  /**
   * Whose rows a figure with location data counts (§2.8b): the caller's own, and those of people who are open to the
   * caller TODAY with every key of the KPI, on whatever day the work was. With ORG scope on gps.timeline.view everybody
   * counts, also when a dashboard key has a smaller scope — unless a key every figure needs besides (`alsoKeys`, the
   * export keys of a file) has a smaller one. This is the only place that decides it; every answer that adds up location
   * data uses it (values, breakdown, preview, targets; later widgets, reports, exports).
   */
  whoCounts(
    // required: a caller that reads for a file must not forget its export keys silently ([] for a screen)
    c: Pick<FigureContext, 'auth' | 'today'> & { alsoKeys: readonly string[] },
    visible: Visible,
    own = false,
  ): WhoCounts {
    const wide = [PERM.gpsTimelineView, ...c.alsoKeys].every((k) => this.access.scope.grantOf(k).scope === 'ORG');
    if (own || wide) return null;
    return (user) =>
      Prisma.sql`(${user} = ${c.auth.userId}::uuid OR ${this.access.scope.figureUserSql(visible, user, c.today)})`;
  }

  /**
   * Open marks of the subject in the days of the request: a mark counts where the person is, or was, placed that day. The
   * days stand at the facts too: PostgreSQL does not conclude them from the marks and would read every month there is.
   */
  private marksSql(p: FigurePlan, days: Days): Prisma.Sql {
    const scoped: Scoped = { subject: p.subject.subject, filters: p.filters, limit: null };
    const placed = (tree: string) => Prisma.sql`(SELECT a.node_id FROM node_user_assignments a
       WHERE a.user_id = m.user_id AND a.tree_key = ${tree} AND a.is_primary AND a.effective_from <= m.date
         AND (a.effective_to IS NULL OR a.effective_to >= m.date) ORDER BY a.effective_from DESC, a.created_at DESC LIMIT 1)`;
    const within = (org: Prisma.Sql, territory: Prisma.Sql) =>
      this.engine.reader.within(scoped, p.c.today, {
        user: Prisma.sql`m.user_id`,
        org,
        territory,
        day: Prisma.sql`m.date`,
      });
    const stored = within(Prisma.sql`f.org_node_id`, Prisma.sql`f.territory_node_id`);
    const now = within(placed(REPORTING_TREE), placed(TERRITORY_TREE));
    return Prisma.sql`kpi_dirty_marks m
        LEFT JOIN kpi_daily_facts f ON f.user_id = m.user_id AND f.date = m.date AND f.edition = 'LIVE'
             AND f.date BETWEEN ${days.from}::date AND ${days.to}::date
       WHERE m.date BETWEEN ${days.from}::date AND ${days.to}::date AND (${stored} OR ${now})`;
  }

  /** The period and every period it is compared with (the points of a trend lie inside the period). */
  private shownDays(p: FigurePlan): Days[] {
    const all = [p.days, ...p.items.flatMap((i) => (i.previous ? [i.previous.spot.days] : []))];
    return [...new Map(all.map((d) => [spotKey(d), { from: d.from, to: d.to }])).values()];
  }

  /** People with open marks are calculated first when they are few; the job does the rest. */
  async refresh(p: FigurePlan): Promise<void> {
    const all = this.shownDays(p);
    const days = {
      from: all.map((d) => d.from).reduce((a, b) => (a < b ? a : b)),
      to: all.map((d) => d.to).reduce((a, b) => (a > b ? a : b)),
    };
    const { tenantId, today } = p.c;
    const ids = await this.prisma.withTenant(
      tenantId,
      (tx) => tx.$queryRaw<{ id: string }[]>`
        SELECT DISTINCT m.user_id::text AS id FROM ${this.marksSql(p, days)} AND m.reason NOT LIKE 'failed:%'
         LIMIT ${REFRESH_PEOPLE + 1}`,
    );
    if (ids.length && ids.length <= REFRESH_PEOPLE)
      await this.facts.refresh(
        tenantId,
        ids.map((x) => x.id),
        today,
      );
  }

  /**
   * Until when the figures are complete (§8.2a v2.5): the oldest of the times that concern this answer — open marks of the
   * subject's days, the last run of the job for stored coverage and for today's positions and tasks, missed nights: the
   * first day without a nightly run, or the first complete day of the organization when there was none yet (P11-K67).
   */
  private async asOf(tx: Tx, p: FigurePlan, loaded: readonly Loaded[]): Promise<Date> {
    const { c } = p;
    const user = p.subject.subject.kind === 'USER' ? p.subject.subject.id : null;
    const today = p.days.running && p.items.some((i) => this.requiresOf(p, i).some((k) => TODAY_BY_JOB.has(k)));
    const yesterday = addDays(c.today, -1);
    // the first day the rollover has to do: the backfill does the days before an upgrade
    const first = c.since.upgraded ? addDays(c.since.upgraded, -1) : c.since.created;
    // the period and, in a comparison, the one before it: a change that waits there still moves the answer
    const parts = this.shownDays(p).flatMap((d) => {
      const stored =
        p.items.some((i) => i.period) && loaded.some((l) => l.stored.has(rangeKey({ ...d, edition: 'LIVE' })));
      const running = d.from <= c.today && c.today <= d.to;
      const missed = Prisma.sql`GREATEST(st.missed, ${d.from}::date)`;
      return [
        Prisma.sql`(SELECT min(m.marked_at) FROM ${this.marksSql(p, d)})`,
        Prisma.sql`(SELECT min(g.created_at) FROM kpi_range_marks g
          WHERE g.from_day <= ${d.to}::date AND g.to_day >= ${d.from}::date
            AND (g.user_id IS NULL OR ${user}::uuid IS NULL OR g.user_id = ${user}::uuid))`,
        Prisma.sql`(SELECT min(pm.marked_at) FROM kpi_period_marks pm JOIN planning_periods pp ON pp.id = pm.period_id
          WHERE ${stored} AND pp.start_date = ${d.from}::date AND pp.end_date = ${d.to}::date)`,
        Prisma.sql`CASE WHEN ${stored && running} THEN st.period_at END`,
        Prisma.sql`CASE WHEN ${missed} <= LEAST(${d.to}::date, ${yesterday}::date)
                        THEN ${missed}::timestamp AT TIME ZONE ${c.timezone} END`,
      ];
    });
    const [r] = await tx.$queryRaw<{ at: Date | null }[]>`
      SELECT LEAST(${Prisma.join(parts, ', ')}, CASE WHEN ${today} THEN st.today_at END) AS at
        FROM (SELECT COALESCE(max(f.rollover_day) + 1, ${first}::date) AS missed,
                     max(f.period_at) AS period_at, max(f.today_at) AS today_at
                FROM kpi_fact_state f WHERE f.tenant_id = ${c.tenantId}::uuid) st`;
    return r?.at && r.at < c.now ? r.at : c.now;
  }

  private requiresOf(p: FigurePlan, i: Planned): string[] {
    return [...new Set((i.asks ?? []).flatMap(measuresOf).map((m) => measureOf(m)?.requires ?? ''))];
  }

  // ───────────────────────────── asks and values ─────────────────────────────

  private ask(p: FigurePlan, item: Planned, name: string, s: Spot, edition: Range['edition']): Ask[] {
    const formulas = this.formulasFor(p.c, s);
    const own = this.versionFor(p.c, item.kpi, s)?.formula;
    const formula = item.type ? (formulas.get(item.type.kpiKey) ?? null) : own;
    if (!formula) return [];
    const a = kpiAccess(formula, formulas, { ...p.c.viewer, own: true });
    return [
      {
        id: `${item.kpi.code}|${name}|${edition}`,
        range: { ...s.days, edition },
        formula,
        formulas,
        leftOut: a.allowed ? a.leftOut : [],
        counts: this.whoCounts(p.c, item.opening.visible, p.subject.own),
      },
    ];
  }

  /** The asks of one KPI: each closed week also in its closed edition when the KPI has one. */
  asksOf(p: FigurePlan, item: Planned): Ask[] {
    const both = (name: string, s: Spot): Ask[] => [
      ...this.ask(p, item, name, s, 'LIVE'),
      ...(s.closed?.copied && this.frozen(p, item, s) ? this.ask(p, item, name, s, 'CLOSED') : []),
    ];
    return [
      ...both('main', item.main),
      ...(item.previous ? both('previous', item.previous.spot).map((a) => ({ ...a, compared: true as const })) : []),
      ...item.trend.flatMap((s, i) => both(`t${i}`, s)),
    ];
  }

  /** Ranges of this answer whose coverage has to be calculated; items with a different depth are read apart. */
  async toCalculate(tx: Tx, p: FigurePlan): Promise<number> {
    const groups = new Map<string, Ask[]>();
    for (const item of p.items) {
      const key = JSON.stringify(item.opening.limit);
      groups.set(key, [...(groups.get(key) ?? []), ...this.asksOf(p, item)]);
    }
    let n = 0;
    for (const asks of groups.values()) n += await this.engine.toCalculate(tx, p.c, p.c.since, asks);
    return n;
  }

  private frozen(p: FigurePlan, item: Planned, s: Spot): boolean {
    if (item.type) return false; // a target keeps its own closed values (kpi_snapshots)
    const f = this.versionFor(p.c, item.kpi, s)?.formula ?? null;
    return derive(f, this.formulasFor(p.c, s)).frozenAtClosure;
  }

  /** Reads and calculates all items for the total and, with `rows`, for the given row keys. */
  async evaluate(tx: Tx, p: FigurePlan, rows: RowsOf | null, first?: FirstDay): Promise<Evaluated> {
    const groups = new Map<string, { items: Planned[]; asks: Ask[] }>();
    for (const item of p.items) {
      item.asks = this.asksOf(p, item);
      const key = JSON.stringify(item.opening.limit);
      const g = groups.get(key) ?? { items: [], asks: [] };
      g.items.push(item);
      g.asks.push(...item.asks);
      groups.set(key, g);
    }
    const out: Evaluated = {
      groups: [],
      loaded: [],
      building: null,
      seen: new Set(),
    };
    const start = first ? null : await this.engine.reader.subjectStart(tx, p.subject.subject);
    // before the first day of the person or node nothing happened (§2.8a)
    const own: FirstDay = (_key, r) => (start && start > r.from ? (start > r.to ? null : start) : r.from);
    for (const g of groups.values()) {
      const scoped = this.scopedOf(p, g.items[0]!);
      const loaded = await this.engine.load(tx, p.c, p.c.since, scoped, g.asks, rows, first ?? own);
      out.groups.push({ ...g, loaded });
      out.loaded.push(loaded);
      const from = this.engine.buildingFrom(
        loaded,
        p.c.since,
        g.asks.filter((a) => a.id.includes('|main|')).map((a) => a.range),
      );
      if (from && (!out.building || from > out.building)) out.building = from;
    }
    return out;
  }

  /** The finished values of one KPI list for these row keys (key → values in the order of `items`). */
  async values(
    tx: Tx,
    p: FigurePlan,
    e: Evaluated,
    keys: readonly string[],
    opts: ValueOptions = {},
  ): Promise<Map<string, KpiValueView[]>> {
    const cells = new Map<string, Map<string, Cell>>();
    const loadedOf = new Map<string, Loaded>();
    const items = p.items.filter((i) => !opts.only || i.kpi.code === opts.only);
    const { targets } = opts;
    for (const g of e.groups) {
      const mine = g.items.filter((i) => items.includes(i));
      // the rows of a target are its own work: whole people and nodes, not their days in this subject
      const asks = mine.flatMap((i) => (i.type && targets ? [] : i.asks!));
      for (const [id, m] of await this.engine.cells(tx, g.loaded, asks, keys)) cells.set(id, m);
      for (const i of mine) loadedOf.set(i.kpi.code, g.loaded);
    }
    await this.targets.apply(tx, p, items, keys, cells, targets ?? null);
    const old = opts.list ? new Map<string, string | null>() : await this.summaries(tx, p, items);
    const late = await this.madeAfterClosure(tx, p, items, keys, opts);
    const pending: { v: KpiValueView; percent: boolean }[] = [];
    const out = new Map<string, KpiValueView[]>();
    for (const key of keys) {
      const list: KpiValueView[] = [];
      for (const item of items) {
        const pick = (name: string, s: Spot) =>
          this.pick(
            p,
            item,
            name,
            s,
            key,
            cells,
            loadedOf.get(item.kpi.code)!,
            old,
            !!s.closed && late.has(lateKey(key, s.closed.periodId)),
          );
        const m = pick('main', item.main);
        const cell = m.cell;
        const shown = [cell];
        const unit = (
          item.type && item.version.formula!.denominator === undefined ? item.type.unit : item.kpi.unit
        ) as KpiUnit;
        const judge = judgeOf(item.version, item.type);
        const level =
          cell.value !== null && judge.thresholds ? levelOf(cell.value, judge.thresholds, judge.direction) : undefined;
        const v: KpiValueView = {
          code: item.kpi.code,
          label: textIn(item.kpi.labels, p.c.language, item.kpi.code),
          unit,
          direction: judge.direction,
          value: cell.value,
          ...(cell.value === null ? { reason: reasonOf(cell) } : {}),
          ...(cell.missing ? { missingComponents: cell.missing.map((x) => this.named(p, x)) } : {}),
          ...(cell.numerator !== undefined ? { numerator: cell.numerator } : {}),
          ...(cell.denominator !== undefined ? { denominator: cell.denominator } : {}),
          ...(level ? { level } : {}),
          definitionVersion: item.version.version,
          ...this.definitionChanged(p, item, p.days),
          ...m.extra,
        };
        if (item.previous && !(opts.plain && key !== TOTAL)) {
          const before = pick('previous', item.previous.spot).cell;
          const prev = before.value;
          shown.push(before);
          v.previous = prev;
          if (prev === null) v.previousReason = before.reason ?? 'NO_BASE';
          v.previousPeriod = { from: item.previous.spot.days.from, to: item.previous.spot.days.to };
          const percent = unit === 'PERCENT';
          if (percent) v.changePoints = null;
          else v.changePct = null;
          // other people left out on the two sides: the difference would be theirs (§2.8b)
          const same = cell.people?.left === before.people?.left;
          if (v.value !== null && prev !== null && same && this.comparable(p, item)) pending.push({ v, percent });
        }
        if (item.trend.length)
          v.trend = item.trend.map((s, i) => {
            const t = pick(`t${i}`, s).cell;
            shown.push(t);
            return {
              from: s.days.from,
              to: s.days.to,
              value: t.value,
              ...(t.value === null ? { reason: reasonOf(t) } : {}),
            };
          });
        if (shown.some((x) => x.people?.left)) v.hiddenPeople = true;
        if (!opts.sorting) this.noteShown(p, e, shown, opts.person?.(key) ?? null);
        list.push(v);
      }
      out.set(key, list);
    }
    const diff = await changes(
      tx,
      pending.map((x) => ({ value: x.v.value!, previous: x.v.previous!, percent: x.percent })),
    );
    pending.forEach((x, i) => {
      if (x.percent) x.v.changePoints = diff[i]!;
      else x.v.changePct = diff[i]!;
    });
    return out;
  }

  private named(p: FigurePlan, x: { code: string; reason: 'BUILDING' | 'RETENTION' }) {
    const k = p.c.kpis.find((y) => y.code === x.code);
    return { code: x.code, label: textIn(k?.labels ?? {}, p.c.language, x.code), reason: x.reason };
  }

  /**
   * Keys (rows, or TOTAL for the subject) with the closed week (`lateKey`) whose closure did not count them, so they have
   * no closed value there; each closed week of the answer (main, previous, trend, the days of one week) by itself (§2.7, P11-B111): a node made after the closure (a back-dated restructure can put it into the week, but
   * no stored path holds it), and a person without any frozen fact with a place in that week (created later, placed
   * later, back-dated). Whoever was counted keeps the closed value, also a real 0. The node's `created_at` (written by
   * the application's clock: Prisma fills the default) is compared with the moment the CLOSED rows were written (the
   * database clock); only a node made within the difference of the two clocks around a closure can fall on the wrong side.
   */
  private async madeAfterClosure(
    tx: Tx,
    p: FigurePlan,
    items: readonly Planned[],
    keys: readonly string[],
    opts: ValueOptions,
  ): Promise<Set<string>> {
    const spots = items
      .flatMap((i) => [i.main, ...(i.previous ? [i.previous.spot] : []), ...i.trend])
      .filter((s) => s.closed?.copied);
    if (!spots.length) return new Set();
    // each closed week of the answer by itself: who was counted in one week may be missing in the next (P11-B111)
    const ids = [...new Set(spots.map((s) => s.closed!.periodId))];
    const weeks = Prisma.sql`(SELECT w.id, w.start_date, w.end_date FROM planning_periods w WHERE w.id = ANY(${ids}::uuid[])) w`;
    const subject = p.subject.subject;
    const nodes = new Map<string, string>();
    const people = new Map<string, string[]>();
    const person = (id: string, key: string) => people.set(id, [...(people.get(id) ?? []), key]);
    if (subject.kind === 'NODE') nodes.set(subject.id, TOTAL);
    if (subject.kind === 'USER') person(subject.id, TOTAL);
    if (opts.targets?.kind === 'NODE') for (const k of keys) if (k !== TOTAL) nodes.set(k, k);
    if (opts.person)
      for (const k of keys)
        if (k !== TOTAL) {
          const id = opts.person(k);
          if (id) person(id, k);
        }
    const out = new Set<string>();
    type Late = { id: string; week: string };
    if (nodes.size) {
      // the moment of each week once, whatever the number of nodes (review of a24b0e4: once per node it read every
      // closed row of the week again)
      const rows = await tx.$queryRaw<Late[]>`
        WITH c AS MATERIALIZED (
          SELECT w.id, (SELECT min(f.computed_at) FROM kpi_daily_facts f
                         WHERE f.tenant_id = ${p.c.tenantId}::uuid AND f.edition = 'CLOSED'
                           AND f.date BETWEEN w.start_date AND w.end_date) AS at
            FROM ${weeks})
        SELECT n.id::text, c.id::text AS week FROM hierarchy_nodes n JOIN c ON n.created_at > c.at
         WHERE n.id = ANY(${[...nodes.keys()]}::uuid[])`;
      for (const r of rows) out.add(lateKey(nodes.get(r.id)!, r.week));
    }
    if (people.size) {
      // one look-up per person and week on (tenant_id, user_id, date)
      const rows = await tx.$queryRaw<Late[]>`
        SELECT u::text AS id, w.id::text AS week FROM unnest(${[...people.keys()]}::uuid[]) u CROSS JOIN ${weeks}
         WHERE NOT EXISTS (SELECT 1 FROM kpi_daily_facts f
                            WHERE f.tenant_id = ${p.c.tenantId}::uuid AND f.user_id = u
                              AND f.date BETWEEN w.start_date AND w.end_date AND f.edition = 'CLOSED'
                              AND (f.org_node_id IS NOT NULL OR f.territory_node_id IS NOT NULL))`;
      for (const r of rows) for (const k of people.get(r.id)!) out.add(lateKey(k, r.week));
    }
    return out;
  }

  /** The closed value of a closed week with today's value beside it, else the live value (§2.7). */
  private pick(
    p: FigurePlan,
    item: Planned,
    name: string,
    s: Spot,
    key: string,
    cells: ReadonlyMap<string, ReadonlyMap<string, Cell>>,
    loaded: Loaded,
    old: ReadonlyMap<string, string | null>,
    late = false,
  ): { cell: Cell; extra: Partial<KpiValueView> } {
    const at = (edition: Range['edition']) => cells.get(`${item.kpi.code}|${name}|${edition}`)?.get(key);
    const live: Cell = at('LIVE') ?? { value: null, reason: 'NO_BASE' };
    if (!s.closed || !this.frozen(p, item, s))
      return { cell: live, extra: live.closedMissing ? { closedValueAvailable: false } : {} };
    // a node made after the closure is on no stored path: it has no closed value, only the present one (§2.7)
    if (late) return { cell: live, extra: { closedValueAvailable: false } };
    let closed = at('CLOSED');
    if (closed && (closed.reason === 'BUILDING' || closed.reason === 'RETENTION')) closed = undefined; // a key it lacks
    if (closed && item.period && !loaded.stored.has(rangeKey({ ...s.days, edition: 'CLOSED' }))) closed = undefined;
    if (!closed) {
      const kept = s.closed.copied || key !== TOTAL ? undefined : old.get(`${s.closed.periodId}|${item.kpi.code}`);
      if (kept === undefined) return { cell: live, extra: { closedValueAvailable: false } };
      closed = kept === null ? { value: null, reason: 'NO_BASE' } : { value: kept };
    }
    const differs =
      live.value !== null && (closed.value === null || compareDec(live.value, closed.value) !== 0) ? live.value : null;
    const settled = derive(this.versionFor(p.c, item.kpi, s)?.formula ?? null, this.formulasFor(p.c, s)).measures.every(
      (m) => m === SETTLED_BY_CLOSURE,
    );
    return {
      cell: closed,
      extra: differs === null ? {} : { current: differs, ...(settled ? {} : { changedSinceClosure: true as const }) },
    };
  }

  /**
   * Weeks closed before Phase 11 have no copy of their facts: a person's figures come from the summary of that week.
   * `periodId|code` → value.
   */
  private async summaries(tx: Tx, p: FigurePlan, items: readonly Planned[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    if (p.subject.subject.kind !== 'USER') return out;
    const weeks = new Set(
      items
        .flatMap((i) => [i.main, ...(i.previous ? [i.previous.spot] : []), ...i.trend])
        .flatMap((s) => (s.closed && !s.closed.copied ? [s.closed.periodId] : [])),
    );
    if (!weeks.size) return out;
    const rows = await tx.$queryRaw<Record<string, string | null>[]>`
      SELECT period_id::text AS period, ${Prisma.join(
        Object.entries(SUMMARY_COLUMNS).map(
          ([code, col]) => Prisma.sql`round(${Prisma.raw(col)}::numeric, 2)::text AS ${Prisma.raw(`"${code}"`)}`,
        ),
        ', ',
      )}
        FROM week_summaries WHERE period_id = ANY(${[...weeks]}::uuid[]) AND user_id = ${p.subject.subject.id}::uuid`;
    for (const { period, ...r } of rows) for (const [code, v] of Object.entries(r)) out.set(`${period}|${code}`, v);
    return out;
  }

  private definitionChanged(p: FigurePlan, item: Planned, d: Days): Pick<KpiValueView, 'definitionChanged'> {
    const used = item.version;
    // a period that has not begun uses the version of today, on its first day as on its last
    const first = item.main.closed || d.from > p.c.today ? used : versionOn(item.kpi.versions, d.from);
    if (!first || first === used) return {};
    if (JSON.stringify(sorted(first.formula)) === JSON.stringify(sorted(used.formula))) return {};
    return { definitionChanged: { from: used.effectiveFrom!, version: used.version } };
  }

  /** Two periods can be compared unless their formulas differ, only today is asked, or coverage is still running. */
  private comparable(p: FigurePlan, item: Planned): boolean {
    const d = p.days;
    if ((d.from === d.to && d.running) || (item.period && d.running)) return false;
    const on = (s: Spot, f: KpiFormula) => {
      const formulas = this.formulasFor(p.c, s);
      return JSON.stringify([sorted(f), Object.keys(f.components ?? {}).map((x) => sorted(formulas.get(x) ?? null))]);
    };
    return on(item.main, item.version.formula!) === on(item.previous!.spot, item.previous!.formula);
  }

  // ───────────────────────────── the head of an answer ─────────────────────────────

  async head(tx: Tx, p: FigurePlan, e: Evaluated, values: readonly KpiValueView[]) {
    const { c, days } = p;
    const asOf = await this.asOf(tx, p, e.loaded);
    const restated = this.restated(p, values);
    return {
      subject: p.subject.view,
      period: {
        from: days.from,
        to: days.to,
        kind: days.kind,
        ...(days.preset ? { preset: days.preset } : {}),
        ...(days.periodId ? { periodId: days.periodId } : {}),
        running: days.running,
        closed: p.closed.has(spotKey(days)),
      },
      currency: c.currency,
      generatedAt: c.now.toISOString(),
      asOf: asOf.toISOString(),
      ...(e.building ? { building: { from: e.building } } : {}),
      ...(restated ? { restated } : {}),
    };
  }

  /** Days before the upgrade were calculated again with the new rules: which figures of this answer that concerns. */
  private restated(p: FigurePlan, values: readonly KpiValueView[]): Values['restated'] {
    const on = p.c.since.upgraded;
    if (!on || p.days.from >= on) return undefined;
    const node = p.subject.subject.kind === 'NODE';
    const codes = p.items
      .filter((i) => {
        const v = values.find((x) => x.code === i.kpi.code);
        // a closed week shows the value it was closed with
        if (!v || (i.main.closed && this.frozen(p, i, i.main) && v.closedValueAvailable !== false)) return false;
        const d = derive(i.version.formula, this.formulasFor(p.c, i.main));
        return d.measures.some((m) => RESTATED.has(m) || m.startsWith('outcome:')) || (node && usesTeamOfTheDay(d));
      })
      .map((i) => i.kpi.code);
    return codes.length ? { on, codes } : undefined;
  }

  /** Whose location data these cells show: the person asked for, the person of the row, or the only one behind it. */
  private noteShown(p: FigurePlan, e: Evaluated, cells: readonly Cell[], row: string | null): void {
    const { subject } = p.subject;
    const named = subject.kind === 'USER' ? subject.id : (p.filters.userId ?? row);
    for (const x of cells) {
      if (!x.people || (x.value === null && x.numerator === undefined)) continue;
      const who = named ?? x.people.one;
      if (who && who !== p.c.auth.userId) e.seen.add(who);
    }
  }

  /** One row per answer (never one per figure), in the transaction of the answer: no row, no answer. */
  async logLocation(tx: Tx, p: FigurePlan, e: Evaluated): Promise<void> {
    const people = [...e.seen].sort();
    if (!people.length) return;
    const { subject } = p.subject;
    const named = subject.kind === 'USER' ? subject.id : (p.filters.userId ?? null);
    const days = { from: p.days.from, to: p.days.to };
    await this.tracking.access(tx, p.c.auth, 'DISTANCE_VIEW', named, days, people.length, named ? [] : people);
  }
}

export type ValueOptions = {
  /** Only this figure */
  only?: string;
  /** Read only to put the rows in order: nobody sees these values, so the access log does not name their people */
  sorting?: boolean;
  /** Owners of targets: the rows are people or nodes */
  targets?: TargetRows;
  /** Rows by people: whose row it is; the total is nobody's */
  person?: (key: string) => string | null;
  /** Rows of people or nodes: the summary of an old week covers a whole person, never a row or the total of a list */
  list?: boolean;
  /** Rows are days: nothing to compare them with */
  plain?: boolean;
};
export type Evaluated = {
  groups: { items: Planned[]; asks: Ask[]; loaded: Loaded }[];
  loaded: Loaded[];
  building: IsoDay | null;
  /** People, without the caller, whose location data the answer shows (access log, §2.8b) */
  seen: Set<string>;
};

/** Measures of today that only the 15-minute step of the job brings up to date (§2.6). */
const TODAY_BY_JOB: ReadonlySet<string> = new Set([PERM.gpsTimelineView, PERM.taskView]);
/** Columns of `week_summaries` behind a KPI; the others have no closed value for such a week. */
const SUMMARY_COLUMNS: Readonly<Record<string, string>> = {
  planned_visits: 'planned',
  completed_visits: 'completed',
  missed_visits: 'missed',
  pending_visits: 'pending',
  carry_forward_count: 'carried_forward',
  unplanned_visits: 'unplanned',
  visit_adherence_pct: 'adherence_pct',
  productive_visit_pct: 'productive_pct',
  coverage_pct: 'coverage_pct',
  sales_value: 'sales',
  collection_value: 'collection',
};
/** Measures whose rule changed with Phase 11 (§2.7 "The upgrade is the one exception"). */
const RESTATED: ReadonlySet<string> = new Set([
  'coverage_due',
  'coverage_visited',
  'coverage_planned',
  'productive_visits',
  'new_customers',
  'missed_visits',
  'pending_visits',
  'carry_forward_count',
]);
/** For a node also the other figures of plans and visits: work now counts in the team of the day. */
const usesTeamOfTheDay = (d: { requires: string[] }) =>
  d.requires.some((k) => k === PERM.planView || k === PERM.visitView);

function sorted(f: KpiFormula | null): unknown {
  if (!f) return null;
  const w = (x?: Record<string, number>) => (x ? Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)) : null);
  return [f.kind, w(f.numerator), w(f.denominator), w(f.components), f.scale];
}

/** Why a figure or a point of a trend has no value. WEB_ONLY is a reason of comparisons alone: these two always count. */
const reasonOf = ({ reason }: Cell) => (reason === undefined || reason === 'WEB_ONLY' ? 'NO_BASE' : reason);

/** The one filter is this person. */
const onlyPerson = (filters: AskInput['filters'], id: string): boolean => {
  const given = Object.entries(filters ?? {}).filter(([, v]) => v !== undefined);
  return given.length === 1 && given[0]![0] === 'userId' && given[0]![1] === id;
};

/** A key of `madeAfterClosure`: the row (or TOTAL) in one closed week (also the days of its trend). */
const lateKey = (key: string, periodId: string) => `${key}|${periodId}`;
