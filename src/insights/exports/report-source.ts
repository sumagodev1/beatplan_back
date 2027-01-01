import { createHash } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { ExportReportRequest } from '../../contracts/insights.js';
import { type DataScope, Prisma } from '../../generated/prisma/client.js';
import { wordOf } from '../../masters/term-text.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { ScopeService, seesAll, storedScope, type Visible } from '../../rbac/scope.service.js';
import { compareGrants } from '../../rbac/scope.js';
import { PERM } from '../../rbac/permission-keys.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import type { Days } from '../kpi/figure-period.js';
import { FiguresService } from '../kpi/figures.service.js';
import { byDataKey, exportKeys, ReportAccess } from '../reports/report-access.js';
import { type ReportCursor, ReportReader, usedColumnsOf } from '../reports/report-reader.js';
import type { ColumnDef, ReportDef } from '../reports/report-types.js';
import { type PreparedRun, ReportsService, type RowSubject, subjectOf } from '../reports/reports.service.js';
import { fileText, REASON_TEXT } from './report-texts.js';
import {
  bitsOf,
  type ExportFileRef,
  type ExportJobRef,
  type ExportFinish,
  type ExportLine,
  type ExportSource,
  ExportSources,
  type ExportSubjects,
  type ExportViewer,
  MAX_OPENINGS,
  type OpeningBits,
} from './source.js';
import { customersStillOpen, scopeHashOf } from './subjects.js';
import { withoutNestedLoops } from '../../prisma/without-nested-loops.js';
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
  /**
   * The columns of the file, in their order, as they were open at the request. Every batch builds its rows by these keys:
   * one that is closed later ends the job (ACCESS_LOST), one that opened later is not added (B7b review).
   * Missing in jobs from before.
   */
  columns?: string[];
  /** Whose rows these are (`ReportsService.batch`): a file of customers is checked by its customers */
  subject?: RowSubject;
  /**
   * The openings of the file (§6.6), once each: 0 = the rows, then one per set of keys of columns of their own (the five
   * visit columns of RPT-10 are one), as the keys of their columns. Bit i of a subject = opening i. Missing in jobs from
   * before: the rows only.
   */
  openings?: string[][];
  /**
   * Rows at the request, of a report whose rows are figures (RPT-14, 16, 17, 23): no statement could count them. Only
   * for the size of the file (§6.2).
   */
  figureRows?: number;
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
  /** null = its rows are figures (`Definition.figureRows`) */
  count: Prisma.Sql | null;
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
/** The opening of the exact places of other people (§4.2d) in `Definition.openings`: never a column key */
export const POSITIONS_OPENING = '@positions';
/**
 * The openings of a file (§6.6), once each: the rows (no columns), then every set of keys of columns of their own, by the
 * column's definition (`requires`, and `report.data.view` where it opens the column too), in the order of the columns.
 */
export function openingsOfColumns(report: PreparedRun): string[][] {
  const { run, ds, sort } = report;
  // not only the columns shown: those that order or choose the rows, and those through which a row exists at all
  const used = new Set([
    ...usedColumnsOf(run, ds, sort).map((c) => c.key),
    ...Object.keys(run.own).flatMap((k) => ds.filterUses?.[k] ?? []),
    ...Object.keys(ds.presence?.also ?? {}),
  ]);
  const by = new Map<string, string[]>();
  for (const c of run.def.columns) {
    if (!used.has(c.key) || !run.columnOpen.has(c.key)) continue;
    const id = JSON.stringify([[...(c.requires ?? [])].sort(), !!c.byDataView]);
    by.set(id, [...(by.get(id) ?? []), c.key]);
  }
  const out = [[], ...by.values()];
  // §4.2d: exact distances of other people are open by gps.timeline.view; the file must keep that right for them
  // also when it only orders or chooses the rows: the order of exact distances tells them. Also when the GPS module is
  // off at the time (then everything is exact): a file made then is refused once the module is on for whoever may not
  // see them (review of B6d)
  if (run.def.columns.some((c) => c.type === 'METERS' && used.has(c.key))) out.push([POSITIONS_OPENING]);
  return withinBits(out, run.def.code);
}
/** One bit each in an integer */
function withinBits(openings: string[][], code: string): string[][] {
  if (openings.length > MAX_OPENINGS) throw new Error(`Report ${code} has more than ${MAX_OPENINGS} openings`);
  return openings;
}
/**
 * An opening of one key by itself: in a file of records each key that opens the rows, in a file of figures (RPT-14, 16,
 * 17, 23) `report.data.view` and the keys behind the values, as far as the person held them when the file was made. So
 * the file says by which way it was made: losing that key, or a smaller scope of it, closes the download (P11-B204).
 */
