import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { invalid } from '../../../common/errors/app-error.js';
import type { z } from 'zod';
import type { ReportResult } from '../../../contracts/insights.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { REPORTING_TREE } from '../../../hierarchy/hierarchy-sql.js';
import { periodBounds } from '../../../planning/period-math.js';
import { targetValuesSql } from '../../../planning/target-workflow.js';
import { TargetsService } from '../../../planning/targets.service.js';
import type { Tx } from '../../../prisma/prisma.service.js';
import { withoutNestedLoops } from '../../../prisma/without-nested-loops.js';
import { PERM } from '../../../rbac/permission-keys.js';
import { textIn } from '../../kpi/definitions.js';
import { FigureReader } from '../../kpi/figure-reader.js';
import { onlyOwn, ReportAccess, reportFigures } from '../report-access.js';
import { ReportDatasets } from '../report-datasets.js';
import type { FigureAsk, FigurePage } from '../report-figure-rows.js';
import type { ReportRun } from '../report-types.js';
import type { PreparedRun } from '../reports.service.js';

type Answer = z.output<typeof ReportResult>;
type Cells = Answer['rows'][number]['cells'];
type Reasons = Record<string, string>;
type Subject = { kind: 'NODE' | 'USER'; id: string };
type Values = Awaited<ReturnType<TargetsService['reportItems']>>['values'];
type Item = Values extends Map<string, infer V> ? (V extends { items: (infer I)[] } ? I : never) : never;

/** Columns of RPT-23 whose values come from the achievement route */
const VALUES = ['target', 'planned', 'actual', 'gap', 'achievement_pct'] as const;
/** A reason of the route that goes on actual, gap and achievement; PARTIAL only on gap and achievement (§4.2c) */
const ON_ACTUAL = ['actual', 'gap', 'achievement_pct'] as const;

const two = (v: number | null): string | null => (v === null ? null : new Prisma.Decimal(v).toFixed(2));

/**
 * RPT-23 Target vs Planned vs Actual vs Gap (PHASE11_CONTRACT §4.2, §4.2c): one row per subject (a node or a person with a
 * target in force in the period) and target type, in tree order. The values ARE those of the achievement route
 * (`TargetsService.reportItems`, P11-C60, P11-C61), inside the transaction and context of the report: so a file narrows
 * the figures by its export keys as well (`alsoKeys`), and a closed period keeps its frozen values. The period of the run
 * is one week or one month; who may see a subject is the report's opening (`run.open`), as on the targets screens.
 */
@Injectable()
export class TargetReports implements OnModuleInit {
  constructor(
    private readonly datasets: ReportDatasets,
    private readonly access: ReportAccess,
    private readonly reader: FigureReader,
    private readonly refs: ModuleRef,
  ) {}

  private targets(): TargetsService {
    return this.refs.get(TargetsService, { strict: false });
  }

  onModuleInit(): void {
    this.datasets.register({
      key: 'targets.achievement',
      subject: 'NODE',
      columns: ['subject', 'target_type', 'unit', 'frozen', ...VALUES],
      filters: ['target_type', 'level'],
      pages: (tx, report, o) => this.page(tx, report, o),
      behind: (tx, report, o) => this.behind(tx, report, o),
      keys: (tx, { run }) => this.targets().reportKeys(tx, run.c, codes(run.own.target_type)),
    });
    // the levels of the reporting tree, for the filter `level`
    this.datasets.registerTexts('hierarchy_levels', async (tx) => {
      const rows = await tx.hierarchyLevel.findMany({
        where: { treeKey: REPORTING_TREE, removedAt: null },
        orderBy: [{ levelOrder: 'asc' }, { key: 'asc' }],
        select: { key: true, labels: true },
      });
      return new Map(rows.map((r) => [r.key, r.labels as Record<string, string>]));
    });
  }

  /** People open to the caller with work in the period below a node of these rows (§6.6); those of the rows come with them */
  private async behind(tx: Tx, { run, sort }: PreparedRun, o: { q?: string }): Promise<string[]> {
    const period = await this.period(tx, run);
    if (!period) return [];
    const pairs = await this.pairs(tx, run, period.id, codes(run.own.target_type), o.q, sort.dir);
    const nodes = unique(pairs).flatMap((p) => (p.kind === 'NODE' ? [p.id] : []));
    if (run.filters.nodeId && !run.filters.userId) nodes.push(run.filters.nodeId);
    if (!nodes.length) return [];
    const open = this.access.person(run.open, Prisma.sql`u.id`, run.c.today);
    const who = Prisma.sql`f.user_id IN (SELECT u.id FROM users u WHERE ${open})`;
    return this.reader.peopleBelow(tx, REPORTING_TREE, [...new Set(nodes)], run.days, who);
  }

