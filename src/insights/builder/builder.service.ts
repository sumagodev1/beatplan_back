import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../common/audit/audit.service.js';
import { todayIn } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import { isOverTime } from '../../common/prisma-errors.js';
import { APP_CONFIG } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.schema.js';
import {
  BUILDER_LIMITS,
  type BuilderDataset,
  type BuilderQueryRequest,
  type ReportQueryResult,
} from '../../contracts/builder.js';
import { Prisma } from '../../generated/prisma/client.js';
import { OrgSetupService } from '../../org-setup/org-setup.service.js';
import { PositionAccess } from '../../rbac/position-access.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import type { Visible } from '../../rbac/scope.service.js';
import { TRACKING_MODULE } from '../../tracking/tracking.service.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import type { Viewer } from '../kpi/catalogue.js';
import { FiguresService } from '../kpi/figures.service.js';
import { ReportAccess } from '../reports/report-access.js';
import { ReportGate, RunLostError } from '../reports/report-gate.js';
import { ReportReader } from '../reports/report-reader.js';
import { idsOutside, ownerScope } from './builder-scope.js';
import { BuilderTexts } from './builder-texts.js';
import {
  aggregatableOf,
  aggregatesOf,
  type DatasetDef,
  type FieldDef,
  groupableOf,
  operatorsOf,
  sortableOf,
  type SourceContext,
} from './builder-types.js';
import { BUILDER_MODULE, datasetOpen, fieldKeys, fieldOpen, loadDatasets } from './catalogue.js';
import { overMark } from './datasets/distance.js';
import { type Mode, type Output, plan, type Plan, type Query } from './query-plan.js';

type Result = z.input<typeof ReportQueryResult>;
export type BuilderCell = Result['rows'][number]['cells'][string];
type Cell = BuilderCell;
export type BuilderRow = Record<string, unknown> & {
  __total?: bigint | number;
  __level?: number | null;
  __groups?: bigint | number;
};
type Row = BuilderRow;

/** What one request knows about the person and the organization. */
export type BuilderContext = {
  auth: AuthContext;
  viewer: Viewer;
  ctx: SourceContext;
  language: string;
};
export type AnswerOptions = {
  mode: Mode;
  /** The key that opens the answer: report.builder.use, or report.standard.view for a shared view (§5.4) */
  opener: string;
  page: number;
  pageSize: number;
};

const notFound = () => new AppError('NOT_FOUND', 'Not found');

/**
 * The report builder (PHASE11_CONTRACT §5, B8): datasets, preview and values. Tenant, scope and the location log as in
 * the standard reports (ReportAccess, ReportReader.hashed, ReportGate, the timeout), the numbers by the rule of the
 * figures (whole counts and minutes, else two decimals).
 */
