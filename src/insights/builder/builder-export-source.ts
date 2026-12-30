import { createHash } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { ExportQueryRequest } from '../../contracts/builder.js';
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
import { fileText } from '../exports/report-texts.js';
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
import { customersStillOpen, scopeHashOf, withoutNestedLoops } from '../exports/subjects.js';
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
import type { DatasetDef } from './builder-types.js';
import { BUILDER_MODULE } from './catalogue.js';
import type { Mode, Output, Plan, Query } from './query-plan.js';
import { ViewsService } from './views.service.js';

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
  /** The openings of the file (§6.6): 0 = the rows (every key of the file), then `@positions` when a METERS field is used */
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
/** Every row: far above any file's limit, and offset + limit + 1 of the grouped page stays an int4 */
const ALL_ROWS = 1_000_000_000;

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
  ) {}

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
        const { columns, filters, sort } = view.query;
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
        title: view.name,
      });
    }
    return this.prepareBuilder(tx, viewer, locale, {
      view: null,
      system: false,
      mode: 'OWN',
      opener: PERM.reportBuilderUse,
      query: asked.source.query,
      title: null,
    });
  }

  private async prepareBuilder(
    tx: Tx,
    viewer: ExportViewer,
    locale: string,
    a: { view: string | null; system: boolean; mode: Mode; opener: string; query: Query; title: string | null },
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
      openings: [keys, ...(meters ? [[POSITIONS_OPENING]] : [])],
    };
    return {
      definition: definition as Definition,
      title: a.title ?? (texts.text(d.labels, d.term) || d.key),
      columns: p.outputs.flatMap((o) => this.columnsOf(o, locale)),
      filters: { dataset: d.key } as Prisma.InputJsonObject,
      info: [
        ...(p.days ? [{ label: fileText('period', locale), value: `${p.days.from} – ${p.days.to}` }] : []),
        ...(await this.filterLines(tx, c, p, a.query, texts)),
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
    const { p, scope, related } = g.g;
    if (!p.grouped)
      return Prisma.sql`SELECT 1 FROM (${p.sql(scope, { offset: 0, limit: ALL_ROWS, keyset: { after: null } }, related)}) r`;
    // groups: the rows of the groups (the totals are no row of the file); aggregates alone: one row
    const groups = p.outputs.some((o) => o.kind === 'GROUP');
    return Prisma.sql`SELECT 1 FROM (${p.sql(scope, { offset: 0, limit: ALL_ROWS }, related)}) r
      ${groups ? Prisma.sql`WHERE r.__level > 0` : Prisma.empty}`;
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
    const groups = p.outputs.some((x) => x.kind === 'GROUP');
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
      rows = await this.builder.readFor(tx, () =>
        tx.$queryRaw<BuilderRow[]>(p.sql(scope, { offset, limit: o.limit, owners: !p.grouped }, related)),
      );
      // a grouped answer brings its totals as the first row of every page: they are the end of the file, not a row
      if (p.grouped && groups) rows = rows.filter((r) => Number(r.__level) !== 0);
      next = rows.length === o.limit ? { offset: offset + o.limit } : null;
    }
    const cells = await this.builder.cellsOf(tx, g.c, g.open, g.outputs, g.texts, rows);
    // whose records went into the file: of each row; of a grouped file all of the groups at once (they name nobody)
    const owners = p.grouped
      ? o.after
        ? []
        : await this.builder.readFor(tx, () => tx.$queryRaw<{ k: number; id: string }[]>(p.owners(scope, related)))
      : rows.flatMap((r) =>
          p.ownerColumns.flatMap((_, k) => {
            const id = r[`__o${k}`];
            return typeof id === 'string' && id ? [{ k, id }] : [];
          }),
        );
    const subjects = await this.subjectsOf(tx, g, d, owners);
    const me = g.c.auth.userId;
    return {
      rows: cells.map((r) => this.row(g, d, r)),
      next,
      subjects,
      ...(p.location ? { located: subjects.userIds.filter((u) => u !== me) } : {}),
    };
  }

  /** The totals of a grouped file (its first row), and the people behind them (all of the groups'). */
  async finish(tx: Tx, o: { grant: Grant; job: ExportJobRef<Definition> }): Promise<ExportFinish> {
    const d = o.job.definition;
    if (o.grant.kind === 'STANDARD' || d.kind === 'STANDARD')
      return this.report.finish
        ? this.report.finish(tx, { grant: o.grant.g, job: { ...o.job, definition: (d as StandardDefinition).report } })
        : {};
    const g = o.grant.g;
    const { p, scope, related } = g;
    if (!p.grouped || !p.outputs.some((x) => x.kind === 'GROUP')) return {};
    const [first] = await this.builder.readFor(tx, () =>
      tx.$queryRaw<BuilderRow[]>(p.sql(scope, { offset: 0, limit: 1 }, related)),
    );
    if (!first || Number(first.__level) !== 0) return {};
    const [cells] = await this.builder.cellsOf(tx, g.c, g.open, g.outputs, g.texts, [first]);
    const locale = d.locale;
    return {
      totals: g.outputs
        .filter((x) => x.kind !== 'GROUP' && d.columns.includes(x.key))
        .map((x) => ({ label: `${fileText('total', locale)}: ${x.label}`, value: this.text(cells![x.key] ?? null) })),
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

  /** The openings now, in the order of the definition: the rows, then the exact places (§4.2d) */
  private openingsOf(g: BuilderGrant, d: Pick<BuilderDefinition, 'openings'>): (readonly Visible[])[] {
    return [
      g.open,
      // exact places: by gps.timeline.view now; with the GPS module off now everybody of the rows sees them
      ...d.openings
        .slice(1)
        .map((cols): readonly Visible[] =>
          cols[0] === POSITIONS_OPENING ? (g.positions ? [g.positions.visible] : g.open) : [],
        ),
    ];
  }

  /**
   * Whose records went into the file, with the openings each was open to (§6.6): every owner is open to the rows (bit 0);
   * a person also to the exact places when the person who asks may follow them now (or is them).
   */
  private async subjectsOf(
    tx: Tx,
    g: BuilderGrant,
    d: BuilderDefinition,
    owners: readonly { k: number; id: string }[],
  ): Promise<ExportSubjects> {
    const kinds = g.p.ownerColumns;
    const of = (kind: string) => [...new Set(owners.filter((x) => kinds[x.k]?.kind === kind).map((x) => x.id))];
    const userIds = of('user');
    const bits: OpeningBits = {};
    const openings = this.openingsOf(g, d);
    for (let i = 1; i < openings.length; i++) {
      if (!userIds.length) break;
      for (const x of await this.openFor(tx, g, openings[i]!, userIds))
        if (x.open) bits[x.id] = (bits[x.id] ?? 1) | (1 << i);
    }
    return { userIds, customerIds: of('customer'), nodeIds: of('node'), bits };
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
        if ([...s.userIds, ...s.customerIds].some((id) => (bitsOf(s, id) & bit) !== 0)) return false;
        continue;
      }
      // the rows of a file of the whole organization: more than its subjects can say
      if (i === 0 && file.scopeType === 'ORG') return false;
      if (file.hashed) {
        if (!(await customersStillOpen(this.scope, tx, open, { ...file, scopeType: scopeTypeOf(open) }))) return false;
        continue;
      }
      const pick = (ids: readonly string[]) => ids.filter((id) => (bitsOf(s, id) & bit) !== 0);
      const users = pick(s.userIds).filter((u) => u !== me);
      const [customers, nodes] = [pick(s.customerIds), i === 0 ? s.nodeIds : []];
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

  private row(g: BuilderGrant, d: BuilderDefinition, cells: Record<string, BuilderCell>): ExportCell[] {
    return g.outputs.flatMap((o) => {
      const v = cells[o.key] ?? null;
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

  private text(v: BuilderCell): string {
    const c = this.cell(v, 'en');
    return c === null || c === undefined ? '' : String(c);
  }

  /** The filters of the query as a person reads them: field, operator, values (names of people, nodes, customers) */
  private async filterLines(tx: Tx, c: BuilderContext, p: Plan, q: Query, texts: BuilderTexts) {
    const out: { label: string; value: string }[] = [];
    for (const f of q.filters) {
      const field = p.ds.fields.find((x) => x.key === f.field);
      // a field the person may not use is not in the plan's fields (a stored view left it out)
      if (!field || !p.used.includes(field)) continue;
      const raw = f.value === undefined ? [] : Array.isArray(f.value) ? f.value : [f.value];
      let shown = raw.map(String);
      const names = nameTable(field);
      if (names && shown.length) {
        const rows = await tx.$queryRaw<{ id: string; name: string }[]>`
          SELECT n.id::text AS id, n.${Prisma.raw(names.name)} AS name FROM ${Prisma.raw(names.table)} n
           WHERE n.id::text = ANY(${shown}::text[])`;
        const byId = new Map(rows.map((r) => [r.id, r.name]));
        shown = shown.map((id) => byId.get(id) ?? '–');
      } else if (field.type === 'status' || field.type === 'master') {
        const values = texts.values(field);
        shown = shown.map((code) => values.get(code) ?? code);
      }
      out.push({ label: texts.text(field.labels, field.term) || field.key, value: [f.op, ...shown].join(' ') });
    }
    void c;
    return out;
  }
}