  async page(tx: Tx, report: PreparedRun, o: FigureAsk): Promise<FigurePage> {
    const { run } = report;
    const period = await this.period(tx, run);
    const empty: FigurePage = {
      rows: [],
      totals: { cells: {} },
      total: 0,
      hidden: false,
      asOf: run.c.now.toISOString(),
      userIds: [],
      nodeIds: [],
    };
    if (!period) return empty;
    const types = codes(run.own.target_type);
    const pairs = await this.pairs(tx, run, period.id, types, o.q, report.sort.dir);
    const keyOf = (p: (typeof pairs)[number]) => `${p.kind}:${p.id}:${p.type}`;
    // a file reads on behind the last row it has: found again by its key, or by the number read when it is gone
    const [last, read] = (o.file?.after ?? []) as [string?, string?];
    const at = last ? pairs.findIndex((p) => keyOf(p) === last) : -1;
    const start = !o.file ? (o.page - 1) * o.pageSize : at >= 0 ? at + 1 : Math.min(Number(read ?? 0), pairs.length);
    const shown = pairs.slice(start, start + o.pageSize);
    const end = start + shown.length;
    const subjects = unique(shown.map((p) => ({ kind: p.kind, id: p.id })));
    // with a chosen node the totals are that node's own figures (§4.2c), never the sum of the rows; one unit only. With a
    // chosen person there are none: the row says it all, and the node's figures are not that person's
    const node = run.filters.userId ? undefined : run.filters.nodeId;
    const one = new Set(pairs.map((p) => p.type)).size === 1 ? pairs[0]!.type : null;
    const whose: Subject | null = node && one ? { kind: 'NODE', id: node } : null;
    const asked =
      whose && !subjects.some((s) => s.kind === 'NODE' && s.id === whose.id) ? [...subjects, whose] : subjects;
    const t = this.targets();
    // a file: prepare() gave the context every figure's further keys, the caller's own and the export keys (§6.1)
    const { values, located } = await t.reportItems(tx, reportFigures(run), period, asked, types, {
      surfaces: this.surfaces(run),
      silent: !!o.file,
    });
    const names = await this.names(tx, run, asked);
    const lists = run.lists.get('target_type');
    const unitText = run.lists.get('unit');
    let hidden = false;
    const own = run.open.every(onlyOwn);
    const rows: Answer['rows'] = [];
    for (const p of shown) {
      const v = values.get(`${p.kind}:${p.id}`);
      const item = v?.items.find((i) => i.typeCode === p.type);
      const line = this.line(item, own);
      hidden ||= item?.hiddenPeople === true;
      const cells: Cells = {
        ...line.cells,
        subject: names.get(`${p.kind}:${p.id}`) ?? null,
        target_type: { code: p.type, label: lists?.get(p.type) ?? p.type },
        unit: item ? { code: item.type.unit, label: unitText?.get(item.type.unit) ?? item.type.unit } : null,
        // the row, not only the person or node: a type the closure kept no value of for this caller is the live one
        frozen: (v?.frozen ?? false) && item?.closedValueAvailable !== false,
      };
      rows.push({
        key: keyOf(p),
        cells: pick(cells, run),
        ...(Object.keys(line.reasons).length ? { reasons: pickReasons(line.reasons, run) } : {}),
      });
    }
    let totals: Answer['totals'] = { cells: {} };
    if (whose) {
      const item = values.get(`NODE:${whose.id}`)?.items.find((i) => i.typeCode === one);
      if (item) {
        const line = this.line(item, own);
        hidden ||= item.hiddenPeople === true;
        totals = {
          cells: pick({ ...line.cells, subject: names.get(`NODE:${whose.id}`) ?? null }, run, ['subject', ...VALUES]),
          ...(Object.keys(line.reasons).length ? { reasons: pickReasons(line.reasons, run) } : {}),
        };
      }
    }
    return {
      rows,
      totals,
      total: pairs.length,
      hidden,
      asOf: run.c.now.toISOString(),
      userIds: subjects.filter((s) => s.kind === 'USER').map((s) => s.id),
      nodeIds: subjects.filter((s) => s.kind === 'NODE').map((s) => s.id),
      ...(o.file
        ? { located, next: shown.length && end < pairs.length ? [keyOf(shown.at(-1)!), String(end)] : null }
        : {}),
    };
  }

  /**
   * The keys that show a target here: the one of the targets screens, and `report.data.view`, which stands in its place in
   * a report (§4.1). The figures beside it: by their own keys, or by `report.data.view` too, never location data
   * (`reportFigures`, P11-B204).
   */
  private surfaces(run: ReportRun): string[] {
    const { permissions } = run.c.viewer;
    return [...run.def.viewKeys, ...(run.def.openWithDataView ? [PERM.reportDataView] : [])].filter((k) =>
      permissions.has(k),
    );
  }

