import { createHash } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { ExportReportRequest } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { ScopeService, seesAll, storedScope } from '../../rbac/scope.service.js';
import { compareGrants } from '../../rbac/scope.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import type { Days } from '../kpi/figure-period.js';
import { FiguresService } from '../kpi/figures.service.js';
import { exportKeys, ReportAccess } from '../reports/report-access.js';
import { type ReportCursor, ReportReader } from '../reports/report-reader.js';
import type { ColumnDef } from '../reports/report-types.js';
import { type PreparedRun, ReportsService } from '../reports/reports.service.js';
import { fileText, REASON_TEXT } from './report-texts.js';
import {
  type ExportFileRef,
  type ExportFinish,
  type ExportLine,
  type ExportSource,
  ExportSources,
  type ExportSubjects,
  type ExportViewer,
} from './source.js';
import { scopeHashOf } from './subjects.js';
import type { ExportCell, ExportColumn } from './table.js';

const ASKED = ExportReportRequest.omit({ format: true, locale: true });
type Asked = z.output<typeof ASKED>;
/** What is stored with the job: the request, its period as days, and what the frame checks before every step. */
type Definition = {
  code: string;
  /** The period is always `{ from, to }` here (a preset of the request is turned into days once, at the request) */
  input: Omit<Asked, 'source'>;
  locale: string;
  /** Keys of the file besides those that open the report (`report.export.run` and the report's own) */
  keys: string[];
  module: string;
};
/** A run prepared for a file, as `ReportsService.file` cuts it, with what the frame needs of it. */
type Grant = {
  report: PreparedRun;
  parts: Days[];
  reordered: boolean;
  narrower: boolean;
  q: string | undefined;
  /** A column with location data is read (shown, sorted or filtered by): the people of a batch are logged */
  located: boolean;
  count: Prisma.Sql;
};
/** Where the next batch starts: a part of the period, and the last row read in it */
type Cursor = { part: number; after: ReportCursor | null };
type Row = { key: string; cells: Record<string, unknown>; reasons?: Record<string, string> };

/** Errors of a run that mean "not for this person any more": the job ends, nothing more is read. */
const REFUSED = new Set(['FORBIDDEN', 'NOT_FOUND', 'MODULE_NOT_ENABLED', 'VALIDATION_FAILED']);

/**
 * P11-C84: a column that is a figure (`kpi`, calculated by FiguresService) is only as wide as the export keys when the
 * figures are asked for with them (`alsoKeys` in the figure context of the run). Until the report service passes them, a
 * report with such a column has no file: otherwise it would hold the figures of the screen's wider scope.
 */
export function figuresFollowExportKeys(report: PreparedRun): boolean {
  if (!report.run.columns.some((col) => col.kpi)) return true;
  const also = (report.run.c as { alsoKeys?: unknown }).alsoKeys;
  return Array.isArray(also) && also.length > 0;
}
const notExportable = () =>
  new AppError('VALIDATION_FAILED', 'This report has no file yet: its figures do not follow the export keys', [
    { path: 'source.report', code: 'NOT_EXPORTABLE' },
  ]);

/** Report columns → the types of a file (§6.3). */
const FILE_TYPE: Record<string, Pick<ExportColumn, 'type' | 'decimals'>> = {
  COUNT: { type: 'NUMBER', decimals: 0 },
  NUMBER: { type: 'NUMBER', decimals: 2 },
  MONEY: { type: 'MONEY' },
  PERCENT: { type: 'PERCENT' },
  DISTANCE: { type: 'NUMBER', decimals: 2 },
  DURATION: { type: 'NUMBER', decimals: 2 },
  DATE: { type: 'DATE' },
  DATETIME: { type: 'DATETIME' },
};

/**
 * Every standard report as an export source (PHASE11_CONTRACT §6, B7b). One source for all of them: the report code is
 * part of the stored request, so a report added later (RPT-08 and on) needs nothing here. The rows, their order and the
 * rights are those of `ReportsService`, prepared for a file before every batch: a key, a module or a scope that was taken
 * away ends the file. Long periods are read in parts of a week (`ReportsService.file`).
 */
