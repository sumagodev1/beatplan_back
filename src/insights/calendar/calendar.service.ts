import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { addDays, type IsoDay } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import type {
  CalendarAnswer,
  CalendarDayPeople,
  CalendarDayQuery,
  CalendarQuery,
  KpiBreakdown,
} from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import type { SubjectInput } from '../kpi/figure-access.js';
import { andAll } from '../kpi/figure-math.js';
import { FigureReader, type Scoped } from '../kpi/figure-reader.js';
import { KpiBreakdownService } from '../kpi/breakdown.js';
import { type FigureContext, FiguresService } from '../kpi/figures.service.js';
import { CalendarItems, type Cell } from './calendar-items.js';
import {
  type CalendarLayerKey,
  layerAccess,
  layerDef,
  dueWithinSql,
  layerOptions,
  measureCode,
  measureKpis,
  type Part,
  plainCount,
} from './calendar-layers.js';
import { CalendarDaysOff } from './calendar-off.js';

type Query = z.output<typeof CalendarQuery>;
type DayQuery = z.output<typeof CalendarDayQuery>;
type Answer = z.output<typeof CalendarAnswer>;
type DayAnswer = z.output<typeof CalendarDayPeople>;
type Breakdown = z.output<typeof KpiBreakdown>;
type Value = Breakdown['totals'][number];
type Reason = 'PERMISSION' | 'MODULE' | 'SCOPE';
type CountParts = {
  count: string | null;
  reason?: 'NO_BASE' | 'BUILDING' | 'RETENTION';
  movedOn?: string;
  missed?: string;
};

/** At most this many days in one calendar answer: six weeks of a month view (§7.1). */
export const CALENDAR_MAX_DAYS = 42;
const NO_COUNT = new Set(['NO_BASE', 'BUILDING', 'RETENTION']);
const TASKS: CalendarLayerKey = 'tasks';

const refuse = (path: string, code: string, params?: Record<string, unknown>): never => {
  throw invalid('This calendar cannot be asked', [{ path, code, ...(params ? { params } : {}) }]);
};

/** A cell's parts from the values of one row: the count, and beside it what the layer shows of its parts. */
function partsOf(layer: CalendarLayerKey, values: readonly Value[]): CountParts {
  const parts = layerDef(layer).parts;
  const of = (p: Part) => values.find((v) => v.code === measureCode(parts[p]!));
  const main = of('count');
  const out: CountParts = { count: main?.value != null ? plainCount(main.value) : null };
  if (out.count === null)
    out.reason = main?.reason && NO_COUNT.has(main.reason) ? (main.reason as CountParts['reason']) : 'NO_BASE';
  for (const p of ['movedOn', 'missed'] as const) {
    if (!parts[p] || out.count === null) continue;
    const v = of(p);
    if (v?.value != null) out[p] = plainCount(v.value);
  }
  return out;
}

/**
 * The calendar (PHASE11_CONTRACT §7.1): per day and layer the KPI of that day through the figures of B4a (one SUM of
 * the layer's measure, its view key as the only surface, so each layer has its own key and scope); for one person also
 * the items behind a cell; holidays and weekly offs always. Tasks of today and later are all tasks of the due day that
 * are not cancelled (§7.1 v2.3; P11-B9-1).
 */
@Injectable()
export class CalendarService {
  private readonly kpis = measureKpis();

  constructor(
    private readonly prisma: PrismaService,
    private readonly figures: FiguresService,
    private readonly reader: FigureReader,
    private readonly items: CalendarItems,
    private readonly off: CalendarDaysOff,
  ) {}

