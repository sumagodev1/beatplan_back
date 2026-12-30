import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../common/audit/audit.service.js';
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
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import type { Visible } from '../../rbac/scope.service.js';
import type { Viewer } from '../kpi/catalogue.js';
import { type Days, daysIn } from '../kpi/figure-period.js';
import { TOTAL } from '../kpi/figure-reader.js';
import { type FigureContext, type FigurePlan, FiguresService } from '../kpi/figures.service.js';
import { columnOpen, refuseReport, ReportAccess, reportSets } from './report-access.js';
import { ReportDatasets } from './report-datasets.js';
import { ReportGate, RunLostError } from './report-gate.js';
import { withKpis } from './report-kpi.js';
import { type LoadedReport, ReportDefinitions, ReportTexts } from './report-definitions.js';
import { type ChartPoint, type ReportCursor, ReportReader, type Sort } from './report-reader.js';
import type { ChartDef, ColumnDef, FilterValues, RawRow, ReportDataset, ReportDef, ReportRun } from './report-types.js';

export type RunInput = z.output<typeof ReportRunRequest>;
type Answer = z.output<typeof ReportResult>;
type Cell = z.output<typeof ReportCell>;
/** A run that was checked, with everything its answer needs. */
export type PreparedRun = { run: ReportRun; ds: ReportDataset; texts: ReportTexts; sort: Sort; hiddenFields: string[] };
type ReportPlan = FigurePlan & { report: PreparedRun };