const KEY_OPENING = '@key:';
/** Customers named in a file of records */
const CUSTOMERS_OPENING = '@customers';
/**
 * Stands in a file of records for rows that were read while every key was open for the whole organization: they may be
 * nobody's (the system, support staff). Nobody has this id, so any smaller scope ends the file. The scope type of the file
 * is that of its first moment and does not say it, when a role was wider for a moment while the file was made.
 */
export const NOBODY = '00000000-0000-0000-0000-000000000000';
/**
 * A file of records (RPT-21) is open key by key: an entry may lie in the scope of one key by its actor and in that of
 * another by the person it is about. So each key is an opening of its own, and the customers named in it are the last.
 */
export const openingsOfRecords = (def: Pick<ReportDef, 'viewKeys' | 'exportKeys'>): string[][] => [
  [],
  ...[...new Set([PERM.reportStandardView, ...def.viewKeys, ...exportKeys(def)])].map((k) => [`${KEY_OPENING}${k}`]),
  [CUSTOMERS_OPENING],
];
/** The widest scope of one opening and its ways in */
function scopeTypeOf(open: readonly Visible[]): DataScope {
  if (open.some((v) => seesAll(v))) return 'ORG';
  const widest = open
    .flatMap((v) => v.grants)
    .sort((a, b) => compareGrants(b, a))
    .at(0);
  return widest?.scope ?? storedScope(open[0]!);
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
  METERS: { type: 'NUMBER', decimals: 2 },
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
  /** The edition of each attempt's first batch (`sameEdition`) */
  private readonly editions = new Map<string, string>();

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
    scopeType: (g) => scopeTypeOf(g.report.run.open),
    // every opening of the file by itself, in its order, and each of its ways in: any change of any of them changes it
    scopeHash: async (tx, _viewer, d, g) => {
      const parts: string[] = [];
      for (const open of this.openingsOf(g, d)) {
        const each: string[] = [];
        for (const v of open) each.push(await scopeHashOf(this.scope, tx, v));
        parts.push(each.sort().join(','));
      }
      return createHash('sha256').update(parts.join('|')).digest('hex');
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
    const figureRows = await this.reports.figureCount(tx, report, { q: run.q });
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
      columns: report.run.columns.map((c) => c.key),
      subject: subjectOf(report.ds),
      openings:
        report.ds.subject === 'RECORD'
          ? openingsOfRecords(def)
          : withinBits([...openingsOfColumns(report), ...(await this.figureKeys(tx, report))], def.code),
      ...(figureRows === null ? {} : { figureRows }),
    };
    return {
      definition,
      title: report.texts.title(def) || def.code,
      columns: report.run.columns.flatMap((c) => this.columns(report, c)),
      filters: asked.filters as Prisma.InputJsonObject,
      info: [
        ...(await this.info(tx, report, run.q, locale)),
        // the rows behind a row: which row
        ...(report.groupLine ? [report.groupLine] : []),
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
    return this.reportAccess.narrower(viewer.auth, report, v) === true;
  }

  countQuery(g: Grant, d: Definition): Prisma.Sql {
    return g.count ?? Prisma.sql`SELECT 1 FROM generate_series(1, ${d.figureRows ?? 0}::int)`;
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
    await this.sameEdition(tx, o.job, g);
    const b = await this.reports.batch(tx, report, { q: g.q, part, after: at.after, limit: o.limit });
    const subjects = await this.subjects(tx, g, o.job.definition, b);
    const next: Cursor | null = b.next
      ? { part: at.part, after: b.next }
      : at.part + 1 < g.parts.length
        ? { part: at.part + 1, after: null }
        : null;
    const me = g.report.run.c.auth.userId;
    return {
      rows: (b.rows as Row[]).map((r) => this.row(g.report, r)),
      next,
      subjects,
      // figures say themselves whose location data they show; other rows show that of their people
      ...(b.located || g.located ? { located: (b.located ?? b.userIds).filter((u) => u !== me) } : {}),
    };
  }

  /** The totals of the file's records, from a run prepared just now; and what only the whole file can say. */
  async finish(tx: Tx, o: { grant: Grant; job: ExportJobRef<Definition> }): Promise<ExportFinish> {
    const g = o.grant;
    await this.sameEdition(tx, o.job, g, true);
    const { run } = g.report;
    const locale = o.job.definition.locale;
    const t = await this.reports.totals(tx, g.report, { q: g.q });
    const extra = t;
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
        ...((t as { changedSinceClosure?: true }).changedSinceClosure ? [note('totalsOfClosure')] : []),
      ],
      located: t.behind.filter((u) => u !== me),
      // the people behind the totals; a file of customers names its customers (the rows), not the people
      ...(extra.people && o.job.definition.subject !== 'CUSTOMER'
        ? {
            subjects: await this.subjects(tx, g, o.job.definition, {
              subject: 'PERSON',
              userIds: extra.people,
              customerIds: [],
            }),
          }
        : {}),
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

  /** The keys by which the figures of this file are open to the person now, each an opening of its own (`KEY_OPENING`). */
  private async figureKeys(tx: Tx, report: PreparedRun): Promise<string[][]> {
    const { run, ds } = report;
    if (!ds.breakdown && !ds.pages) return [];
    const keys = [
      ...(byDataKey(run.def, run.c.viewer) ? [PERM.reportDataView] : []),
      ...((await ds.keys?.(tx, report)) ?? []),
    ];
    return [...new Set(keys)].filter((k) => run.c.viewer.permissions.has(k)).map((k) => [`${KEY_OPENING}${k}`]);
  }

  private async grantOf(tx: Tx, viewer: ExportViewer, d: Definition): Promise<Grant | null> {
    let report: PreparedRun;
    try {
      report = await this.prepared(tx, viewer, d.code, d.input, d.locale);
    } catch (e) {
      if (e instanceof AppError && REFUSED.has(e.code)) return null;
      throw e;
    }
    if (d.columns) {
      // the columns of the request, in its order: a column closed since then ends the file
      const byKey = new Map(report.run.columns.map((c) => [c.key, c]));
      if (d.columns.some((k) => !byKey.has(k))) return null;
      report = { ...report, run: { ...report.run, columns: d.columns.map((k) => byKey.get(k)!) } };
    }
    const file = this.reports.file(report);
    const { run, ds, sort } = file.report;
    const figures = !!ds.breakdown || !!ds.pages;
    const rows = figures ? null : (await this.reader.rows(tx, run, ds, d.input.q)).sql;
    return {
      ...file,
      q: d.input.q,
      located: !figures && this.reader.usedColumns(run, ds, sort).some((c) => this.reader.isLocation(run, c)),
      count: rows && Prisma.sql`SELECT 1 FROM (${rows}) r WHERE r."__row"`,
    };
  }

  /**
   * Whose records went into the file: the people of the rows, the customer and the nodes that were asked for, each with
   * the openings it was open to in this batch (§6.6). The rows' opening opens all of them (bit 0); a column of its own
   * only the people (customers, nodes) of the rows it was open for. People who were outside the scope when the file was
   * made are in no row and are not collected. A node that was only asked for has no values: bit 0.
   */
  private async subjects(
    tx: Tx,
    g: Grant,
    d: Definition,
    b: {
      subject: Definition['subject'];
      userIds: readonly string[];
      customerIds: readonly string[];
      nodeIds?: readonly string[];
      rows?: readonly unknown[];
    },
  ): Promise<ExportSubjects> {
    if (b.subject === 'RECORD') return this.recordSubjects(tx, g, d, b);
    const { filters, customerId } = g.report.run;
    // the rows of a customer report are open by their customer (RPT-10), not by the person of their last day
    const byCustomer = b.subject === 'CUSTOMER';
    const nodes = [...new Set(b.nodeIds ?? [])];
    const rows = byCustomer ? [...new Set(b.customerIds)] : [...new Set(b.userIds)];
    const bits: OpeningBits = {};
    const openings = this.openingsOf(g, d);
    for (let i = 1; i < openings.length; i++) {
      if (!rows.length && !nodes.length) break;
      if (!openings[i]!.length) continue;
      const open = [
        ...(rows.length ? await this.openFor(tx, g, openings[i]!, rows, byCustomer ? 'CUSTOMER' : 'PERSON') : []),
        ...(nodes.length ? await this.openFor(tx, g, openings[i]!, nodes, 'NODE') : []),
      ];
      for (const x of open) if (x.open) bits[x.id] = (bits[x.id] ?? 1) | (1 << i);
    }
    return {
      userIds: byCustomer ? [] : rows,
      customerIds: [...new Set([...(byCustomer ? rows : []), ...(customerId ? [customerId] : [])])],
      nodeIds: [...new Set([...nodes, ...[filters.nodeId, filters.territoryNodeId].filter((x): x is string => !!x)])],
      bits,
    };
  }

  /**
   * The people of records with the keys whose scope they were in, and the customers named. Somebody who was in the scope
   * of no smaller key opened no row and is not collected; a key for the whole organization is noted with everybody who is,
   * so that the rows stay covered when it gets a smaller scope. Without any smaller key: `NOBODY`.
   */
  private async recordSubjects(
    tx: Tx,
    g: Grant,
    d: Definition,
    b: { userIds: readonly string[]; customerIds: readonly string[]; rows?: readonly unknown[] },
  ): Promise<ExportSubjects> {
    const openings = this.openingsOf(g, d);
    const bits: OpeningBits = {};
    let whole = 1;
    if (b.rows?.length && g.report.run.open.some((v) => seesAll(v))) bits[NOBODY] = 1;
    for (const [i, [v]] of openings.entries()) {
      if (!d.openings?.[i]?.[0]?.startsWith(KEY_OPENING) || !v) continue;
      if (seesAll(v)) whole |= 1 << i;
      else for (const id of await this.inScope(tx, v, b.userIds)) bits[id] = (bits[id] ?? 1) | (1 << i);
    }
    const userIds = Object.keys(bits);
    for (const id of userIds) bits[id]! |= whole;
    return { userIds, customerIds: [...b.customerIds], nodeIds: [], bits };
  }

  /** Which of these people the audit rule opens for one key (`ScopeService.sql`, as `auditOpen`)? */
  private async inScope(tx: Tx, v: Visible, ids: readonly string[]): Promise<string[]> {
    if (!ids.length) return [];
    const rows = await withoutNestedLoops(
      tx,
      () => tx.$queryRaw<{ id: string }[]>`
        SELECT f.id::text AS id FROM unnest(${[...ids]}::uuid[]) f(id) JOIN users u ON u.id = f.id
         WHERE ${this.scope.sql(v, Prisma.sql`f.id`)}`,
    );
    return rows.map((r) => r.id);
  }

  /**
   * May the person still have a file of records? For every key by itself, everybody who was in its scope must be in it
   * now: then every row is still open by the same person. The customers it names must be open too.
   */
  private async recordsStillOpen(
    tx: Tx,
    file: Pick<ExportFileRef<Definition>, 'subjects' | 'hashed' | 'scopeType' | 'startedAt' | 'definition'>,
    g: Grant,
  ): Promise<boolean> {
    const d = file.definition;
    const { run } = g.report;
    const all = run.open.some((v) => seesAll(v));
    // a file of before these openings, or of other keys than the report has now: nobody knows whose rows it holds
    if (JSON.stringify(d.openings) !== JSON.stringify(openingsOfRecords(run.def))) return all;
    // the whole organization also has the entries of the system and of support staff, who are nobody's people
    if (file.scopeType === 'ORG' && !all) return false;
    for (const [i, open] of this.openingsOf(g, d).entries()) {
      const mark = d.openings![i]![0];
      if (mark === CUSTOMERS_OPENING) {
        // no key for customers: none may be named (a hash that is the same says that none was)
        if (!open.length && (file.hashed || !file.subjects.customerIds.length)) continue;
        const asOpened = { ...file, scopeType: open.length ? scopeTypeOf(open) : file.scopeType };
        if (!(await customersStillOpen(this.scope, tx, open, asOpened))) return false;
      } else if (mark?.startsWith(KEY_OPENING)) {
        // the frame has compared the hash of every key; the people in its scope are the same
        const [v] = open;
        if (!v) return false;
        if (seesAll(v) || file.hashed) continue;
        const then = file.subjects.userIds.filter((id) => (bitsOf(file.subjects, id) & (1 << i)) !== 0);
        if ((await this.inScope(tx, v, then)).length !== then.length) return false;
      }
    }
    return true;
  }

  /**
   * The openings of the file as they are now, in the order of the definition: the rows, then each set of keys of columns
   * of their own, by whichever of their keys the person holds now (a key of a column that went: ACCESS_LOST in `grantOf`).
   */
  private openingsOf(g: Grant, d: Pick<Definition, 'openings'>): (readonly Visible[])[] {
    const { run } = g.report;
    return [
      run.open,
      ...(d.openings ?? [[]]).slice(1).map((cols): readonly Visible[] => {
        if (cols[0]?.startsWith(KEY_OPENING)) {
          const key = cols[0].slice(KEY_OPENING.length);
          // a key that went would count as one's own records only: it opens nothing
          if (!run.c.viewer.permissions.has(key)) return [];
          return [this.scope.visible(run.c.auth, g.report.ds.subject === 'RECORD' ? [key] : [key, ...run.fileKeys])];
        }
        if (cols[0] === CUSTOMERS_OPENING) {
          const see = g.report.ds.subject === 'RECORD' ? g.report.ds.customers(run) : null;
          return see ? [see] : [];
        }
        // exact places: by gps.timeline.view now; with the GPS module off now everybody of the rows sees them
        if (cols[0] === POSITIONS_OPENING) return run.positions ? [run.positions.visible] : run.open;
        const now = cols.map((k) => run.columnOpen.get(k)).find((v) => v !== undefined);
        if (now) return now;
        // a column without keys of its own now is open as far as the rows are; one whose keys the person lost (only
        // used, not shown: `grantOf` ends a file whose shown columns closed) is open to nobody
        const keyed = run.def.columns.some((c) => cols.includes(c.key) && (c.requires?.length ?? 0) > 0);
        return keyed ? [] : run.open;
      }),
    ];
  }

  /**
   * May the person still have the file? Each opening by itself: every subject of the file it was open to must be open to
   * it now. Never anything about subjects outside the file, so an addition never refuses a file, only a loss (§6.6).
   */
  private async stillOpen(
    tx: Tx,
    file: Pick<ExportFileRef<Definition>, 'subjects' | 'hashed' | 'scopeType' | 'startedAt' | 'definition'>,
    g: Grant,
  ): Promise<boolean> {
    const d = file.definition;
    // a report file of before the openings: which of its values were open by what is not known (closed, not open)
    if (!d.openings) return false;
    // rows of nobody in the hierarchy are open by whom they are about, key by key
    if (d.subject === 'RECORD') return this.recordsStillOpen(tx, file, g);
    const openings = this.openingsOf(g, d);
    const today = g.report.run.c.today;
    const byCustomer = d.subject === 'CUSTOMER';
    for (const [i, open] of openings.entries()) {
      if (open.some((v) => seesAll(v))) continue;
      // open to nobody now: only a file without anybody it was open to keeps it
      if (!open.length) {
        if (file.hashed) return false;
        const s = file.subjects;
        if ([...s.userIds, ...s.customerIds, ...s.nodeIds].some((id) => (bitsOf(s, id) & (1 << i)) !== 0)) return false;
        continue;
      }
      // the rows of a file of the whole organization: more than its subjects can say (people who left, records of nobody)
      if (i === 0 && file.scopeType === 'ORG') return false;
      if (file.hashed) {
        // the frame has compared the hash of every opening; customers can leave an area whose people stay the same
        // its scope type is that of the start (in the hash), and not ORG (not seen by all now)
        const asOpened = { ...file, scopeType: scopeTypeOf(open) };
        if ((byCustomer || g.report.run.customerId) && !(await customersStillOpen(this.scope, tx, open, asOpened)))
          return false;
        continue;
      }
      const s = file.subjects;
      const bit = 1 << i;
      const of = (ids: readonly string[]) => ids.filter((id) => (bitsOf(s, id) & bit) !== 0);
      const [users, customers, nodes] = [of(s.userIds), of(s.customerIds), of(s.nodeIds)];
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
                    AND (${this.nodeOpen(g, open, REPORTING_TREE)}) IS NOT TRUE)
                OR (n.tree_key = ${TERRITORY_TREE}
                    AND (${this.nodeOpen(g, open, TERRITORY_TREE)}) IS NOT TRUE)) AS gone`,
      );
      if (r?.gone !== false) return false;
    }
    return true;
  }

  /** "Node `n` is open by one of these ways in", by the rule of the rows of this report. */
  private nodeOpen(g: Grant, open: readonly Visible[], tree: string): Prisma.Sql {
    const { run, ds } = g.report;
    const id = Prisma.sql`n.id`;
    return ds.pages && tree === REPORTING_TREE
      ? this.reportAccess.target(open, id, run.c.today)
      : this.reportAccess.node(open, tree, id, run.c.today);
  }

  /** Is each of these people (customers, nodes) open by one of these ways in today? */
  private async openFor(
    tx: Tx,
    g: Grant,
    open: readonly Visible[],
    ids: readonly string[],
    kind: 'PERSON' | 'CUSTOMER' | 'NODE',
  ) {
    const today = g.report.run.c.today;
    if (kind === 'NODE') {
      const of = (tree: string) => Prisma.sql`(n.tree_key = ${tree} AND (${this.nodeOpen(g, open, tree)}) IS TRUE)`;
      return withoutNestedLoops(
        tx,
        () => tx.$queryRaw<{ id: string; open: boolean }[]>`
          SELECT n.id::text AS id, (${of(REPORTING_TREE)} OR ${of(TERRITORY_TREE)}) AS open
            FROM hierarchy_nodes n WHERE n.id = ANY(${[...ids]}::uuid[])`,
      );
    }
    return withoutNestedLoops(tx, () =>
      kind === 'CUSTOMER'
        ? tx.$queryRaw<{ id: string; open: boolean }[]>`
          SELECT f.id::text AS id, (c.id IS NOT NULL AND (${this.reportAccess.customer(open, 'c')}) IS TRUE) AS open
            FROM unnest(${[...ids]}::uuid[]) f(id) LEFT JOIN customers c ON c.id = f.id`
        : tx.$queryRaw<{ id: string; open: boolean }[]>`
          SELECT f.id::text AS id, (u.id IS NOT NULL AND (${this.reportAccess.person(open, Prisma.sql`f.id`, today)}) IS TRUE) AS open
            FROM unnest(${[...ids]}::uuid[]) f(id) LEFT JOIN users u ON u.id = f.id`,
    );
  }

  /**
   * Which edition of every week of the period is read: the closed weeks inside it whose figures were copied. A report of
   * exactly one closed week reads its closed edition; a report with a row per week (RPT-08) reads the closed rows of each
   * closed week inside a longer period.
   */
  private async editionOf(tx: Tx, g: Grant): Promise<string> {
    const { days } = g.report.run;
    const [r] = await tx.$queryRaw<{ e: string | null }[]>`
      SELECT string_agg(p.id::text || ':' || EXISTS (SELECT 1 FROM kpi_daily_facts f WHERE f.edition = 'CLOSED'
                          AND f.date BETWEEN p.start_date AND p.end_date)::text, ',' ORDER BY p.start_date) AS e
        FROM planning_periods p
       WHERE p.kind = 'WEEK' AND p.status = 'CLOSED' AND p.start_date <= ${days.to}::date AND p.end_date >= ${days.from}::date`;
    return r?.e ?? '';
  }

  /**
   * A file is of one edition: a week of its period that was closed (or opened again) while it was made makes the whole
   * file again, as a report that is still being prepared does. Compared for all weeks of the period, before every batch
   * and before the totals.
   */
  private async sameEdition(
    tx: Tx,
    job: Pick<ExportJobRef<Definition>, 'id' | 'attempt'>,
    g: Grant,
    last = false,
  ): Promise<void> {
    const key = `${job.id}:${job.attempt}`;
    const now = await this.editionOf(tx, g);
    const first = this.editions.get(key);
    if (first === undefined) {
      this.editions.set(key, now);
      // attempts that ended without their last step: the oldest go first
      if (this.editions.size > 1000) this.editions.delete(this.editions.keys().next().value!);
    }
    if (last || (first !== undefined && first !== now)) this.editions.delete(key);
    if (first !== undefined && first !== now)
      throw new AppError('REPORT_BUILDING', 'A week of this report was closed while its file was made', {
        code: g.report.run.def.code,
        reason: 'EDITION_CHANGED',
      });
  }

  // ───────────────────────────── cells and texts ─────────────────────────────

  private label(report: PreparedRun, c: ColumnDef): string {
    return report.texts.text(c.labels, c.term) || c.key;
  }

  /** A METERS column is two in a file: the number, and beside it "More than this distance" yes / no (§4.2d) */
  private columns(report: PreparedRun, c: ColumnDef): ExportColumn[] {
    const one: ExportColumn = {
      key: c.key,
      label: this.label(report, c),
      ...(FILE_TYPE[c.type] ?? { type: 'TEXT' as const }),
    };
    if (c.type !== 'METERS') return [one];
    return [one, { key: `${c.key}__over`, label: fileText('moreThanDistance', report.texts.language), type: 'TEXT' }];
  }

  /** One row of the screen as cells of the file: a value, or the sentence that says why there is none. */
  private row(report: PreparedRun, r: Row): ExportCell[] {
    const locale = report.texts.language;
    return report.run.columns.flatMap((c) => {
      const v = r.cells[c.key] ?? null;
      const cell = this.cell(c, v, r.reasons?.[c.key], locale);
      if (c.type !== 'METERS') return [cell];
      const over = v === null ? null : fileText((v as { over?: true }).over ? 'yes' : 'no', locale);
      return [cell, over];
    });
  }

  private cell(c: ColumnDef, v: unknown, reason: string | undefined, locale: string): ExportCell {
    if (v === null || v === undefined) return reason ? this.reason(reason, locale) : null;
    // metres as the person may see them; whether they are more is the column beside it
    if (c.type === 'METERS') return (v as { value: string }).value;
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
      [
        'userId',
        run.filters.userId,
        Prisma.sql`SELECT full_name AS name FROM users WHERE id = ${run.filters.userId}::uuid`,
      ],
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
      return wordOf(l, null, locale);
    };
    return { customer: of('customer'), beat: of('beat') };
  }
}