@Injectable()
export class ReportExportSource implements ExportSource<Definition, Grant, Cursor>, OnModuleInit {
  readonly key = 'report';
  /** A run that took too long is no loss of access: the batch is read again */
  readonly repeatsOverTime = true;

  constructor(
    private readonly sources: ExportSources,
    private readonly reports: ReportsService,
    private readonly reader: ReportReader,
    private readonly figures: FiguresService,
    private readonly reportAccess: ReportAccess,
    private readonly scope: ScopeService,
    private readonly tracking: TrackingAdminService,
  ) {}

  onModuleInit(): void {
    this.sources.register(this);
  }

  readonly access: ExportSource<Definition, Grant, Cursor>['access'] = {
    requires: (d) => d.keys,
    modules: (d) => [d.module],
    grant: (tx, viewer, d) => this.grantOf(tx, viewer, d),
    scopeType: (g) => {
      const open = g.report.run.open;
      if (open.some((v) => seesAll(v))) return 'ORG';
      const widest = open
        .flatMap((v) => v.grants)
        .sort((a, b) => compareGrants(b, a))
        .at(0);
      return widest?.scope ?? storedScope(open[0]!);
    },
    // each opening by itself, in a fixed order: any change of any of them changes the hash
    scopeHash: async (tx, _viewer, _d, g) => {
      const parts: string[] = [];
      for (const v of g.report.run.open) parts.push(await scopeHashOf(this.scope, tx, v));
      return createHash('sha256').update(parts.sort().join('|')).digest('hex');
    },
    stillValid: (tx, _viewer, file, g) => this.stillOpen(tx, file, g),
    mayDownload: (tx, _viewer, file, g) => this.stillOpen(tx, file, g),
  };

  async prepare(tx: Tx, viewer: ExportViewer, input: unknown, locale: string) {
    // a stored request comes back here ("Create it again"), so it is checked like a new one; a preset of the period is
    // turned into days again, today
    const asked = parseOrThrow(ASKED, input);
    const { source, ...run } = asked;
    const report = await this.prepared(tx, viewer, source.report, run, locale);
    const { def } = report.run;
    const file = this.reports.file(report);
    const definition: Definition = {
      code: def.code,
      input: {
        ...run,
        // the own filters (a catch-all of the schema) cannot be told apart from `period` by the type alone
        filters: { ...run.filters, period: { from: report.run.days.from, to: report.run.days.to } } as Asked['filters'],
      },
      locale,
      keys: exportKeys(def),
      module: def.module,
    };
    return {
      definition,
      title: report.texts.text(def.labels, def.term) || def.code,
      columns: report.run.columns.map((c) => this.column(report, c)),
      filters: asked.filters as Prisma.InputJsonObject,
      info: [
        ...(await this.info(tx, report, run.q, locale)),
        ...(file.reordered ? [{ label: fileText('order', locale), value: fileText('reordered', locale) }] : []),
        ...(report.hiddenFields.length
          ? [{ label: fileText('hiddenFields', locale), value: report.hiddenFields.join(', ') }]
          : []),
      ],
    };
  }

  /**
   * P11-C84: the scopes of the file's keys (§6.6) are narrower than those of the screen's: by the report's own rule
   * (`ReportAccess.narrower`), as the report is defined now. The frame writes the sentence.
   */
  async narrower(tx: Tx, viewer: ExportViewer, d: Definition): Promise<boolean> {
    const v = { permissions: viewer.authz.permissions, modules: viewer.modules };
    const { report } = await this.reports.opened(tx, viewer.auth, v, d.code, 'EXPORT');
    return this.reportAccess.narrower(viewer.auth, report.def, v) === true;
  }

  countQuery(g: Grant): Prisma.Sql {
    return g.count;
  }

