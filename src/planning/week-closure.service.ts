import { seesAll } from '../rbac/scope.service.js';
import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { retryOnSerializationFailure } from '../common/prisma-errors.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { WeekCloseRequest, WeekClosuresQuery, WeekSummaryQuery } from '../contracts/planning.js';
import { Prisma, type PlanningPeriod, type WeekClosure } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { REPORTING_TREE } from '../hierarchy/hierarchy-sql.js';
import { ExceptionsService } from './exceptions.service.js';
import { countedItemSql, KpiEngine, livePlanKeys, plannedOnceSql } from './kpi-engine.js';
import { periodLabel } from './period-math.js';
import { PeriodsService } from './periods.service.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { intPolicy, type PlanCtx, PlanStore } from './plan-store.js';
import { PLAN_ORIGIN_OWN } from './plans.service.js';
import { PlanningMaintenanceJob, STEP_ORDER, STEP_RETRIES } from './planning-job.js';
import { masterValues } from './planning-masters.js';
import { targetInForceSql } from './target-workflow.js';

type In<T extends z.ZodType> = z.output<T>;
const r2 = (v: number) => Math.round(v * 100) / 100;
const num = (v: unknown) => (v == null ? 0 : Number(v));
const pct = (a: number, b: number) => (b > 0 ? r2((a / b) * 100) : null);

/** Summary columns frozen per employee at closure (and their KPI codes in kpi_snapshots). */
const SNAPSHOT_KPIS: [string, string][] = [
  ['planned', 'planned_visits'],
  ['completed', 'completed_visits'],
  ['missed', 'missed_visits'],
  ['pending', 'pending_visits'],
  ['carried_forward', 'carry_forward_count'],
  ['unplanned', 'unplanned_visits'],
  ['sales', 'sales_value'],
  ['collection', 'collection_value'],
  ['coverage_pct', 'coverage_pct'],
  ['productive_pct', 'productive_visit_pct'],
  ['adherence_pct', 'visit_adherence_pct'],
];

/** Derived week figures (percentages, achievement, gap) from summed counts. */
/** Shortest transition path from `from` to any DONE state (BFS over the workflow graph); null when none. */
export function pathToDone(
  transitions: readonly { from: string; to: string; action: string }[],
  from: string,
  done: ReadonlySet<string>,
): { from: string; to: string; action: string }[] | null {
  const prev = new Map<string, { from: string; to: string; action: string }>();
  const queue = [from];
  const seen = new Set([from]);
  while (queue.length) {
    const s = queue.shift()!;
    if (done.has(s) && s !== from) {
      const path = [];
      for (let x = s; x !== from; x = prev.get(x)!.from) path.unshift(prev.get(x)!);
      return path;
    }
    for (const t of transitions.filter((x) => x.from === s && !seen.has(x.to))) {
      seen.add(t.to);
      prev.set(t.to, t);
      queue.push(t.to);
    }
  }
  return null;
}

export function weekFigures(t: Record<string, number | null | string>) {
  const g = (k: string) => num(t[k]);
  const target = t.target == null ? null : num(t.target);
  return {
    employees: g('employees'),
    planned: g('planned'),
    completed: g('completed'),
    missed: g('missed'),
    pending: g('pending'),
    carriedForward: g('carriedForward'),
    rescheduled: g('rescheduled'),
    reassigned: g('reassigned'),
    unplanned: g('unplanned'),
    sales: r2(g('sales')),
    collection: r2(g('collection')),
    coveragePct: pct(g('customersVisited'), g('customers')),
    productivePct: pct(g('productive'), g('completed')),
    adherencePct: pct(Math.max(0, g('completed') - g('unplanned')), g('planned')),
    target,
    achievementPct: target != null ? pct(g('completed'), target) : null,
    gap: target != null ? r2(target - g('completed')) : null,
  };
}

/**
 * Week closure (PHASE8_CONTRACT §6 / §11.6, P.2 steps 7–8). Closing a week (manual `period.record.close`, or the
 * `planning.maintenance` step after policy `planning.weekCloseTime` on the last day, or any later run):
 * 1. still-PLANNED visit items of the week → PENDING exceptions (bulk);
 * 2. per-employee summary (Planned, Completed, Missed, Pending, Carried Forward, Sales, Collection, Coverage %,
 *    Productive %, Adherence %, week target / Achievement % / Gap) frozen in `week_summaries` + `kpi_snapshots`
 *    (week-end state; Carried Forward = moved during the week + open work carried at closure);
 * 3. open MISSED / PENDING / ABSENCE work of the week is carried forward automatically to the same weekday of the
 *    next week (system decision; added to the live next-week plan or waiting for its generation) — pending work never
 *    disappears;
 * 4. running weekly / daily plans of the week → their workflow DONE state;
 * 5. the week period → CLOSED. Bulk SQL throughout (10k employees as one background job).
 */
