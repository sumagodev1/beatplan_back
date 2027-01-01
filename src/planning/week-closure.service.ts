import { seesAll } from '../rbac/scope.service.js';
import { randomUUID } from 'node:crypto';
import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { dbErrorCode, retryOnSerializationFailure } from '../common/prisma-errors.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { WeekCloseRequest, WeekClosuresQuery, WeekSummaryQuery } from '../contracts/planning.js';
import { Prisma, type PlanningPeriod, type WeekClosure } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { pathOn, REPORTING_TREE, TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { FactsService, SET_ASIDE } from '../insights/facts/facts.service.js';
import { PeriodFactsService } from '../insights/facts/period-facts.service.js';
import { type KpiDirection, MEASURES } from '../insights/kpi/catalogue.js';
import { readMeta } from '../insights/kpi/definitions.js';
import { FiguresService } from '../insights/kpi/figures.service.js';
import { ExceptionsService } from './exceptions.service.js';
import { countedItemSql, KpiEngine, livePlanKeys } from './kpi-engine.js';
import { achievementOf, achievementSql } from './target-rules.js';
import { periodLabel } from './period-math.js';
import { PeriodsService } from './periods.service.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { intPolicy, type PlanCtx, PlanStore } from './plan-store.js';
import { PLAN_ORIGIN_OWN } from './plans.service.js';
import { PlanningMaintenanceJob, STEP_ORDER, STEP_RETRIES } from './planning-job.js';
import { targetValuesSql } from './target-workflow.js';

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

/** Measures of the daily facts kept in the CLOSED copy of a closed week (catalogue `frozen`, §2.4 / §2.7). */
export const FROZEN_DAY = MEASURES.filter((m) => m.frozen && m.grain === 'DAY').map((m) => m.key);
/** Measures of the period facts kept in the CLOSED copy (coverage). */
export const FROZEN_PERIOD = MEASURES.filter((m) => m.frozen && m.grain === 'PERIOD').map((m) => m.key);
const cols = (list: readonly string[], alias = '') => Prisma.raw(list.map((k) => `${alias}"${k}"`).join(', '));

/** The KPI that the target of a week summary is measured with */
const SUMMARY_KPI = 'completed_visits';
/** Less is better for this KPI, by the definition of the organization (a statement about many rows). */
const lowerIsBetter = (kpi: Prisma.Sql) =>
  Prisma.sql`(SELECT d.definition ->> 'direction' = 'DOWN' FROM kpi_definitions d WHERE d.code = ${kpi})`;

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

/** Derived week figures (percentages, achievement, gap) from summed counts; `direction` = that of the KPI of the target. */
export function weekFigures(t: Record<string, number | null | string>, direction: KpiDirection) {
  const g = (k: string) => num(t[k]);
  const target = t.target == null ? null : num(t.target);
  return {
    employees: g('employees'),
    planned: g('planned'),
    plannedToDate: t.plannedToDate == null ? g('planned') : g('plannedToDate'),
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
    // Adherence % like the KPI (§2.9): completed planned visits / planned to date (rows from before: planned)
    adherencePct: pct(
      Math.max(0, g('completed') - g('unplanned')),
      t.plannedToDate == null ? g('planned') : g('plannedToDate'),
    ),
    target,
    ...achievementOf(target, g('completed'), direction),
  };
}

/**
 * Week closure (PHASE8_CONTRACT §6 / §11.6, P.2 steps 7–8). Closing a week (manual `period.record.close`, or the
 * `planning.maintenance` step after policy `planning.weekCloseTime` on the last day, or any later run):
 * 1. still-PLANNED visit items of the week → PENDING exceptions (bulk);
 * 2. per-employee summary (Planned, Completed, Missed, Pending, Carried Forward, Sales, Collection, Coverage %,
 *    Productive %, Adherence %, week target / Achievement % / Gap) frozen in `week_summaries` + `kpi_snapshots`
 *    (week-end state; Carried Forward = moved during the week + open work carried at closure); people and nodes with a
 *    target in force also keep the actual of each target's KPI in `kpi_snapshots`, whether they had a plan or not;
 * 3. open MISSED / PENDING / ABSENCE work of the week is carried forward automatically to the same weekday of the
 *    next week (system decision; added to the live next-week plan or waiting for its generation) — pending work never
 *    disappears;
 * 4. running weekly / daily plans of the week → their workflow DONE state;
 * 5. the week period → CLOSED. Bulk SQL throughout (10k employees as one background job).
 */
@Injectable()
export class WeekClosureService implements OnModuleInit {
  private readonly log = new Logger(WeekClosureService.name);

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
    private readonly modules: ModuleRef,
    private readonly entitlements: EntitlementService,
  ) {}

  /** The KPI facts (module insights, which itself uses the planning services: resolved lazily). */
  private get facts(): FactsService {
    return this.modules.get(FactsService, { strict: false });
  }
  private get periodFacts(): PeriodFactsService {
    return this.modules.get(PeriodFactsService, { strict: false });
  }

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
    // the period row from the start: a target write reads it FOR SHARE and so waits for the whole closure, never
    // changing a target in force between the frozen snapshots (step 4) and the closed status (step 6)
    await tx.$queryRaw`SELECT id FROM planning_periods WHERE id = ${periodId}::uuid FOR NO KEY UPDATE`;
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
    // §2.6 / §2.7: the organization EXCLUSIVE — no facts job, request or refresh writes while the week is frozen
    await this.facts.lockOrganization(tx, tenantId);
    // §2.4 `planned_to_date`: in a closure all days of the week count as past, also when it closes on its last day (the
    // night job after weekCloseTime, an early closing by hand): the frozen facts are calculated as of the day after it
    // (P11-B198). The period facts (coverage) go by the real day: their inputs are kept for good only once the week is
    // over. The plan and visit measures of the live row of that last day are written again with the real day after
    // the closed copy
    const asOf = today > to ? today : addDays(to, 1);
    // 1. still planned → PENDING exceptions (bulk)
    const pending = await step('pending', () => this.exceptions.flagPendingBulk(tx, tenantId, from, to));
    // 2. the facts of the week from the sources, now, for everybody (never up to 5 minutes old); kept as they are
    //    before work is carried forward (§2.7 step 4)
    const pairs = await step('facts', () => this.writeWeekFacts(tx, tenantId, period, asOf, today));
    // 3. open missed / pending / absence work of the week → next week (system carry-forward)
    const carried = await step('carryForward', () =>
      this.exceptions.carryForwardBulk(tx, tenantId, from, to, actorId, 7, today),
    );
    // 4. the CLOSED copy: the facts of step 2, carried forward = moved during the week + what this closure carried
    //    (the same rule as the live count, read after the carry); then the summary and the people's snapshots from it
    const copied = await step('closedCopy', () => this.closedCopy(tx, tenantId, period, asOf, pairs));
    if (asOf !== today) await step('lastDay', () => this.lastDayLive(tx, tenantId, today, pairs));
    const employees = await step('freeze', () => this.freeze(tx, tenantId, closure.id, period, 'CLOSED'));
    // 5. running plans of the week → DONE (workflow transitions from an IN_PROGRESS to a DONE state)
    const completed = await step('completePlans', () => this.completePlans(tx, tenantId, periodId, from, to, actorId));
    // 6. period CLOSED (with its time: the definitions of a closed week are the ones saved before it, §2.7 v2.3)
    await tx.planningPeriod.update({
      where: { id: periodId },
      data: { status: 'CLOSED', closedAt: new Date(), closedBy: actorId },
    });
    // 7. every target keeps its actual (§2.7 P11-C61): the closed value of each node and each person with a target, also of
    //    a person without any plan. KPIs without a closed value (tasks, attendance, GPS, claims) are read live: every
    //    open mark of the week is calculated in full first, so a late change (a task closed just before) is never
    //    frozen with its old value (P11-B93)
    await step('openMarks', () => this.facts.writeMarkedDays(tx, tenantId, today, from, to));
    const nodeSnapshots = await step('nodeSnapshots', () => this.freezeTargets(tx, tenantId, period, 'NODE'));
    const personSnapshots = await step('personSnapshots', () => this.freezeTargets(tx, tenantId, period, 'USER'));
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
      closedFacts: copied.days,
      closedPeriodFacts: copied.periods,
      nodeSnapshots,
      personSnapshots,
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

  /**
   * §2.7 step 4: the LIVE facts of the seven days and the period facts of the week for every person of the
   * organization, from the plans, visits, forms and customers (attendance, tasks, tracking and claims are not frozen),
   * in one statement per source; kept in temporary tables as they are before work is carried forward.
   */
  /**
   * P11-B198 (review): the live rows of the running last day were written as if the day were over; their plan and visit
   * measures (the only ones the closure writes) are written again with the real day, in one statement per slice, without
   * marks and without calculating the day in full. A failure here does not stop the closure: the day's marks are set
   * aside (`failed:closure`), so step 7 leaves them and the facts job calculates the day later (its rollover).
   */
  private async lastDayLive(tx: Tx, tenantId: string, today: IsoDay, pairs: { userIds: string[]; days: IsoDay[] }) {
    const userIds = pairs.userIds.filter((_, i) => pairs.days[i] === today);
    if (!userIds.length) return 0;
    await tx.$executeRawUnsafe('SAVEPOINT closure_last_day');
    try {
      const n = await this.facts.writeSources(tx, await this.facts.context(tx, tenantId, today), {
        userIds,
        days: userIds.map(() => today),
      });
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT closure_last_day');
      return n;
    } catch (e) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT closure_last_day');
      this.log.warn(`closure: the live facts of ${today} were left to the facts job (${dbErrorCode(e)})`);
      await tx.$executeRaw`
        INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
        SELECT f.tenant_id, f.user_id, f.date, ${`${SET_ASIDE}closure`} FROM kpi_daily_facts f
         WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE' AND f.date = ${today}::date`;
      return 0;
    }
  }

  private async writeWeekFacts(tx: Tx, tenantId: string, period: PlanningPeriod, asOf: IsoDay, today: IsoDay) {
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const days: IsoDay[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
    const people = await tx.$queryRaw<{ id: string }[]>`
      SELECT u.id::text FROM users u JOIN tenants t ON t.id = u.tenant_id
       WHERE (u.created_at AT TIME ZONE t.timezone)::date <= ${to}::date ORDER BY u.id`;
    const pairs = {
      userIds: people.flatMap((u) => days.map(() => u.id)),
      days: people.flatMap(() => days),
    };
    const c = await this.facts.context(tx, tenantId, asOf);
    // slice by slice, then every pair marked since the first slice once more in one statement (P11-B112): a change of
    // the week counts for every person it touches or, committed after that statement, for none of them (its mark makes
    // the live value differ: changed since the closure)
    await this.facts.writeSourcesSteady(tx, c, pairs, from, to);
    // the closure writes the measures of plans, visits and customers only (§2.7 step 4); a LIVE row it made new has no
    // attendance, task, approval, GPS or claim measures yet, which a figure would read as "not calculated": the job
    // calculates those days in full (a mark of its own), so no figure of the week is left without them (P11-B97)
    await tx.$executeRaw`
      INSERT INTO kpi_dirty_marks (tenant_id, user_id, date, reason)
      SELECT f.tenant_id, f.user_id, f.date, 'closure' FROM kpi_daily_facts f
       WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE' AND f.date BETWEEN ${from}::date AND ${to}::date
         AND (f.working_day IS NULL OR f.tasks_due IS NULL OR f.approvals_decided IS NULL OR f.distance_km IS NULL
              OR f.expense_approved IS NULL)`;
    // the real day (P11-B198 review): on the running last day the coverage inputs are not kept for good yet
    await this.periodFacts.writePeriod(
      (fn) => fn(tx),
      tenantId,
      { id: period.id, kind: 'WEEK', start: from, end: to },
      today,
    );
    // several weeks can close in one transaction (the job step)
    await tx.$executeRaw`DROP TABLE IF EXISTS closure_days, closure_periods`;
    await tx.$executeRaw`
      CREATE TEMP TABLE closure_days ON COMMIT DROP AS
      SELECT f.user_id, f.date, f.org_node_id, f.territory_node_id, ${cols(FROZEN_DAY, 'f.')}, f.dyn
        FROM kpi_daily_facts f
       WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = 'LIVE' AND f.date BETWEEN ${from}::date AND ${to}::date`;
    await tx.$executeRaw`
      CREATE TEMP TABLE closure_periods ON COMMIT DROP AS
      SELECT f.user_id, f.customer_territory_node_id, f.org_node_id, ${cols(FROZEN_PERIOD, 'f.')}
        FROM kpi_period_facts f WHERE f.period_id = ${period.id}::uuid AND f.edition = 'LIVE'`;
    return pairs;
  }

  /**
   * The CLOSED copy (§2.7): the frozen measures of step 4, with the path from the top node down to each placement of
   * that day (period facts: the last day of the week). `carry_forward_count` = the live rule after the carry, so it holds
   * what moved during the week and what this closure carried, never work of an inactive customer that stays open (§2.9).
   */
  private async closedCopy(
    tx: Tx,
    tenantId: string,
    period: PlanningPeriod,
    today: IsoDay,
    pairs: { userIds: string[]; days: IsoDay[] },
  ): Promise<{ days: number; periods: number }> {
    const to = dateToDay(period.endDate);
    // the carried count of the closed copy is read here again: as one whole, like step 2 (P11-B112)
    const from = dateToDay(period.startDate);
    await this.facts.writeSourcesSteady(tx, await this.facts.context(tx, tenantId, today), pairs, from, to);
    const path = pathOn;
    const day = FROZEN_DAY.filter((k) => k !== 'carry_forward_count');
    const days = await tx.$executeRaw`
      INSERT INTO kpi_daily_facts (tenant_id, user_id, date, edition, org_node_id, territory_node_id, ${cols(day)},
                                   carry_forward_count, dyn, computed_at, org_path, territory_path)
      SELECT ${tenantId}::uuid, b.user_id, b.date, 'CLOSED', b.org_node_id, b.territory_node_id, ${cols(day, 'b.')},
             COALESCE(l.carry_forward_count, b.carry_forward_count), b.dyn, clock_timestamp(),
             ${path(REPORTING_TREE, Prisma.sql`b.org_node_id`, Prisma.sql`b.date`)},
             ${path(TERRITORY_TREE, Prisma.sql`b.territory_node_id`, Prisma.sql`b.date`)}
        FROM closure_days b
        LEFT JOIN kpi_daily_facts l ON l.tenant_id = ${tenantId}::uuid AND l.edition = 'LIVE' AND l.user_id = b.user_id
             AND l.date = b.date`;
    const periods = await tx.$executeRaw`
      INSERT INTO kpi_period_facts (tenant_id, period_id, user_id, customer_territory_node_id, edition, org_node_id,
                                    ${cols(FROZEN_PERIOD)}, computed_at, org_path, territory_path)
      SELECT ${tenantId}::uuid, ${period.id}::uuid, b.user_id, b.customer_territory_node_id, 'CLOSED', b.org_node_id,
             ${cols(FROZEN_PERIOD, 'b.')}, clock_timestamp(),
             ${path(REPORTING_TREE, Prisma.sql`b.org_node_id`, Prisma.sql`${to}::date`)},
             ${path(TERRITORY_TREE, Prisma.sql`b.customer_territory_node_id`, Prisma.sql`${to}::date`)}
        FROM closure_periods b`;
    return { days, periods };
  }

  /**
   * week_summaries (one row per employee with a weekly plan or an own day plan in force in the week) from the facts of
   * the week — CLOSED at the closure, LIVE for the preview of an open week — so the summary shows the KPI values of the
   * same week (§2.9); then the people's frozen snapshots (closure only).
   */
  private async freeze(
    tx: Tx,
    tenantId: string,
    closureId: string,
    period: PlanningPeriod,
    edition: 'CLOSED' | 'LIVE',
    table: 'week_summaries' | 'week_preview' = 'week_summaries',
    /** preview only: the employees to compute (scope / node / user filter applied inside the CTE — review H5) */
    users: Prisma.Sql | null = null,
  ): Promise<number> {
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const defs = await this.kpi.definitions(tx);
    const field = (code: string) => {
      const d = defs.find((x) => x.code === code)?.definition;
      return d?.source === 'VISIT_FORM_FIELD' && typeof d.field === 'string' ? `field:${d.field}` : '';
    };
    const types = await this.targetTypes(tx);
    const visitTypes = types.filter((t) => t.kpiKey === SUMMARY_KPI).map((t) => t.code);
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
      -- cancelled work is no measure of the facts: from the items of the plans, each counted item once
      items AS (
        SELECT i.user_id, count(*) FILTER (WHERE i.state = 'CANCELLED') AS cancelled
          FROM plan_items i JOIN live p ON p.id = i.plan_id
         WHERE i.deleted_at IS NULL AND i.item_type = 'VISIT' AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`p`)}
         GROUP BY i.user_id),
      f AS (
        SELECT f.user_id, sum(f.planned_visits) AS planned, sum(f.planned_to_date) AS planned_to_date,
               sum(f.completed_visits) AS completed, sum(f.completed_planned_visits) AS completed_planned,
               sum(f.missed_visits) AS missed, sum(f.pending_visits) AS pending,
               sum(f.carry_forward_count) AS carried_forward, sum(f.rescheduled_visits) AS rescheduled,
               sum(f.reassigned_visits) AS reassigned, sum(f.unplanned_visits) AS unplanned,
               sum(f.productive_visits) AS productive,
               COALESCE(sum((f.dyn ->> ${field('sales_value')})::numeric), 0) AS sales,
               COALESCE(sum((f.dyn ->> ${field('collection_value')})::numeric), 0) AS collection
          FROM kpi_daily_facts f JOIN emp ON emp.user_id = f.user_id
         WHERE f.tenant_id = ${tenantId}::uuid AND f.edition = ${edition}
           AND f.date BETWEEN ${from}::date AND ${to}::date
         GROUP BY f.user_id),
      -- Coverage % by the coverage rule (§2.4): the person's due customers of the week and those visited
      cov AS (
        SELECT pf.user_id, sum(pf.coverage_due) AS due, sum(pf.coverage_visited) AS visited
          FROM kpi_period_facts pf JOIN emp ON emp.user_id = pf.user_id
         WHERE pf.period_id = ${period.id}::uuid AND pf.edition = ${edition}
         GROUP BY pf.user_id),
      tgt AS (
        SELECT id AS user_id, sum(v) AS target
          FROM (${targetValuesSql('USER', null, Prisma.sql`t.period_id = ${period.id}::uuid AND t.type_code = ANY(${visitTypes}::text[])`)}) a
         GROUP BY id),
      node AS (
        SELECT DISTINCT ON (a.user_id) a.user_id, a.node_id FROM node_user_assignments a JOIN emp ON emp.user_id = a.user_id
         WHERE a.tree_key = ${REPORTING_TREE} AND a.is_primary AND a.effective_to IS DISTINCT FROM a.effective_from - 1
           AND a.effective_from <= ${to}::date AND (a.effective_to IS NULL OR a.effective_to >= ${from}::date)
         ORDER BY a.user_id, a.effective_from DESC)
      INSERT INTO ${Prisma.raw(table)} (id, tenant_id, closure_id, period_id, user_id, node_id, planned, planned_to_date,
                                  completed, missed, pending, carried_forward, rescheduled, reassigned, cancelled,
                                  unplanned, productive, sales, collection, customers, customers_visited, coverage_pct,
                                  productive_pct, adherence_pct, target, achievement_pct, gap)
      SELECT gen_random_uuid(), ${tenantId}::uuid, ${closureId}::uuid, ${period.id}::uuid, emp.user_id, node.node_id,
             COALESCE(f.planned, 0), COALESCE(f.planned_to_date, 0), COALESCE(f.completed, 0), COALESCE(f.missed, 0),
             COALESCE(f.pending, 0), COALESCE(f.carried_forward, 0), COALESCE(f.rescheduled, 0),
             COALESCE(f.reassigned, 0), COALESCE(it.cancelled, 0), COALESCE(f.unplanned, 0), COALESCE(f.productive, 0),
             round(COALESCE(f.sales, 0), 2), round(COALESCE(f.collection, 0), 2),
             COALESCE(cov.due, 0), COALESCE(cov.visited, 0),
             CASE WHEN COALESCE(cov.due, 0) > 0 THEN round(100.0 * cov.visited / cov.due, 2) END,
             CASE WHEN COALESCE(f.completed, 0) > 0 THEN round(100.0 * f.productive / f.completed, 2) END,
             -- one adherence definition, the KPI's (§2.9): completed planned visits / planned to date
             CASE WHEN COALESCE(f.planned_to_date, 0) > 0
                  THEN round(100.0 * f.completed_planned / f.planned_to_date, 2) END,
             tgt.target,
             ${achievementSql(Prisma.sql`tgt.target`, Prisma.sql`COALESCE(f.completed, 0)`, lowerIsBetter(Prisma.sql`${SUMMARY_KPI}`))},
             CASE WHEN tgt.target IS NOT NULL THEN tgt.target - COALESCE(f.completed, 0) END
        FROM emp LEFT JOIN items it ON it.user_id = emp.user_id LEFT JOIN f ON f.user_id = emp.user_id
        LEFT JOIN cov ON cov.user_id = emp.user_id LEFT JOIN tgt ON tgt.user_id = emp.user_id
        LEFT JOIN node ON node.user_id = emp.user_id`;
    if (table !== 'week_summaries') return n;
    // frozen KPI snapshots (USER × WEEK) from the summary rows; the target of the one type measured with the KPI is
    // frozen with it (P11-C61), achievement and gap from the actual as sent (2 decimals, P11-C60)
    const values = Prisma.join(
      SNAPSHOT_KPIS.map(([col, code]) => Prisma.sql`(${code}, s.${Prisma.raw(col)}::numeric)`),
      ', ',
    );
    const alone = this.aloneTypes(types);
    const pairs = alone.length
      ? Prisma.sql`SELECT * FROM (VALUES ${Prisma.join(alone.map((t) => Prisma.sql`(${t.kpiKey}, ${t.code})`))}) m(kpi, type)`
      : Prisma.sql`SELECT NULL::text AS kpi, NULL::text AS type WHERE FALSE`;
    await tx.$executeRaw`
      WITH tv AS (
        SELECT id AS user_id, type_code, v FROM (${targetValuesSql('USER', null, Prisma.sql`t.period_id = ${period.id}::uuid`)}) a),
      m AS (${pairs})
      INSERT INTO kpi_snapshots (id, tenant_id, period_id, subject_kind, subject_id, kpi_code, actual_value, target_value,
                                 gap, achievement_pct, computed_at, frozen)
      SELECT gen_random_uuid(), s.tenant_id, s.period_id, 'USER', s.user_id, k.code, round(k.v, 2), tv.v,
             CASE WHEN tv.v IS NOT NULL AND k.v IS NOT NULL THEN round(tv.v - round(k.v, 2), 2) END,
             ${achievementSql(Prisma.sql`tv.v`, Prisma.sql`round(k.v, 2)`, lowerIsBetter(Prisma.sql`k.code`))}, now(), TRUE
        FROM week_summaries s CROSS JOIN LATERAL (VALUES ${values}) AS k(code, v)
        LEFT JOIN m ON m.kpi = k.code LEFT JOIN tv ON tv.user_id = s.user_id AND tv.type_code = m.type
       WHERE s.closure_id = ${closureId}::uuid
         -- a KPI that is switched off when the week closes is not part of what the week shows later
         AND NOT EXISTS (SELECT 1 FROM kpi_definitions d WHERE d.code = k.code AND NOT d.active)
      ON CONFLICT (tenant_id, period_id, subject_kind, subject_id, kpi_code) DO UPDATE
        SET actual_value = EXCLUDED.actual_value, target_value = EXCLUDED.target_value, gap = EXCLUDED.gap,
            achievement_pct = EXCLUDED.achievement_pct, computed_at = EXCLUDED.computed_at, frozen = TRUE
        WHERE NOT kpi_snapshots.frozen`;
    return n;
  }

  /** Values of the master list `target_type` with the KPI each is measured with. */
  private async targetTypes(tx: Tx): Promise<{ code: string; kpiKey: string }[]> {
    const rows = await tx.masterValue.findMany({
      where: { list: { key: 'target_type' }, active: true, deletedAt: null },
      select: { code: true, metadata: true },
    });
    return rows.map((r) => {
      const k = (r.metadata as Record<string, unknown> | null)?.kpiKey;
      return { code: r.code, kpiKey: typeof k === 'string' ? k : '' };
    });
  }

  /** Types that are the only one measured with their KPI: `kpi_snapshots` has one row per KPI, so only they freeze a target. */
  private aloneTypes(types: { code: string; kpiKey: string }[]) {
    return types.filter((t) => t.kpiKey && types.filter((x) => x.kpiKey === t.kpiKey).length === 1);
  }

  /**
   * Frozen snapshots of the nodes, or people, with a target in force in the week (§2.7 P11-C61): for the KPI of each type,
   * the value of the closed week (a node: whole; CLOSED facts, definition at closure) and, when the type is the only one
   * with this KPI, its target. One rule for both, so the people of a node add up to its frozen value. What `freeze` has
   * kept for a person with a plan stays. Runs after the period is CLOSED with its time.
   */
  private async freezeTargets(
    tx: Tx,
    tenantId: string,
    period: PlanningPeriod,
    kind: 'NODE' | 'USER',
  ): Promise<number> {
    const types = await this.targetTypes(tx);
    const targets = await tx.$queryRaw<{ id: string; type_code: string; v: Prisma.Decimal }[]>`
      SELECT id::text, type_code, v FROM (${targetValuesSql(kind, null, Prisma.sql`t.period_id = ${period.id}::uuid`)}) a`;
    if (!targets.length) return 0;
    const kpiOf = new Map(types.map((t) => [t.code, t.kpiKey]));
    const alone = new Set(this.aloneTypes(types).map((t) => t.code));
    const skip = new Set<string>();
    if (kind === 'USER') {
      const kept = await tx.$queryRaw<{ key: string }[]>`
        SELECT subject_id::text || '|' || kpi_code AS key FROM kpi_snapshots
         WHERE period_id = ${period.id}::uuid AND subject_kind = 'USER' AND frozen
           AND kpi_code = ANY(${[...kpiOf.values()]}::text[])`;
      for (const k of kept) skip.add(k.key);
    }
    // a KPI that is switched off when the week closes is not part of what a person's week shows later (as in `freeze`)
    const off = new Set(
      kind === 'USER'
        ? (await tx.kpiDefinition.findMany({ where: { active: false }, select: { code: true } })).map((d) => d.code)
        : [],
    );
    const wanted = targets.filter((t) => {
      const code = kpiOf.get(t.type_code);
      return code && !off.has(code) && !skip.has(`${t.id}|${code}`);
    });
    if (!wanted.length) return 0;
    const ids = [...new Set(wanted.map((t) => t.id))];
    const codes = [...new Set(wanted.map((t) => kpiOf.get(t.type_code)!))];
    // CLOSED facts and the definition at closure (B4a); a score without the components whose module is off, a figure of a
    // module that is off null. Figures without a closed copy (tasks, activities, new customers, GPS) are the live value
    // of now, which step 7 calculated for every open mark of the week (P11-B91)
    const modules = new Set(await this.entitlements.enabledModules(tenantId));
    const values = await this.modules
      .get(FiguresService, { strict: false })
      .closedValues(tx, tenantId, period.id, kind, ids, codes, modules);
    const rows = new Map<string, { id: string; code: string; actual: string | null; target: number | null }>();
    for (const t of wanted) {
      const code = kpiOf.get(t.type_code)!;
      const key = `${t.id}|${code}`;
      const target = alone.has(t.type_code) ? Number(t.v) : null;
      rows.set(key, { id: t.id, code, actual: values.get(key) ?? null, target: rows.get(key)?.target ?? target });
    }
    const list = [...rows.values()];
    return tx.$executeRaw`
      INSERT INTO kpi_snapshots (id, tenant_id, period_id, subject_kind, subject_id, kpi_code, actual_value, target_value,
                                 gap, achievement_pct, computed_at, frozen)
      SELECT gen_random_uuid(), ${tenantId}::uuid, ${period.id}::uuid, ${kind}, x.id, x.code, round(x.a, 2), x.t,
             CASE WHEN x.t IS NOT NULL AND x.a IS NOT NULL THEN round(x.t - round(x.a, 2), 2) END,
             ${achievementSql(Prisma.sql`x.t`, Prisma.sql`round(x.a, 2)`, lowerIsBetter(Prisma.sql`x.code`))}, now(), TRUE
        FROM unnest(${list.map((r) => r.id)}::uuid[], ${list.map((r) => r.code)}::text[],
                    ${list.map((r) => r.actual)}::numeric[], ${list.map((r) => r.target)}::numeric[]) AS x(id, code, a, t)
      ON CONFLICT (tenant_id, period_id, subject_kind, subject_id, kpi_code) DO UPDATE
        SET actual_value = EXCLUDED.actual_value, target_value = EXCLUDED.target_value, gap = EXCLUDED.gap,
            achievement_pct = EXCLUDED.achievement_pct, computed_at = EXCLUDED.computed_at, frozen = TRUE
        WHERE NOT kpi_snapshots.frozen`;
  }

  // ───────────────────────────── reads ─────────────────────────────

  /**
   * The summary of an open week into `week_preview`: the facts of the week for the people the caller may see,
   * calculated now from the sources with the same statements as the facts and the closure, and not written — they go
   * into temporary tables that stand in for kpi_daily_facts and kpi_period_facts in this transaction only (a temporary
   * table comes first in the search path) and are dropped right after. So the preview is what a closure now would
   * freeze, and equal to the KPI of the week once the facts job has run (§2.9).
   */
  private async preview(tx: Tx, tenantId: string, period: PlanningPeriod, today: IsoDay, users: Prisma.Sql) {
    const from = dateToDay(period.startDate);
    const to = dateToDay(period.endDate);
    const people = (
      await tx.$queryRaw<{ id: string }[]>`SELECT u.id::text FROM users u WHERE ${users} ORDER BY u.id`
    ).map((u) => u.id);
    const days: IsoDay[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
    await tx.$executeRaw`DROP TABLE IF EXISTS pg_temp.kpi_daily_facts, pg_temp.kpi_period_facts`;
    await tx.$executeRaw`CREATE TEMP TABLE kpi_daily_facts (LIKE public.kpi_daily_facts INCLUDING DEFAULTS) ON COMMIT DROP`;
    await tx.$executeRaw`CREATE UNIQUE INDEX ON pg_temp.kpi_daily_facts (date, tenant_id, user_id, edition)`;
    await tx.$executeRaw`CREATE TEMP TABLE kpi_period_facts (LIKE public.kpi_period_facts INCLUDING DEFAULTS) ON COMMIT DROP`;
    // no `finally`: after an error the transaction is aborted, a DROP there would fail with 25P02 and hide the real cause;
    // the rollback removes the temporary tables anyway
    if (people.length) {
      // what a closure now would freeze: on the last day all days of the week count as past (P11-B198)
      const c = await this.facts.context(tx, tenantId, today === to ? addDays(to, 1) : today);
      // in slices and as one whole, as the closure (P11-B112). Without the organization lock: SHARED, as requests take
      // it, would not keep the job out (it takes SHARED too), and EXCLUSIVE would stop the job and every figure request
      // of the organization while a manager looks at a preview. So the job can delete a new mark between the slices and
      // the last statement, and this one preview can count a hand-over made meanwhile twice or not at all; nothing of it
      // is kept, and the next preview is right.
      await this.facts.writeSourcesSteady(
        tx,
        c,
        { userIds: people.flatMap((u) => days.map(() => u)), days: people.flatMap(() => days) },
        from,
        to,
      );
      const last = to < today ? to : today;
      await this.periodFacts.blockInto(
        tx,
        tenantId,
        { id: period.id, kind: 'WEEK', start: from, end: to },
        last,
        people,
        'pg_temp.kpi_period_facts',
      );
    }
    await this.freeze(tx, tenantId, randomUUID(), period, 'LIVE', 'week_preview', users);
    await tx.$executeRaw`DROP TABLE IF EXISTS pg_temp.kpi_daily_facts, pg_temp.kpi_period_facts`;
  }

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
          await this.preview(tx, c.tenantId, period, c.today, users);
          source = Prisma.sql`SELECT * FROM week_preview`;
        }
        const cols = Prisma.sql`count(*)::int AS employees, COALESCE(sum(planned), 0)::int AS planned,
          COALESCE(sum(COALESCE(planned_to_date, planned)), 0)::int AS "plannedToDate",
          COALESCE(sum(completed), 0)::int AS completed, COALESCE(sum(missed), 0)::int AS missed,
          COALESCE(sum(pending), 0)::int AS pending, COALESCE(sum(carried_forward), 0)::int AS "carriedForward",
          COALESCE(sum(rescheduled), 0)::int AS rescheduled, COALESCE(sum(reassigned), 0)::int AS reassigned,
          COALESCE(sum(unplanned), 0)::int AS unplanned, COALESCE(sum(productive), 0)::int AS productive,
          COALESCE(sum(sales), 0)::float8 AS sales, COALESCE(sum(collection), 0)::float8 AS collection,
          COALESCE(sum(customers), 0)::int AS customers, COALESCE(sum(customers_visited), 0)::int AS "customersVisited",
          sum(target)::float8 AS target`;
        const [tot] = await tx.$queryRaw<Record<string, number | null>[]>`
          SELECT ${cols} FROM (${source}) s WHERE ${userFilter}`;
        const kpi = await tx.kpiDefinition.findFirst({ where: { code: SUMMARY_KPI }, select: { definition: true } });
        const { direction } = readMeta(kpi?.definition);
        const totals = weekFigures(tot ?? {}, direction);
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
          nodes: children.map((r) => ({ nodeId: r.node_id, nodeName: r.name, ...weekFigures(r, direction) })),
          employees: rows.map((r) => ({
            userId: r.user_id,
            userName: r.user_name ?? '',
            nodeId: r.node_id,
            nodeName: r.node_name,
            ...weekFigures(
              {
                employees: 1,
                planned: num(r.planned),
                plannedToDate: num(r.planned_to_date ?? r.planned),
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
              },
              direction,
            ),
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
