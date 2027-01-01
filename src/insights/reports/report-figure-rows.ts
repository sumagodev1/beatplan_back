import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { KpiBreakdown, KpiBreakdownRequest, ReportResult } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { type BreakdownMore, KpiBreakdownService, type RowMark } from '../kpi/breakdown.js';
import { textIn } from '../kpi/definitions.js';
import { columnOpen, reportFigures } from './report-access.js';
import type { ReportCursor } from './report-reader.js';
import type { ColumnDef, RawRow, ReportRun } from './report-types.js';
import type { PreparedRun } from './reports.service.js';

type Answer = z.output<typeof ReportResult>;
type Cells = Answer['rows'][number]['cells'];
type Reasons = NonNullable<Answer['totals']['reasons']>;
type Breakdown = z.output<typeof KpiBreakdown>;
type Value = Breakdown['totals'][number];

/** One page of a report whose rows are a breakdown of the figures, with the totals line of the whole run. */
export type FigurePage = {
  rows: Answer['rows'];
  totals: Answer['totals'];
  total: number;
  hidden: boolean;
  asOf: string;
  /** People of the rows of this page */
  userIds: string[];
  /** Nodes of the rows of this page */
  nodeIds: string[];
  /** Rows may be missing: a limit on a figure left out rows whose value is empty for this reason (RPT-14) */
  incomplete?: 'BUILDING' | 'RETENTION';
  /** A file: where the next rows begin (null = these were the last), and whose location data these rows and totals show */
  next?: ReportCursor | null;
  located?: string[];
};
/**
 * What is asked for: a page of the screen, or the next `pageSize` rows of a file (0 = the totals only). For a file
 * nothing is written: whose location data it holds is in the answer (`located`), the file logs it before it is written.
 */
export type FigureAsk = { q?: string; pageSize: number } & (
  { page: number; file?: undefined } | { file: { after: ReportCursor | null } }
);

/**
 * RPT-14, 16 and 17 (§4.2c): their rows ARE `/kpis/breakdown` in the state, context and transaction of the run. The KPI
 * columns become its codes, the order by a KPI column its order by that value, and a file adds its export keys to
 * every figure (`alsoKeys`, the narrowest scope of view and export, §6.1). Nothing here decides who may see a figure.
 */
@Injectable()
export class ReportFigureRows {
  constructor(private readonly breakdown: KpiBreakdownService) {}

  /** The question to the breakdown that this run is. */
  private async asked(tx: Tx, report: PreparedRun, o: { q?: string; page: number; pageSize: number }) {
    const { run, ds, sort } = report;
    const b = ds.breakdown!;
    const kpiColumns = run.columns.filter((c) => c.kpi);
    const codes = [...new Set(kpiColumns.map((c) => c.kpi!))];
    const sorted = run.def.columns.find((c) => c.key === sort.key);
    if (sorted?.kpi && !codes.includes(sorted.kpi)) codes.push(sorted.kpi);
    // a limit on a figure's value needs that figure (the frame let it through only for those who may see its column)
    for (const [key, code] of Object.entries(b.atLeast ?? {}))
      if (typeof run.own[key] === 'number' && !codes.includes(code)) codes.push(code);
    // the breakdown needs one figure at least: then the first one the caller may see decides who is a row. When none is
    // open to them the breakdown leaves the figure out, and the rows are those of the report's own keys (`more`)
    if (!codes.length) {
      const figures = run.def.columns.filter((c) => c.kpi && !c.off);
      const first = figures.find((c) => columnOpen(c, run.c.viewer)) ?? figures[0];
      if (first) codes.push(first.kpi!);
    }
    const { nodeId, territoryNodeId, ...rest } = run.filters;
    const node = b.tree === 'TERRITORY' ? territoryNodeId : nodeId;
    const other = b.tree === 'TERRITORY' ? (nodeId ? { nodeId } : {}) : territoryNodeId ? { territoryNodeId } : {};
    const filters = { ...other, ...rest };
    const input: z.output<typeof KpiBreakdownRequest> = {
      codes,
      ...(node ? { subject: { kind: 'NODE' as const, id: node } } : {}),
      ...(Object.keys(filters).length ? { filters } : {}),
      period: { from: run.days.from, to: run.days.to },
      ...(await this.targetType(tx, run, codes)),
      by: b.by,
      ...(node || b.by !== 'CHILD_NODES' ? {} : { tree: b.tree }),
      ...(o.q ? { q: o.q } : {}),
      sort: sorted?.kpi ? { by: 'VALUE', code: sorted.kpi, dir: sort.dir } : { by: 'NAME', dir: sort.dir },
      page: o.page,
      pageSize: o.pageSize,
    };
    return { input, kpiColumns, node };
  }

