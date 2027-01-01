import { PositionAccess } from '../../rbac/position-access.js';
import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../common/audit/audit.service.js';
import { addDays } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, type FieldIssue, invalid } from '../../common/errors/app-error.js';
import { isOverTime } from '../../common/prisma-errors.js';
import type { AppConfig } from '../../config/config.schema.js';
import { APP_CONFIG } from '../../config/config.module.js';
import type {
  ReportCell,
  ReportDefinition,
  ReportList,
  ReportResult,
  ReportRunRequest,
} from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { periodBounds } from '../../planning/period-math.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import type { Visible } from '../../rbac/scope.service.js';
import type { Viewer } from '../kpi/catalogue.js';
import { type Days, daysIn } from '../kpi/figure-period.js';
import { TOTAL } from '../kpi/figure-reader.js';
import { type FigureContext, type FigurePlan, FiguresService } from '../kpi/figures.service.js';
import {
  columnOpen,
  columnSets,
  exportKeys,
  PICKER_OF,
  pickersOf,
  type Purpose,
  refuseReport,
  ReportAccess,
  reportSets,
  withOpenOrder,
} from './report-access.js';
import { ReportDatasets } from './report-datasets.js';
import { type FigureAsk, ReportFigureRows } from './report-figure-rows.js';
import { ReportGate, RunLostError } from './report-gate.js';
import { withKpis } from './report-kpi.js';
import { type LoadedReport, ReportDefinitions, type ReportTexts } from './report-definitions.js';
import {
  addTotals,
  type ChartPoint,
  type ReportCursor,
  ReportReader,
  type HiddenWhy,
  type Sort,
  type Totals,
  addedUp,
  orderedBy,
  worse,
} from './report-reader.js';
import type {
  ChartDef,
  ColumnDef,
  DetailDef,
  FilterValues,
  RawRow,
  ReportDataset,
  ReportDef,
  ReportRun,
} from './report-types.js';

export type RunInput = z.output<typeof ReportRunRequest>;
type Answer = z.output<typeof ReportResult>;
type Cell = z.output<typeof ReportCell>;
/** A run that was checked, with everything its answer needs. */
export type PreparedRun = {
  purpose: Purpose;
  /** A file that holds only a part of the area of the screen, because the caller may export no more */
  narrower: boolean;
  run: ReportRun;
  ds: ReportDataset;
  texts: ReportTexts;
  sort: Sort;
  hiddenFields: string[];
  /** Rows behind a row (`groupKey`): the column of the row and its value, as a file names them */
  groupLine: { label: string; value: string } | null;
};
type ReportPlan = FigurePlan & { report: PreparedRun };

const PAGE_SIZES = [25, 50, 100];
/** Weeks that a file reads at once; short enough for a batch of the largest report, long enough for a small team */
const PART_WEEKS = 1;
/** Weeks that one statement adds up for the totals of a file: more do not fit into its time for every report */
const TOTAL_WEEKS = 4;
/**
 * A period in parts of whole weeks of the organization; only the first and the last part can be shorter. A report may
 * have a row per week (RPT-08): a cut one would be two rows, and a closed week would not be recognised as closed.
 */
export const partsOf = (days: Days, weeks: number, weekStart: number): Days[] => {
  const parts: Days[] = [];
  for (let { from } = days; from <= days.to;) {
    const to = addDays(periodBounds('WEEK', from, weekStart).end, 7 * (weeks - 1));
    parts.push({ from, to: to < days.to ? to : days.to });
    from = addDays(to, 1);
  }
  return parts;
};
const COMMON = ['period', 'includeInactive', ...Object.keys(PICKER_OF)];
const notFound = () => new AppError('NOT_FOUND', 'Report not found');

/** The check of the period belongs to the figures and names its fields without the `filters` of a report request. */
function inFilters(e: unknown): never {
  if (e instanceof AppError && e.code === 'VALIDATION_FAILED' && Array.isArray(e.details))
    throw invalid(
      e.message,
      (e.details as FieldIssue[]).map((x) => ({ ...x, path: `filters.${x.path}` })),
    );
  throw e;
}