@Injectable()
export class WeekClosureService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PlanStore,
    private readonly periods: PeriodsService,
    private readonly exceptions: ExceptionsService,
    private readonly generation: PlanGenerationService,
    private readonly kpi: KpiEngine,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly job: PlanningMaintenanceJob,
  ) {}

  onModuleInit(): void {
    this.job.addStep({
      key: 'weekClose',
      order: STEP_ORDER.weekClose,
      modules: ['beat_planning'],
      run: (tx, tenantId, day, now) => this.dueClosures(tx, tenantId, day, now),
    });
  }

  // ───────────────────────────── closing ─────────────────────────────

  /** Job step: every ended week not closed yet (the running week after weekCloseTime on its last day). */
  async dueClosures(tx: Tx, tenantId: string, day: IsoDay, now: string): Promise<Record<string, number>> {
    const pol = await this.store.policyOf(tx, tenantId, null);
    const closeAt = String(pol.weekCloseTime ?? '23:00');
    const due = await tx.$queryRaw<{ id: string }[]>`
      SELECT pp.id::text FROM planning_periods pp
       WHERE pp.tenant_id = ${tenantId}::uuid AND pp.kind = 'WEEK' AND pp.status = 'OPEN'
         AND (pp.end_date < ${day}::date OR (pp.end_date = ${day}::date AND ${now} >= ${closeAt}))
         AND pp.end_date >= ${day}::date - ${intPolicy(pol, 'closureLookbackDays')}::int
         AND (EXISTS (SELECT 1 FROM plans p WHERE p.period_id = pp.id AND p.deleted_at IS NULL)
              -- P10-T3: a week where people only planned their own days (in force) is closed too; a week without any
              -- plan still gets no closure
              OR EXISTS (SELECT 1 FROM plans d JOIN planning_periods dp ON dp.id = d.period_id
                          WHERE d.tenant_id = ${tenantId}::uuid AND d.kind = 'DAY' AND d.origin = ${PLAN_ORIGIN_OWN}
                            AND d.deleted_at IS NULL
                            AND d.published_at IS NOT NULL AND dp.kind = 'DAY'
                            AND dp.start_date BETWEEN pp.start_date AND pp.end_date))
         AND NOT EXISTS (SELECT 1 FROM week_closures w WHERE w.period_id = pp.id)
       ORDER BY pp.start_date`;
    let closed = 0;
    for (const p of due) {
      await this.closeIn(tx, tenantId, p.id, null, day);
      closed++;
    }
    return { weeksClosed: closed };
  }

  async close(auth: AuthContext, input: In<typeof WeekCloseRequest>) {
    return retryOnSerializationFailure(() => this.closeOnce(auth, input), STEP_RETRIES);
  }

  private async closeOnce(auth: AuthContext, input: In<typeof WeekCloseRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.periodClose);
        if (!seesAll(c.visible))
          throw new AppError('FORBIDDEN', 'Closing a week needs organization-wide scope', {
            permission: PERM.periodClose,
          });
        const period = await this.weekOf(tx, c, input.periodId, input.date);
        if (dateToDay(period.endDate) > c.today)
          throw invalid('The week has not ended', [
            { path: 'date', code: 'NOT_ENDED', params: { endDate: dateToDay(period.endDate) } },
          ]);
        const done = await this.closeIn(tx, c.tenantId, period.id, c.actorId, c.today);
        return this.row(tx, done);
      },
      { timeoutMs: 1_800_000 },
    );
  }

  private async weekOf(tx: Tx, c: PlanCtx, periodId?: string, date?: IsoDay): Promise<PlanningPeriod> {
    if (periodId) {
      const p = await tx.planningPeriod.findFirst({ where: { id: periodId, kind: 'WEEK' } });
      if (!p) throw new AppError('NOT_FOUND', 'Week not found');
      return p;
    }
    return this.periods.ensure(tx, c.tenantId, 'WEEK', date ?? addDays(c.today, -7), c.settings.weekStart);
  }

  /** The closure itself (one transaction; idempotent per week: 409 ALREADY_CLOSED). */
  async closeIn(
    tx: Tx,
    tenantId: string,
    periodId: string,
    actorId: string | null,
    today: IsoDay,
  ): Promise<WeekClosure> {
    const [lock] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtext(${`week.close:${periodId}`})) AS ok`;
    if (!lock?.ok) throw new AppError('CONFLICT', 'The week is being closed', { reason: 'IN_PROGRESS' });
    const existing = await tx.weekClosure.findFirst({ where: { periodId } });
    if (existing)
      throw new AppError('CONFLICT', 'The week is already closed', {
        reason: 'ALREADY_CLOSED',
        closureId: existing.id,
      });
    const period = await tx.planningPeriod.findUniqueOrThrow({ where: { id: periodId } });
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const started = Date.now();
    const closure = await tx.weekClosure.create({
      data: { tenantId, periodId, status: 'RUNNING', closedBy: actorId },
    });

    // step timings (ms), kept with the closure for operations
    const timings: Record<string, number> = {};
    const step = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      const t0 = Date.now();
      const out = await fn();
      timings[key] = Date.now() - t0;
      return out;
    };
    // 1. still planned → PENDING exceptions (bulk)
    const pending = await step('pending', () => this.exceptions.flagPendingBulk(tx, tenantId, from, to));
    // 2. frozen summary per employee + KPI snapshots (week-end state; open work counts as carried forward)
    const employees = await step('freeze', () => this.freeze(tx, tenantId, closure.id, period));
    // 3. open missed / pending / absence work of the week → next week (system carry-forward)
    const carried = await step('carryForward', () =>
      this.exceptions.carryForwardBulk(tx, tenantId, from, to, actorId, 7, today),
    );
    // 4. running plans of the week → DONE (workflow transitions from an IN_PROGRESS to a DONE state)
    const completed = await step('completePlans', () => this.completePlans(tx, tenantId, periodId, from, to, actorId));
    // 5. period CLOSED
    await tx.planningPeriod.update({
      where: { id: periodId },
      data: { status: 'CLOSED', closedAt: new Date(), closedBy: actorId },
    });
    const [t] = await tx.$queryRaw<Record<string, unknown>[]>`
      SELECT COALESCE(sum(planned), 0) AS planned, COALESCE(sum(completed), 0) AS completed,
             COALESCE(sum(missed), 0) AS missed, COALESCE(sum(pending), 0) AS pending,
             COALESCE(sum(carried_forward), 0) AS carried_forward, COALESCE(sum(sales), 0) AS sales,
             COALESCE(sum(collection), 0) AS collection
        FROM week_summaries WHERE closure_id = ${closure.id}::uuid`;
    // weekly plans of the week never approved (draft / waiting / rejected) are reported, not summarised (review M5)
    const [ua] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM plans p
       WHERE p.period_id = ${periodId}::uuid AND p.kind = 'WEEK' AND p.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') st
                          WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND st ->> 'code' = p.status
                            AND st ->> 'category' IN ('IN_PROGRESS', 'DONE', 'CANCELLED'))`;
    const totals = {
      ...Object.fromEntries(Object.entries(t ?? {}).map(([k, v]) => [k, num(v)])),
      unapprovedPlans: ua?.n ?? 0,
      carryKept: carried.kept,
      carryOverCapacity: carried.overCapacity,
      carryDuplicates: carried.duplicates,
      visitsCancelled: carried.visitsCancelled,
      timings,
    };
    const done = await tx.weekClosure.update({
      where: { id: closure.id },
      data: {
        status: 'DONE',
        finishedAt: new Date(),
        employees,
        pendingFlagged: pending,
        carriedForward: carried.carried,
        plansCompleted: completed,
        durationMs: Date.now() - started,
        totals,
      },
    });
    await this.audit.record(tx, {
      tenantId,
      actorUserId: actorId,
      action: 'planning.week_closed',
      entity: 'planning_period',
      entityId: periodId,
      after: { from, to, employees, pending, carried: carried.carried, completed, totals },
    });
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'planning_period',
      aggregateId: periodId,
      eventType: 'planning.week_closed',
      payload: { periodId, closureId: closure.id, from, to, employees, carried: carried.carried },
    });
    return done;
  }

  /**
   * Running plans of the week → a DONE state (review M5): every workflow version in use, each plan moved along its own
   * version's shortest path of transitions from its IN_PROGRESS state to a DONE state. Plans never approved stay as
   * they are (reported as `unapprovedPlans`).
   */
  private async completePlans(
    tx: Tx,
    tenantId: string,
    periodId: string,
    from: IsoDay,
    to: IsoDay,
    actorId: string | null,
  ) {
    const scope = Prisma.sql`p.tenant_id = ${tenantId}::uuid AND p.deleted_at IS NULL AND p.kind IN ('WEEK', 'DAY')
      AND (p.period_id = ${periodId}::uuid OR (p.kind = 'DAY' AND p.period_id IN (
           SELECT pp.id FROM planning_periods pp WHERE pp.kind = 'DAY' AND pp.start_date BETWEEN ${from}::date AND ${to}::date)))`;
    const ids = new Set<string>();
    for (const v of await this.generation.versionsOf(tx, scope, 'p')) {
      const { spec } = await this.store.spec(tx, tenantId, v);
      const done = new Set(spec.states.filter((x) => x.category === 'DONE').map((x) => x.code));
      for (const st of spec.states.filter((x) => x.category === 'IN_PROGRESS')) {
        const path = pathToDone(spec.transitions, st.code, done);
        if (!path) continue;
        let current = st.code;
        let moving: string[] | null = null;
        for (const t of path) {
          const rows: { id: string }[] = await tx.$queryRaw`
            UPDATE plans p SET status = ${t.to}, version = p.version + 1, updated_by = ${actorId}::uuid, updated_at = now()
             WHERE ${scope} AND p.workflow_version = ${v} AND p.status = ${current}
               ${moving ? Prisma.sql`AND p.id = ANY(${moving}::uuid[])` : Prisma.empty}
            RETURNING p.id::text`;
          moving = rows.map((r) => r.id);
          current = t.to;
          if (!moving.length) break;
        }
        for (const id of moving ?? []) ids.add(id);
      }
    }
    const list = [...ids];
    if (list.length) await this.generation.bulkTrail(tx, tenantId, list, 'WEEK_CLOSED', actorId, 'Week closed');
    return list.length;
  }

  /** week_summaries (one row per employee with a weekly plan in the week) + kpi_snapshots (USER, WEEK). */
  private async freeze(
    tx: Tx,
    tenantId: string,
    closureId: string,
    period: PlanningPeriod,
    table: 'week_summaries' | 'week_preview' = 'week_summaries',
    /** preview only: the employees to compute (scope / node / user filter applied inside the CTE — review H5) */
    users: Prisma.Sql | null = null,
  ): Promise<number> {
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const defs = await this.kpi.definitions(tx);
    const field = (code: string) => {
      const d = defs.find((x) => x.code === code)?.definition;
      return d?.source === 'VISIT_FORM_FIELD' && typeof d.field === 'string' ? d.field : null;
    };
    const salesField = field('sales_value') ?? '';
    const collField = field('collection_value') ?? '';
    const productive = [...(await masterValues(tx, 'visit_outcome')).values()]
      .filter((v) => v.metadata.productive === true)
      .map((v) => v.code);
    const visitType = (
      await tx.masterValue.findMany({
        where: { list: { key: 'target_type' }, active: true, deletedAt: null },
        select: { code: true, metadata: true },
      })
    )
      .filter((v) => (v.metadata as Record<string, unknown> | null)?.kpiKey === 'completed_visits')
      .map((v) => v.code);
    // (version, state) pairs of the plan workflow in IN_PROGRESS / DONE — resolved first so the planner sees plain
    // column filters with statistics (perf: an EXISTS over the workflow JSON hid the row count → nested loops)
    const liveKeys = await livePlanKeys(tx);
    const n = await tx.$executeRaw`
      WITH live AS NOT MATERIALIZED (
        -- weekly plans that were approved / ran (draft, pending-approval and cancelled plans are not summarised)
        SELECT p.id, p.owner_user_id, p.kind, p.origin FROM plans p
         WHERE p.tenant_id = ${tenantId}::uuid AND p.period_id = ${period.id}::uuid AND p.kind = 'WEEK'
           AND p.deleted_at IS NULL AND p.owner_user_id IS NOT NULL
           AND (p.workflow_version || ':' || p.status) = ANY(${liveKeys}::text[])
           ${users ? Prisma.sql`AND p.owner_user_id IN (SELECT u.id FROM users u WHERE ${users})` : Prisma.empty}
        UNION ALL
        -- SEC10-2 M2: own daily plans of the week's days that went into force (their items are in no weekly plan)
        SELECT p.id, p.owner_user_id, p.kind, p.origin FROM plans p JOIN planning_periods dp ON dp.id = p.period_id
         WHERE p.tenant_id = ${tenantId}::uuid AND p.kind = 'DAY' AND p.origin = ${PLAN_ORIGIN_OWN}
           AND dp.kind = 'DAY' AND dp.start_date BETWEEN ${from}::date AND ${to}::date
           AND p.deleted_at IS NULL AND p.owner_user_id IS NOT NULL
           AND (p.workflow_version || ':' || p.status) = ANY(${liveKeys}::text[])
           ${users ? Prisma.sql`AND p.owner_user_id IN (SELECT u.id FROM users u WHERE ${users})` : Prisma.empty}),
      emp AS MATERIALIZED (SELECT DISTINCT owner_user_id AS user_id FROM live),
      items AS (
        SELECT i.user_id,
               -- planned work once: the KPI engine's definition (P10-T1 / T2)
               count(*) FILTER (WHERE ${plannedOnceSql(Prisma.sql`i`, Prisma.sql`p`, liveKeys)}) AS planned,
               count(*) FILTER (WHERE i.state = 'EXECUTED') AS completed_planned,
               count(*) FILTER (WHERE i.state = 'MISSED') AS missed,
               count(*) FILTER (WHERE i.state = 'PENDING') AS pending,
               -- moved during the week + open missed / pending / absence work carried at closure
               -- (work that moved on, was done or cancelled is not carried again)
               count(*) FILTER (WHERE i.state = 'CARRIED_FORWARD' OR i.state IN ('PLANNED', 'PENDING', 'MISSED') AND EXISTS (
                 SELECT 1 FROM exception_events e WHERE e.plan_item_id = i.id AND e.status = 'OPEN'
                    AND e.kind IN ('MISSED', 'PENDING', 'ABSENCE') AND e.approval_request_id IS NULL)) AS carried_forward,
               count(*) FILTER (WHERE i.state = 'RESCHEDULED') AS rescheduled,
               count(*) FILTER (WHERE i.state = 'REASSIGNED') AS reassigned,
               count(*) FILTER (WHERE i.state = 'CANCELLED') AS cancelled,
               count(DISTINCT i.customer_id) FILTER (WHERE i.state <> 'CANCELLED') AS customers_planned
          FROM plan_items i JOIN live p ON p.id = i.plan_id
         WHERE i.deleted_at IS NULL AND i.item_type = 'VISIT' AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`p`)}
         GROUP BY i.user_id),
      done AS (
        SELECT wd.version, s ->> 'code' AS code FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE'),
      vis AS (
        SELECT v.user_id,
               count(*) AS completed,
               count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM plan_items pi WHERE pi.visit_id = v.id AND pi.deleted_at IS NULL)) AS unplanned,
               count(*) FILTER (WHERE v.outcome = ANY(${productive}::text[])) AS productive,
               count(DISTINCT v.customer_id) AS customers_visited,
               COALESCE(sum(sv.v), 0) AS sales, COALESCE(sum(cv.v), 0) AS collection
          FROM visits v
          -- one value per visit (review H3): the latest submission carrying the field, whatever the number of forms
          LEFT JOIN LATERAL (
            SELECT (fs.data ->> ${salesField})::numeric AS v FROM form_submissions fs
             WHERE fs.record_id = v.id AND fs.entity_key = 'visit'
               AND (fs.data ->> ${salesField}) ~ '^-?[0-9]+(\\.[0-9]+)?$'
             ORDER BY fs.created_at DESC, fs.id DESC LIMIT 1) sv ON TRUE
          LEFT JOIN LATERAL (
            SELECT (fs.data ->> ${collField})::numeric AS v FROM form_submissions fs
             WHERE fs.record_id = v.id AND fs.entity_key = 'visit'
               AND (fs.data ->> ${collField}) ~ '^-?[0-9]+(\\.[0-9]+)?$'
             ORDER BY fs.created_at DESC, fs.id DESC LIMIT 1) cv ON TRUE
         WHERE v.deleted_at IS NULL AND v.planned_date BETWEEN ${from}::date AND ${to}::date
           AND v.tenant_id = ${tenantId}::uuid
           AND v.user_id IN (SELECT owner_user_id FROM live)
           AND EXISTS (SELECT 1 FROM done WHERE done.version = v.workflow_version AND done.code = v.status)
         GROUP BY v.user_id),
      active AS (
        SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'customer_status' AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL
           AND (mv.metadata ->> 'active')::boolean IS TRUE),
      cust AS (
        SELECT c.assigned_user_id AS user_id, count(*) AS customers
          FROM customers c JOIN emp ON emp.user_id = c.assigned_user_id
         WHERE c.deleted_at IS NULL AND c.status IN (SELECT code FROM active)
         GROUP BY c.assigned_user_id),
      tgt AS (
        SELECT a.user_id, sum(a.value) AS target
          FROM target_allocations a JOIN targets t ON t.id = a.target_id AND t.deleted_at IS NULL
         WHERE t.period_id = ${period.id}::uuid AND ${targetInForceSql(Prisma.sql`t`)}
           AND a.deleted_at IS NULL AND a.user_id IS NOT NULL
           AND t.type_code = ANY(${visitType}::text[])
         GROUP BY a.user_id),
      node AS (
        SELECT DISTINCT ON (a.user_id) a.user_id, a.node_id FROM node_user_assignments a JOIN emp ON emp.user_id = a.user_id
         WHERE a.tree_key = ${REPORTING_TREE} AND a.is_primary AND a.effective_to IS DISTINCT FROM a.effective_from - 1
           AND a.effective_from <= ${to}::date AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)
         ORDER BY a.user_id, a.effective_from DESC)
      INSERT INTO ${Prisma.raw(table)} (id, tenant_id, closure_id, period_id, user_id, node_id, planned, completed, missed, pending,
                                  carried_forward, rescheduled, reassigned, cancelled, unplanned, productive, sales, collection,
                                  customers, customers_visited, coverage_pct, productive_pct, adherence_pct,
                                  target, achievement_pct, gap)
      SELECT gen_random_uuid(), ${tenantId}::uuid, ${closureId}::uuid, ${period.id}::uuid, emp.user_id, node.node_id,
             COALESCE(it.planned, 0), COALESCE(vis.completed, 0), COALESCE(it.missed, 0), COALESCE(it.pending, 0),
             COALESCE(it.carried_forward, 0), COALESCE(it.rescheduled, 0), COALESCE(it.reassigned, 0),
             COALESCE(it.cancelled, 0), COALESCE(vis.unplanned, 0), COALESCE(vis.productive, 0), COALESCE(vis.sales, 0),
             COALESCE(vis.collection, 0),
             COALESCE(cust.customers, 0), COALESCE(vis.customers_visited, 0),
             CASE WHEN COALESCE(cust.customers, 0) > 0 THEN round(100.0 * COALESCE(vis.customers_visited, 0) / cust.customers, 2) END,
             CASE WHEN COALESCE(vis.completed, 0) > 0 THEN round(100.0 * vis.productive / vis.completed, 2) END,
             -- one adherence definition (review M6): (completed − unplanned) / planned, as weekFigures()
             CASE WHEN COALESCE(it.planned, 0) > 0
                  THEN round(100.0 * GREATEST(COALESCE(vis.completed, 0) - COALESCE(vis.unplanned, 0), 0) / it.planned, 2) END,
             tgt.target,
             CASE WHEN tgt.target > 0 THEN round(100.0 * COALESCE(vis.completed, 0) / tgt.target, 2) END,
             CASE WHEN tgt.target IS NOT NULL THEN tgt.target - COALESCE(vis.completed, 0) END
        FROM emp LEFT JOIN items it ON it.user_id = emp.user_id LEFT JOIN vis ON vis.user_id = emp.user_id
        LEFT JOIN cust ON cust.user_id = emp.user_id LEFT JOIN tgt ON tgt.user_id = emp.user_id
        LEFT JOIN node ON node.user_id = emp.user_id`;
    if (table !== 'week_summaries') return n;
    // frozen KPI snapshots (USER × WEEK) from the summary rows
    const values = Prisma.join(
      SNAPSHOT_KPIS.map(([col, code]) => Prisma.sql`(${code}, s.${Prisma.raw(col)}::numeric)`),
      ', ',
    );
    await tx.$executeRaw`
      INSERT INTO kpi_snapshots (id, tenant_id, period_id, subject_kind, subject_id, kpi_code, actual_value, target_value,
                                 gap, achievement_pct, computed_at, frozen)
      SELECT gen_random_uuid(), s.tenant_id, s.period_id, 'USER', s.user_id, k.code, k.v,
             CASE WHEN k.code = 'completed_visits' THEN s.target END,
             CASE WHEN k.code = 'completed_visits' THEN s.gap END,
             CASE WHEN k.code = 'completed_visits' THEN s.achievement_pct END, now(), TRUE
        FROM week_summaries s CROSS JOIN LATERAL (VALUES ${values}) AS k(code, v)
       WHERE s.closure_id = ${closureId}::uuid
         -- a KPI that is switched off when the week closes is not part of what the week shows later
         AND NOT EXISTS (SELECT 1 FROM kpi_definitions d WHERE d.code = k.code AND NOT d.active)
      ON CONFLICT (tenant_id, period_id, subject_kind, subject_id, kpi_code) DO UPDATE
        SET actual_value = EXCLUDED.actual_value, target_value = EXCLUDED.target_value, gap = EXCLUDED.gap,
            achievement_pct = EXCLUDED.achievement_pct, computed_at = EXCLUDED.computed_at, frozen = TRUE
        WHERE NOT kpi_snapshots.frozen`;
    return n;
  }

  // ───────────────────────────── reads ─────────────────────────────

  private async row(tx: Tx, w: WeekClosure) {
    const p = await tx.planningPeriod.findUniqueOrThrow({ where: { id: w.periodId } });
    const by = w.closedBy ? await tx.user.findUnique({ where: { id: w.closedBy }, select: { name: true } }) : null;
    return {
      id: w.id,
      periodId: w.periodId,
      periodStart: dateToDay(p.startDate),
      periodEnd: dateToDay(p.endDate),
      periodLabel: periodLabel('WEEK', dateToDay(p.startDate)),
      status: w.status,
      closedBy: w.closedBy,
      closedByName: by?.name ?? null,
      startedAt: w.startedAt.toISOString(),
      finishedAt: w.finishedAt?.toISOString() ?? null,
      durationMs: w.durationMs,
      employees: w.employees,
      pendingFlagged: w.pendingFlagged,
      carriedForward: w.carriedForward,
      plansCompleted: w.plansCompleted,
      totals: Object.fromEntries(
        Object.entries((w.totals ?? {}) as Record<string, unknown>).filter(
          (e): e is [string, number] => typeof e[1] === 'number',
        ),
      ),
      timings: (w.totals as { timings?: Record<string, number> } | null)?.timings ?? {},
    };
  }

  async closures(auth: AuthContext, q: In<typeof WeekClosuresQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.periodClose, PERM.planView]);
      const periods = await tx.planningPeriod.findMany({
        where: {
          kind: 'WEEK',
          ...(q.from ? { endDate: { gte: new Date(`${q.from}T00:00:00Z`) } } : {}),
          ...(q.to ? { startDate: { lte: new Date(`${q.to}T00:00:00Z`) } } : {}),
        },
        select: { id: true },
      });
      const where = { periodId: { in: periods.map((p) => p.id) } };
      const total = await tx.weekClosure.count({ where });
      const list = await tx.weekClosure.findMany({
        where,
        orderBy: [{ startedAt: 'desc' }, { id: 'asc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      });
      const out = [];
      for (const w of list) {
        const r = await this.row(tx, w);
        // SEC8-L1: organization totals only for organization scope; others see the totals of their own scope
        if (!seesAll(c.visible)) {
          const [t] = await tx.$queryRaw<Record<string, unknown>[]>`
            SELECT COALESCE(sum(planned), 0) AS planned, COALESCE(sum(completed), 0) AS completed,
                   COALESCE(sum(missed), 0) AS missed, COALESCE(sum(pending), 0) AS pending,
                   COALESCE(sum(carried_forward), 0) AS carried_forward, COALESCE(sum(sales), 0) AS sales,
                   COALESCE(sum(collection), 0) AS collection, count(*) AS employees
              FROM week_summaries s
             WHERE s.closure_id = ${w.id}::uuid AND ${this.store.scope.sql(c.visible, Prisma.sql`s.user_id`)}`;
          const scoped = Object.fromEntries(Object.entries(t ?? {}).map(([k, v]) => [k, num(v)]));
          out.push({ ...r, employees: scoped.employees ?? 0, totals: scoped, scoped: true });
        } else out.push({ ...r, scoped: false });
      }
      return { items: out, total };
    });
  }

  /**
   * Week summary of a node subtree (default: the reporting root, limited to my scope) or one employee: frozen rows
   * when the week is closed, a live preview otherwise (same definitions, `frozen: false`). Child-node totals included.
   */
  async summary(auth: AuthContext, q: In<typeof WeekSummaryQuery>, opts: { self?: boolean } = {}) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, [PERM.planView, PERM.periodClose, PERM.exceptionView]);
        const period = await this.weekOf(tx, c, q.periodId, q.date ?? c.today);
        const closure = await tx.weekClosure.findFirst({ where: { periodId: period.id } });
        const userFilter = opts.self
          ? Prisma.sql`s.user_id = ${c.actorId}::uuid`
          : Prisma.join(
              [
                this.store.scope.sql(c.visible, Prisma.sql`s.user_id`),
                q.userId ? Prisma.sql`s.user_id = ${q.userId}::uuid` : Prisma.sql`TRUE`,
                q.nodeId
                  ? Prisma.sql`s.node_id IN (SELECT descendant_id FROM hierarchy_closure WHERE ancestor_id = ${q.nodeId}::uuid)`
                  : Prisma.sql`TRUE`,
              ],
              ' AND ',
            );
        // Phase 11 B0 (D17): tree key, then node id (they were swapped: 500 for any scope but ORG)
        if (q.nodeId && !opts.self) await this.store.scope.assertNodeVisible(tx, c.visible, REPORTING_TREE, q.nodeId);
        let source: Prisma.Sql;
        if (closure?.status === 'DONE') {
          source = Prisma.sql`SELECT * FROM week_summaries WHERE closure_id = ${closure.id}::uuid`;
        } else {
          // live preview: compute into a temp table with the same SQL (not frozen)
          await tx.$executeRaw`CREATE TEMP TABLE IF NOT EXISTS week_preview (LIKE week_summaries INCLUDING DEFAULTS) ON COMMIT DROP`;
          await tx.$executeRaw`DELETE FROM week_preview`;
          // only the employees the caller may see are computed (scope / node / user inside the CTE — review H5)
          const users = Prisma.join(
            [
              opts.self ? Prisma.sql`u.id = ${c.actorId}::uuid` : this.store.scope.sql(c.visible, Prisma.sql`u.id`),
              q.userId && !opts.self ? Prisma.sql`u.id = ${q.userId}::uuid` : Prisma.sql`TRUE`,
              q.nodeId && !opts.self
                ? Prisma.sql`u.id IN (SELECT a.user_id FROM node_user_assignments a
                     JOIN hierarchy_closure hc ON hc.descendant_id = a.node_id
                    WHERE hc.ancestor_id = ${q.nodeId}::uuid AND a.tree_key = ${REPORTING_TREE} AND a.is_primary)`
                : Prisma.sql`TRUE`,
            ],
            ' AND ',
          );
          await this.freeze(tx, c.tenantId, randomUUID(), period, 'week_preview', users);
          source = Prisma.sql`SELECT * FROM week_preview`;
        }
        const cols = Prisma.sql`count(*)::int AS employees, COALESCE(sum(planned), 0)::int AS planned,
          COALESCE(sum(completed), 0)::int AS completed, COALESCE(sum(missed), 0)::int AS missed,
          COALESCE(sum(pending), 0)::int AS pending, COALESCE(sum(carried_forward), 0)::int AS "carriedForward",
          COALESCE(sum(rescheduled), 0)::int AS rescheduled, COALESCE(sum(reassigned), 0)::int AS reassigned,
          COALESCE(sum(unplanned), 0)::int AS unplanned, COALESCE(sum(productive), 0)::int AS productive,
          COALESCE(sum(sales), 0)::float8 AS sales, COALESCE(sum(collection), 0)::float8 AS collection,
          COALESCE(sum(customers), 0)::int AS customers, COALESCE(sum(customers_visited), 0)::int AS "customersVisited",
          sum(target)::float8 AS target`;
        const [tot] = await tx.$queryRaw<Record<string, number | null>[]>`
          SELECT ${cols} FROM (${source}) s WHERE ${userFilter}`;
        const totals = weekFigures(tot ?? {});
        // child nodes of the requested node (default: root's children)
        const parent =
          q.nodeId ??
          (
            await tx.hierarchyNode.findFirst({
              where: { treeKey: REPORTING_TREE, parentId: null, deletedAt: null },
              select: { id: true },
            })
          )?.id;
        const children =
          opts.self || !parent
            ? []
            : await tx.$queryRaw<(Record<string, number | null> & { node_id: string; name: string })[]>`
              SELECT n.id::text AS node_id, n.name, ${cols}
                FROM hierarchy_nodes n
                JOIN hierarchy_closure hc ON hc.ancestor_id = n.id
                JOIN (${source}) s ON s.node_id = hc.descendant_id
               WHERE n.parent_id = ${parent}::uuid AND n.deleted_at IS NULL AND ${userFilter}
               GROUP BY n.id, n.name ORDER BY n.name`;
        const [cnt] = await tx.$queryRaw<
          { n: number }[]
        >`SELECT count(*)::int AS n FROM (${source}) s WHERE ${userFilter}`;
        const rows = await tx.$queryRaw<
          (Record<string, unknown> & {
            user_id: string;
            user_name: string | null;
            node_id: string | null;
            node_name: string | null;
          })[]
        >`
          SELECT s.*, u.full_name AS user_name, hn.name AS node_name
            FROM (${source}) s JOIN users u ON u.id = s.user_id LEFT JOIN hierarchy_nodes hn ON hn.id = s.node_id
           WHERE ${userFilter} ORDER BY u.full_name, s.user_id
           LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
        return {
          periodId: period.id,
          periodStart: dateToDay(period.startDate),
          periodEnd: dateToDay(period.endDate),
          periodLabel: periodLabel('WEEK', dateToDay(period.startDate)),
          frozen: closure?.status === 'DONE',
          closure: closure ? await this.row(tx, closure) : null,
          totals,
          nodes: children.map((r) => ({ nodeId: r.node_id, nodeName: r.name, ...weekFigures(r) })),
          employees: rows.map((r) => ({
            userId: r.user_id,
            userName: r.user_name ?? '',
            nodeId: r.node_id,
            nodeName: r.node_name,
            ...weekFigures({
              employees: 1,
              planned: num(r.planned),
              completed: num(r.completed),
              missed: num(r.missed),
              pending: num(r.pending),
              carriedForward: num(r.carried_forward),
              rescheduled: num(r.rescheduled),
              reassigned: num(r.reassigned),
              unplanned: num(r.unplanned),
              productive: num(r.productive),
              sales: num(r.sales),
              collection: num(r.collection),
              customers: num(r.customers),
              customersVisited: num(r.customers_visited),
              target: r.target == null ? null : num(r.target),
            }),
          })),
          total: cnt?.n ?? 0,
          page: q.page,
          pageSize: q.pageSize,
        };
      },
      { timeoutMs: 120_000 },
    );
  }
}