  /** The number of rows, for the size of a file. */
  async count(tx: Tx, report: PreparedRun, q: string | undefined): Promise<number> {
    const { input } = await this.asked(tx, report, { q, page: 1, pageSize: 1 });
    return this.breakdown.count(tx, reportFigures(report.run), input, this.more(report.run, report.ds.breakdown!));
  }

  /** The people whose work is in these figures and who are open to the caller (`open`), whatever the rows are (§6.6). */
  async people(tx: Tx, report: PreparedRun, open: (user: Prisma.Sql) => Prisma.Sql): Promise<string[]> {
    const { input } = await this.asked(tx, report, { page: 1, pageSize: 1 });
    return this.breakdown.peopleBehind(
      tx,
      reportFigures(report.run),
      input,
      open,
      this.more(report.run, report.ds.breakdown!),
    );
  }

  async page(tx: Tx, report: PreparedRun, o: FigureAsk): Promise<FigurePage> {
    const { run, ds } = report;
    const b = ds.breakdown!;
    const { input, kpiColumns, node } = await this.asked(tx, report, {
      q: o.q,
      page: o.file ? 1 : o.page,
      pageSize: o.pageSize,
    });
    // a file: prepare() gave the context every figure's further keys, the caller's own and the export keys (§6.1)
    const a = await this.breakdown.inside(tx, reportFigures(run), input, {
      ...this.more(run, b),
      ownTotals: b.by === 'CHILD_NODES' && !!node,
      ...(o.file ? { silent: true as const, read: { after: markOf(o.file.after), limit: o.pageSize } } : {}),
    });

    const nodeIds = [
      ...(b.by === 'CHILD_NODES' ? a.rows.flatMap((r) => (r.key.kind === 'NODE' ? [r.key.id] : [])) : []),
      ...(node ? [node] : []),
    ];
    const nodes = await this.nodes(tx, run, nodeIds);
    const raw: RawRow[] = a.rows.map((r) => ({
      key: 'id' in r.key ? r.key.id : r.key.date,
      userId: r.key.kind === 'USER' ? r.key.id : null,
      customer: null,
      changed: false,
      day: run.days.to,
      values: {},
      reasons: {},
    }));
    if (ds.late && run.columns.some((x) => ds.lateColumns?.includes(x.key))) await ds.late(run, tx, raw);
    const rows = a.rows.map((r, i) => {
      const line = this.line(kpiColumns, r.values, a.omitted);
      const cells: Cells = { ...line.cells };
      for (const col of run.columns) {
        if (col.kpi) continue;
        if (col.type === 'PERSON' && r.key.kind === 'USER')
          cells[col.key] = {
            id: r.key.id,
            code: r.key.code,
            name: r.key.name,
            node: null,
            ...(r.key.inactive ? { inactive: true as const } : {}),
          };
        else if (col.type === 'NODE' && r.key.kind === 'NODE') cells[col.key] = nodes.get(r.key.id) ?? null;
        else cells[col.key] = plain(col, raw[i]!.values[col.key]);
      }
      return {
        key: raw[i]!.key,
        cells,
        ...(Object.keys(line.reasons).length ? { reasons: line.reasons } : {}),
        ...(line.changed ? { changedSinceClosure: true as const } : {}),
      };
    });
    // totals of a chosen node are its own figures, never the sum of the rows (§4.2c); the cell says whose they are
    const totals = this.line(
      kpiColumns.filter((x) => x.total),
      a.totals,
      a.omitted,
    );
    const whose = node ? nodes.get(node) : undefined;
    const nodeColumn = run.def.columns.find((x) => x.type === 'NODE');
    return {
      rows,
      totals: {
        cells: { ...totals.cells, ...(whose && nodeColumn ? { [nodeColumn.key]: whose } : {}) },
        ...(Object.keys(totals.reasons).length ? { reasons: totals.reasons } : {}),
        ...(totals.changed ? { changedSinceClosure: true as const } : {}),
      },
      total: a.pagination.total,
      hidden: a.hiddenPeople === true,
      asOf: a.asOf,
      userIds: raw.flatMap((r) => r.userId ?? []),
      nodeIds: a.rows.flatMap((r) => (r.key.kind === 'NODE' ? [r.key.id] : [])),
      ...(a.located ? { located: a.located } : {}),
      ...(o.file ? { next: a.next ? [a.next.id, a.next.value, String(a.next.read)] : null } : {}),
      ...(a.unsure ? { incomplete: a.unsure } : {}),
    };
  }