  async batch(
    tx: Tx,
    o: Parameters<ExportSource<Definition, Grant, Cursor>['batch']>[1],
  ): ReturnType<ExportSource<Definition, Grant, Cursor>['batch']> {
    const g = o.grant;
    const at = o.after ?? { part: 0, after: null };
    const part = g.parts[at.part];
    if (!part) return { rows: [], next: null, subjects: { userIds: [], customerIds: [], nodeIds: [] } };
    // above EXPORT_DEFAULT_ORDER_ROWS rows the frame asks for the report's standard order (§6.2)
    const report = o.order === 'DEFAULT' ? { ...g.report, sort: g.report.run.def.defaultSort } : g.report;
    const b = await this.reports.batch(tx, report, { q: g.q, part, after: at.after, limit: o.limit });
    const next: Cursor | null = b.next
      ? { part: at.part, after: b.next }
      : at.part + 1 < g.parts.length
        ? { part: at.part + 1, after: null }
        : null;
    const me = g.report.run.c.auth.userId;
    return {
      rows: (b.rows as Row[]).map((r) => this.row(g.report, r)),
      next,
      subjects: this.subjects(g, b.userIds),
      ...(g.located ? { located: b.userIds.filter((u) => u !== me) } : {}),
    };
  }

  /** The totals of the file's records, from a run prepared just now; and what only the whole file can say. */
  async finish(tx: Tx, o: { grant: Grant; job: { definition: Definition } }): Promise<ExportFinish> {
    const g = o.grant;
    const { run } = g.report;
    const locale = o.job.definition.locale;
    const t = await this.reports.totals(tx, g.report, { q: g.q });
    const extra = t as typeof t & {
      people?: string[];
      incomplete?: 'BUILDING' | 'RETENTION' | null;
      structureChanged?: boolean;
      hiddenWhy?: readonly ('LEFT' | 'NOT_VISIBLE')[];
    };
    const reasons = (t as { reasons?: Record<string, string> }).reasons ?? {};
    const totals: ExportLine[] = run.columns
      .filter((c) => c.total !== undefined || c.key in t.cells || c.key in reasons)
      .map((c) => ({
        label: `${fileText('total', locale)}: ${this.label(g.report, c)}`,
        value: this.text(g.report, c, (t.cells as Record<string, unknown>)[c.key] ?? null, reasons[c.key], locale),
      }));
    const note = (key: Parameters<typeof fileText>[0]) => ({
      label: fileText('note', locale),
      value: fileText(key, locale),
    });
    const me = run.c.auth.userId;
    return {
      totals,
      info: [
        ...(extra.incomplete ? [note(extra.incomplete === 'BUILDING' ? 'building' : 'retention')] : []),
        // who opens the rows (§13.B6a): one sentence per reason, people who left first
        ...(['LEFT', 'NOT_VISIBLE'] as const)
          .filter((w) => (extra.hiddenWhy ?? (t.hidden ? ['NOT_VISIBLE'] : [])).includes(w))
          .map((w) => note(w === 'LEFT' ? 'hiddenLeft' : 'hiddenNotVisible')),
        ...(extra.structureChanged ? [note('structureChangedAfterClosure')] : []),
      ],
      located: t.behind.filter((u) => u !== me),
      ...(extra.people ? { subjects: this.subjects(g, extra.people) } : {}),
    };
  }

  async logLocation(tx: Tx, viewer: ExportViewer, job: { definition: Definition }, people: readonly string[]) {
    const p = job.definition.input.filters.period as Days;
    // whose positions a file shows: their number, and the people themselves (§2.8b, §6.8)
    const ids = [...new Set(people)].sort();
    await this.tracking.access(tx, viewer.auth, 'EXPORT', null, p, ids.length, ids);
  }

  // ───────────────────────────── the run ─────────────────────────────

  private async prepared(
    tx: Tx,
    viewer: ExportViewer,
    code: string,
    run: Omit<Asked, 'source'>,
    locale: string,
  ): Promise<PreparedRun> {
    const c = await this.figures.context(tx, viewer.auth, viewer.authz, viewer.modules, new Date());
    // the texts of the file in the language of the job, not in the person's
    const report = await this.reports.prepare(tx, { ...c, language: locale }, code, run, 'EXPORT');
    if (!figuresFollowExportKeys(report)) throw notExportable();
    return report;
  }

