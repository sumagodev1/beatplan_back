import { createHash } from 'node:crypto';
import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { APP_CONFIG } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.schema.js';
import { BUILDER_LIMITS, ExportQueryRequest } from '../../contracts/builder.js';
import { ExportViewRequest } from '../../contracts/insights.js';
import { type DataScope, Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import type { PositionSql } from '../../rbac/position-access.js';
import { ScopeService, seesAll, storedScope, type Visible } from '../../rbac/scope.service.js';
import { compareGrants } from '../../rbac/scope.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import { narrowerThan } from '../exports/narrower.js';
import { POSITIONS_OPENING, ReportExportSource } from '../exports/report-source.js';
import { fileText, operatorText } from '../exports/report-texts.js';
import {
  bitsOf,
  type ExportFileRef,
  type ExportFinish,
  type ExportJobRef,
  type ExportSource,
  ExportSources,
  type ExportSubjects,
  type ExportViewer,
  type OpeningBits,
} from '../exports/source.js';
import { customersStillOpen, scopeHashOf } from '../exports/subjects.js';
import { withoutNestedLoops } from '../../prisma/without-nested-loops.js';
import type { ExportCell, ExportColumn } from '../exports/table.js';
import { ReportAccess } from '../reports/report-access.js';
import {
  type BuilderCell,
  type BuilderContext,
  type BuilderRow,
  BuilderService,
  nameTable,
} from './builder.service.js';
import { idsOutside, ownerScope } from './builder-scope.js';
import type { BuilderTexts } from './builder-texts.js';
import type { DatasetDef, FieldDef } from './builder-types.js';
import { BUILDER_MODULE } from './catalogue.js';
import type { Mode, Output, OwnerColumn, Plan, Query } from './query-plan.js';
import { runnableStandard, ViewsService } from './views.service.js';

/** The opening of the related records of rollup `<i>` (§6.6) in `Definition.openings`: never a key */
const ROLLUP_OPENING = '@rollup:';
type Owner = { k: number; id: string };
/** The module of the export routes: every definition of this source names it, so that none names no module */
const REPORTS_MODULE = 'reports';
const ASKED = z.union([
  ExportViewRequest.omit({ format: true, locale: true }),
  ExportQueryRequest.omit({ format: true, locale: true }),
]);

/** A file of a query of the builder or of a builder view, as stored with the job. */
type BuilderDefinition = {
  kind: 'BUILDER';
  /** The saved view the file is of; null = an own query of the builder */
  view: string | null;
  /** A system view needs no module of the builder (§1.3) */
  system: boolean;
  mode: Mode;
  /** The key that opens the answer: report.builder.use, or report.standard.view for a view (§5.4) */
  opener: string;
  /** The query with its period as days */
  query: Query;
  locale: string;
  keys: string[];
  modules: string[];
  /** The outputs of the file, in their order, as they were open at the request: one that closed ends the job */
  columns: string[];
  /**
   * The openings of the file (§6.6): 0 = the rows (every key of the file), then `@positions` when a METERS field is used,
   * then `@rollup:<i>` for the related records of each rollup (`rollups.<i>` of the query)
   */
  openings: string[][];
};
/** A view of a standard report: a file of that report (the report source), noted as a file of the view */
type StandardDefinition = { kind: 'STANDARD'; view: string; report: unknown };
type Definition = BuilderDefinition | StandardDefinition;

type BuilderGrant = {
  c: BuilderContext;
  d: DatasetDef;
  p: Plan;
  texts: BuilderTexts;
  outputs: Output[];
  open: Visible[];
  scope: Prisma.Sql;
  related: Prisma.Sql[];
  /** The openings of the related records of each rollup, in the order of `p.rollups` */
  rollupOpen: Visible[][];
  positions: PositionSql | null;
};
type Grant = { kind: 'BUILDER'; g: BuilderGrant } | { kind: 'STANDARD'; g: unknown };
/** Where the next batch starts: an offset (the order asked for, groups) or the last key read (a large file) */
type Cursor = { offset: number } | { key: string | null } | { standard: Prisma.JsonValue };

/** Errors that mean "not for this person any more": the job ends, nothing more is read. */
const REFUSED = new Set(['FORBIDDEN', 'NOT_FOUND', 'MODULE_NOT_ENABLED', 'VALIDATION_FAILED']);
const restricted = () =>
  new AppError('FORBIDDEN', 'This view is limited to something outside your access', { reason: 'VIEW_RESTRICTED' });
const notFound = () => new AppError('NOT_FOUND', 'Not found');

/** Builder types → the types of a file (§6.3) */
function fileType(o: Output): Pick<ExportColumn, 'type' | 'decimals'> {
  if ((o.kind === 'AGGREGATE' || o.kind === 'ROLLUP') && (o.fn === 'COUNT' || o.fn === 'COUNT_DISTINCT'))
    return { type: 'NUMBER', decimals: 0 };
  switch (o.type) {
    case 'number':
      return { type: 'NUMBER', decimals: o.field?.decimals ?? (o.field?.whole && o.kind !== 'AGGREGATE' ? 0 : 2) };
    case 'money':
      return { type: 'MONEY' };
    case 'percent':
      return { type: 'PERCENT' };
    case 'km':
    case 'meters':
      return { type: 'NUMBER', decimals: 2 };
    case 'duration':
      return { type: 'NUMBER', decimals: 0 };
    case 'date':
      return { type: 'DATE' };
    case 'datetime':
      return { type: 'DATETIME' };
    default:
      return { type: 'TEXT' };
  }
}

/** The widest scope of one opening and its ways in */
function scopeTypeOf(open: readonly Visible[]): DataScope {
  if (open.some((v) => seesAll(v))) return 'ORG';
  const widest = open
    .flatMap((v) => v.grants)
    .sort((a, b) => compareGrants(b, a))
    .at(0);
  return widest?.scope ?? (open[0] ? storedScope(open[0]) : 'OWN');
}

/**
 * Saved views and queries of the builder as an export source (PHASE11_CONTRACT §5, §6; B8 "export of a view"). The rows
 * are those of the answer of the person who asks, made again before every batch with their keys, scope, modules and
 * fields of now, cut by the keys of the file (`report.export.run` and the dataset's export keys, P11-C84). A shared view
 * shares the question: a view taken away, a field closed or a filter that names something outside the person's access ends
 * the file. A view of a standard report is a file of that report (the report source does all of it).
 */
@Injectable()
export class BuilderExportSource implements ExportSource<Definition, Grant, Cursor>, OnModuleInit {
  readonly key = 'builder';
  /** A batch that ran out of time is read again: no loss of access */
  readonly repeatsOverTime = true;

  constructor(
    private readonly sources: ExportSources,
    private readonly builder: BuilderService,
    private readonly views: ViewsService,
    private readonly reports: ReportExportSource,
    private readonly reportAccess: ReportAccess,
    private readonly scope: ScopeService,
    private readonly tracking: TrackingAdminService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /** Users already logged by the rows of a grouped file (job and attempt), so that its totals log only the others */
  private readonly logged = new Map<string, Set<string>>();

  onModuleInit(): void {
    this.sources.register(this);
  }

  /** The report source, typed as every source is (its definition, grant and cursor are its own) */
  private get report(): ExportSource {
    return this.reports as unknown as ExportSource;
  }

  readonly access: ExportSource<Definition, Grant, Cursor>['access'] = {
    requires: (d) => (d.kind === 'STANDARD' ? this.report.access.requires(d.report) : d.keys),
    modules: (d) => (d.kind === 'STANDARD' ? this.report.access.modules(d.report) : d.modules),
    grant: (tx, viewer, d) => this.grantOf(tx, viewer, d),
    scopeType: (g) => (g.kind === 'STANDARD' ? this.report.access.scopeType(g.g) : scopeTypeOf(g.g.open)),
    scopeHash: async (tx, viewer, d, g) => {
      if (d.kind === 'STANDARD' || g.kind === 'STANDARD')
        return this.report.access.scopeHash(tx, viewer, (d as StandardDefinition).report, g.g);
      const parts: string[] = [];
      for (const open of this.openingsOf(g.g, d)) {
        const each: string[] = [];
        for (const v of open) each.push(await scopeHashOf(this.scope, tx, v));
        parts.push(each.sort().join(','));
      }
      return createHash('sha256').update(parts.join('|')).digest('hex');
    },
    stillValid: (tx, viewer, file, g) => this.stillOpen(tx, viewer, file, g, 'stillValid'),
    mayDownload: (tx, viewer, file, g) => this.stillOpen(tx, viewer, file, g, 'mayDownload'),
  };

  // ───────────────────────────── the request ─────────────────────────────

  async prepare(tx: Tx, viewer: ExportViewer, input: unknown, locale: string) {
    // a stored request comes back here ("Create it again"): checked like a new one, the view and its question as now
    const asked = parseOrThrow(ASKED, input);
    const { auth, authz, modules } = viewer;
    if ('view' in asked.source) {
      const view = await this.views.forFile(tx, auth, authz, modules, asked.source.view);
      if (view.source === 'STANDARD') {
        // §5.4: a stored view naming something outside my access has no rows, and no name is shown: no file either
        if (view.restricted) throw restricted();
        // only closed columns: refused as a run; a closed sort left out (P11-B207)
        const { columns, filters, sort } = runnableStandard(view.query, view.closed).query;
        const prepared = await this.report.prepare(
          tx,
          viewer,
          { source: { report: view.report }, filters, ...(columns ? { columns } : {}), ...(sort ? { sort } : {}) },
          locale,
        );
        return {
          ...prepared,
          definition: { kind: 'STANDARD', view: asked.source.view, report: prepared.definition } as Definition,
          title: view.name,
        };
      }
      return this.prepareBuilder(tx, viewer, locale, {
        view: asked.source.view,
        system: view.system,
        mode: 'STORED',
        opener: PERM.reportStandardView,
        query: view.query,
        shown: view.shown,
        mine: view.mine,
        title: view.name,
      });
    }
    return this.prepareBuilder(tx, viewer, locale, {
      view: null,
      system: false,
      mode: 'OWN',
      opener: PERM.reportBuilderUse,
      query: asked.source.query,
      shown: asked.source.query,
      mine: true,
      title: null,
    });
  }

  private async prepareBuilder(
    tx: Tx,
    viewer: ExportViewer,
    locale: string,
    a: {
      view: string | null;
      system: boolean;
      mode: Mode;
      opener: string;
      query: Query;
      /** The query as the person may read it (a shared view hides free text of others): the lines of the file */
      shown: Query;
      mine: boolean;
      title: string | null;
    },
  ) {
    const c = await this.contextOf(tx, viewer, locale);
    const d = await this.builder.dataset(tx, c, a.query.dataset, a.opener, !a.system);
    const { p, texts } = await this.builder.planOf(tx, c, d, a.query, a.mode, a.opener);
    const open = this.builder.fileOpenings(c, d, p, a.opener);
    if (!open.length) throw new AppError('FORBIDDEN', 'You may not export this data', { reason: 'NO_SCOPE' });
    // §5.4: a person, node or customer outside the scope: 404 in an own query, no file of a stored view
    if (await this.outside(tx, c, p, open, a.opener)) throw a.mode === 'OWN' ? notFound() : restricted();
    const keys = this.builder.fileKeys(d, p, a.opener);
    // §4.2d: a distance of the visit that is shown, ordered, filtered or grouped by keeps its opening in the file
    const meters = p.used.some((f) => f.type === 'meters');
    const definition: BuilderDefinition = {
      kind: 'BUILDER',
      view: a.view,
      system: a.system,
      mode: a.mode,
      opener: a.opener,
      // the period as days, so that a preset does not move while the file waits or an attempt is repeated
      query: { ...a.query, ...(p.days ? { period: { from: p.days.from, to: p.days.to } } : {}) },
      locale,
      keys,
      modules: [REPORTS_MODULE, ...(a.system ? [] : [BUILDER_MODULE]), ...(d.module ? [d.module] : [])],
      columns: p.outputs.map((o) => o.key),
      openings: [
        keys,
        ...(meters ? [[POSITIONS_OPENING]] : []),
        ...p.rollups.map((r) => [`${ROLLUP_OPENING}${r.index}`]),
      ],
    };
    return {
      definition: definition as Definition,
      title: a.title ?? (texts.text(d.labels, d.term) || d.key),
      columns: p.outputs.flatMap((o) => this.columnsOf(o, locale)),
      filters: { dataset: d.key } as Prisma.InputJsonObject,
      info: [
        ...(p.days ? [{ label: fileText('period', locale), value: `${p.days.from} – ${p.days.to}` }] : []),
        ...(await this.filterLines(tx, p, a.shown, a.mine, texts, locale)),
        ...(p.hidden.length ? [{ label: fileText('hiddenFields', locale), value: p.hidden.join(', ') }] : []),
      ],
    };
  }

  /** P11-C84: the file's keys cover a smaller area than the answer's (decided by scopes, not rows). */
  async narrower(tx: Tx, viewer: ExportViewer, d: Definition): Promise<boolean> {
    if (d.kind === 'STANDARD') return this.report.narrower(tx, viewer, d.report);
    const c = await this.contextOf(tx, viewer, d.locale);
    const ds = await this.builder.dataset(tx, c, d.query.dataset, d.opener, !d.system);
    const { p } = await this.builder.planOf(tx, c, ds, d.query, d.mode, d.opener);
    const file = this.builder.fileOpenings(c, ds, p, d.opener);
    if (!file.length) return false;
    return narrowerThan(this.builder.openings(c, ds, p, d.opener), file);
  }

  countQuery(g: Grant, d: Definition): Prisma.Sql {
    if (g.kind === 'STANDARD') return this.report.countQuery(g.g, (d as StandardDefinition).report);
    // the rows of the file without their order; groups: the groups of every level (the totals are no row of the file)
    const { p, scope, related } = g.g;
    return p.count(scope, related);
  }

  // ───────────────────────────── the rows ─────────────────────────────

  async batch(
    tx: Tx,
    o: Parameters<ExportSource<Definition, Grant, Cursor>['batch']>[1],
  ): ReturnType<ExportSource<Definition, Grant, Cursor>['batch']> {
    const d = o.job.definition;
    if (o.grant.kind === 'STANDARD' || d.kind === 'STANDARD') {
      const after = o.after && 'standard' in o.after ? o.after.standard : null;
      const b = await this.report.batch(tx, {
        ...o,
        grant: o.grant.g,
        job: { ...o.job, definition: (d as StandardDefinition).report },
        after,
      });
      return { ...b, next: b.next === null ? null : { standard: b.next } };
    }
    const g = o.grant.g;
    const { p, scope, related } = g;
    const groups = p.outputs.filter((x) => x.kind === 'GROUP');
    let rows: BuilderRow[];
    let next: Cursor | null;
    if (!p.grouped && o.order === 'DEFAULT') {
      // a large file (§6.2): by the key of the rows, never by offset
      const after = o.after && 'key' in o.after ? o.after.key : null;
      rows = await this.builder.readFor(tx, () =>
        tx.$queryRaw<BuilderRow[]>(
          p.sql(scope, { offset: 0, limit: o.limit, keyset: { after }, owners: true }, related),
        ),
      );
      next = rows.length === o.limit ? { key: String(rows.at(-1)!.__key) } : null;
    } else {
      const offset = o.after && 'offset' in o.after ? o.after.offset : 0;
      // groups are made from all rows for every page: read in one go, or up to the limit of a file if that is smaller
      const limit = p.grouped
        ? Math.max(
            o.limit,
            Math.min(this.config.EXPORT_JOB_MAX_ROWS + 1, Math.max(groups.length, 1) * BUILDER_LIMITS.groups + 1),
          )
        : o.limit;
      rows = await this.builder.readFor(tx, () =>
        tx.$queryRaw<BuilderRow[]>(p.sql(scope, { offset, limit, owners: !p.grouped }, related)),
      );
      // a grouped answer brings its totals as the first row of every page: they are the end of the file, not a row
      if (p.grouped && groups.length) rows = rows.filter((r) => Number(r.__level) !== 0);
      next = rows.length === limit ? { offset: offset + limit } : null;
    }
    const cells = await this.builder.cellsOf(tx, g.c, g.open, g.outputs, g.texts, rows);
    const me = g.c.auth.userId;
    let subjects: ExportSubjects;
    let located: string[] = [];
    if (p.grouped) {
      // of a grouped file all of the groups at once (they name nobody); the totals add who came since (`finish`)
      subjects = o.after ? { userIds: [], customerIds: [], nodeIds: [] } : await this.allSubjects(tx, g, d);
      if (p.location && !o.after) {
        located = await this.peopleOf(tx, g);
        this.logged.set(`${o.job.id}:${o.job.attempt}`, new Set(located));
      }
    } else {
      // whose records went into the file: the owners of each row, and of the related records its rollups count
      const owners = rows.flatMap((r) =>
        p.ownerColumns.flatMap((_, k) => {
          const id = r[`__o${k}`];
          return typeof id === 'string' && id ? [{ k, id }] : [];
        }),
      );
      const keys = rows.map((r) => String(r.__key));
      subjects = await this.subjectsOf(
        tx,
        g,
        d,
        await this.openOwners(tx, g, owners),
        await this.rolled(tx, g, d, keys),
      );
      if (p.location)
        located = [...new Set(owners.filter((x) => p.ownerColumns[x.k]?.kind === 'user').map((x) => x.id))].filter(
          (u) => u !== me,
        );
    }
    return {
      rows: cells.map((r, i) => this.row(g, d, r, Number(rows[i]?.__level ?? 0))),
      next,
      subjects,
      ...(p.location ? { located } : {}),
    };
  }

  ended(job: { id: string; attempt: number }): void {
    this.logged.delete(`${job.id}:${job.attempt}`);
  }

  /**
   * The totals of a grouped file (its first row), and the people behind them (all of the groups'): those who came after
   * the rows were read are noted too.
   */
  async finish(tx: Tx, o: { grant: Grant; job: ExportJobRef<Definition> }): Promise<ExportFinish> {
    const d = o.job.definition;
    if (o.grant.kind === 'STANDARD' || d.kind === 'STANDARD')
      return this.report.finish
        ? this.report.finish(tx, { grant: o.grant.g, job: { ...o.job, definition: (d as StandardDefinition).report } })
        : {};
    const g = o.grant.g;
    const { p, scope, related } = g;
    const logged = this.logged.get(`${o.job.id}:${o.job.attempt}`);
    if (!p.grouped || !p.outputs.some((x) => x.kind === 'GROUP')) return {};
    const [first] = await this.builder.readFor(tx, () =>
      tx.$queryRaw<BuilderRow[]>(p.sql(scope, { offset: 0, limit: 1 }, related)),
    );
    if (!first || Number(first.__level) !== 0) return {};
    const [cells] = await this.builder.cellsOf(tx, g.c, g.open, g.outputs, g.texts, [first]);
    const locale = d.locale;
    const subjects = await this.allSubjects(tx, g, d);
    const located = p.location ? (await this.peopleOf(tx, g)).filter((u) => !logged?.has(u)) : [];
    return {
      totals: g.outputs
        .filter((x) => x.kind !== 'GROUP' && d.columns.includes(x.key))
        .map((x) => ({
          label: `${fileText('total', locale)}: ${x.label}`,
          value: this.text(x, cells![x.key] ?? null, locale),
        })),
      subjects,
      ...(located.length ? { located } : {}),
    };
  }

  async logLocation(tx: Tx, viewer: ExportViewer, job: { definition: Definition }, people: readonly string[]) {
    const d = job.definition;
    if (d.kind === 'STANDARD')
      return this.report.logLocation?.(tx, viewer, { ...job, definition: d.report } as never, people);
    const period = d.query.period && 'from' in d.query.period ? d.query.period : {};
    const ids = [...new Set(people)].sort();
    await this.tracking.access(tx, viewer.auth, 'EXPORT', null, period, ids.length, ids);
  }

  // ───────────────────────────── access ─────────────────────────────

  private async contextOf(tx: Tx, viewer: ExportViewer, locale: string): Promise<BuilderContext> {
    const c = await this.builder.context(tx, viewer.auth, viewer.authz, viewer.modules);
    // the texts of the file in the language of the job, not in the person's
    return { ...c, language: locale };
  }

  /** §5.4: a filter of the query (or of a rollup) on somebody or something outside the openings of the file */
  private async outside(tx: Tx, c: BuilderContext, p: Plan, open: readonly Visible[], opener: string) {
    const related = await this.builder.relatedScopes(tx, c, p, opener, true);
    if (related.outside) return true;
    for (const f of p.ids)
      if ((await idsOutside(tx, this.reportAccess.figures.scope, open, f, c.ctx.today)).length) return true;
    return false;
  }

  private async grantOf(tx: Tx, viewer: ExportViewer, d: Definition): Promise<Grant | null> {
    if (d.kind === 'STANDARD') {
      // the view must still be there for the person (shared with them, not deleted), and the report file as ever
      if (!(await this.viewOpen(tx, viewer, d.view))) return null;
      const g = await this.report.access.grant(tx, viewer, d.report);
      return g === null || g === undefined ? null : { kind: 'STANDARD', g };
    }
    try {
      if (d.view && !(await this.viewOpen(tx, viewer, d.view))) return null;
      const c = await this.contextOf(tx, viewer, d.locale);
      const ds = await this.builder.dataset(tx, c, d.query.dataset, d.opener, !d.system);
      const { p, texts } = await this.builder.planOf(tx, c, ds, d.query, d.mode, d.opener);
      // the outputs of the request, in its order: one that closed since then (a field taken away) ends the file
      const byKey = new Map(p.outputs.map((x) => [x.key, x]));
      if (d.columns.some((k) => !byKey.has(k))) return null;
      const open = this.builder.fileOpenings(c, ds, p, d.opener);
      if (!open.length) return null;
      const related = await this.builder.relatedScopes(tx, c, p, d.opener, true);
      if (related.outside || (await this.outside(tx, c, p, open, d.opener))) return null;
      return {
        kind: 'BUILDER',
        g: {
          c,
          d: ds,
          p,
          texts,
          outputs: d.columns.map((k) => byKey.get(k)!),
          open,
          scope: ownerScope(this.reportAccess.figures.scope, ds.owner, open, c.ctx.today),
          related: related.scopes,
          rollupOpen: related.opens,
          positions: await this.builder.positionsOf(tx, viewer.auth),
        },
      };
    } catch (e) {
      if (e instanceof AppError && REFUSED.has(e.code)) return null;
      throw e;
    }
  }

  /** Is the view still one the person may reach and open (own, system or shared with them)? */
  private async viewOpen(tx: Tx, viewer: ExportViewer, id: string): Promise<boolean> {
    try {
      await this.views.forFile(tx, viewer.auth, viewer.authz, viewer.modules, id);
      return true;
    } catch (e) {
      if (e instanceof AppError && REFUSED.has(e.code)) return false;
      throw e;
    }
  }

  /** The openings now, in the order of the definition: the rows, the exact places (§4.2d), the related records */
  private openingsOf(g: BuilderGrant, d: Pick<BuilderDefinition, 'openings'>): (readonly Visible[])[] {
    return [
      g.open,
      ...d.openings.slice(1).map((cols): readonly Visible[] => {
        // exact places: by gps.timeline.view now; with the GPS module off now everybody of the rows sees them
        if (cols[0] === POSITIONS_OPENING) return g.positions ? [g.positions.visible] : g.open;
        // a rollup that is no longer in the answer has no way in: a file with its records is refused
        const j = this.rollupAt(g, cols[0]);
        return j === null ? [] : g.rollupOpen[j]!;
      }),
    ];
  }

  /** The place in `p.rollups` of the rollup of an opening (`@rollup:<i>`), or null */
  private rollupAt(g: BuilderGrant, opening: string | undefined): number | null {
    if (!opening?.startsWith(ROLLUP_OPENING)) return null;
    const i = Number(opening.slice(ROLLUP_OPENING.length));
    const j = g.p.rollups.findIndex((r) => r.index === i);
    return j < 0 ? null : j;
  }

  /**
   * "This owner is open to the opening now" for `o.k` / `o.id` (`cols`: the kinds of the owner columns). The person who
   * asks is always open to their own records.
   */
  private ownerOpen(g: BuilderGrant, open: readonly Visible[], cols: readonly OwnerColumn[]): Prisma.Sql {
    if (open.some((v) => seesAll(v))) return Prisma.sql`TRUE`;
    if (!open.length || !cols.length) return Prisma.sql`FALSE`;
    const today = g.c.ctx.today;
    const id = Prisma.sql`o.id::uuid`;
    const each = cols.map((c, k) => {
      const cond =
        c.kind === 'user'
          ? Prisma.sql`(${id} = ${g.c.auth.userId}::uuid OR (${this.reportAccess.person(open, id, today)}) IS TRUE)`
          : c.kind === 'customer'
            ? Prisma.sql`EXISTS (SELECT 1 FROM customers c WHERE c.id = ${id}
                AND (${this.reportAccess.customer(open, 'c')}) IS TRUE)`
            : Prisma.sql`EXISTS (SELECT 1 FROM hierarchy_nodes n WHERE n.id = ${id}
                AND (${this.reportAccess.node(open, c.tree, Prisma.sql`n.id`, today)}) IS TRUE)`;
      return Prisma.sql`(o.k = ${k}::int AND ${cond})`;
    });
    return Prisma.sql`(${Prisma.join(each, ' OR ')})`;
  }

  /** Owners of a dataset that a row needs any one of (§6.6): only those open to the rows now are noted */
  private async openOwners(tx: Tx, g: BuilderGrant, owners: readonly Owner[]): Promise<Owner[]> {
    if (!owners.length || g.d.owner.join === 'ALL') return [...owners];
    return withoutNestedLoops(
      tx,
      () => tx.$queryRaw<Owner[]>`
        SELECT DISTINCT o.k, o.id::text AS id
          FROM unnest(${owners.map((x) => x.k)}::int[], ${owners.map((x) => x.id)}::uuid[]) o(k, id)
         WHERE ${this.ownerOpen(g, g.open, g.p.ownerColumns)}`,
    );
  }

  /**
   * Owners of the related records that the rollups count for the rows (`parents`: their keys; null: every row of the
   * file), each rollup with the place of its opening; at most one more than a file notes (above it, its hash is kept).
   */
  private async rolled(tx: Tx, g: BuilderGrant, d: BuilderDefinition, parents: readonly string[] | null) {
    const out: { bit: number; cols: OwnerColumn[]; owners: Owner[]; full: boolean }[] = [];
    if (parents?.length === 0) return out;
    const { p, scope, related } = g;
    const max = this.config.EXPORT_JOB_MAX_SUBJECTS + 1;
    for (const [j, r] of p.rollups.entries()) {
      const bit = this.openingIndex(d, `${ROLLUP_OPENING}${r.index}`);
      if (bit === null || !r.ownerColumns.length) continue;
      const any = r.ds.owner.join === 'ANY';
      const owners = await this.builder.readFor(
        tx,
        () =>
          tx.$queryRaw<Owner[]>`
          SELECT o.k, o.id FROM (${p.rollupOwners(j, scope, related, parents)}) o
           WHERE ${any ? this.ownerOpen(g, g.rollupOpen[j]!, r.ownerColumns) : Prisma.sql`TRUE`}
           LIMIT ${max}`,
      );
      out.push({ bit, cols: r.ownerColumns, owners, full: owners.length >= max });
    }
    return out;
  }

  /** The place of an opening in the definition, or null (a file asked for before it had this opening) */
  private openingIndex(d: BuilderDefinition, opening: string): number | null {
    const i = d.openings.findIndex((x) => x[0] === opening);
    return i < 0 ? null : i;
  }

  /** Every owner of a grouped file, of its rows and its rollups' records (§6.6) */
  private async allSubjects(tx: Tx, g: BuilderGrant, d: BuilderDefinition): Promise<ExportSubjects> {
    const { p, scope, related } = g;
    const max = this.config.EXPORT_JOB_MAX_SUBJECTS + 1;
    const any = g.d.owner.join === 'ANY';
    const owners = await this.builder.readFor(
      tx,
      () =>
        tx.$queryRaw<Owner[]>`
        SELECT o.k, o.id FROM (${p.owners(scope, related)}) o
         WHERE ${any ? this.ownerOpen(g, g.open, p.ownerColumns) : Prisma.sql`TRUE`}
         LIMIT ${max}`,
    );
    const s = await this.subjectsOf(tx, g, d, owners, await this.rolled(tx, g, d, null));
    // as many pairs as were asked for: there may be more, and a list that leaves somebody out would let the file through
    return owners.length >= max ? { ...s, tooMany: true } : s;
  }

  /** The people whose rows a grouped file reads (its location log), other than the person who asks */
  private async peopleOf(tx: Tx, g: BuilderGrant): Promise<string[]> {
    const rows = await this.builder.readFor(tx, () => tx.$queryRaw<{ id: string }[]>(g.p.people(g.scope)));
    return rows.map((r) => r.id).filter((u) => u !== g.c.auth.userId);
  }

  /**
   * Whose records went into the file, with the openings each was open to (§6.6): every owner of a row is open to the rows
   * (bit 0); a person also to the exact places when the person who asks may follow them now (or is them); the owners of
   * the related records of a rollup to that rollup's opening only.
   */
  private async subjectsOf(
    tx: Tx,
    g: BuilderGrant,
    d: BuilderDefinition,
    owners: readonly Owner[],
    rolled: readonly { bit: number; cols: OwnerColumn[]; owners: Owner[]; full: boolean }[],
  ): Promise<ExportSubjects> {
    const sets = {
      user: new Map<string, number>(),
      customer: new Map<string, number>(),
      node: new Map<string, number>(),
    };
    const note = (kind: OwnerColumn['kind'] | undefined, id: string, bit: number) => {
      if (!kind) return;
      const m = sets[kind];
      m.set(id, (m.get(id) ?? 0) | (1 << bit));
    };
    for (const x of owners) note(g.p.ownerColumns[x.k]?.kind, x.id, 0);
    const rowUsers = [...sets.user.keys()];
    for (const [i, cols] of d.openings.entries()) {
      if (cols[0] !== POSITIONS_OPENING || !rowUsers.length) continue;
      for (const x of await this.openFor(tx, g, this.openingsOf(g, d)[i]!, rowUsers)) if (x.open) note('user', x.id, i);
    }
    for (const r of rolled) for (const x of r.owners) note(r.cols[x.k]?.kind, x.id, r.bit);
    const bits: OpeningBits = {};
    const ids = (m: Map<string, number>) =>
      [...m].map(([id, b]) => {
        if (b !== 1) bits[id] = b;
        return id;
      });
    const all = { userIds: ids(sets.user), customerIds: ids(sets.customer), nodeIds: ids(sets.node), bits };
    return rolled.some((r) => r.full) ? { ...all, tooMany: true } : all;
  }

  private async openFor(tx: Tx, g: BuilderGrant, open: readonly Visible[], ids: readonly string[]) {
    if (!open.length) return [];
    const today = g.c.ctx.today;
    const me = g.c.auth.userId;
    return withoutNestedLoops(
      tx,
      () => tx.$queryRaw<{ id: string; open: boolean }[]>`
        SELECT f.id::text AS id,
               (u.id IS NOT NULL AND (f.id = ${me}::uuid OR (${this.reportAccess.person(open, Prisma.sql`f.id`, today)}) IS TRUE)) AS open
          FROM unnest(${[...ids]}::uuid[]) f(id) LEFT JOIN users u ON u.id = f.id`,
    );
  }

  /**
   * May the person still have the file? Each opening by itself: every person, customer and node of the file it was open to
   * must be open to it now (§6.6); a loss refuses the file, an addition never does.
   */
  private async stillOpen(
    tx: Tx,
    viewer: ExportViewer,
    file: ExportFileRef<Definition>,
    grant: Grant,
    how: 'stillValid' | 'mayDownload',
  ): Promise<boolean> {
    const d = file.definition;
    if (d.kind === 'STANDARD' || grant.kind === 'STANDARD')
      return this.report.access[how](tx, viewer, { ...file, definition: (d as StandardDefinition).report }, grant.g);
    const g = grant.g;
    const openings = this.openingsOf(g, d);
    // rows of nobody can be checked by nobody: only the whole organization keeps such a file
    if (!g.p.ownerColumns.length) return openings.every((o) => o.some((v) => seesAll(v)));
    const today = g.c.ctx.today;
    const me = g.c.auth.userId;
    for (const [i, open] of openings.entries()) {
      if (open.some((v) => seesAll(v))) continue;
      const s = file.subjects;
      const bit = 1 << i;
      if (!open.length) {
        if (file.hashed) return false;
        if ([...s.userIds, ...s.customerIds, ...s.nodeIds].some((id) => (bitsOf(s, id) & bit) !== 0)) return false;
        continue;
      }
      // related records of nobody can be checked by nobody: only the whole organization keeps them
      const j = this.rollupAt(g, d.openings[i]?.[0]);
      if (j !== null && !g.p.rollups[j]!.ownerColumns.length) return false;
      // the rows of a file of the whole organization: more than its subjects can say
      if (i === 0 && file.scopeType === 'ORG') return false;
      if (file.hashed) {
        if (!(await customersStillOpen(this.scope, tx, open, { ...file, scopeType: scopeTypeOf(open) }))) return false;
        continue;
      }
      const pick = (ids: readonly string[]) => ids.filter((id) => (bitsOf(s, id) & bit) !== 0);
      const users = pick(s.userIds).filter((u) => u !== me);
      const [customers, nodes] = [pick(s.customerIds), pick(s.nodeIds)];
      if (!users.length && !customers.length && !nodes.length) continue;
      const [r] = await withoutNestedLoops(
        tx,
        () => tx.$queryRaw<{ gone: boolean }[]>`
        SELECT EXISTS (
            SELECT 1 FROM unnest(${users}::uuid[]) f(id) LEFT JOIN users u ON u.id = f.id
             WHERE u.id IS NULL OR (${this.reportAccess.person(open, Prisma.sql`f.id`, today)}) IS NOT TRUE)
          OR EXISTS (
            SELECT 1 FROM unnest(${customers}::uuid[]) f(id) LEFT JOIN customers c ON c.id = f.id
             WHERE c.id IS NULL OR (${this.reportAccess.customer(open, 'c')}) IS NOT TRUE)
          OR EXISTS (
            SELECT 1 FROM unnest(${nodes}::uuid[]) f(id) LEFT JOIN hierarchy_nodes n ON n.id = f.id
             WHERE n.id IS NULL
                OR (n.tree_key = ${REPORTING_TREE}
                    AND (${this.reportAccess.node(open, REPORTING_TREE, Prisma.sql`n.id`, today)}) IS NOT TRUE)
                OR (n.tree_key = ${TERRITORY_TREE}
                    AND (${this.reportAccess.node(open, TERRITORY_TREE, Prisma.sql`n.id`, today)}) IS NOT TRUE)) AS gone`,
      );
      if (r?.gone !== false) return false;
    }
    return true;
  }

  // ───────────────────────────── cells and texts ─────────────────────────────

  /** A METERS output is two columns: the number, and beside it "More than this distance" yes / no (§4.2d) */
  private columnsOf(o: Output, locale: string): ExportColumn[] {
    const one: ExportColumn = { key: o.key, label: o.label, ...fileType(o) };
    if (o.type !== 'meters') return [one];
    return [one, { key: `${o.key}__over`, label: fileText('moreThanDistance', locale), type: 'TEXT' }];
  }

  /**
   * `level`: of a grouped file, the groups the row is of (1 = the first level); a subtotal (above the last level) says
   * "Total" in the column of the first group it adds up
   */
  private row(g: BuilderGrant, d: BuilderDefinition, cells: Record<string, BuilderCell>, level: number): ExportCell[] {
    const groups = g.p.outputs.filter((o) => o.kind === 'GROUP');
    const total = g.p.grouped && level > 0 && level < groups.length ? groups[level]!.key : null;
    return g.outputs.flatMap((o) => {
      const v = cells[o.key] ?? null;
      if (o.key === total) return [fileText('total', d.locale)];
      if (o.type !== 'meters') return [this.cell(v, d.locale)];
      const m = v as { value: string; over?: true } | null;
      return [m ? m.value : null, m ? fileText(m.over ? 'yes' : 'no', d.locale) : null];
    });
  }

  private cell(v: BuilderCell, locale: string): ExportCell {
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return fileText(v ? 'yes' : 'no', locale);
    if (typeof v === 'object') {
      if ('name' in v) return v.name;
      if ('label' in v) return v.label;
      if ('value' in v) return v.value;
      return null;
    }
    return v;
  }

  /** A value of the totals line: in the job's language; a limited distance keeps its "more than" (§4.2d) */
  private text(o: Output, v: BuilderCell, locale: string): string {
    if (o.type === 'meters' && v && typeof v === 'object' && 'value' in v) {
      const m = v;
      return m.over ? `${m.value} (${fileText('moreThanDistance', locale)})` : m.value;
    }
    const c = this.cell(v, locale);
    return c === null || c === undefined ? '' : String(c);
  }

  /**
   * The filters of the query as the person may read them (§5.4): field, operator and values (names of people, nodes,
   * customers) in the job's language; those of a rollup named by it. A value a shared view hides is "Hidden".
   */
  private async filterLines(tx: Tx, p: Plan, q: Query, mine: boolean, texts: BuilderTexts, locale: string) {
    const out: { label: string; value: string }[] = [];
    const line = async (field: FieldDef | undefined, f: Query['filters'][number], name: (l: string) => string) => {
      // a field the person may not use is not in the plan's fields (a stored view left it out)
      if (!field) return;
      const label = name(texts.text(field.labels, field.term) || field.key);
      const hide =
        (typeof f.value === 'object' && f.value !== null && !Array.isArray(f.value)) ||
        (!mine && field.personal && field.type === 'text' && f.value !== undefined);
      const op = operatorText(f.op, locale);
      if (hide) {
        out.push({ label, value: `${op.replace('{n}', '').trim()} ${fileText('hidden', locale)}` });
        return;
      }
      const raw = f.value === undefined ? [] : Array.isArray(f.value) ? f.value : [f.value];
      const hidden = fileText('hidden', locale);
      // an id of a filter outside the person's access (a shared view) is hidden as well
      let shown = raw.map((v) =>
        typeof v === 'object' ? hidden : typeof v === 'boolean' ? fileText(v ? 'yes' : 'no', locale) : String(v),
      );
      const names = nameTable(field);
      if (names && shown.length) {
        const rows = await tx.$queryRaw<{ id: string; name: string }[]>`
          SELECT n.id::text AS id, n.${Prisma.raw(names.name)} AS name FROM ${Prisma.raw(names.table)} n
           WHERE n.id::text = ANY(${shown}::text[])`;
        const byId = new Map(rows.map((r) => [r.id, r.name]));
        shown = shown.map((id) => byId.get(id) ?? (id === hidden ? hidden : '–'));
      } else if (field.type === 'status' || field.type === 'master') {
        const values = texts.values(field);
        shown = shown.map((code) => values.get(code) ?? code);
      }
      const value =
        f.op === 'lastDays'
          ? op.replace('{n}', shown[0] ?? '')
          : [op, f.op === 'between' ? shown.join(' – ') : shown.join(', ')].filter(Boolean).join(' ');
      out.push({ label, value });
    };
    for (const f of q.filters) {
      const field = p.ds.fields.find((x) => x.key === f.field);
      await line(field && p.used.includes(field) ? field : undefined, f, (l) => l);
    }
    for (const r of p.rollups) {
      const asked = q.rollups[r.index];
      const name = p.outputs.find((o) => o.key === `rollup:${r.index}`)?.label ?? texts.text(r.rel.labels);
      for (const f of asked?.filters ?? []) {
        const field = r.ds.fields.find((x) => x.key === f.field);
        await line(field && r.used.includes(field) ? field : undefined, f, (l) => `${name} – ${l}`);
      }
    }
    return out;
  }
}