@Injectable()
export class BuilderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly figures: FiguresService,
    private readonly org: OrgSetupService,
    private readonly access: ReportAccess,
    private readonly reader: ReportReader,
    private readonly gate: ReportGate,
    private readonly audit: AuditService,
    private readonly tracking: TrackingAdminService,
    private readonly positions: PositionAccess,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async context(
    tx: Tx,
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
  ): Promise<BuilderContext> {
    const s = await this.org.settingsOf(tx, auth.tenantId);
    const today = todayIn(s.timezone);
    return {
      auth,
      viewer: { permissions: authz.permissions, modules },
      ctx: {
        tenantId: auth.tenantId,
        today,
        timezone: s.timezone,
        weekStart: s.weekStart,
        distance: await this.distanceRule(tx, auth, modules),
      },
      language: await this.figures.languageOf(tx, auth),
    };
  }

  /**
   * §4.2d (P11-C72, P11-C73): only while the GPS module is in effect. Exact for the person of the row and for whoever has
   * that person in scope with `gps.timeline.view`; the scope of the visit itself is the answer's own.
   */
  private async distanceRule(
    tx: Tx,
    auth: AuthContext,
    modules: ReadonlySet<string>,
  ): Promise<SourceContext['distance']> {
    if (!modules.has(TRACKING_MODULE)) return null;
    // the one rule of the server (B6d): the limit, and who is exact for this caller
    const p = await this.positions.sql(tx, auth);
    return p ? { limitM: p.limitM, exact: p.exact } : null;
  }

  /** The datasets the person may open with `opener`, in the order of the catalogue. */
  async open(tx: Tx, c: BuilderContext, opener: string): Promise<DatasetDef[]> {
    return (await loadDatasets(tx)).filter((d) => datasetOpen(d, c.viewer, opener));
  }

  /** One dataset; unknown or closed → 404, as the address of something one may not see (§5.4). */
  async dataset(tx: Tx, c: BuilderContext, key: string, opener: string, builder = true): Promise<DatasetDef> {
    const all = await loadDatasets(tx);
    const d = all.find((x) => x.key === key);
    if (!d) throw notFound();
    if (builder && !c.viewer.modules.has(BUILDER_MODULE))
      throw new AppError('MODULE_NOT_ENABLED', 'This module is not enabled', { module: BUILDER_MODULE });
    if (d.module && !c.viewer.modules.has(d.module))
      throw new AppError('MODULE_NOT_ENABLED', 'This module is not enabled', { module: d.module });
    if (!datasetOpen(d, c.viewer, opener, builder)) {
      const missing = [opener, ...d.viewKeys].filter((k) => !c.viewer.permissions.has(k));
      throw new AppError('FORBIDDEN', 'You do not have access to this data', {
        permission: missing[0] ?? PERM.gpsTimelineView,
        missing: missing.length ? missing : [PERM.gpsTimelineView],
      });
    }
    return d;
  }

  // ───────────────────────────── routes ─────────────────────────────

  async list(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.context(tx, auth, authz, modules);
      const open = await this.open(tx, c, PERM.reportBuilderUse);
      const texts = await BuilderTexts.load(tx, c.language, open);
      return { datasets: open.map((d) => ({ key: d.key, label: texts.text(d.labels, d.term), kind: d.kind })) };
    });
  }

  async describe(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    key: string,
  ): Promise<z.input<typeof BuilderDataset>> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.context(tx, auth, authz, modules);
      const d = await this.dataset(tx, c, key, PERM.reportBuilderUse);
      const all = await loadDatasets(tx);
      const related = (d.relations ?? []).flatMap((r) => {
        const rd = all.find((x) => x.key === r.dataset);
        // no positions in a rollup (§4.2d): a location dataset is not offered as a relation
        return rd && !rd.location && datasetOpen(rd, c.viewer, PERM.reportBuilderUse) ? [{ r, rd }] : [];
      });
      const texts = await BuilderTexts.load(tx, c.language, [d, ...related.map((x) => x.rd)]);
      const fields = d.fields.filter((f) => fieldOpen(f, c.viewer));
      const dateFields = [
        ...d.dateFields,
        ...fields.filter((f) => f.dateField && !d.dateFields.includes(f.key)).map((f) => f.key),
      ].filter((k) => fields.some((f) => f.key === k));
      return {
        key: d.key,
        label: texts.text(d.labels, d.term),
        kind: d.kind,
        fields: fields.map((f) => this.fieldMeta(f, texts)),
        dateFields,
        defaultDateField: dateFields[0] ?? null,
        defaultPeriod: d.defaultPeriod,
        // §5.5: only relations whose records the person may open, with the fields they may use
        relations: related.map(({ r, rd }) => ({
          key: r.key,
          label: texts.text(r.labels),
          dataset: rd.key,
          fields: rd.fields
            .filter((f) => f.sensitivity !== 'LOCATION' && fieldOpen(f, c.viewer))
            .map((f) => this.fieldMeta(f, texts)),
        })),
        ageing: d.fields.some((f) => f.key === 'days_in_state'),
      };
    });
  }

  private fieldMeta(f: FieldDef, texts: BuilderTexts) {
    const coded = f.type === 'status' || f.type === 'master';
    return {
      key: f.key,
      label: texts.text(f.labels, f.term),
      type: f.type,
      operators: operatorsOf(f.type),
      groupable: groupableOf(f),
      aggregates: aggregatesOf(f),
      aggregatable: aggregatableOf(f),
      sortable: sortableOf(f),
      sensitivity: f.sensitivity,
      permission: f.requires?.[0] ?? null,
      dateField: !!f.dateField,
      ...(coded ? { values: [...texts.values(f)].map(([code, label]) => ({ code, label })) } : {}),
      custom: !!f.custom,
    };
  }

  /** `GET /reports/datasets/:key/values`: at most 50 values of one field, only of rows I may see (§5.3). */
  async values(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    key: string,
    field: string,
    q: string | undefined,
  ) {
    return this.guarded(auth, async (tx) => {
      const c = await this.context(tx, auth, authz, modules);
      const d = await this.dataset(tx, c, key, PERM.reportBuilderUse);
      const texts = await BuilderTexts.load(tx, c.language, [d]);
      const query: Query = {
        dataset: key,
        columns: [{ field }],
        filters: [],
        groupBy: [],
        aggregates: [],
        rollups: [],
        sort: [],
      };
      const p = plan(d, query, c.viewer, c.ctx, texts, 'OWN', { noDefaultPeriod: true });
      const f = p.outputs[0]!.field!;
      const open = this.openings(c, d, p, PERM.reportBuilderUse);
      const scope = ownerScope(this.access.figures.scope, d.owner, open, c.ctx.today);
      const like = q ? `%${q.replace(/[\\%_]/g, (x) => `\\${x}`)}%` : null;
      const names = nameTable(f);
      const rows = await this.read(tx, async () => {
        if (names)
          return tx.$queryRaw<{ v: string; label: string }[]>`
            SELECT d.v::text AS v, n.${Prisma.raw(names.name)} AS label FROM (${p.values(scope)}) d
              JOIN ${Prisma.raw(names.table)} n ON n.id = d.v
             WHERE ${like ? Prisma.sql`n.${Prisma.raw(names.name)} ILIKE ${like} ESCAPE '\\'` : Prisma.sql`TRUE`}
             ORDER BY 2, 1 LIMIT ${BUILDER_LIMITS.values}::int`;
        return tx.$queryRaw<{ v: string; label: string }[]>`
          SELECT d.v::text AS v, d.v::text AS label FROM (${p.values(scope)}) d
           WHERE ${like ? Prisma.sql`d.v::text ILIKE ${like} ESCAPE '\\'` : Prisma.sql`TRUE`}
           ORDER BY 1 LIMIT ${BUILDER_LIMITS.values}::int`;
      });
      const coded = f.type === 'status' || f.type === 'master' ? texts.values(f) : null;
      if (p.location) await this.logLocation(tx, c, p, scope);
      // §4.2a: a person outside the scope is no value one could filter by (a filter on them is refused anyway)
      const outside = new Set(
        f.type === 'user'
          ? await this.peopleOutside(
              tx,
              c,
              open,
              rows.map((r) => r.v),
            )
          : [],
      );
      return {
        values: rows.filter((r) => !outside.has(r.v)).map((r) => ({ value: r.v, label: coded?.get(r.v) ?? r.label })),
      };
    });
  }

  /** `POST /reports/query`: the preview of an own query (§5.3). */
  async query(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    input: z.output<typeof BuilderQueryRequest>,
  ): Promise<Result> {
    return this.guarded(auth, async (tx) => {
      const c = await this.context(tx, auth, authz, modules);
      const d = await this.dataset(tx, c, input.query.dataset, PERM.reportBuilderUse);
      return this.answer(tx, c, d, input.query, {
        mode: 'OWN',
        opener: PERM.reportBuilderUse,
        page: input.page,
        pageSize: input.pageSize,
      });
    });
  }

  // ───────────────────────────── the answer ─────────────────────────────

  /** One gated run in its own transaction; a run over the time limit answers 503 REPORT_TIMEOUT. */
  async guarded<T>(auth: AuthContext, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.gate.run(`${auth.tenantId}|${auth.userId}`, (signal) =>
        this.prisma.withTenant(
          auth.tenantId,
          async (tx) => {
            signal.throwIfAborted();
            await tx.$executeRaw`SELECT set_config('statement_timeout', ${String(this.config.REPORT_TIMEOUT_MS)}, true)`;
            return work(tx);
          },
          { isolationLevel: 'RepeatableRead' },
        ),
      );
    } catch (e) {
      if (!isOverTime(e) && !(e instanceof RunLostError)) throw e;
      throw new AppError('REPORT_TIMEOUT', 'The query took too long. Narrow the filters or the period');
    }
  }

  /** Statements of the builder join lists that may have no statistics yet: the reports' helper (B6a). */
  private read<T>(tx: Tx, ask: () => Promise<T>): Promise<T> {
    return this.reader.hashed(tx, true, ask);
  }

  /** The openings of an answer: the opener, the dataset's keys and the keys of every field it reads (§5.1). */
  openings(c: BuilderContext, d: DatasetDef, p: Plan, opener: string) {
    const keys = [...new Set([opener, ...d.viewKeys, ...fieldKeys(p.used)])];
    return this.access.visible(c.auth, [keys]);
  }

  /** The plan of a query, with the datasets of its relations (§5.5) and the texts of all of them. */
  async planOf(
    tx: Tx,
    c: BuilderContext,
    d: DatasetDef,
    q: Query,
    mode: Mode,
    opener: string,
    noDefaultPeriod = false,
  ): Promise<{ p: Plan; texts: BuilderTexts }> {
    const all = await loadDatasets(tx);
    const related = (d.relations ?? []).flatMap((r) => all.filter((x) => x.key === r.dataset));
    const texts = await BuilderTexts.load(tx, c.language, [d, ...related]);
    const p = plan(d, q, c.viewer, c.ctx, texts, mode, {
      noDefaultPeriod,
      related: (k) => all.find((x) => x.key === k),
      relatedOpen: (rd) => datasetOpen(rd, c.viewer, opener),
    });
    return { p, texts };
  }

  /**
   * The openings of a file of an answer (§6.1, P11-C84): those of the answer and the keys of the file — `report.export.run`
   * and the dataset's export keys. One set: a row of the file must be in the scope of every one of them.
   */
  fileOpenings(c: BuilderContext, d: DatasetDef, p: Plan, opener: string) {
    return this.access.visible(c.auth, [this.fileKeys(d, p, opener)]);
  }

  /** Every key a file of this answer needs (the rows, its fields and the file's own keys) */
  fileKeys(d: DatasetDef, p: Plan, opener: string): string[] {
    return [...new Set([opener, ...d.viewKeys, ...fieldKeys(p.used), PERM.reportExport, ...(d.exportKeys ?? [])])];
  }

  /** The rule of the exact places for this caller now (§4.2d); null while the GPS module is off */
  positionsOf(tx: Tx, auth: AuthContext) {
    return this.positions.sql(tx, auth);
  }

  /** Statements over lists without statistics, as the answer reads them (for the file's batches) */
  readFor<T>(tx: Tx, ask: () => Promise<T>): Promise<T> {
    return this.read(tx, ask);
  }

  /** The cells of rows of an answer, as the answer shows them (names, codes, limited distances) */
  async cellsOf(
    tx: Tx,
    c: BuilderContext,
    open: readonly Visible[],
    outputs: readonly Output[],
    texts: BuilderTexts,
    rows: readonly Row[],
  ): Promise<Record<string, Cell>[]> {
    const names = await this.names(tx, c, open, outputs, rows);
    return rows.map(
      (r) =>
        Object.fromEntries(outputs.map((x) => [x.key, this.cell(x, r[x.alias], texts, names, c.ctx)])) as Record<
          string,
          Cell
        >,
    );
  }

  /**
   * §5.5: related records need the person's keys and scope of their own dataset. The scope of each rollup, and whether
   * one of its filters names a person, node or customer outside it. `file`: the related records of a file also need the
   * file's keys (P11-C84).
   */
  async relatedScopes(tx: Tx, c: BuilderContext, p: Plan, opener: string, file = false) {
    const scopeOf = this.access.figures.scope;
    const scopes: Prisma.Sql[] = [];
    const opens: Visible[][] = [];
    let outside = false;
    for (const r of p.rollups) {
      const extra = file ? [PERM.reportExport, ...(r.ds.exportKeys ?? [])] : [];
      const open = this.access.visible(c.auth, [
        [...new Set([opener, ...r.ds.viewKeys, ...fieldKeys(r.used), ...extra])],
      ]);
      for (const f of r.ids) outside ||= (await idsOutside(tx, scopeOf, open, f, c.ctx.today)).length > 0;
      scopes.push(ownerScope(scopeOf, r.ds.owner, open, c.ctx.today));
      opens.push(open);
    }
    /** `opens`: the openings of each rollup's records (a file notes their owners against them, §6.6) */
    return { scopes, opens, outside };
  }

  async answer(tx: Tx, c: BuilderContext, d: DatasetDef, q: Query, o: AnswerOptions): Promise<Result> {
    const { p, texts } = await this.planOf(tx, c, d, q, o.mode, o.opener);
    const open = this.openings(c, d, p, o.opener);
    const scopeOf = this.access.figures.scope;
    const head = {
      columns: p.outputs.map((x) => ({ key: x.key, label: x.label, type: x.type, kind: x.kind })),
      page: o.page,
      pageSize: o.pageSize,
      hiddenFields: p.hidden,
      limited: !this.access.all(open),
      period: p.days ? { from: p.days.from, to: p.days.to } : null,
    };
    // §5.4: a person, node or customer outside the scope: 404 in an own query, no rows in a stored view
    const related = await this.relatedScopes(tx, c, p, o.opener);
    let outside = related.outside;
    for (const f of p.ids) outside ||= (await idsOutside(tx, scopeOf, open, f, c.ctx.today)).length > 0;
    if (outside) {
      if (o.mode === 'OWN') throw notFound();
      return { ...head, rows: [], total: 0, totals: null, restricted: true, chart: null };
    }
    const scope = ownerScope(scopeOf, d.owner, open, c.ctx.today);
    const offset = (o.page - 1) * o.pageSize;
    const rows = await this.read(tx, () =>
      tx.$queryRaw<Row[]>(p.sql(scope, { offset, limit: o.pageSize }, related.scopes)),
    );
    if (p.grouped && rows.length && Number(rows[0]!.__groups ?? 0) > BUILDER_LIMITS.groups)
      throw invalid('Too many groups', [
        { path: 'groupBy', code: 'TOO_MANY_GROUPS', params: { max: BUILDER_LIMITS.groups } },
      ]);
    const names = await this.names(tx, c, open, p.outputs, rows);
    const cells = (r: Row) =>
      Object.fromEntries(p.outputs.map((x) => [x.key, this.cell(x, r[x.alias], texts, names, c.ctx)])) as Record<
        string,
        Cell
      >;
    let body: Result['rows'];
    let totals: Result['totals'] = null;
    let total: number;
    if (!p.grouped) {
      body = rows.map((r) => ({ cells: cells(r) }));
      total = rows.length ? Number(rows[0]!.__total) : await this.count(tx, p, scope, offset, related.scopes);
    } else {
      const [first, ...rest] = rows;
      const groups = p.outputs.some((x) => x.kind === 'GROUP');
      if (!groups) {
        // aggregates without groups: one row, no totals besides it
        body = first ? [{ cells: cells(first), level: 0 }] : [];
        total = body.length;
      } else {
        totals = first ? cells(first) : null;
        body = rest.map((r) => ({ cells: cells(r), level: Number(r.__level) }));
        total = first ? Number(first.__total) : 0;
      }
    }
    const chart = p.chart ? await this.chart(tx, c, d, { ...q, chart: p.chart }, texts, scope, o) : null;
    if (p.location) await this.logLocation(tx, c, p, scope);
    if (o.page === 1)
      await this.audit.record(tx, {
        tenantId: c.auth.tenantId,
        actorUserId: c.auth.userId,
        action: 'report.builder.viewed',
        entity: 'report_dataset',
        entityId: d.key,
        metadata: {
          dataset: d.key,
          mode: o.mode,
          fields: p.used.map((f) => f.key),
          period: head.period,
          rowCount: total,
        },
      });
    return { ...head, rows: body, total, totals, restricted: false, chart };
  }

  /** A page past the end has no row to carry the count. */
  private async count(
    tx: Tx,
    p: Plan,
    scope: Prisma.Sql,
    offset: number,
    related: readonly Prisma.Sql[],
  ): Promise<number> {
    if (offset === 0) return 0;
    const [r] = await this.read(tx, () => tx.$queryRaw<Row[]>(p.sql(scope, { offset: 0, limit: 1 }, related)));
    return r ? Number(r.__total) : 0;
  }

  /** The chart (§5.3): the aggregates of `y` per value of the group `x`, at most 500 points. */
  private async chart(
    tx: Tx,
    c: BuilderContext,
    d: DatasetDef,
    q: Query,
    texts: BuilderTexts,
    scope: Prisma.Sql,
    o: AnswerOptions,
  ): Promise<Result['chart']> {
    const chart = q.chart!;
    const group = q.groupBy.find((g) => g.field === chart.x)!;
    const ys = chart.y.map((y) => q.aggregates[Number(y.slice('aggregate:'.length))]!);
    const p = plan(
      d,
      { ...q, groupBy: [group], aggregates: ys, rollups: [], sort: [], chart: undefined },
      c.viewer,
      c.ctx,
      texts,
      o.mode,
    );
    const rows = await this.read(tx, () => tx.$queryRaw<Row[]>(p.sql(scope, { offset: 0, limit: 500 })));
    const names = await this.names(tx, c, this.openings(c, d, p, o.opener), p.outputs, rows);
    const x = p.outputs[0]!;
    const aggs = p.outputs.slice(1);
    return {
      // the key of each series is the key of its column in this answer (a stored view keeps the places of its
      // aggregates, also when some are left out for the reader), with its label: `y` of a point is in this order
      series: chart.y.map((key, i) => ({ key, label: aggs[i]!.label })),
      points: rows
        .filter((r) => Number(r.__level) === 1)
        .map((r) => ({
          x: this.cell(x, r[x.alias], texts, names, c.ctx),
          y: aggs.map((a) => {
            const v = this.cell(a, r[a.alias], texts, names, c.ctx);
            if (v && typeof v === 'object' && 'value' in v) return v.value;
            return typeof v === 'string' ? v : null;
          }),
        })),
    };
  }

  private async logLocation(tx: Tx, c: BuilderContext, p: Plan, scope: Prisma.Sql): Promise<void> {
    const people = (await this.read(tx, () => tx.$queryRaw<{ id: string }[]>(p.people(scope)))).map((r) => r.id);
    const others = people.filter((id) => id !== c.auth.userId).sort();
    if (!others.length) return;
    await this.tracking.access(
      tx,
      c.auth,
      'DISTANCE_VIEW',
      others.length === 1 ? others[0]! : null,
      p.days ? { from: p.days.from, to: p.days.to } : {},
      others.length,
      others.length === 1 ? [] : others,
    );
  }

  /**
   * The names of the ids of an answer (people, customers, nodes). A person that a row names besides its own (who
   * decided, who assigned, who the work came from) may be outside the caller's scope: then the name is shown as text,
   * without the id (§4.2a).
   */
  private async names(
    tx: Tx,
    c: BuilderContext,
    open: readonly Visible[],
    outputs: readonly Output[],
    rows: readonly Row[],
  ): Promise<Names> {
    const out = new Map<string, { name: string; outside: boolean }>();
    for (const type of ['user', 'customer', 'node'] as const) {
      const keys = outputs
        .filter(
          (o) => o.type === type && (o.kind === 'FIELD' || o.kind === 'GROUP' || o.fn === 'MIN' || o.fn === 'MAX'),
        )
        .map((o) => o.alias);
      const ids = [...new Set(rows.flatMap((r) => keys.map((k) => r[k]).filter((v): v is string => !!v)))];
      if (!ids.length) continue;
      const t = nameTable({ type })!;
      const found = await tx.$queryRaw<{ id: string; name: string }[]>`
        SELECT n.id::text AS id, n.${Prisma.raw(t.name)} AS name FROM ${Prisma.raw(t.table)} n
         WHERE n.id = ANY(${ids}::uuid[])`;
      const outside = type === 'user' ? new Set(await this.peopleOutside(tx, c, open, ids)) : new Set<string>();
      for (const r of found) out.set(r.id, { name: r.name, outside: outside.has(r.id) });
    }
    return out;
  }

  /** The people of `ids` that the openings of the answer do not show (the rule of the figures, as the rows). */
  private peopleOutside(tx: Tx, c: BuilderContext, open: readonly Visible[], ids: string[]): Promise<string[]> {
    const person: FieldDef = {
      key: 'person',
      labels: { en: 'person' },
      type: 'user',
      sql: () => Prisma.empty,
      sensitivity: 'NONE',
    };
    return idsOutside(tx, this.access.figures.scope, open, { field: person, ids, path: '' }, c.ctx.today);
  }

  private cell(o: Output, v: unknown, texts: BuilderTexts, names: Names, ctx: SourceContext): Cell {
    if (v === null || v === undefined) return null;
    // what the database gives back: text, numbers, dates; never an object
    const raw = v as string | number | bigint;
    if ((o.kind === 'AGGREGATE' || o.kind === 'ROLLUP') && (o.fn === 'COUNT' || o.fn === 'COUNT_DISTINCT'))
      return whole(v);
    switch (o.type) {
      case 'number':
        if (
          o.field?.decimals !== undefined &&
          (o.kind === 'FIELD' || o.kind === 'GROUP' || o.fn === 'MIN' || o.fn === 'MAX')
        )
          return new Prisma.Decimal((v as Num).toString()).toFixed(o.field.decimals);
        return o.field?.whole && o.kind !== 'AGGREGATE' && o.kind !== 'ROLLUP' ? whole(v) : decimal(v);
      case 'money':
      case 'percent':
      case 'km':
        return decimal(v);
      case 'duration':
        return whole(v);
      case 'meters': {
        // §4.2d: the mark above the limit shows the limit, with `over`
        const limit = ctx.distance?.limitM;
        if (limit !== undefined && Number(raw) === overMark(limit)) return { value: String(limit), over: true };
        return { value: Number.isInteger(Number(raw)) ? whole(v) : decimal(v) };
      }
      case 'date':
        return v instanceof Date ? v.toISOString().slice(0, 10) : String(raw).slice(0, 10);
      case 'datetime':
        return v instanceof Date ? v.toISOString() : String(raw);
      case 'boolean':
        return v === true;
      case 'status':
      case 'master': {
        const code = String(raw);
        return { code, label: texts.values(o.field!).get(code) ?? code };
      }
      case 'user':
      case 'customer':
      case 'node': {
        const id = String(raw);
        const n = names.get(id);
        // §4.2a: somebody outside the scope is a name, never an id one could ask about
        if (n?.outside) return n.name;
        return { id, name: n?.name ?? '' };
      }
      default:
        return String(raw);
    }
  }
}

type Num = string | number | bigint | Prisma.Decimal;
/** Counts and minutes are whole, everything else has two decimals like the figures (§2.5). */
type Names = ReadonlyMap<string, { name: string; outside: boolean }>;
const decimal = (v: unknown): string => new Prisma.Decimal((v as Num).toString()).toFixed(2);
const whole = (v: unknown): string => new Prisma.Decimal((v as Num).toString()).toFixed(0);

/** Where the name of an id of a field comes from (written here, never from a request). */
export function nameTable(f: Pick<FieldDef, 'type'>): { table: string; name: string } | null {
  if (f.type === 'user') return { table: 'users', name: 'full_name' };
  if (f.type === 'customer') return { table: 'customers', name: 'name' };
  if (f.type === 'node') return { table: 'hierarchy_nodes', name: 'name' };
  return null;
}