  /** The values of one item of the route, with the reason of an empty or partial one. */
  private line(item: Item | undefined, own: boolean) {
    const cells: Cells = {};
    const reasons: Reasons = {};
    if (!item) {
      for (const k of VALUES) cells[k] = null;
      for (const k of ON_ACTUAL) reasons[k] = 'NOT_OPEN';
      return { cells, reasons };
    }
    cells.target = two(item.target);
    cells.planned = two(item.planned);
    cells.actual = two(item.actual);
    cells.gap = two(item.gap);
    cells.achievement_pct = two(item.achievementPct);
    // a commitment is made for whole months: none for a part of one (P11-B98)
    if (item.planned === null && 'plannedReason' in item && item.plannedReason === 'NO_BASE')
      reasons.planned = 'WHOLE_MONTHS';
    const why = 'reason' in item ? item.reason : undefined;
    if (why === 'PARTIAL') {
      // the actual is the caller's part and keeps its value
      for (const k of ['gap', 'achievement_pct'] as const) reasons[k] = 'PARTIAL';
    } else if (why) for (const k of ON_ACTUAL) if (cells[k] === null) reasons[k] = why;
    // whoever sees only their own work: the empty planned value says it like the cells beside it (P11-B206). With any
    // wider scope the plan is open, and empty means that nothing is planned
    if (own && why === 'NOT_OPEN' && cells.planned === null) reasons.planned ??= why;
    return { cells, reasons };
  }

  /**
   * The period of the run: one week (by the organization's first day) or one calendar month, as targets are set. A
   * period that is not stored has no targets: no rows (a GET creates nothing).
   */
  private async period(tx: Tx, run: ReportRun) {
    const { from, to } = run.days;
    const kind = (['WEEK', 'MONTH'] as const).find((k) => {
      const b = periodBounds(k, from, run.c.weekStart);
      return b.start === from && b.end === to;
    });
    if (!kind) throw invalid('Choose a week or a month', [{ path: 'filters.period', code: 'NOT_ALLOWED' }]);
    return tx.planningPeriod.findFirst({ where: { kind, startDate: new Date(`${from}T00:00:00Z`) } });
  }

  /**
   * Every (subject, type) of the run in tree order: nodes by the path of names from the root, a person after the nodes,
   * by the path of their primary place of today, then by name; within a subject the types in the order of their list.
   */
  private async pairs(
    tx: Tx,
    run: ReportRun,
    periodId: string,
    types: readonly string[] | null,
    q: string | undefined,
    dir: 'ASC' | 'DESC',
  ) {
    const which = Prisma.sql`t.period_id = ${periodId}::uuid`;
    const typed = types ? Prisma.sql`AND x.type_code = ANY(${types}::text[])` : Prisma.empty;
    const levels = codes(run.own.level);
    const node = run.filters.nodeId ?? null;
    const person = run.filters.userId ?? null;
    const today = run.c.today;
    // the scope of the figures (and the caller's own node), on the day of the run: the check of a file says the same
    // (IS TRUE: as a finished list. As a join, without statistics, each person was compared with everybody in the scope)
    const opens = (col: Prisma.Sql, kind: 'NODE' | 'USER') =>
      Prisma.sql`(${kind === 'NODE' ? this.access.target(run.open, col, today) : this.access.person(run.open, col, today)}) IS TRUE`;
    const search = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const found = (name: Prisma.Sql, code: Prisma.Sql) =>
      search ? Prisma.sql`AND (${name} ILIKE ${search} OR ${code} ILIKE ${search})` : Prisma.empty;
    const nodes = Prisma.sql`
      SELECT 'NODE' AS kind, n.id, x.type_code AS type, 0 AS k, lower(n.name) AS name
        FROM (${targetValuesSql('NODE', null, which)}) x JOIN hierarchy_nodes n ON n.id = x.id
       JOIN hierarchy_levels l ON l.id = n.level_id
       WHERE ${opens(Prisma.sql`n.id`, 'NODE')} ${typed}
         ${levels ? Prisma.sql`AND l.key = ANY(${levels}::text[])` : Prisma.empty}
         ${person ? Prisma.sql`AND FALSE` : Prisma.empty}
         ${found(Prisma.sql`n.name`, Prisma.sql`n.code`)}`;
    // a level chosen names nodes: people have none; a person chosen is no node
    const people = levels
      ? Prisma.empty
      : Prisma.sql`UNION ALL
      SELECT 'USER', u.id, x.type_code, 1, lower(u.full_name)
        FROM (${targetValuesSql('USER', null, which)}) x JOIN users u ON u.id = x.id
       WHERE ${opens(Prisma.sql`u.id`, 'USER')} ${typed}
         ${person ? Prisma.sql`AND u.id = ${person}::uuid` : Prisma.empty}
         ${found(Prisma.sql`u.full_name`, Prisma.sql`u.employee_code`)}`;
    const order = Prisma.raw(dir === 'DESC' ? 'DESC' : 'ASC');
    // places and paths are read once for all subjects, not subject by subject: 20 000 people took 17 to 36 s
    return withoutNestedLoops(
      tx,
      () => tx.$queryRaw<{ kind: 'NODE' | 'USER'; id: string; type: string }[]>`
      WITH found AS MATERIALIZED (${nodes} ${people}),
      placed AS MATERIALIZED (
        SELECT DISTINCT ON (a.user_id) a.user_id, a.node_id FROM node_user_assignments a
         WHERE a.user_id IN (SELECT f.id FROM found f WHERE f.kind = 'USER') AND a.tree_key = ${REPORTING_TREE} AND a.is_primary
           AND a.effective_from <= ${today}::date AND (a.effective_to IS NULL OR a.effective_to >= ${today}::date)
         ORDER BY a.user_id, a.effective_from DESC, a.created_at DESC),
      listed AS MATERIALIZED (
        SELECT f.*, CASE f.kind WHEN 'NODE' THEN f.id ELSE p.node_id END AS at
          FROM found f LEFT JOIN placed p ON p.user_id = f.id),
      paths AS MATERIALIZED (
        SELECT hc.descendant_id AS id,
               string_agg(lower(an.name) || chr(1) || an.id::text, chr(2) ORDER BY hc.depth DESC) AS path
          FROM hierarchy_closure hc JOIN hierarchy_nodes an ON an.id = hc.ancestor_id
         WHERE hc.tree_key = ${REPORTING_TREE} AND hc.descendant_id IN (SELECT l.at FROM listed l)
         GROUP BY hc.descendant_id)
      SELECT s.kind, s.id::text, s.type FROM listed s
        LEFT JOIN paths ON paths.id = s.at
        LEFT JOIN (SELECT v.code, v.sort_order FROM master_values v JOIN master_lists ml ON ml.id = v.list_id
                    WHERE ml.key = 'target_type' AND ml.deleted_at IS NULL AND v.deleted_at IS NULL) tt ON tt.code = s.type
       ${node ? Prisma.sql`WHERE s.at IN (SELECT c.descendant_id FROM hierarchy_closure c WHERE c.ancestor_id = ${node}::uuid)` : Prisma.empty}
       ORDER BY paths.path ${order} NULLS LAST, s.k ${order}, s.name ${order}, s.id::text ${order}, tt.sort_order, s.type`,
    );
  }