  /** What the dataset's own filters ask of the breakdown: rows of levels, and a smallest value of a figure. */
  private more(run: ReportRun, b: NonNullable<PreparedRun['ds']['breakdown']>): BreakdownMore {
    const levels = b.levels ? run.own[b.levels] : undefined;
    const limits = Object.entries(b.atLeast ?? {}).flatMap(([key, code]) => {
      const min = run.own[key];
      return typeof min === 'number' ? [{ code, min }] : [];
    });
    if (limits.length > 1) throw new Error('one limit on a figure at a time');
    return {
      open: run.open,
      ...(Array.isArray(levels) && levels.length ? { levels: levels.filter((x) => typeof x === 'string') } : {}),
      ...(limits[0] ? { atLeast: limits[0] } : {}),
    };
  }

  /**
   * KPI cells of one row or of the totals, with the reason of an empty one. A column of one side of a figure (`part`)
   * shows that side where the figure has it (also a percentage of nothing: 0 of 0), else nothing with the figure's reason.
   * A figure that the breakdown left out is not open for this subject: never empty without saying so.
   */
  private line(columns: readonly ColumnDef[], values: readonly Value[], omitted: Breakdown['omitted']) {
    const cells: Cells = {};
    const reasons: Reasons = {};
    let changed = false;
    for (const col of columns) {
      const v = values.find((x) => x.code === col.kpi);
      const side = col.part ? v?.[col.part] : undefined;
      cells[col.key] = col.part ? (side ?? null) : (v?.value ?? null);
      if (v?.reason && cells[col.key] === null) reasons[col.key] = v.reason;
      if (!v) reasons[col.key] = omitted.find((x) => x.code === col.kpi)?.reason === 'SCOPE' ? 'SCOPE' : 'NOT_OPEN';
      changed ||= v?.changedSinceClosure === true;
    }
    return { cells, reasons, changed };
  }

  /** A KPI of kind TARGET needs a target type: the one chosen, else the first of the organization's list. */
  private async targetType(tx: Tx, run: ReportRun, codes: readonly string[]): Promise<{ targetType?: string }> {
    const needs = codes.some(
      (code) => run.c.kpis.find((k) => k.code === code)?.versions.at(-1)?.formula?.kind === 'TARGET',
    );
    if (!needs) return {};
    const chosen = run.own.target_type;
    if (Array.isArray(chosen) && typeof chosen[0] === 'string') return { targetType: chosen[0] };
    const first = await tx.$queryRaw<{ code: string }[]>`
      SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.key = 'target_type' AND v.deleted_at IS NULL AND v.active ORDER BY v.sort_order, v.code LIMIT 1`;
    return first[0] ? { targetType: first[0].code } : {};
  }

  /** NODE cells: code, name and level in the caller's language; a removed node is inactive. */
  private async nodes(tx: Tx, run: ReportRun, ids: readonly string[]) {
    if (!ids.length) return new Map<string, Cells[string]>();
    const rows = await tx.$queryRaw<
      { id: string; code: string; name: string; level: string; labels: Record<string, string>; gone: boolean }[]
    >`
      SELECT n.id::text AS id, n.code, n.name, l.key AS level, l.labels, (n.deleted_at IS NOT NULL) AS gone
        FROM hierarchy_nodes n JOIN hierarchy_levels l ON l.id = n.level_id
       WHERE n.id = ANY(${[...new Set(ids)]}::uuid[])`;
    return new Map<string, Cells[string]>(
      rows.map((r) => [
        r.id,
        {
          id: r.id,
          code: r.code,
          name: r.name,
          level: { code: r.level, label: textIn(r.labels, run.c.language, r.level) },
          ...(r.gone ? { inactive: true as const } : {}),
        },
      ]),
    );
  }
}

const markOf = (c: ReportCursor | null): RowMark | null =>
  c && { id: c[0]!, value: c[1] ?? null, read: Number(c[2] ?? 0) };

/** A further column of a row (manager, people, customers): text or a whole number. */
const plain = (col: ColumnDef, v: unknown): Cells[string] => {
  if (typeof v === 'number') return col.type === 'COUNT' ? new Prisma.Decimal(v).toFixed(0) : String(v);
  return typeof v === 'string' ? v : null;
};