const PAGE_SIZES = [25, 50, 100];
const COMMON = ['period', 'nodeId', 'territoryNodeId', 'teamId', 'userId', 'includeInactive'];
const notFound = () => new AppError('NOT_FOUND', 'Report not found');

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
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  // ───────────────────────────── the catalogue ─────────────────────────────

  async list(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
  ): Promise<z.output<typeof ReportList>> {
    const v: Viewer = { permissions: authz.permissions, modules };
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const open = (await this.definitions.load(tx)).filter((r) => !r.hidden && reportSets(r.def, v).sets.length > 0);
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
      const { report, open } = await this.opened(tx, auth, v, code);
      const c = await this.figures.context(tx, auth, authz, modules, new Date());
      const ds = this.datasets.get(report.def.dataset);
      const def = withKpis(report.def, ds, c, { from: c.today, to: c.today }, null);
      const texts = await this.texts(tx, auth, [report]);
      const columns = def.columns.filter((c) => columnOpen(c, v));
      const has = new Set(columns.map((c) => c.key));
      return {
        ...this.head(def, texts),
        columns: columns.map((c) => this.column(c, texts)),
        defaultColumns: report.defaultColumns.filter((k) => has.has(k)),
        hiddenFields: def.columns.filter((c) => !has.has(c.key)).map((c) => texts.text(c.labels, c.term)),
        defaultSort: def.defaultSort,
        defaultPeriod: report.defaultPeriod,
        maxDays: def.maxDays,
        fileMaxDays: def.fileMaxDays,
        pickers: def.pickers,
        includeInactive: this.access.all(open),
        // a filter by the value of a column only for whoever may see it
        filters: def.filters
          .filter((f) => !ds?.filterColumns?.[f.key] || has.has(ds.filterColumns[f.key]!))
          .map((f) => ({
            key: f.key,
            label: texts.text(f.labels, f.term),
            kind: f.kind,
            ...(f.kind === 'SELECT'
              ? { options: [...texts.values(f)].map(([value, label]) => ({ value, label })) }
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
  async opened(tx: Tx, auth: AuthContext, v: Viewer, code: string): Promise<{ report: LoadedReport; open: Visible[] }> {
    const [report] = await this.definitions.load(tx, code);
    if (!report || report.hidden) throw notFound();
    const { sets, refusal } = reportSets(report.def, v);
    if (refusal) throw refuseReport(refusal);
    return { report, open: this.access.visible(auth, sets) };
  }

  private async texts(tx: Tx, auth: AuthContext, reports: readonly LoadedReport[]): Promise<ReportTexts> {
    return ReportTexts.load(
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
      const report = await this.prepare(tx, c, code, input);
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

  /** Every check of a run (§8.3): the report, its columns, filters and ids, in this order. An export asks here too. */
  async prepare(
    tx: Tx,
    c: FigureContext,
    code: string,
    input: Omit<RunInput, 'page' | 'pageSize'>,
  ): Promise<PreparedRun> {
    const { report, open } = await this.opened(tx, c.auth, c.viewer, code);
    const ds = this.datasets.get(report.def.dataset)!;
    const texts = await ReportTexts.load(tx, c.language, [report.def]);
    const { period, includeInactive, ...rest } = input.filters;
    const ids = Object.fromEntries(
      COMMON.filter((k) => k.endsWith('Id') && rest[k] !== undefined).map((k) => [k, rest[k]]),
    ) as ReportRun['filters'];
    await this.access.assertFilters(tx, c.auth, open, ids, c.today);

    const days = await this.figures.days(tx, c, period ?? { preset: report.defaultPeriod });
    const { maxDays, fileMaxDays } = report.def;
    if (daysIn(days) > maxDays)
      throw invalid('The period is too long', [
        { path: 'filters.period', code: 'OUT_OF_RANGE', params: { maxDays, fileMaxDays } },
      ]);
    const closed = await this.figures.closedWeek(tx, days);
    const def = withKpis(report.def, ds, c, days, closed);

    const issues: FieldIssue[] = [];
    const wanted = input.columns ?? report.defaultColumns;
    const byKey = new Map(def.columns.map((x) => [x.key, x]));
    wanted.forEach((k, i) => {
      if (!byKey.has(k)) issues.push({ path: `columns.${i}`, code: 'NOT_IN_LIST', params: { list: 'columns' } });
    });
    const sort = input.sort ?? def.defaultSort;
    const sorted = byKey.get(sort.key);
    if (!sorted?.sortable) issues.push({ path: 'sort.key', code: 'NOT_IN_LIST', params: { list: 'columns' } });
    const own = this.own(def, texts, rest, issues);
    if (includeInactive && !this.access.all(open))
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
      run: {
        def,
        c,
        days: { from: days.from, to: days.to },
        closed,
        edition: closed?.copied ? 'CLOSED' : 'LIVE',
        filters: ids,
        own,
        includeInactive: includeInactive ?? false,
        open,
        columnOpen: new Map(gates.map((x) => [x.key, this.access.figures.scope.visible(c.auth, x.requires!, 'all')])),
        columns: shown,
        lists: new Map(labelled.map((x) => [x.key, texts.values(x)])),
        areas: await this.reader.areas(tx, { filters: ids, days: { from: days.from, to: days.to } }, c.today),
        ready: await this.reader.structureReady(tx, { filters: ids }),
      },
      ds,
      texts,
      sort,
      hiddenFields: columns.filter((x) => !shown.includes(x)).map((x) => texts.text(x.labels, x.term)),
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
        if (typeof v === 'number' && v >= min && v <= max) out[key] = v;
        else issues.push({ path, code: 'OUT_OF_RANGE', params: { min, max } });
      } else {
        const codes = texts.values(f);
        const list = Array.isArray(v) ? v : [v];
        if (list.every((x): x is string => typeof x === 'string' && codes.has(x))) out[key] = list;
        else issues.push({ path, code: 'NOT_IN_LIST', params: { list: f.list ?? key } });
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
        return await this.figures.plan(tx, c, { codes, period: run.days, filters: run.filters }, {});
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
    // the plan may be older than this state of the database: its clock is the one of the answer
    const report = { ...p.report, run: { ...p.report.run, c: p.c } };
    const { run, ds, texts, sort } = report;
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
    const gaps = [await this.reader.incomplete(tx, run, ds, input.q), totals.unsure];
    // what is gone wins over what is still coming
    const incomplete = gaps.includes('RETENTION') ? 'RETENTION' : (gaps[0] ?? gaps[1]);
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
        metadata: { code: run.def.code, filters: { ...input.filters, period: run.days }, rowCount: totals.count },
      });
    const why = await this.reader.hiddenPeople(tx, run, ds);
    const hidden = why.length > 0 || totals.hidden || kpis.hidden || tiles.some((t) => t.hiddenPeople);
    return {
      code: run.def.code,
      title: texts.text(run.def.labels, run.def.term),
      period: run.days,
      currency: run.c.currency,
      columns: run.columns.map((c) => this.column(c, texts)),
      rows: cells,
      totals: {
        cells: {
          ...Object.fromEntries(
            run.columns.flatMap((c) => {
              const v = totals.values[c.key];
              return v === undefined ? [] : [[c.key, v === null ? null : decimal(c.type, v)] as const];
            }),
          ),
          ...kpis.values,
        },
        ...reasonsOf({ ...totals.reasons, ...kpis.reasons }),
      },
      tiles,
      chart: chart && chart.shown,
      pagination: { page: input.page, pageSize: input.pageSize, total: totals.count },
      generatedAt: head.generatedAt,
      // rows read from the records themselves are of this moment; figures may still wait for a change
      asOf: ds.figures || p.items.length ? head.asOf : head.generatedAt,
      ...(hidden ? { hiddenPeople: true as const } : {}),
      ...(why.length ? { hiddenPeopleWhy: why } : {}),
      ...(report.hiddenFields.length ? { hiddenFields: report.hiddenFields } : {}),
      ...(incomplete ? { incomplete } : {}),
    };
  }

  /**
   * The next rows of a run in its order, for a file (B7b): the same rows, columns, order and rights as the screen, by
   * keyset. The caller asks `prepare` again for every batch, so a right that was taken away ends the file.
   */
  async batch(
    tx: Tx,
    report: PreparedRun,
    o: { q?: string; after: ReportCursor | null; limit: number },
  ): Promise<{ rows: Answer['rows']; userIds: string[]; next: ReportCursor | null }> {
    const rows = await this.reader.rows(tx, report.run, report.ds, o.q);
    const page = await this.reader.page(tx, report.run, report.ds, rows, {
      sort: report.sort,
      limit: o.limit,
      after: o.after,
    });
    return {
      rows: await this.cells(tx, report, page.rows),
      userIds: [...new Set(page.rows.flatMap((r) => r.userId ?? []))],
      next: page.next,
    };
  }

  // ───────────────────────────── cells ─────────────────────────────

  private async cells(tx: Tx, report: PreparedRun, rows: RawRow[]): Promise<Answer['rows']> {
    const { run, ds } = report;
    if (!rows.length) return [];
    if (ds.late && run.columns.some((c) => ds.lateColumns?.includes(c.key))) await ds.late(run, tx, rows);
    await this.kpiCells(tx, report, rows);
    const nodes = run.columns.some((c) => c.type === 'PERSON')
      ? await this.reader.nodes(tx, run, rows)
      : new Map<string, string>();
    return rows.map((r) => ({
      key: r.key,
      cells: Object.fromEntries(run.columns.map((c) => [c.key, this.cell(run, c, r, nodes)])),
      ...reasonsOf(Object.fromEntries(Object.entries(r.reasons).filter(([k]) => run.columns.some((c) => c.key === k)))),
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
      behind: [] as string[],
    };
    for (const c of columns) {
      const open = [...(await this.reader.openTo(tx, run, c.key, ids))];
      const v = open.length
        ? (await this.kpis(tx, run, [c], run.days, open, [TOTAL])).get(TOTAL)?.find((x) => x.code === c.kpi)
        : undefined;
      out.values[c.key] = v?.value ?? null;
      out.hidden ||= open.length < ids.length;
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

type Num = string | number | bigint | Prisma.Decimal;
/** Counts and minutes are whole, everything else has two decimals like the figures (§2.5), ties away from zero. */
const decimal = (t: ColumnDef['type'], v: Num): string =>
  new Prisma.Decimal(v.toString()).toFixed(t === 'COUNT' || t === 'DURATION' ? 0 : 2);

type Reason = NonNullable<Answer['totals']['reasons']>[string];
const reasonsOf = (r: Record<string, string>) =>
  Object.keys(r).length ? { reasons: r as Record<string, Reason> } : {};