/** Standard reports (PHASE11_CONTRACT §4, §8.2, module B6a): the catalogue and the run. */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly figures: FiguresService,
    private readonly definitions: ReportDefinitions,
    private readonly datasets: ReportDatasets,
    private readonly access: ReportAccess,
    private readonly reader: ReportReader,
    private readonly gate: ReportGate,
    private readonly audit: AuditService,
    private readonly figureRows: ReportFigureRows,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly positions: PositionAccess,
  ) {}

  // ───────────────────────────── the catalogue ─────────────────────────────

  async list(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
  ): Promise<z.output<typeof ReportList>> {
    const v: Viewer = { permissions: authz.permissions, modules };
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const open = (await this.definitions.load(tx)).filter(
        (r) => !r.hidden && reportSets(r.def, v, 'VIEW', r.nodeTree).sets.length > 0,
      );
      const texts = await this.texts(tx, auth, open);
      return { reports: open.map((r) => this.head(r.def, texts)), views: [] };
    });
  }

  async definition(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    code: string,
  ): Promise<z.output<typeof ReportDefinition>> {
    const v: Viewer = { permissions: authz.permissions, modules };
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const { report, open } = await this.opened(tx, auth, v, code, 'VIEW');
      const c = await this.figures.context(tx, auth, authz, modules, new Date());
      const ds = this.datasets.get(report.def.dataset);
      const def = withKpis(report.def, ds, c, { from: c.today, to: c.today }, null);
      const texts = await this.texts(tx, auth, [report]);
      const narrower = this.access.narrower(auth, report, v);
      const shape = (d: ReportDef, defaults: readonly string[]) => {
        const columns = d.columns.filter((c) => columnOpen(c, v));
        const has = new Set(columns.map((c) => c.key));
        return {
          columns: columns.map((c) => this.column(c, texts)),
          defaultColumns: defaults.filter((k) => has.has(k)),
          hiddenFields: d.columns.filter((c) => !has.has(c.key)).map((c) => texts.text(c.labels, c.term)),
          defaultSort: withOpenOrder(d, v).defaultSort,
        };
      };
      const behind = report.def.detail && detailOf(report.def, report.def.detail);
      const today = { from: c.today, to: c.today };
      const has = new Set(def.columns.filter((c) => columnOpen(c, v)).map((c) => c.key));
      return {
        ...this.head(def, texts),
        subject: subjectOf(ds),
        ...shape(def, report.defaultColumns),
        ...(narrower === null ? {} : { exportNarrower: narrower }),
        detail:
          behind && shape(withKpis(behind, this.datasets.get(behind.dataset), c, today, null), behind.defaultColumns),
        defaultPeriod: report.defaultPeriod,
        maxDays: def.maxDays,
        fileMaxDays: def.fileMaxDays,
        pickers: pickersOf(def, v),
        includeInactive: this.access.all(open) && subjectOf(ds) !== 'CUSTOMER' && subjectOf(ds) !== 'RECORD',
        // a filter by the value of a column only for whoever may see it
        filters: def.filters
          .filter((f) => !ds?.filterColumns?.[f.key] || has.has(ds.filterColumns[f.key]!))
          .map((f) => ({
            key: f.key,
            label: texts.text(f.labels, f.term),
            kind: f.kind,
            ...(f.kind === 'SELECT'
              ? {
                  options: [...texts.values(f)].map(([value, label]) => ({ value, label })),
                  ...(f.single ? { single: true as const } : {}),
                }
              : {}),
            ...(f.min === undefined ? {} : { min: f.min }),
            ...(f.max === undefined ? {} : { max: f.max }),
          })),
        pageSizes: PAGE_SIZES,
      };
    });
  }

  /**
   * The report, when the caller may open it. One that does not exist, is not available or was hidden by the organization
   * is 404 for everybody, by every way that leads to it; one that lacks a key or a module says so (403).
   */
  async opened(
    tx: Tx,
    auth: AuthContext,
    v: Viewer,
    code: string,
    purpose: Purpose,
  ): Promise<{ report: LoadedReport; open: Visible[] }> {
    const [report] = await this.definitions.load(tx, code);
    if (!report || report.hidden) throw notFound();
    const { sets, refusal } = reportSets(report.def, v, purpose, report.nodeTree);
    if (refusal) throw refuseReport(refusal);
    return { report, open: this.access.visible(auth, sets) };
  }

  /**
   * The columns and the sort of a saved request of this report that are closed to the person (G1 of the P11-B202
   * review), with their labels: a run leaves such a column out (`hiddenFields`) and refuses such a sort. The KPI columns
   * with their keys and modules as a run has them; a column the report no longer has is no part of it.
   */
  async closedParts(
    tx: Tx,
    c: FigureContext,
    code: string,
    q: { columns?: readonly string[]; sort?: { key: string } },
  ): Promise<{ columns: { key: string; label: string }[]; sort: string | null }> {
    const { report } = await this.opened(tx, c.auth, c.viewer, code, 'VIEW');
    const ds = this.datasets.get(report.def.dataset);
    const days = await this.figures.days(tx, c, { preset: report.defaultPeriod });
    const def = withKpis(report.def, ds, c, days, null);
    const texts = await this.definitions.texts(tx, c.language, [report.def]);
    const byKey = new Map(def.columns.map((x) => [x.key, x]));
    const closed = (key: string) => {
      const x = byKey.get(key);
      return x && !columnOpen(x, c.viewer) ? texts.text(x.labels, x.term) : null;
    };
    const columns = (q.columns ?? []).flatMap((key) => {
      const label = closed(key);
      return label === null ? [] : [{ key, label }];
    });
    return { columns, sort: q.sort ? closed(q.sort.key) : null };
  }

  /** The keys that a file of this report needs besides those of the screen, for the access rule of the exports (§6.6). */
  async exportKeys(tx: Tx, code: string): Promise<string[] | null> {
    const [report] = await this.definitions.load(tx, code);
    return report && !report.hidden ? exportKeys(report.def) : null;
  }

  private async texts(tx: Tx, auth: AuthContext, reports: readonly LoadedReport[]): Promise<ReportTexts> {
    return this.definitions.texts(
      tx,
      await this.figures.languageOf(tx, auth),
      reports.map((r) => r.def),
    );
  }

  private head(def: ReportDef, t: ReportTexts) {
    return {
      code: def.code,
      title: t.text(def.labels, def.term),
      description: t.text(def.descriptions) || null,
      group: { code: def.group.key, label: t.text(def.group.labels) },
    };
  }

  column(c: ColumnDef, t: ReportTexts) {
    return {
      key: c.key,
      label: t.text(c.labels, c.term),
      type: c.type,
      sortable: c.sortable === true,
      total: c.total !== undefined,
      helpText: c.help ? t.text(c.help) : null,
    };
  }

  // ───────────────────────────── the run ─────────────────────────────

  async run(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    code: string,
    input: RunInput,
  ): Promise<Answer> {
    const make = async (tx: Tx, c: FigureContext): Promise<ReportPlan> => {
      const report = await this.prepare(tx, c, code, input, 'VIEW');
      return { ...(await this.tiles(tx, c, report.run)), report };
    };
    try {
      return await this.gate.run(`${auth.tenantId}|${auth.userId}`, (signal) =>
        this.figures.answer(auth, authz, modules, make, (tx, p) => {
          signal.throwIfAborted();
          return this.answer(tx, p, input);
        }),
      );
    } catch (e) {
      if (!isOverTime(e) && !(e instanceof RunLostError)) throw e;
      throw new AppError('REPORT_TIMEOUT', 'The report took too long. Narrow the filters or export it', { code });
    }
  }

  /**
   * Every check of a run (§8.3): the report, its columns, filters and ids, in this order. An export asks here too: its rows
   * are also bound to the scopes of the export keys.
   */
  async prepare(
    tx: Tx,
    context: FigureContext,
    code: string,
    input: Omit<RunInput, 'page' | 'pageSize'>,
    purpose: Purpose,
  ): Promise<PreparedRun> {
    const { report, open } = await this.opened(tx, context.auth, context.viewer, code, purpose);
    // in a file every figure and every column needs the export keys too, not only the rows (P11-C84)
    const fileKeys = purpose === 'EXPORT' ? exportKeys(report.def) : [];
    const c = { ...context, alsoKeys: [...new Set([...context.alsoKeys, ...fileKeys])].sort() };
    const { period, includeInactive, ...rest } = input.filters;
    const issues: FieldIssue[] = [];
    // the rows behind a row: the same report with other columns
    const group = input.groupKey ?? null;
    if (group !== null && !report.def.detail)
      throw invalid('This report has no rows behind its rows', [{ path: 'groupKey', code: 'NOT_ALLOWED' }]);
    const asked = group === null ? report.def : detailOf(report.def, report.def.detail!);
    const ds = this.datasets.get(asked.dataset)!;
    const texts = await this.definitions.texts(tx, c.language, group === null ? [asked] : [asked, report.def]);
    const pickers = pickersOf(asked, c.viewer);
    const chosen = Object.entries(PICKER_OF).filter(([k]) => rest[k] !== undefined);
    for (const [k, kind] of chosen)
      if (!pickers.includes(kind)) issues.push({ path: `filters.${k}`, code: 'NOT_ALLOWED' });
    const { customerId, beatId, ...ids } = Object.fromEntries(
      chosen.filter(([, kind]) => pickers.includes(kind)).map(([k]) => [k, rest[k] as string]),
    ) as ReportRun['filters'] & { customerId?: string; beatId?: string };
    const narrow = { ...(customerId ? { customerId } : {}), ...(beatId ? { beatId } : {}) };
    await this.access.assertFilters(tx, c.auth, open, { ...ids, ...narrow }, c.today);

    const { maxDays, fileMaxDays } = report.def;
    const refuseLong = (d: Days) => {
      if (daysIn(d) > (purpose === 'EXPORT' ? fileMaxDays : maxDays))
        throw invalid('The period is too long', [
          { path: 'filters.period', code: 'OUT_OF_RANGE', params: { maxDays, fileMaxDays } },
        ]);
    };
    // first the days that were asked for: the figures refuse more than a year by themselves, without these limits
    if (period && 'from' in period) refuseLong(period);
    const days = await this.figures.days(tx, c, period ?? { preset: report.defaultPeriod }).catch(inFilters);
    refuseLong(days);
    // the facts have no beat, so with one every value is counted live and nothing comes from the closure (§4.2b)
    const closed = beatId ? null : await this.figures.closedWeek(tx, days);
    const def = withOpenOrder(withKpis(asked, ds, c, days, closed, { beatId: beatId ?? null, own: rest }), c.viewer);

    const wanted = input.columns ?? (group === null ? report.defaultColumns : asked.defaultColumns);
    const byKey = new Map(def.columns.map((x) => [x.key, x]));
    wanted.forEach((k, i) => {
      if (!byKey.has(k)) issues.push({ path: `columns.${i}`, code: 'NOT_IN_LIST', params: { list: 'columns' } });
    });
    const sort = input.sort ?? def.defaultSort;
    const sorted = byKey.get(sort.key);
    if (!sorted?.sortable) issues.push({ path: 'sort.key', code: 'NOT_IN_LIST', params: { list: 'columns' } });
    const own = this.own(def, texts, rest, issues);
    if (includeInactive && (!this.access.all(open) || ds.subject === 'CUSTOMER' || ds.subject === 'RECORD'))
      issues.push({ path: 'filters.includeInactive', code: 'NOT_ALLOWED' });
    if (issues.length) throw invalid('This report cannot be run like this', issues);

    const columns = wanted.map((k) => byKey.get(k)!);
    const shown = columns.filter((x) => columnOpen(x, c.viewer));
    // sorted by a column that is closed to the caller, its order would tell something about it
    if (!columnOpen(sorted!, c.viewer))
      throw new AppError('FORBIDDEN', 'You may not sort by this column', {
        reason: 'FIELD_NOT_ALLOWED',
        field: sort.key,
      });
    // and neither would a limit on its value
    for (const key of Object.keys(own)) {
      const field = ds.filterColumns?.[key];
      if (field && !columnOpen(byKey.get(field)!, c.viewer))
        throw new AppError('FORBIDDEN', 'You may not filter by this column', { reason: 'FIELD_NOT_ALLOWED', field });
    }
    const gates = def.columns.filter((x) => x.requires?.length && columnOpen(x, c.viewer));
    const labelled = def.columns.filter((x) => x.type === 'LABEL' || x.type === 'LABELS');
    return {
      purpose,
      narrower: purpose === 'EXPORT' && this.access.narrower(c.auth, report, c.viewer) === true,
      run: {
        def,
        c,
        days: { from: days.from, to: days.to },
        closed,
        edition: closed?.copied ? 'CLOSED' : 'LIVE',
        filters: ids,
        customerId: customerId ?? null,
        beatId: beatId ?? null,
        group,
        own,
        includeInactive: includeInactive ?? false,
        open,
        file: purpose === 'EXPORT',
        fileKeys,
        positions: await this.positions.sql(tx, c.auth),
        columnOpen: new Map(
          gates.map((x) => [
            x.key,
            this.access.visible(
              c.auth,
              columnSets(x, c.viewer).map((keys) => [...keys, ...fileKeys]),
            ),
          ]),
        ),
        columns: shown,
        lists: new Map(labelled.map((x) => [x.key, texts.values(x)])),
        // the screen reads them again in the state of its answer (`answer`); the batches of a file prepare anew
        ...(purpose === 'EXPORT'
          ? { areas: await this.reader.areas(tx, { filters: ids, days: { from: days.from, to: days.to } }, c.today) }
          : {}),
        needs: new Set([
          ...orderedBy(def, ds, sort),
          ...addedUp(shown),
          ...(def.chart ? [def.chart.by, ...def.chart.series] : []),
          // rows made of other rows need what these are made of
          ...(ds.groups?.of.columns ?? []),
        ]),
        ready: await this.reader.structureReady(tx, { filters: ids }),
      },
      ds,
      texts,
      sort,
      hiddenFields: columns.filter((x) => !shown.includes(x)).map((x) => texts.text(x.labels, x.term)),
      groupLine: group === null ? null : groupLineOf(report.def, texts, group),
    };
  }

  private own(def: ReportDef, texts: ReportTexts, rest: Record<string, unknown>, issues: FieldIssue[]): FilterValues {
    const out: FilterValues = {};
    for (const [key, v] of Object.entries(rest)) {
      if (COMMON.includes(key) || v === undefined) continue;
      const path = `filters.${key}`;
      const f = def.filters.find((x) => x.key === key);
      if (!f) issues.push({ path, code: 'NOT_ALLOWED' });
      else if (f.kind === 'BOOLEAN') {
        if (typeof v === 'boolean') out[key] = v;
        else issues.push({ path, code: 'INVALID' });
      } else if (f.kind === 'NUMBER') {
        const [min, max] = [f.min ?? 0, f.max ?? 1_000_000];
        if (typeof v === 'number' && f.whole && !Number.isInteger(v)) issues.push({ path, code: 'INVALID' });
        else if (typeof v === 'number' && v >= min && v <= max) out[key] = v;
        else issues.push({ path, code: 'OUT_OF_RANGE', params: { min, max } });
      } else {
        const codes = texts.values(f);
        const list = Array.isArray(v) ? v : [v];
        if (f.single && list.length > 1) issues.push({ path, code: 'OUT_OF_RANGE', params: { max: 1 } });
        else if (list.every((x): x is string => typeof x === 'string' && codes.has(x))) out[key] = list;
        else issues.push({ path, code: 'NOT_IN_LIST', params: { list: f.list ?? f.workflow ?? f.texts ?? key } });
      }
    }
    return out;
  }

  /** The figures above the report, asked for exactly as POST /kpis/values does; none when the caller has none of them. */
  private async tiles(tx: Tx, c: FigureContext, run: ReportRun): Promise<FigurePlan> {
    const known = new Set(c.kpis.map((k) => k.code));
    const codes = run.def.tiles.filter((k) => known.has(k)).slice(0, 4);
    const days = { ...run.days, ...(await this.figures.days(tx, c, run.days)) };
    if (codes.length)
      try {
        return await this.figures.plan(tx, c, { codes, period: run.days, filters: run.filters }, {}).catch((e) => {
          // only my own figures are open and I chose myself: they are the figures of a person, which take no filter
          const { userId, ...others } = run.filters;
          const mine = userId === c.auth.userId && !Object.values(others).some((x) => x !== undefined);
          if (!mine || !(e instanceof AppError) || e.code !== 'VALIDATION_FAILED') throw e;
          return this.figures.plan(tx, c, { codes, period: run.days, subject: { kind: 'ME' } }, {});
        });
      } catch (e) {
        if (!(e instanceof AppError) || e.code !== 'NOT_FOUND') throw e;
      }
    return {
      c,
      days,
      // still asked, so that a week closed in the meantime plans the report again
      asked: [days],
      closed: await this.figures.closedWeeks(tx, [days]),
      subject: { subject: { kind: 'ORG' }, view: { kind: 'ORG' }, own: false },
      filters: run.filters,
      items: [],
      omitted: [],
    };
  }

  private async answer(tx: Tx, p: ReportPlan, input: RunInput): Promise<Answer> {
    await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(this.config.REPORT_TIMEOUT_MS)}, true)`;
    // the plan may be older than this state of the database: its clock is the one of the answer, and its places are read now
    const asked = { ...p.report.run, c: p.c };
    const report = { ...p.report, run: { ...asked, areas: await this.reader.areas(tx, asked, p.c.today) } };
    const { run, ds, texts, sort } = report;
    if (ds.breakdown || ds.pages) return this.figureAnswer(tx, p, report, input);
    const rows = await this.reader.rows(tx, run, ds, input.q);
    const drawn = this.chartOf(run);
    const { totals, ...page } = await this.reader.read(tx, run, ds, rows, {
      sort,
      limit: input.pageSize,
      offset: (input.page - 1) * input.pageSize,
      chart: drawn,
      people: run.columns.some((c) => c.kpi && c.total),
    });
    const cells = await this.cells(tx, report, page.rows);
    const kpis = await this.kpiTotals(tx, report, page.people);
    const incomplete = worse([await this.reader.incomplete(tx, run, ds, input.q), totals.unsure]);
    const moved = await this.reader.structureChanged(tx, run, ds);
    const e = await this.figures.evaluate(tx, p, null);
    const tiles = p.items.length ? (await this.figures.values(tx, p, e, [TOTAL])).get(TOTAL)! : [];
    const head = await this.figures.head(tx, p, e, tiles);
    // whose location data this answer shows: the rows of this page, and a total that comes from one person
    const me = run.c.auth.userId;
    const located = this.reader.usedColumns(run, ds, sort).filter((c) => this.reader.isLocation(run, c));
    for (const r of page.rows)
      if (
        r.userId &&
        r.userId !== me &&
        located.some((c) => ['person', 'day'].includes(c.key) || (r.values[c.key] ?? null) !== null)
      )
        e.seen.add(r.userId);
    for (const id of [...totals.behind, ...kpis.behind]) e.seen.add(id);
    const chart = drawn && this.chart(report, drawn, page.points);
    for (const id of chart?.behind ?? []) e.seen.add(id);
    await this.figures.logLocation(tx, p, e);
    if (input.page === 1)
      await this.audit.record(tx, {
        tenantId: run.c.auth.tenantId,
        actorUserId: me,
        action: 'report.viewed',
        entity: 'report',
        entityId: run.def.code,
        metadata: {
          code: run.def.code,
          filters: { ...input.filters, period: run.days },
          ...(run.group === null ? {} : { groupKey: run.group }),
          rowCount: totals.count,
        },
      });
    const ignored = this.ignoredByTiles(run);
    const why = await this.reader.hiddenPeople(tx, run, ds);
    const hidden = why.length > 0 || totals.hidden || kpis.hidden || tiles.some((t) => t.hiddenPeople);
    return {
      code: run.def.code,
      title: texts.text(run.def.labels, run.def.term),
      subject: subjectOf(ds),
      period: run.days,
      currency: run.c.currency,
      columns: run.columns.map((c) => this.column(c, texts)),
      rows: cells,
      totals: this.totalCells(run, totals, kpis),
      tiles,
      ...(tiles.length && ignored.length ? { tilesIgnore: ignored } : {}),
      chart: chart && chart.shown,
      pagination: { page: input.page, pageSize: input.pageSize, total: totals.count },
      generatedAt: head.generatedAt,
      // rows read from the records themselves are of this moment; figures may still wait for a change
      asOf: ds.figures || p.items.length ? head.asOf : head.generatedAt,
      ...(hidden ? { hiddenPeople: true as const } : {}),
      ...(why.length ? { hiddenPeopleWhy: why } : {}),
      ...(report.hiddenFields.length ? { hiddenFields: report.hiddenFields } : {}),
      ...(moved ? { structureChangedSinceClosure: true as const } : {}),
      ...(incomplete ? { incomplete } : {}),
    };
  }

  /**
   * A report whose rows are the breakdown of the figures (RPT-14, 16, 17, §4.2c) or the achievement route (RPT-23):
   * rows, totals and `hiddenPeople` come from it, the figures above and the record of the view as for every report. No
   * chart.
   */
  private async figureAnswer(tx: Tx, p: ReportPlan, report: PreparedRun, input: RunInput): Promise<Answer> {
    const { run, ds, texts } = report;
    const f = await this.pageOf(tx, report, { q: input.q, page: input.page, pageSize: input.pageSize });
    const e = await this.figures.evaluate(tx, p, null);
    const tiles = p.items.length ? (await this.figures.values(tx, p, e, [TOTAL])).get(TOTAL)! : [];
    const head = await this.figures.head(tx, p, e, tiles);
    await this.figures.logLocation(tx, p, e);
    if (input.page === 1)
      await this.audit.record(tx, {
        tenantId: run.c.auth.tenantId,
        actorUserId: run.c.auth.userId,
        action: 'report.viewed',
        entity: 'report',
        entityId: run.def.code,
        metadata: { code: run.def.code, filters: { ...input.filters, period: run.days }, rowCount: f.total },
      });
    const hidden = f.hidden || tiles.some((t) => t.hiddenPeople);
    const ignored = this.ignoredByTiles(run);
    return {
      code: run.def.code,
      title: texts.text(run.def.labels, run.def.term),
      subject: subjectOf(ds),
      period: run.days,
      currency: run.c.currency,
      columns: run.columns.map((c) => this.column(c, texts)),
      rows: f.rows,
      totals: f.totals,
      tiles,
      ...(tiles.length && ignored.length ? { tilesIgnore: ignored } : {}),
      chart: null,
      pagination: { page: input.page, pageSize: input.pageSize, total: f.total },
      generatedAt: head.generatedAt,
      asOf: f.asOf < head.asOf ? f.asOf : head.asOf,
      ...(hidden ? { hiddenPeople: true as const } : {}),
      ...(f.incomplete ? { incomplete: f.incomplete } : {}),
      ...(report.hiddenFields.length ? { hiddenFields: report.hiddenFields } : {}),
    };
  }

  /**
   * The figures of the whole period know nothing of the filters that only this report has; one with a single choice says
   * how the rows are cut and leaves nobody out.
   */
  private ignoredByTiles(run: ReportRun): string[] {
    return [
      ...Object.keys(run.own).filter((k) => !run.def.filters.find((f) => f.key === k)?.single),
      ...(run.customerId ? ['customerId'] : []),
      ...(run.beatId ? ['beatId'] : []),
    ];
  }

  /** A page of a report whose rows are another answer: the breakdown of the figures, or the dataset's own (`pages`). */
  private pageOf(tx: Tx, report: PreparedRun, o: FigureAsk) {
    return report.ds.pages ? report.ds.pages(tx, report, o) : this.figureRows.page(tx, report, o);
  }

  /**
   * The number of rows of a file whose rows are figures: they are no statement that could be counted. null = the rows of
   * this report are one (`ReportReader.rows`).
   */
  async figureCount(tx: Tx, report: PreparedRun, o: { q?: string }): Promise<number | null> {
    const { ds } = forFile(report);
    if (ds.pages) return (await ds.pages(tx, report, { q: o.q, pageSize: 0, file: { after: null } })).total;
    return ds.breakdown ? this.figureRows.count(tx, report, o.q) : null;
  }

  /**
   * How a file of this run is read (B7b). Every batch makes its rows again, so a long period is cut into its
   * weeks, one behind the other in the order of the file. That needs an order by day: another one is kept only when the
   * whole period is one part, otherwise the file has the order of the report (`reordered`). The parts depend on nothing
   * but the run, so they are the same after a restart. `narrower`: the file says that it holds only the area that the
   * person may export.
   */
  file(report: PreparedRun): { report: PreparedRun; parts: Days[]; reordered: boolean; narrower: boolean } {
    const { run, narrower } = forFile(report);
    const byDay = run.def.defaultSort;
    if (byDay.key !== 'day' || daysIn(run.days) <= 7 * PART_WEEKS)
      return { report, parts: [run.days], reordered: false, narrower };
    const reordered = report.sort.key !== 'day';
    const sort = reordered ? byDay : report.sort;
    const parts = partsOf(run.days, PART_WEEKS, run.c.weekStart);
    return { report: { ...report, sort }, parts: sort.dir === 'DESC' ? parts.reverse() : parts, reordered, narrower };
  }

  /**
   * The totals of a file: those of the screen, with the people whose location data is in them (`behind`), everybody whose
   * records are in them (`people`), and what the screen says about rows that are missing. A long period of rows by day is
   * added up in parts, each in its own statement; a total that is no sum (a percentage of the rows) needs all of them at
   * once.
   */
  async totals(tx: Tx, report: PreparedRun, o: { q?: string }) {
    const { run, ds } = forFile(report);
    await this.whole(tx, run, ds);
    if (ds.breakdown || ds.pages) {
      const f = await this.pageOf(tx, report, { q: o.q, pageSize: 0, file: { after: null } });
      const open = (user: Prisma.Sql) => this.access.person(run.open, user, run.c.today);
      const reasons = Object.values(f.totals.reasons ?? {});
      return {
        ...f.totals,
        count: f.total,
        // figures of a closed week are read by the paths stored with them (P11-B100): no row moved since
        structureChanged: false,
        hidden: f.hidden,
        // the figures say that somebody is missing, not why: unknown, not "nobody"
        hiddenWhy: f.hidden ? null : ([] as HiddenWhy[]),
        // each cell carries its own reason; the totals line says the worse of its figures
        incomplete: worse([...reasons.filter((r) => r === 'BUILDING' || r === 'RETENTION'), f.incomplete]),
        // a node figure names nobody: the people whose work is in it are noted beside the nodes (§6.6)
        people: ds.pages ? ((await ds.behind?.(tx, report, o)) ?? []) : await this.figureRows.people(tx, report, open),
        behind: f.located ?? [],
      };
    }
    const sums = run.def.defaultSort.key === 'day' && !run.columns.some((c) => c.total === 'OWN');
    const parts = [];
    for (const days of sums ? partsOf(run.days, TOTAL_WEEKS, run.c.weekStart) : [run.days]) {
      const part = { ...run, days };
      parts.push(await this.reader.totals(tx, part, ds, await this.reader.rows(tx, part, ds, o.q)));
    }
    const totals = addTotals(parts);
    const kpis = await this.kpiTotals(tx, report, totals.people);
    const hiddenWhy = await this.reader.hiddenPeople(tx, run, ds);
    return {
      ...this.totalCells(run, totals, kpis),
      count: totals.count,
      /** The file says so, as the screen does (`structureChangedSinceClosure`) */
      structureChanged: await this.reader.structureChanged(tx, run, ds),
      hidden: hiddenWhy.length > 0 || totals.hidden || kpis.hidden,
      hiddenWhy,
      incomplete: worse([await this.reader.incomplete(tx, run, ds, o.q), totals.unsure]),
      people: totals.people,
      behind: [...new Set([...totals.behind, ...kpis.behind])],
    };
  }

  /**
   * On the screen a report may say that some of its rows are still being prepared. A file is read later, without that
   * note: it is made when its days are ready (the caller repeats after REPORT_BUILDING), never with holes.
   */
  private async whole(tx: Tx, run: ReportRun, ds: ReportDataset): Promise<void> {
    if (await ds.waits?.(run, tx))
      throw new AppError('REPORT_BUILDING', 'The days of this report are still being prepared', { code: run.def.code });
  }

  private totalCells(run: ReportRun, totals: Totals, kpis: Pick<Totals, 'values' | 'reasons' | 'changed'>) {
    const own = run.columns.flatMap((c) => {
      const v = totals.values[c.key];
      return v === undefined ? [] : [[c.key, v === null ? null : decimal(c.type, v)] as const];
    });
    return {
      cells: { ...Object.fromEntries(own), ...kpis.values },
      ...reasonsOf({ ...totals.reasons, ...kpis.reasons }),
      ...(totals.changed || kpis.changed ? { changedSinceClosure: true as const } : {}),
    };
  }

  /**
   * The next rows of a run in its order, for a file (B7b): the same rows, columns, order and rights as the screen, by
   * keyset; `part` = one of the parts of `file`. Only the days that are read get fewer: edition, rights and clock stay
   * those of the run. The caller asks `prepare` again for every batch, so a right that was taken away ends the file.
   */
  async batch(
    tx: Tx,
    report: PreparedRun,
    o: { q?: string; part?: Days; after: ReportCursor | null; limit: number },
  ): Promise<{
    rows: Answer['rows'];
    /** Whose rows these are, as the rows are opened (`subject`): people, or customers */
    subject: RowSubject;
    userIds: string[];
    customerIds: string[];
    /** Rows that are nodes */
    nodeIds?: string[];
    /** Rows of figures: whose location data they show. Without it: that of the people of the rows */
    located?: string[];
    next: ReportCursor | null;
  }> {
    const { run: base } = forFile(report);
    const { ds } = report;
    // a batch is only in order: the totals of a file are asked for on their own
    const needs = new Set([...orderedBy(base.def, ds, report.sort), ...(ds.groups?.of.columns ?? [])]);
    const run = { ...base, days: o.part ?? base.days, needs };
    await this.whole(tx, run, ds);
    if (ds.breakdown || ds.pages) {
      const f = await this.pageOf(tx, report, { q: o.q, pageSize: o.limit, file: { after: o.after } });
      return {
        rows: f.rows,
        subject: subjectOf(ds),
        userIds: f.userIds,
        customerIds: [],
        nodeIds: f.nodeIds,
        located: f.located ?? [],
        next: f.next ?? null,
      };
    }
    const rows = await this.reader.rows(tx, run, ds, o.q);
    const page = await this.reader.page(tx, run, ds, rows, {
      sort: report.sort,
      limit: o.limit,
      after: o.after,
    });
    // a row of a group is no person's: the people are those of the rows it is made of (all of this part)
    const people = ds.groups
      ? await this.reader.people(tx, await this.reader.rows(tx, run, ds.groups.of, o.q))
      : page.rows.flatMap((r) => r.userId ?? []);
    const cells = await this.cells(tx, report, page.rows);
    // records say themselves whose they are, with what `cells` has read for them
    if (ds.subject === 'RECORD') return { rows: cells, subject: 'RECORD', ...ds.subjects(page.rows), next: page.next };
    return {
      rows: cells,
      subject: subjectOf(ds),
      userIds: [...new Set(people)],
      customerIds: [...new Set(page.rows.flatMap((r) => r.customer?.id ?? []))],
      next: page.next,
    };
  }

  // ───────────────────────────── cells ─────────────────────────────

  private async cells(tx: Tx, report: PreparedRun, rows: RawRow[]): Promise<Answer['rows']> {
    const { run, ds } = report;
    if (!rows.length) return [];
    if (ds.late && run.columns.some((c) => ds.lateColumns?.includes(c.key))) {
      const closed = rows.map((r) => ds.lateColumns!.filter((k) => r.reasons[k] === 'SCOPE'));
      await ds.late(run, tx, rows);
      // what is closed to the caller stays closed, whatever was read for the row
      rows.forEach((r, i) => {
        for (const k of closed[i]!) {
          r.values[k] = null;
          r.reasons[k] = 'SCOPE';
        }
      });
    }
    await this.kpiCells(tx, report, rows);
    const nodes = run.columns.some((c) => c.type === 'PERSON')
      ? await this.reader.nodes(tx, run, rows)
      : new Map<string, string>();
    return rows.map((r) => ({
      key: r.key,
      cells: Object.fromEntries(run.columns.map((c) => [c.key, this.cell(run, c, r, nodes)])),
      ...reasonsOf(Object.fromEntries(Object.entries(r.reasons).filter(([k]) => run.columns.some((c) => c.key === k)))),
      ...(r.changed ? { changedSinceClosure: true as const } : {}),
    }));
  }

  private cell(run: ReportRun, c: ColumnDef, r: RawRow, nodes: ReadonlyMap<string, string>): Cell {
    const coded = (code: string) => ({ code, label: run.lists.get(c.key)?.get(code) ?? code });
    if (c.type === 'PERSON')
      return {
        id: r.userId!,
        code: (r.values.__code as string | null) ?? null,
        name: r.values.__name as string,
        node: nodes.get(`${r.userId}|${r.placeDay ?? r.day}`) ?? null,
        ...(r.values.__inactive === true ? { inactive: true as const } : {}),
      };
    if (c.type === 'CUSTOMER') return r.customer;
    // §4.2d: metres as the caller may see them; `over` from the source (`__<key>_over`)
    if (c.type === 'METERS') {
      const m = r.values[c.key] as Num | null | undefined;
      if (m === null || m === undefined) return null;
      return {
        value: decimal(c.type, m),
        ...(r.values[`__${c.key}_over`] === true ? { over: true as const } : {}),
      };
    }
    const v = c.key === 'day' ? r.day : r.values[c.key];
    if (c.type === 'LABELS') return ((v as string[] | null | undefined) ?? []).map(coded);
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return c.type === 'DATE' ? v.toISOString().slice(0, 10) : v.toISOString();
    if (c.type === 'LABEL') return coded(v as string);
    if (c.type === 'BOOLEAN') return v === true;
    return c.type === 'TEXT' || c.type === 'DATE' ? (v as string) : decimal(c.type, v as Num);
  }

  // ───────────────────────────── KPI columns: only from the figures service ─────────────────────────────

  /** Rows of the same days are calculated together, for the people of the page. */
  private async kpiCells(tx: Tx, { run, ds }: PreparedRun, rows: RawRow[]): Promise<void> {
    const columns = run.columns.filter((c) => c.kpi);
    if (!columns.length) return;
    const people = [...new Set(rows.map((r) => r.userId!))];
    const open = new Map<string, ReadonlySet<string>>();
    for (const c of columns) open.set(c.key, await this.reader.openTo(tx, run, c.key, people));
    const groups = new Map<string, { days: Days; rows: RawRow[] }>();
    for (const r of rows) {
      const days = ds.daysOf?.(run, r) ?? { from: r.day, to: r.day };
      const key = `${days.from}|${days.to}`;
      const g = groups.get(key) ?? { days, rows: [] };
      g.rows.push(r);
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      const ids = [...new Set(g.rows.map((r) => r.userId!))];
      const values = await this.kpis(tx, run, columns, g.days, ids, ids);
      for (const r of g.rows)
        for (const c of columns) {
          if (!open.get(c.key)!.has(r.userId!)) {
            r.values[c.key] = null;
            r.reasons[c.key] = 'SCOPE';
            continue;
          }
          const v = values.get(r.userId!)?.find((x) => x.code === c.kpi);
          r.values[c.key] = v?.value ?? null;
          if (v?.reason) r.reasons[c.key] = v.reason;
          // the source had no value here and said why; the figure has one
          else if (v) delete r.reasons[c.key];
          r.changed ||= v?.changedSinceClosure === true;
        }
    }
  }

  /** `ids`: everybody with a row. */
  private async kpiTotals(tx: Tx, { run }: PreparedRun, ids: string[]) {
    const columns = run.columns.filter((c) => c.kpi && c.total);
    const out = {
      values: {} as Record<string, string | null>,
      reasons: {} as Record<string, string>,
      hidden: false,
      changed: false,
      behind: [] as string[],
    };
    for (const c of columns) {
      const open = [...(await this.reader.openTo(tx, run, c.key, ids))];
      const v = open.length
        ? (await this.kpis(tx, run, [c], run.days, open, [TOTAL])).get(TOTAL)?.find((x) => x.code === c.kpi)
        : undefined;
      out.values[c.key] = v?.value ?? null;
      out.hidden ||= open.length < ids.length;
      out.changed ||= v?.changedSinceClosure === true;
      if (!v || v.reason) out.reasons[c.key] = v?.reason ?? (ids.length && !open.length ? 'SCOPE' : 'NO_BASE');
      const others = open.filter((id) => id !== run.c.auth.userId);
      if (v?.value && others.length === 1 && this.reader.isLocation(run, c)) out.behind.push(others[0]!);
    }
    return out;
  }

  /** The people were checked by the report, so the figures are asked for them as rows of the organization. */
  private async kpis(tx: Tx, run: ReportRun, columns: readonly ColumnDef[], days: Days, ids: string[], keys: string[]) {
    const { viewer } = run.c;
    const c: FigureContext = {
      ...run.c,
      // `report.data.view` stands in place of the view keys of this report, for its columns as well (§4.1)
      viewer: { ...viewer, permissions: { has: (k) => viewer.permissions.has(k) || run.def.viewKeys.includes(k) } },
    };
    const plan = await this.figures.plan(
      tx,
      c,
      { codes: [...new Set(columns.map((x) => x.kpi!))], subject: { kind: 'ORG' }, filters: run.filters, period: days },
      { opening: { visible: run.open[0]!, limit: null } },
    );
    const e = await this.figures.evaluate(tx, plan, { by: 'USER', ids });
    return this.figures.values(tx, plan, e, keys, { list: true, person: (key) => key || null });
  }

  // ───────────────────────────── chart ─────────────────────────────

  /** The chart of the report without the lines of columns that the caller may not see. */
  private chartOf(run: ReportRun): ChartDef | null {
    const { chart } = run.def;
    const series = chart?.series.filter((k) => {
      const c = run.def.columns.find((x) => x.key === k);
      return k === 'count' || (!!c && columnOpen(c, run.c.viewer));
    });
    return chart && series?.length ? { ...chart, series } : null;
  }

  private chart({ run, texts }: PreparedRun, chart: ChartDef, points: ChartPoint[]) {
    const { series } = chart;
    const order = [...(run.lists.get(chart.by)?.keys() ?? [])];
    const place = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
    const types = series.map((k) => run.def.columns.find((x) => x.key === k)?.type ?? 'COUNT');
    const label = (key: string) => (chart.by === 'DAY' ? key : (run.lists.get(chart.by)?.get(key) ?? key));
    const shown = {
      kind: chart.kind,
      series: series.map((k) => {
        const c = run.def.columns.find((x) => x.key === k);
        return { key: k, label: c ? texts.text(c.labels, c.term) : k, type: c?.type ?? ('COUNT' as const) };
      }),
      // codes in the order of their list, days as they come
      points: (chart.by === 'DAY' ? points : points.sort((a, b) => place(a.key) - place(b.key))).map((x) => ({
        key: x.key,
        label: label(x.key),
        values: x.values.map((v, i) => v && decimal(types[i]!, v)),
      })),
    };
    // a point that comes from one other person shows that person's movement
    return { shown, behind: points.flatMap((x) => (x.behind?.length === 1 ? x.behind : [])) };
  }
}

/** A run of the screen may show more than a file may hold. */
const forFile = (report: PreparedRun): PreparedRun => {
  if (report.purpose !== 'EXPORT') throw new Error('This run was not prepared for a file');
  return report;
};
/** The row a file behind a row was made from: the first column of the report and the row's value in it. */
function groupLineOf(def: ReportDef, texts: ReportTexts, key: string): { label: string; value: string } {
  const col = def.columns.find((x) => x.key === def.defaultColumns[0]) ?? def.columns[0];
  if (!col) return { label: key, value: key };
  return { label: texts.text(col.labels, col.term) || col.key, value: texts.values(col).get(key) ?? key };
}

export type RowSubject = 'PERSON' | 'CUSTOMER' | 'NODE' | 'GROUP' | 'RECORD';
/** Whose rows a report has: they open its rows (files are checked by them) */
export const subjectOf = (ds: ReportDataset | undefined): RowSubject =>
  ds?.groups ? 'GROUP' : (ds?.subject ?? 'PERSON');

/** The rows behind a row (§4.2a): no figures and no chart, those of the report itself stand above them. */
const detailOf = (def: ReportDef, d: DetailDef): ReportDef => ({ ...def, ...d, tiles: [], chart: null });

type Num = string | number | bigint | Prisma.Decimal;
/** Counts and minutes are whole, everything else has two decimals like the figures (§2.5), ties away from zero. */
const decimal = (t: ColumnDef['type'], v: Num): string =>
  new Prisma.Decimal(v.toString()).toFixed(t === 'COUNT' || t === 'DURATION' ? 0 : 2);

type Reason = NonNullable<Answer['totals']['reasons']>[string];
const reasonsOf = (r: Record<string, string>) =>
  Object.keys(r).length ? { reasons: r as Record<string, Reason> } : {};