  private async grantOf(tx: Tx, viewer: ExportViewer, d: Definition): Promise<Grant | null> {
    let report: PreparedRun;
    try {
      report = await this.prepared(tx, viewer, d.code, d.input, d.locale);
    } catch (e) {
      if (e instanceof AppError && REFUSED.has(e.code)) return null;
      throw e;
    }
    const file = this.reports.file(report);
    const { run, ds, sort } = file.report;
    const rows = await this.reader.rows(tx, run, ds, d.input.q);
    return {
      ...file,
      q: d.input.q,
      located: this.reader.usedColumns(run, ds, sort).some((c) => this.reader.isLocation(run, c)),
      count: Prisma.sql`SELECT 1 FROM (${rows}) r WHERE r."__row"`,
    };
  }

  /**
   * Whose records went into the file: the people of the rows, the customer and the nodes that were asked for. People who
   * were outside the scope when the file was made are in no row and are not collected (§6.6).
   */
  private subjects(g: Grant, userIds: readonly string[]): ExportSubjects {
    const { filters, customerId } = g.report.run;
    return {
      userIds: [...userIds],
      customerIds: customerId ? [customerId] : [],
      nodeIds: [filters.nodeId, filters.territoryNodeId].filter((x): x is string => !!x),
    };
  }

  /** Is everybody and everything in the file still open to the person, by one of the report's openings? */
  private async stillOpen(
    tx: Tx,
    file: Pick<ExportFileRef<Definition>, 'subjects' | 'hashed' | 'scopeType'>,
    g: Grant,
  ): Promise<boolean> {
    const open = g.report.run.open;
    if (open.some((v) => seesAll(v))) return true;
    if (file.scopeType === 'ORG') return false;
    // more people than are stored one by one: the frame has compared the hash of every opening
    if (file.hashed) return true;
    const today = g.report.run.c.today;
    const { userIds, customerIds, nodeIds } = file.subjects;
    const [r] = await tx.$queryRaw<{ gone: boolean }[]>`
      SELECT EXISTS (
          SELECT 1 FROM unnest(${userIds}::uuid[]) f(id) LEFT JOIN users u ON u.id = f.id
           WHERE u.id IS NULL OR (${this.reportAccess.person(open, Prisma.sql`f.id`, today)}) IS NOT TRUE)
        OR EXISTS (
          SELECT 1 FROM unnest(${customerIds}::uuid[]) f(id) LEFT JOIN customers c ON c.id = f.id
           WHERE c.id IS NULL OR (${this.reportAccess.customer(open, 'c')}) IS NOT TRUE)
        OR EXISTS (
          SELECT 1 FROM unnest(${nodeIds}::uuid[]) f(id) LEFT JOIN hierarchy_nodes n ON n.id = f.id
           WHERE n.id IS NULL
              OR (n.tree_key = ${REPORTING_TREE}
                  AND (${this.reportAccess.node(open, REPORTING_TREE, Prisma.sql`n.id`, today)}) IS NOT TRUE)
              OR (n.tree_key = ${TERRITORY_TREE}
                  AND (${this.reportAccess.node(open, TERRITORY_TREE, Prisma.sql`n.id`, today)}) IS NOT TRUE)) AS gone`;
    return r?.gone === false;
  }

  // ───────────────────────────── cells and texts ─────────────────────────────

  private label(report: PreparedRun, c: ColumnDef): string {
    return report.texts.text(c.labels, c.term) || c.key;
  }

  private column(report: PreparedRun, c: ColumnDef): ExportColumn {
    return { key: c.key, label: this.label(report, c), ...(FILE_TYPE[c.type] ?? { type: 'TEXT' as const }) };
  }

  /** One row of the screen as cells of the file: a value, or the sentence that says why there is none. */
  private row(report: PreparedRun, r: Row): ExportCell[] {
    const locale = report.texts.language;
    return report.run.columns.map((c) => this.cell(c, r.cells[c.key] ?? null, r.reasons?.[c.key], locale));
  }