  async calendar(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>, q: Query): Promise<Answer> {
    if (q.from > q.to) refuse('to', 'BEFORE_FROM');
    const span = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 + 1;
    if (span > CALENDAR_MAX_DAYS) refuse('to', 'OUT_OF_RANGE', { maxDays: CALENDAR_MAX_DAYS });
    const named = [q.userId, q.nodeId, q.mine].filter((x) => x !== undefined).length;
    if (named > 1) refuse(q.nodeId ? 'nodeId' : 'userId', 'NOT_ALLOWED');
    const input: SubjectInput = q.nodeId
      ? { kind: 'NODE', id: q.nodeId }
      : q.userId
        ? { kind: 'USER', id: q.userId }
        : { kind: 'ME' };

    // review S1: module and key first, the id only then — without any layer's key nobody learns whether an id exists
    const ownAsked = input.kind === 'ME' || (input.kind === 'USER' && input.id === auth.userId);
    const { layers, omitted } = this.allowed(q.layers, ownAsked, authz, modules);
    if (!ownAsked && !layers.length) throw new AppError('FORBIDDEN', 'You do not have access to this function');
    const { c, subject } = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.figures.context(tx, auth, authz, modules, new Date());
      return { c, subject: await this.figures.access.subject(tx, auth, input) };
    });

    // the counts: one answer of the figures per view key (planned and pending share one, leave and attendance too)
    const groups = new Map<string, CalendarLayerKey[]>();
    for (const l of layers) groups.set(layerAccess(l).key, [...(groups.get(layerAccess(l).key) ?? []), l]);
    const answers = new Map<CalendarLayerKey, Breakdown>();
    for (const [key, ls] of groups) {
      const codes = [...new Set(ls.flatMap((l) => Object.values(layerDef(l).parts).map(measureCode)))];
      const r = await this.breakdown(key, auth, authz, modules, {
        codes,
        subject: input,
        period: { from: q.from, to: q.to },
        by: 'DAY',
        page: 1,
        pageSize: 100,
      });
      if ('reason' in r) {
        for (const l of ls) omitted.push({ layer: l, reason: r.reason });
        continue;
      }
      for (const l of ls) {
        const left = r.omitted.find((o) => o.code === measureCode(layerDef(l).parts.count));
        if (left)
          omitted.push({
            layer: l,
            reason: left.reason === 'MODULE' ? 'MODULE' : left.reason === 'SCOPE' ? 'SCOPE' : 'PERMISSION',
          });
        else answers.set(l, r);
      }
    }
    const shown = layers.filter((l) => answers.has(l));
    // nothing of the subject is open to the caller: an id outside the scope is 404, no key at all is 403
    if (!subject.own && !shown.length) {
      if (omitted.some((o) => o.reason === 'SCOPE')) throw new AppError('NOT_FOUND', 'Not found');
      throw new AppError('FORBIDDEN', 'You do not have access to this function');
    }
    const ahead = shown.includes(TASKS)
      ? await this.tasksAhead(auth, authz, modules, input, q.from, q.to, c.today)
      : null;
    const all = [...new Set(answers.values())];
    // review B9 #3 (§2.8a, P11-C63): a node's calendar has hiddenPeople under the condition of its lists of people,
    // over all days and layers of the answer
    let hiddenPeople = all.some((a) => a.hiddenPeople) || !!ahead?.hidden;
    // review of the speed (M1): only the yes/no is asked (stops at the first person), never a list of people. Figures
    // opened for the whole organization (the key and every key their measures need) are left out of that check (nobody
    // is out of their scope); their plan is still read.
    if (subject.subject.kind === 'NODE')
      for (const [key, ls] of groups) {
        if (hiddenPeople) break;
        const mine = ls.filter((l) => answers.has(l));
        if (!mine.length) continue;
        hiddenPeople = await this.hidden(key, auth, authz, modules, {
          codes: [...new Set(mine.flatMap((l) => Object.values(layerDef(l).parts).map(measureCode)))],
          subject: input,
          period: { from: q.from, to: q.to },
          by: 'PEOPLE',
          page: 1,
          pageSize: 1,
        });
      }

    const userId = subject.subject.kind === 'USER' ? subject.subject.id : null;
    const items = new Map<CalendarLayerKey, Map<IsoDay, Cell>>();
    let off: Map<IsoDay, Answer['days'][number]['off']>;
    let mixed = false;
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (userId) {
        const clock = { today: c.today, timezone: c.timezone, language: c.language };
        for (const l of shown) items.set(l, await this.items.of(tx, l, userId, q.from, q.to, clock));
        off = await this.off.person(tx, userId, q.from, q.to, c.language);
      } else {
        const s = subject.subject as { id: string; treeKey: string };
        const r = await this.off.node(tx, s, q.from, q.to, c.language);
        off = r.days;
        mixed = r.mixed;
      }
    });

    const days: Answer['days'] = [];
    for (let d = q.from; d <= q.to; d = addDays(d, 1)) {
      const cells = shown.map((l) => {
        const row = answers.get(l)!.rows.find((r) => r.key.kind === 'DAY' && r.key.date === d);
        let parts = partsOf(l, row?.values ?? []);
        if (l === TASKS && d >= c.today) parts = { count: String(ahead?.days.get(d) ?? 0) };
        const cell = items.get(l)?.get(d);
        return {
          layer: l,
          ...parts,
          ...(userId ? { items: cell?.items ?? [], ...(cell?.more ? { more: cell.more } : {}) } : {}),
        };
      });
      days.push({ date: d, off: off!.get(d) ?? [], cells });
    }
    const asOf = all.map((a) => a.asOf).sort()[0] ?? c.now.toISOString();
    const v = subject.view;
    return {
      subject: {
        kind: v.kind as Answer['subject']['kind'],
        id: v.id ?? auth.userId,
        code: v.code ?? null,
        name: v.name ?? '',
      },
      from: q.from,
      to: q.to,
      today: c.today,
      weekStart: c.weekStart,
      calendarBasis: userId ? 'PERSON' : 'ORG_DEFAULT',
      mixed,
      layers: shown,
      omitted: this.ordered(omitted, q.layers),
      asOf,
      ...(hiddenPeople ? { hiddenPeople: true as const } : {}),
      days,
    };
  }

  /** The people of one node's cell: the same figures by person (§2.8a); the total can be less than the cell. */
  async day(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>, q: DayQuery): Promise<DayAnswer> {
    const { key, module } = layerAccess(q.layer);
    if (!modules.has(module)) throw new AppError('MODULE_NOT_ENABLED', 'This module is not enabled', { module });
    if (!authz.permissions.has(key))
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: key });
    const subject: SubjectInput = { kind: 'NODE', id: q.nodeId };
    const today = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.figures.context(tx, auth, authz, modules, new Date());
      return c.today;
    });
    if (q.layer === TASKS && q.date >= today) return this.tasksAheadPeople(auth, authz, modules, q, subject);
    const codes = Object.values(layerDef(q.layer).parts).map(measureCode);
    const r = await this.breakdown(key, auth, authz, modules, {
      codes,
      subject,
      period: { from: q.date, to: q.date },
      by: 'PEOPLE',
      page: q.page,
      pageSize: q.pageSize,
    });
    if ('reason' in r || r.omitted.some((o) => o.code === measureCode(layerDef(q.layer).parts.count))) {
      const reason = 'reason' in r ? r.reason : 'SCOPE';
      if (reason === 'SCOPE') throw new AppError('NOT_FOUND', 'Not found');
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: key });
    }
    const after = q.date > today && !(q.layer === 'planned_visits');
    const parts = (values: readonly Value[]): CountParts =>
      after ? { count: null, reason: 'NO_BASE' } : partsOf(q.layer, values);
    return {
      date: q.date,
      layer: q.layer,
      node: { id: r.subject.id!, code: r.subject.code ?? null, name: r.subject.name ?? '' },
      rows: r.rows.flatMap((row) =>
        row.key.kind === 'USER'
          ? [
              {
                user: {
                  id: row.key.id,
                  code: row.key.code ?? null,
                  name: row.key.name,
                  ...(row.key.inactive ? { inactive: true as const } : {}),
                },
                ...parts(row.values),
              },
            ]
          : [],
      ),
      total: parts(r.totals),
      pagination: r.pagination,
      ...(r.hiddenPeople ? { hiddenPeople: true as const } : {}),
    };
  }

  // ───────────────────────────── access ─────────────────────────────

  /** Layers whose module is on and whose key the caller holds; one's own calendar needs no key (§7.1). */
  private allowed(
    asked: readonly CalendarLayerKey[],
    own: boolean,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
  ) {
    const layers: CalendarLayerKey[] = [];
    const omitted: { layer: CalendarLayerKey; reason: Reason }[] = [];
    for (const l of asked) {
      const { key, module } = layerAccess(l);
      if (!modules.has(module)) omitted.push({ layer: l, reason: 'MODULE' });
      else if (!own && !authz.permissions.has(key)) omitted.push({ layer: l, reason: 'PERMISSION' });
      else layers.push(l);
    }
    return { layers, omitted };
  }

  private ordered<T extends { layer: CalendarLayerKey }>(list: T[], order: readonly CalendarLayerKey[]): T[] {
    return [...list].sort((a, b) => order.indexOf(a.layer) - order.indexOf(b.layer));
  }

  /** One answer of the figures for a view key; a subject outside its scope is SCOPE, a refused key PERMISSION. */
  private async breakdown(
    key: string,
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    input: Parameters<KpiBreakdownService['breakdown']>[3],
  ): Promise<Breakdown | { reason: Reason }> {
    try {
      return await new KpiBreakdownService(this.figures, this.reader).breakdown(
        auth,
        authz,
        modules,
        input,
        layerOptions(key, this.kpis),
      );
    } catch (e) {
      if (e instanceof AppError && e.code === 'NOT_FOUND') return { reason: 'SCOPE' };
      if (e instanceof AppError && e.code === 'FORBIDDEN') return { reason: 'PERMISSION' };
      throw e;
    }
  }

  /** Whether people out of scope worked in the subject's period, for one view key (false when it cannot be opened). */
  private async hidden(
    key: string,
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    input: Parameters<KpiBreakdownService['breakdown']>[3],
  ): Promise<boolean> {
    try {
      return await new KpiBreakdownService(this.figures, this.reader).hasHiddenPeople(
        auth,
        authz,
        modules,
        input,
        layerOptions(key, this.kpis),
      );
    } catch (e) {
      if (e instanceof AppError && (e.code === 'NOT_FOUND' || e.code === 'FORBIDDEN')) return false;
      throw e;
    }
  }

  // ───────────────────────────── tasks of today and later (P11-B9-1) ─────────────────────────────

  /**
   * The subject as the tasks layer's figures open it (scope, depth): the plan of the figures, without calculating them.
   * A person counts where they are placed today: their place on a later day is not known yet.
   */
  private async taskPlan(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    subject: SubjectInput,
    from: IsoDay,
    to: IsoDay,
    run: (
      tx: Tx,
      c: FigureContext,
      /** the subject as a condition on a person, its sets read once per statement (`FigureReader.personWithin`) */
      who: (user: Prisma.Sql) => Prisma.Sql,
      open: (user: Prisma.Sql) => Prisma.Sql,
      /** subject, filters and depth of the figures (the speed spec builds the former condition from them) */
      scoped: Scoped,
    ) => Promise<void>,
  ): Promise<void> {
    const f = this.figures;
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await f.context(tx, auth, authz, modules, new Date(), layerOptions(layerAccess(TASKS).key, this.kpis));
      const p = await f.plan(
        tx,
        c,
        { codes: [measureCode('tasks_due')], subject, period: { from, to } },
        { noPeriods: 'by', byDay: 'by' },
      );
      const item = p.items[0];
      if (!item) return;
      const scoped = await this.reader.withAreas(tx, f.scopedOf(p, item), c.today, c.today, c.today);
      const open = (user: Prisma.Sql) =>
        p.subject.own
          ? Prisma.sql`TRUE`
          : andAll([this.figures.access.scope.figureUserSql(item.opening.visible, user, c.today)]);
      // review of the speed (B9 times): the subject's condition depends on the person only (its day is today); it is
      // read once per statement as sets of people, never with the place looked up for every task
      const who = (user: Prisma.Sql) => this.reader.personWithin(scoped, c.today, user);
      await run(tx, c, who, open, scoped);
    });
  }

  /** `st` = the cancelled states of tasks, `w` = the tasks of the subject's people in these due days, not cancelled. */
  private static tasksWith(c: FigureContext, from: IsoDay, to: IsoDay, who: (user: Prisma.Sql) => Prisma.Sql) {
    return Prisma.sql`
      WITH st AS MATERIALIZED (
        SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'task' AND s ->> 'category' = 'CANCELLED'),
      w AS (
        SELECT t.assignee_user_id AS user_id, t.due_at FROM tasks t
         WHERE t.deleted_at IS NULL AND ${who(Prisma.sql`t.assignee_user_id`)}
           AND ${dueWithinSql(Prisma.sql`t.due_at`, from, to, c.timezone)}
           AND NOT EXISTS (SELECT 1 FROM st WHERE st.version = t.workflow_version AND st.code = t.status))`;
  }

  /** Per day from today on: the tasks of the subject's people with that due day that are not cancelled. */
  private async tasksAhead(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    subject: SubjectInput,
    from: IsoDay,
    to: IsoDay,
    today: IsoDay,
  ): Promise<{ days: Map<IsoDay, number>; hidden: boolean }> {
    const out = { days: new Map<IsoDay, number>(), hidden: false };
    const start = from > today ? from : today;
    if (start > to) return out;
    await this.taskPlan(auth, authz, modules, subject, from, to, async (tx, c, who, open) => {
      // no join between people and tasks (see FigureReader.personWithin): open is asked of each task's person
      const rows = await tx.$queryRaw<{ date: IsoDay; n: number; open: boolean }[]>`
        ${CalendarService.tasksWith(c, start, to, who)}
        SELECT (w.due_at AT TIME ZONE ${c.timezone})::date::text AS date, count(*)::int AS n,
               ${open(Prisma.sql`w.user_id`)} AS open
          FROM w GROUP BY 1, 3`;
      for (const r of rows) {
        out.days.set(r.date, (out.days.get(r.date) ?? 0) + r.n);
        if (!r.open) out.hidden = true;
      }
    });
    return out;
  }

  /** The people of a node's tasks cell from today on: those open to the caller today, and their total. */
  private async tasksAheadPeople(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    q: DayQuery,
    subject: SubjectInput,
  ): Promise<DayAnswer> {
    let answer: DayAnswer | null = null;
    await this.taskPlan(auth, authz, modules, subject, q.date, q.date, async (tx, c, who, open) => {
      // review B9: listed as on past days (§2.8a) — everybody of the cell, an active person also with 0. Counted by
      // grouping, not by joining the people to their tasks (see FigureReader.personWithin).
      const rows = await tx.$queryRaw<
        { user_id: string; n: number; open: boolean; code: string | null; name: string; inactive: boolean }[]
      >`
        ${CalendarService.tasksWith(c, q.date, q.date, who)},
        g AS (
          SELECT x.id, sum(x.n)::int AS n FROM (
            SELECT w.user_id AS id, 1 AS n FROM w
            UNION ALL
            SELECT u.id, 0 FROM users u WHERE u.status = 'ACTIVE' AND ${who(Prisma.sql`u.id`)}) x
           GROUP BY x.id)
        SELECT u.id::text AS user_id, g.n, ${open(Prisma.sql`u.id`)} AS open,
               u.employee_code AS code, u.full_name AS name, u.status <> 'ACTIVE' AS inactive
          FROM g JOIN users u ON u.id = g.id
         ORDER BY u.full_name, u.id`;
      const node = await this.figures.access.node(tx, q.nodeId);
      const seen = rows.filter((r) => r.open);
      const page = seen.slice((q.page - 1) * q.pageSize, q.page * q.pageSize);
      answer = {
        date: q.date,
        layer: q.layer,
        node: { id: q.nodeId, code: node?.code ?? null, name: node?.name ?? '' },
        rows: page.map((r) => ({
          user: { id: r.user_id, code: r.code, name: r.name, ...(r.inactive ? { inactive: true as const } : {}) },
          count: String(r.n),
        })),
        total: { count: String(seen.reduce((a, r) => a + r.n, 0)) },
        pagination: { page: q.page, pageSize: q.pageSize, total: seen.length },
        ...(rows.some((r) => !r.open && r.n > 0) ? { hiddenPeople: true as const } : {}),
      };
    });
    if (!answer) throw new AppError('NOT_FOUND', 'Not found');
    return answer;
  }
}