  /** SUBJECT cells: code and name; a removed node or a person who left is inactive. */
  private async names(tx: Tx, run: ReportRun, subjects: readonly Subject[]) {
    const out = new Map<string, Cells[string]>();
    const nodes = subjects.filter((s) => s.kind === 'NODE').map((s) => s.id);
    const users = subjects.filter((s) => s.kind === 'USER').map((s) => s.id);
    if (nodes.length)
      for (const n of await tx.hierarchyNode.findMany({
        where: { id: { in: nodes } },
        select: { id: true, code: true, name: true, labels: true, deletedAt: true },
      }))
        out.set(`NODE:${n.id}`, {
          kind: 'NODE',
          id: n.id,
          code: n.code,
          name: textIn(n.labels as Record<string, string>, run.c.language, n.name),
          ...(n.deletedAt ? { inactive: true as const } : {}),
        });
    if (users.length)
      for (const u of await tx.user.findMany({
        where: { id: { in: users } },
        select: { id: true, employeeCode: true, name: true, status: true },
      }))
        out.set(`USER:${u.id}`, {
          kind: 'USER',
          id: u.id,
          code: u.employeeCode,
          name: u.name,
          ...(u.status === 'ACTIVE' ? {} : { inactive: true as const }),
        });
    return out;
  }
}

const codes = (v: unknown): string[] | null =>
  Array.isArray(v) && v.length ? v.filter((x): x is string => typeof x === 'string') : null;

function unique(list: Subject[]): Subject[] {
  const seen = new Set<string>();
  return list.filter((s) => !seen.has(`${s.kind}:${s.id}`) && !!seen.add(`${s.kind}:${s.id}`));
}

/** Only the columns of the answer (those the caller asked for and may see). */
function pick(cells: Cells, run: ReportRun, only?: readonly string[]): Cells {
  const keys = run.columns.map((c) => c.key).filter((k) => !only || only.includes(k));
  return Object.fromEntries(keys.map((k) => [k, cells[k] ?? null]));
}
function pickReasons(reasons: Reasons, run: ReportRun) {
  const keys = new Set(run.columns.map((c) => c.key));
  return Object.fromEntries(Object.entries(reasons).filter(([k]) => keys.has(k))) as NonNullable<
    Answer['rows'][number]['reasons']
  >;
}