  private cell(c: ColumnDef, v: unknown, reason: string | undefined, locale: string): ExportCell {
    if (v === null || v === undefined) return reason ? this.reason(reason, locale) : null;
    if (typeof v === 'boolean') return fileText(v ? 'yes' : 'no', locale);
    if (Array.isArray(v)) return (v as { label: string }[]).map((x) => x.label).join(', ');
    if (typeof v === 'object') {
      const o = v as { label?: string; name?: string; code?: string | null };
      // a person or a customer: the name with the code, so that two people of the same name are told apart
      if (o.name !== undefined) return o.code ? `${o.name} (${o.code})` : o.name;
      return o.label ?? null;
    }
    // numbers come as text from the reader (exact decimals); a number of a source of its own is written as it is
    const text = typeof v === 'number' ? String(v) : (v as string);
    return c.type === 'DATE' ? text.slice(0, 10) : text;
  }

  private text(report: PreparedRun, c: ColumnDef, v: unknown, reason: string | undefined, locale: string): string {
    const cell = this.cell(c, v, reason, locale);
    return cell === null || cell === undefined ? '' : String(cell);
  }

  private reason(code: string, locale: string): string {
    const key = REASON_TEXT[code];
    return key ? fileText(key, locale) : code;
  }

  /** The request as a person reads it: period, the common filters with their names, the report's own filters. */
  private async info(tx: Tx, report: PreparedRun, q: string | undefined, locale: string): Promise<ExportLine[]> {
    const { run, texts } = report;
    const out: ExportLine[] = [{ label: fileText('period', locale), value: `${run.days.from} – ${run.days.to}` }];
    const names: [keyof typeof run.filters | 'customerId' | 'beatId', string | null | undefined, Prisma.Sql][] = [
      [
        'nodeId',
        run.filters.nodeId,
        Prisma.sql`SELECT name FROM hierarchy_nodes WHERE id = ${run.filters.nodeId}::uuid`,
      ],
      [
        'territoryNodeId',
        run.filters.territoryNodeId,
        Prisma.sql`SELECT name FROM hierarchy_nodes WHERE id = ${run.filters.territoryNodeId}::uuid`,
      ],
      ['teamId', run.filters.teamId, Prisma.sql`SELECT name FROM teams WHERE id = ${run.filters.teamId}::uuid`],
      ['userId', run.filters.userId, Prisma.sql`SELECT name FROM users WHERE id = ${run.filters.userId}::uuid`],
      ['customerId', run.customerId, Prisma.sql`SELECT name FROM customers WHERE id = ${run.customerId}::uuid`],
      ['beatId', run.beatId, Prisma.sql`SELECT name FROM beats WHERE id = ${run.beatId}::uuid`],
    ];
    const terms = await this.terms(tx, locale);
    // every id was checked against the report's openings by `prepare`: its name may be shown
    for (const [key, id, sql] of names) {
      if (!id) continue;
      const [n] = await tx.$queryRaw<{ name: string }[]>(sql);
      const label =
        (key === 'customerId' && terms.customer) || (key === 'beatId' && terms.beat) || fileText(key, locale);
      out.push({ label, value: n?.name ?? '–' });
    }
    if (run.includeInactive) out.push({ label: fileText('inactive', locale), value: fileText('included', locale) });
    if (q) out.push({ label: fileText('search', locale), value: q });
    for (const [key, v] of Object.entries(run.own)) {
      const f = run.def.filters.find((x) => x.key === key);
      if (!f) continue;
      const shown =
        typeof v === 'boolean'
          ? fileText(v ? 'yes' : 'no', locale)
          : typeof v === 'number'
            ? String(v)
            : v.map((code) => texts.values(f).get(code) ?? code).join(', ');
      out.push({ label: texts.text(f.labels, f.term) || key, value: shown });
    }
    return out;
  }

  /** The organization's own words for customer and beat, in the language of the job. */
  private async terms(tx: Tx, locale: string): Promise<{ customer?: string; beat?: string }> {
    const rows = await tx.tenantTerminology.findMany({
      where: { key: { in: ['customer', 'beat'] }, deletedAt: null },
      select: { key: true, labels: true },
    });
    const of = (k: string) => {
      const l = rows.find((r) => r.key === k)?.labels as Record<string, string> | undefined;
      return l?.[locale] || l?.en || undefined;
    };
    return { customer: of('customer'), beat: of('beat') };
  }
}
