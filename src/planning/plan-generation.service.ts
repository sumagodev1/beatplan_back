import { seesAll } from '../rbac/scope.service.js';
import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { dateToDay, dayToDate, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  DailyGenerateRequest,
  DailyPublishRequest,
  PlanGenerateRequest,
  PlanLoadWarning,
} from '../contracts/planning.js';
import { customerActiveSql, onUsersBeatSql, userOnBeatSql } from '../beats/beat-records.js';
import { Prisma } from '../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../hierarchy/hierarchy-sql.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { isoWeekday, OrgSetupService, weeklyOffOn } from '../org-setup/org-setup.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { eachDay } from './period-math.js';
import { PeriodsService } from './periods.service.js';
import {
  type Candidate,
  type GenerationWarning,
  isDue,
  placeCandidates,
  recurrenceDays,
  type Skip,
} from './generation-rules.js';
import { masterValues } from './planning-masters.js';
import {
  type Authz,
  capacityOf,
  type PlanCtx,
  PlanStore,
  type PlanWithPeriod,
  policyView,
  versionConflict,
} from './plan-store.js';
import { LIVE_ITEM_STATES, PLAN_ORIGIN_OWN, PlansService } from './plans.service.js';
import { defaultCalendarSql } from '../org-setup/default-calendar-sql.js';

type In<T extends z.ZodType> = z.output<T>;

/** Extra inputs of a weekly plan (carry-forward / pending work, module 4/6). */
export type WeekInputProvider = (tx: Tx, ownerUserId: string, from: IsoDay, to: IsoDay) => Promise<Candidate[]>;
/** Runs after a weekly generation inserted items; `links` = carry-forward record → generated item (by record id). */
export type AfterGenerate = (tx: Tx, planId: string, links: { recordId: string; itemId: string }[]) => Promise<void>;
/** Reasons shown for an empty fill (`beatGaps`); the total is sent with them. */
const MAX_BEAT_GAPS = 20;

/** Days an employee cannot work (manager-marked absence, module 5; approved leave in Phase 9). */
export type UnavailableProvider = (tx: Tx, userId: string, from: IsoDay, to: IsoDay) => Promise<Set<IsoDay>>;
/** Same as UnavailableProvider for many employees at once (bulk paths: week closure, carry-forward). */
export type UnavailableManyProvider = (
  tx: Tx,
  userIds: string[],
  from: IsoDay,
  to: IsoDay,
) => Promise<Map<string, Set<IsoDay>>>;

export type NonWorking = {
  date: IsoDay;
  reason: 'WEEKLY_OFF' | 'HOLIDAY' | 'ABSENCE' | 'LEAVE' | 'NOT_WORKING_DAY';
};
/** Pending (not yet decided) leave of an employee overlapping a range — PlanImpact warning (Phase 9 §4). */
export type PendingLeave = { requestId: string; fromDate: IsoDay; toDate: IsoDay; typeCode: string; days: number };
export type PendingLeaveProvider = (tx: Tx, userId: string, from: IsoDay, to: IsoDay) => Promise<PendingLeave[]>;

/**
 * Plan generation + daily publish (PHASE8_CONTRACT §2 / §11.2):
 * - weekly: beats assigned on each day whose preferred weekday matches, customers in beat sequence that are active and
 *   due (visit frequency), recurrences, carry-forward / pending inputs; holidays, weekly offs and absences skipped;
 *   capacity (policy planning.maxVisitsPerDay) and duplicates applied; idempotent (existing items stay, only missing
 *   customer-days are added).
 * - daily: DAY plans of every employee with an approved / running weekly plan, copied from that week's items of the day
 *   (inactive customers left out) — bulk SQL (job + endpoint).
 * - publish: DAY plans move by the workflow `publish` transition; every VISIT item gets a visit (visit workflow initial
 *   state, planned date, sequence), linking an existing unlinked visit of the same employee / customer / day.
 */
@Injectable()
export class PlanGenerationService implements OnModuleInit {
  private readonly inputs: WeekInputProvider[] = [];
  private readonly beforeDailyHooks: ((
    tx: Tx,
    tenantId: string,
    day: IsoDay,
    ownerIds: string[] | null,
  ) => Promise<void>)[] = [];
  private readonly unavailable: {
    one: UnavailableProvider;
    many: UnavailableManyProvider;
    reason: 'ABSENCE' | 'LEAVE';
  }[] = [];
  private readonly pendingLeave: PendingLeaveProvider[] = [];
  private readonly afterGenerate: AfterGenerate[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PlanStore,
    private readonly plans: PlansService,
    private readonly periods: PeriodsService,
    private readonly orgSetup: OrgSetupService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  onModuleInit(): void {
    this.plans.setGenerator(async (tx, c, plan, opts) =>
      plan.kind === 'WEEK' ? (await this.generateWeekIn(tx, c, plan, opts)).added : 0,
    );
    this.plans.onState(async (tx, c, plan, action) => {
      // B3: a weekly plan that becomes approved / running takes in the moved work waiting for its week
      if (plan.kind === 'WEEK') {
        const { spec } = await this.store.spec(tx, plan.tenantId, plan.workflowVersion);
        if (spec.states.find((s) => s.code === plan.status)?.category === 'IN_PROGRESS')
          await this.absorbWaitingIn(tx, plan.tenantId, c?.today ?? null, [plan.id], c?.actorId ?? null);
        return;
      }
      if (plan.kind !== 'DAY') return;
      // (an approved own daily plan is published by OwnDayPlansService, after its rules are checked again)
      if (action === 'publish') await this.createVisitsFor(tx, plan.tenantId, [plan.id], c?.actorId ?? null);
      if (action === 'change_applied' && plan.publishedAt) {
        await this.createVisitsFor(tx, plan.tenantId, [plan.id], c?.actorId ?? null);
        await this.cancelVisitsOfRemoved(tx, plan.id, c?.actorId ?? null);
      }
    });
  }

  /**
   * SEC10-2 H1: runs inside the daily generation of `day`, after weekly plans started and before the daily plans are
   * created (own daily plans a running weekly plan now covers give way to it).
   */
  beforeDaily(h: (tx: Tx, tenantId: string, day: IsoDay, ownerIds: string[] | null) => Promise<void>): void {
    this.beforeDailyHooks.push(h);
  }

  registerInputs(p: WeekInputProvider): void {
    this.inputs.push(p);
  }
  /** `reason` LEAVE wins over ABSENCE on the same day (approved leave also raises a replanning event). */
  registerUnavailable(
    one: UnavailableProvider,
    many: UnavailableManyProvider,
    reason: 'ABSENCE' | 'LEAVE' = 'ABSENCE',
  ): void {
    this.unavailable.push({ one, many, reason });
  }
  registerPendingLeave(p: PendingLeaveProvider): void {
    this.pendingLeave.push(p);
  }
  /** Runs after a weekly generation inserted items (carry-forward records link to the generated items). */
  registerAfterGenerate(h: AfterGenerate): void {
    this.afterGenerate.push(h);
  }

  // ───────────────────────────── calendar ─────────────────────────────

  /** Working days of an employee in [from, to] + why the others are not (calendar, holidays, absences). */
  async calendarOf(
    tx: Tx,
    tenantId: string,
    userId: string,
    from: IsoDay,
    to: IsoDay,
  ): Promise<{ working: Set<IsoDay>; nonWorking: NonWorking[] }> {
    const settings = await this.orgSetup.settingsOf(tx, tenantId);
    const cal = await this.orgSetup.calendarFor(tx, userId, from);
    const offs = cal ? await tx.weeklyOff.findMany({ where: { calendarId: cal.calendar.id } }) : [];
    const [node] = await tx.$queryRaw<{ node_id: string }[]>`
      SELECT a.node_id::text FROM node_user_assignments a
       WHERE a.user_id = ${userId}::uuid AND a.tree_key = ${TERRITORY_TREE} AND a.is_primary AND ${validOn('a', from)}
       LIMIT 1`;
    const hols = await this.orgSetup.holidaysFor(tx, cal?.calendar.id ?? null, from, to, node?.node_id ?? null);
    const holidayDays = new Set(hols.filter((h) => !h.optional).map((h) => dateToDay(h.date)));
    const absent = new Map<IsoDay, 'ABSENCE' | 'LEAVE'>();
    for (const p of this.unavailable)
      for (const d of await p.one(tx, userId, from, to)) if (absent.get(d) !== 'LEAVE') absent.set(d, p.reason);
    const working = new Set<IsoDay>();
    const nonWorking: NonWorking[] = [];
    for (const d of eachDay(from, to)) {
      const a = absent.get(d);
      if (a) nonWorking.push({ date: d, reason: a });
      else if (holidayDays.has(d)) nonWorking.push({ date: d, reason: 'HOLIDAY' });
      else if (offs.length ? weeklyOffOn(offs, d) === 'FULL' : !settings.workingDays.includes(isoWeekday(d)))
        nonWorking.push({ date: d, reason: offs.length ? 'WEEKLY_OFF' : 'NOT_WORKING_DAY' });
      else working.add(d);
    }
    return { working, nonWorking };
  }

  /**
   * calendarOf for many employees with a fixed number of queries (perf: week closure carry-forward at 10 000
   * employees): employees sharing a calendar and territory node share the holiday / weekly-off evaluation.
   */
  async calendarsOf(
    tx: Tx,
    tenantId: string,
    userIds: string[],
    from: IsoDay,
    to: IsoDay,
  ): Promise<Map<string, Set<IsoDay>>> {
    const out = new Map<string, Set<IsoDay>>();
    if (!userIds.length) return out;
    const settings = await this.orgSetup.settingsOf(tx, tenantId);
    const rows = await tx.$queryRaw<{ user_id: string; calendar_id: string | null; node_id: string | null }[]>`
      WITH u AS (SELECT unnest(${userIds}::uuid[]) AS id),
      dflt AS (
        SELECT ${defaultCalendarSql(Prisma.sql`${from}::date`)} AS id)
      SELECT u.id::text AS user_id,
             COALESCE((SELECT ec.calendar_id FROM employee_calendars ec JOIN calendars c ON c.id = ec.calendar_id
                        WHERE ec.user_id = u.id AND c.deleted_at IS NULL AND ec.effective_from <= ${from}::date
                          AND (ec.effective_to IS NULL OR ec.effective_to >= ${from}::date)
                        ORDER BY ec.effective_from DESC LIMIT 1), (SELECT id FROM dflt))::text AS calendar_id,
             (SELECT a.node_id::text FROM node_user_assignments a
               WHERE a.user_id = u.id AND a.tree_key = ${TERRITORY_TREE} AND a.is_primary AND ${validOn('a', from)}
               LIMIT 1) AS node_id
        FROM u`;
    const absent = new Map<string, Set<IsoDay>>();
    for (const p of this.unavailable)
      for (const [u, days] of await p.many(tx, userIds, from, to))
        for (const d of days) absent.set(u, (absent.get(u) ?? new Set()).add(d));
    const groups = new Map<string, { working: IsoDay[] }>();
    for (const r of rows) {
      const key = `${r.calendar_id ?? ''}|${r.node_id ?? ''}`;
      let g = groups.get(key);
      if (!g) {
        const offs = r.calendar_id ? await tx.weeklyOff.findMany({ where: { calendarId: r.calendar_id } }) : [];
        const hols = await this.orgSetup.holidaysFor(tx, r.calendar_id, from, to, r.node_id);
        const holidayDays = new Set(hols.filter((h) => !h.optional).map((h) => dateToDay(h.date)));
        g = {
          working: eachDay(from, to).filter(
            (d) =>
              !holidayDays.has(d) &&
              (offs.length ? weeklyOffOn(offs, d) !== 'FULL' : settings.workingDays.includes(isoWeekday(d))),
          ),
        };
        groups.set(key, g);
      }
      const off = absent.get(r.user_id);
      out.set(r.user_id, new Set(off ? g.working.filter((d) => !off.has(d)) : g.working));
    }
    return out;
  }

  // ───────────────────────────── weekly generation ─────────────────────────────

  /**
   * Candidates of an employee's week: beats on their preferred days (due customers), recurrences, inputs. With
   * `working`, beat days that are not working days (holiday, weekly off, absence) are skipped as NON_WORKING before the
   * frequency check, so a customer whose first beat day of the week is a holiday is planned on its next beat day.
   */
  async weekCandidates(
    tx: Tx,
    ownerUserId: string,
    from: IsoDay,
    to: IsoDay,
    working?: ReadonlySet<IsoDay>,
  ): Promise<{ candidates: Candidate[]; notDue: Skip[] }> {
    const freq = await masterValues(tx, 'visit_frequency');
    const classes = await masterValues(tx, 'customer_class');
    const everyOf = (code: string | null | undefined): number | null => {
      const n = code ? Number(freq.get(code)?.metadata.everyNDays) : NaN;
      return Number.isFinite(n) && n > 0 ? n : null;
    };
    const rows = await tx.$queryRaw<
      {
        day: Date;
        beat_id: string;
        beat_frequency: string | null;
        customer_id: string;
        sequence: number;
        every_days: number | null;
        visit_frequency: string | null;
        customer_class: string | null;
        last_done: Date | null;
        last_planned: Date | null;
      }[]
    >`
      WITH days AS (SELECT d::date AS day FROM generate_series(${from}::date, ${to}::date, interval '1 day') d),
      mine AS (
        SELECT DISTINCT days.day, b.id AS beat_id, b.frequency AS beat_frequency
          FROM days
          JOIN beats b ON b.deleted_at IS NULL AND b.active
                      AND EXTRACT(ISODOW FROM days.day)::int = ANY(b.preferred_days)
         WHERE ${userOnBeatSql(Prisma.sql`b.id`, ownerUserId, Prisma.sql`days.day`)}),
      cust AS (SELECT DISTINCT bc.customer_id FROM mine m JOIN beat_customers bc ON bc.beat_id = m.beat_id),
      -- last completed visit / last weekly-planned item per customer, one grouped pass each (review H8)
      done AS (
        SELECT v.customer_id, max(v.planned_date) AS last_done FROM visits v
         WHERE v.customer_id IN (SELECT customer_id FROM cust) AND v.deleted_at IS NULL
           AND v.completed_at IS NOT NULL AND v.planned_date < ${from}::date
         GROUP BY v.customer_id),
      planned AS (
        SELECT i.customer_id, max(i.date) AS last_planned FROM plan_items i
          JOIN plans p ON p.id = i.plan_id AND p.deleted_at IS NULL AND p.kind = 'WEEK'
         WHERE i.customer_id IN (SELECT customer_id FROM cust) AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
           AND i.state = ANY(${LIVE_ITEM_STATES}::text[]) AND i.date < ${from}::date
         GROUP BY i.customer_id)
      SELECT m.day, m.beat_id::text, m.beat_frequency, c.id::text AS customer_id, bc.sequence,
             c.visit_every_days AS every_days, c.visit_frequency, c.customer_class,
             done.last_done, planned.last_planned
        FROM mine m
        JOIN beat_customers bc ON bc.beat_id = m.beat_id
        JOIN customers c ON c.id = bc.customer_id AND c.deleted_at IS NULL
        LEFT JOIN done ON done.customer_id = c.id
        LEFT JOIN planned ON planned.customer_id = c.id
       WHERE ${customerActiveSql(Prisma.sql`c`)}
       ORDER BY m.day, bc.sequence`;
    const notDue: Skip[] = [];
    const filtered: Candidate[] = [];
    // last visit / plan per customer, moved forward as this week's days are placed (rows come in day order), so a
    // customer on several beat days of the week is planned again only when its frequency makes it due again
    const lastOf = new Map<string, IsoDay | null>();
    for (const r of rows) {
      const day = dateToDay(r.day);
      if (working && !working.has(day)) {
        notDue.push({ customerId: r.customer_id, date: day, reason: 'NON_WORKING' });
        continue;
      }
      const classFreq = r.customer_class
        ? (classes.get(r.customer_class)?.metadata.visitFrequency as string | undefined)
        : undefined;
      const every =
        (r.every_days && r.every_days > 0 ? r.every_days : null) ??
        everyOf(r.visit_frequency) ??
        everyOf(classFreq) ??
        everyOf(r.beat_frequency) ??
        7;
      if (!lastOf.has(r.customer_id)) {
        const lastDone = r.last_done ? dateToDay(r.last_done) : null;
        const lastPlanned = r.last_planned ? dateToDay(r.last_planned) : null;
        lastOf.set(
          r.customer_id,
          [lastDone, lastPlanned]
            .filter((x): x is string => !!x)
            .sort()
            .pop() ?? null,
        );
      }
      if (!isDue(lastOf.get(r.customer_id) ?? null, day, every)) {
        notDue.push({ customerId: r.customer_id, date: day, reason: 'NOT_DUE' });
        continue;
      }
      lastOf.set(r.customer_id, day);
      filtered.push({
        customerId: r.customer_id,
        date: day,
        rank: 2,
        sequence: r.sequence,
        source: 'GENERATED',
        beatId: r.beat_id,
      });
    }
    // recurrences
    const recs = await tx.planRecurrence.findMany({
      where: {
        ownerUserId,
        active: true,
        deletedAt: null,
        startDate: { lte: dayToDate(to) },
        OR: [{ endDate: null }, { endDate: { gte: dayToDate(from) } }],
      },
    });
    // SEC8-M3: a recurrence day is generated only while its customer is live, active and reachable for the owner —
    // assigned to the owner, on the owner's beat that day, or assigned inside the recurrence author's reporting subtree
    const recDays = recs.flatMap((r) =>
      recurrenceDays(
        {
          pattern: r.pattern as 'WEEKLY',
          weekday: r.weekday,
          intervalWeeks: r.intervalWeeks,
          dayOfMonth: r.dayOfMonth,
          startDate: dateToDay(r.startDate),
          endDate: r.endDate ? dateToDay(r.endDate) : null,
        },
        from,
        to,
      ).map((d) => ({ r, d })),
    );
    const reachable = new Set<number>();
    if (recDays.length) {
      const ok = await tx.$queryRaw<{ idx: bigint }[]>`
        SELECT x.idx FROM unnest(${recDays.map((x) => x.r.customerId)}::uuid[], ${recDays.map((x) => x.d)}::date[],
                                 ${recDays.map((x) => x.r.createdBy ?? ownerUserId)}::uuid[])
                          WITH ORDINALITY AS x(cid, d, author, idx)
          JOIN customers c ON c.id = x.cid AND c.deleted_at IS NULL
         WHERE ${customerActiveSql(Prisma.sql`c`)}
           AND (c.assigned_user_id = ${ownerUserId}::uuid
                OR ${onUsersBeatSql(Prisma.sql`c.id`, ownerUserId, Prisma.sql`x.d`)}
                OR c.assigned_user_id IN (
                     SELECT t.user_id FROM node_user_assignments a
                       JOIN hierarchy_closure hc ON hc.ancestor_id = a.node_id
                       JOIN node_user_assignments t ON t.node_id = hc.descendant_id AND t.tree_key = a.tree_key
                                                   AND t.is_primary
                      WHERE a.user_id = x.author AND a.tree_key = ${REPORTING_TREE} AND ${validOn('a', from)}
                        AND ${validOn('t', from)}))`;
      for (const r of ok) reachable.add(Number(r.idx) - 1);
    }
    for (const [n, { r, d }] of recDays.entries()) {
      if (!reachable.has(n)) {
        notDue.push({ customerId: r.customerId, date: d, reason: 'NOT_REACHABLE' });
        continue;
      }
      filtered.push({
        customerId: r.customerId,
        date: d,
        rank: 1,
        sequence: 0,
        source: 'RECURRENCE',
        beatId: null,
        purpose: r.purpose,
        priority: r.priority,
        timeFrom: r.timeFrom,
        timeTo: r.timeTo,
      });
    }
    for (const p of this.inputs) filtered.push(...(await p(tx, ownerUserId, from, to)));
    return { candidates: filtered, notDue };
  }

  /** Adds the missing generated items to a weekly plan (inside the caller's transaction). */
  async generateWeekIn(
    tx: Tx,
    c: PlanCtx,
    plan: PlanWithPeriod,
    opts: { inputsOnly?: boolean } = {},
  ): Promise<{
    added: number;
    skipped: Skip[];
    warnings: GenerationWarning[];
    waiting: number;
    itemIds: string[];
  }> {
    const none = { added: 0, skipped: [], warnings: [], waiting: 0, itemIds: [] };
    if (plan.kind !== 'WEEK' || !plan.ownerUserId) return none;
    const from = dateToDay(plan.period.startDate);
    const to = dateToDay(plan.period.endDate);
    const start = from < c.today ? c.today : from;
    if (start > to) return none;
    const cal = await this.calendarOf(tx, c.tenantId, plan.ownerUserId, start, to);
    const owner = plan.ownerUserId;
    const [{ candidates, notDue }, pol, existing] = await Promise.all([
      opts.inputsOnly
        ? (async () => {
            const out: Candidate[] = [];
            for (const p of this.inputs) out.push(...(await p(tx, owner, start, to)));
            return { candidates: out, notDue: [] as Skip[] };
          })()
        : this.weekCandidates(tx, owner, start, to, cal.working),
      this.store.policyOf(tx, c.tenantId, plan.ownerUserId),
      tx.planItem.findMany({
        where: { planId: plan.id, deletedAt: null, itemType: 'VISIT', state: { in: LIVE_ITEM_STATES } },
        select: { customerId: true, date: true, originItemId: true },
      }),
    ]);
    // inputs already carried into this plan are not added twice
    const carried = new Set(existing.map((e) => e.originItemId).filter(Boolean));
    const { placed, skipped, warnings, waiting } = placeCandidates(
      candidates.filter((x) => !x.originItemId || !carried.has(x.originItemId)),
      {
        start,
        workingDays: cal.working,
        maxPerDay: capacityOf(pol),
        allowDuplicates: !!pol.allowDuplicateVisits,
        existing: existing
          .filter((e) => e.customerId && e.date)
          .map((e) => ({ customerId: e.customerId!, date: dateToDay(e.date!) })),
      },
    );
    const inserted: string[] = [];
    if (placed.length) {
      // sequence after the day's existing items
      const maxSeq = new Map<IsoDay, number>();
      const seqRows = await tx.$queryRaw<{ date: Date; m: number }[]>`
        SELECT date, max(sequence)::int AS m FROM plan_items WHERE plan_id = ${plan.id}::uuid AND deleted_at IS NULL
           AND item_type = 'VISIT' AND date IS NOT NULL GROUP BY date`;
      for (const r of seqRows) maxSeq.set(dateToDay(r.date), r.m ?? 0);
      const links: { recordId: string; itemId: string }[] = [];
      const data = placed.map((p) => {
        const s = (maxSeq.get(p.date) ?? 0) + 1;
        maxSeq.set(p.date, s);
        const id = randomUUID();
        if (p.recordId) links.push({ recordId: p.recordId, itemId: id });
        return {
          id,
          tenantId: c.tenantId,
          planId: plan.id,
          itemType: 'VISIT',
          userId: plan.ownerUserId,
          customerId: p.customerId,
          beatId: p.beatId,
          date: dayToDate(p.date),
          sequence: s,
          purpose: p.purpose ?? null,
          priority: p.priority ?? null,
          timeFrom: p.timeFrom ?? null,
          timeTo: p.timeTo ?? null,
          source: p.source,
          originItemId: p.originItemId ?? null,
          originIssueId: p.originIssueId ?? null,
          createdBy: c.actorId,
        };
      });
      await tx.planItem.createMany({ data });
      inserted.push(...data.map((d) => d.id));
      for (const h of this.afterGenerate) await h(tx, plan.id, links);
    }
    return {
      added: placed.length,
      skipped: [...skipped, ...notDue],
      warnings,
      waiting: waiting.length,
      itemIds: inserted,
    };
  }

  /**
   * Waiting moved work (carry-forward / reschedule / reassign records without an item, simulator B3) is appended to the
   * owner's live weekly plans even when they are approved / running: locking only stops manual edits. Plans = `planIds`
   * or every running (IN_PROGRESS-category) weekly plan of a week not yet ended with waiting work for its owner. The
   * items reach live daily plans of their day (published → visits); each plan gets a version row CARRY_FORWARD_IN.
   */
  async absorbWaitingIn(
    tx: Tx,
    tenantId: string,
    asOf: IsoDay | null,
    planIds: string[] | null,
    actorId: string | null,
  ): Promise<{ plans: number; items: number }> {
    const c = await this.plans.systemCtx(tx, tenantId, actorId);
    const day = asOf && asOf > c.today ? asOf : c.today;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT w.id::text FROM plans w JOIN planning_periods pp ON pp.id = w.period_id
       WHERE w.tenant_id = ${tenantId}::uuid AND w.kind = 'WEEK' AND w.deleted_at IS NULL AND w.owner_user_id IS NOT NULL
         AND pp.end_date >= ${day}::date
         -- running plans, and plans still being prepared (not waiting for a decision): moved work never stays outside
         AND (${this.categorySql('w', 'IN_PROGRESS')}
              OR (${this.categorySql('w', 'OPEN')} AND w.approval_request_id IS NULL))
         ${planIds ? Prisma.sql`AND w.id = ANY(${planIds}::uuid[])` : Prisma.empty}
         AND EXISTS (SELECT 1 FROM carry_forward_records r WHERE r.to_item_id IS NULL AND r.closed_at IS NULL AND r.customer_id IS NOT NULL
                       AND r.new_user_id = w.owner_user_id AND r.new_date <= pp.end_date)
       ORDER BY pp.start_date, w.id`;
    let added = 0;
    if (!rows.length) return { plans: 0, items: 0 };
    const ctx = { ...c, today: day };
    let plans = 0;
    for (const { id } of rows) {
      await tx.$executeRaw`SELECT id FROM plans WHERE id = ${id}::uuid FOR UPDATE`;
      const plan = await tx.plan.findUniqueOrThrow({ where: { id } });
      const period = await tx.planningPeriod.findUniqueOrThrow({ where: { id: plan.periodId } });
      const r = await this.generateWeekIn(tx, ctx, { ...plan, period }, { inputsOnly: true });
      if (!r.added) continue;
      added += r.added;
      plans++;
      const saved = await tx.plan.update({
        where: { id },
        data: { version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.store.trail(tx, actorId, saved, 'CARRY_FORWARD_IN', 'Waiting moved work added', null);
      await this.toDailyPlans(tx, tenantId, r.itemIds, actorId);
    }
    return { plans, items: added };
  }

  /**
   * New weekly items → copies in the owner's live daily plan of their day (when it exists); published days get their
   * visits. Returns the daily plan ids touched (version + trail CARRY_FORWARD_IN).
   */
  async toDailyPlans(tx: Tx, tenantId: string, weekItemIds: string[], actorId: string | null): Promise<string[]> {
    if (!weekItemIds.length) return [];
    const dayRows = await tx.$queryRaw<{ id: string; published: boolean }[]>`
      WITH src AS (
        SELECT i.*, d.id AS day_plan_id, d.published_at IS NOT NULL AS published,
               row_number() OVER (PARTITION BY d.id ORDER BY i.sequence, i.id) AS rn
          FROM plan_items i
          JOIN plans w ON w.id = i.plan_id
          JOIN planning_periods dp ON dp.tenant_id = w.tenant_id AND dp.kind = 'DAY' AND dp.start_date = i.date
          JOIN plans d ON d.period_id = dp.id AND d.owner_user_id = w.owner_user_id AND d.kind = 'DAY'
                      AND d.deleted_at IS NULL AND d.live
         WHERE i.id = ANY(${weekItemIds}::uuid[])),
      ins AS (
        INSERT INTO plan_items (id, tenant_id, plan_id, item_type, user_id, customer_id, beat_id, date, sequence,
                                time_from, time_to, purpose, priority, expected_outcome, source, origin_item_id,
                                source_item_id, created_by)
        SELECT gen_random_uuid(), src.tenant_id, src.day_plan_id, src.item_type, src.user_id, src.customer_id,
               src.beat_id, src.date,
               COALESCE((SELECT max(s.sequence) FROM plan_items s WHERE s.plan_id = src.day_plan_id
                           AND s.deleted_at IS NULL), 0) + src.rn,
               src.time_from, src.time_to, src.purpose, src.priority, src.expected_outcome, src.source,
               src.origin_item_id, src.id, ${actorId}::uuid
          FROM src
        RETURNING plan_id)
      SELECT DISTINCT ins.plan_id::text AS id, src.published FROM ins JOIN src ON src.day_plan_id = ins.plan_id`;
    const published = dayRows.filter((d) => d.published).map((d) => d.id);
    if (published.length) await this.createVisitsFor(tx, tenantId, published, actorId);
    return dayRows.map((d) => d.id);
  }

  async generate(auth: AuthContext, authz: Authz, planId: string, input: In<typeof PlanGenerateRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planEdit);
        const plan = await this.store.load(tx, c, planId, true);
        if (plan.version !== input.version) throw versionConflict(plan.version);
        if (plan.kind !== 'WEEK')
          throw invalid('Only weekly plans are generated', [{ path: 'planId', code: 'NOT_WEEKLY' }]);
        await this.plans.assertEditable(tx, c, plan);
        this.plans.assertWithinHorizon(c, plan.period, 'planId');
        const r = await this.generateWeekIn(tx, c, plan);
        const saved = await this.store.bump(tx, plan, input.version, { updatedBy: c.actorId });
        await this.store.trail(tx, c.actorId, saved, 'GENERATED', null, null, {
          added: r.added,
          skipped: r.skipped.length,
        });
        return {
          added: r.added,
          skipped: r.skipped,
          plan: await this.plans.detailOf(tx, c, authz, { ...saved, period: plan.period }),
        };
      },
      { timeoutMs: 60_000 },
    );
  }

  // ───────────────────────────── impact preview ─────────────────────────────

  /** Why generation from the owner's beats finds no customer in [from, to]; beats that can give work are not listed. */
  private async beatGaps(
    tx: Tx,
    owner: string,
    from: IsoDay,
    to: IsoDay,
    working: ReadonlySet<IsoDay>,
    seesBeats: boolean,
  ) {
    if (from > to) return { beatGaps: [], beatGapsTotal: 0 };
    const rows = await tx.$queryRaw<
      { id: string; name: string; no_days: boolean; days: Date[] | null; has_customers: boolean }[]
    >`
      SELECT b.id::text, b.name, cardinality(b.preferred_days) = 0 AS no_days,
             array_agg(d.day) FILTER (WHERE EXTRACT(ISODOW FROM d.day)::int = ANY(b.preferred_days)) AS days,
             EXISTS (SELECT 1 FROM beat_customers bc JOIN customers c ON c.id = bc.customer_id AND c.deleted_at IS NULL
                      WHERE bc.beat_id = b.id AND ${customerActiveSql(Prisma.sql`c`)}) AS has_customers
        FROM beats b
        JOIN (SELECT g::date AS day FROM generate_series(${from}::date, ${to}::date, interval '1 day') g) d
          ON ${userOnBeatSql(Prisma.sql`b.id`, owner, Prisma.sql`d.day`)}
       WHERE b.deleted_at IS NULL AND b.active
       GROUP BY b.id ORDER BY b.name, b.id`;
    if (!rows.length)
      return { beatGaps: [{ code: 'NO_BEATS' as const, beatId: null, beatName: null }], beatGapsTotal: 1 };
    const gaps = rows.flatMap((r) => {
      const code = r.no_days
        ? ('NO_DAYS' as const)
        : !r.has_customers
          ? ('NO_CUSTOMERS' as const)
          : (r.days ?? []).some((d) => working.has(dateToDay(d)))
            ? null
            : ('NO_DAY_LEFT' as const);
      return code ? [{ code, beatId: r.id, beatName: r.name }] : [];
    });
    const shown = seesBeats
      ? gaps
      : [...new Set(gaps.map((g) => g.code))].map((code) => ({ code, beatId: null, beatName: null }));
    return { beatGaps: shown.slice(0, MAX_BEAT_GAPS), beatGapsTotal: shown.length };
  }

  /** Read-only checks before submit / publish: capacity, duplicates, non-working days, inactive customers. */
  async impact(auth: AuthContext, authz: Authz, planId: string) {
    return this.prisma
      .withTenant(auth.tenantId, async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planView);
        const plan = await this.store.load(tx, c, planId);
        const from = dateToDay(plan.period.startDate);
        const to = dateToDay(plan.period.endDate);
        const pol = await this.store.policyOf(tx, c.tenantId, plan.ownerUserId);
        const items = await tx.$queryRaw<
          { id: string; date: Date | null; customer_id: string | null; active: boolean | null }[]
        >`
        SELECT i.id::text, i.date, i.customer_id::text,
               CASE WHEN c.id IS NULL THEN NULL ELSE ${customerActiveSql(Prisma.sql`c`)} END AS active
          FROM plan_items i LEFT JOIN customers c ON c.id = i.customer_id AND c.deleted_at IS NULL
         WHERE i.plan_id = ${plan.id}::uuid AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
           AND i.state = ANY(${LIVE_ITEM_STATES}::text[])`;
        const cal = plan.ownerUserId
          ? await this.calendarOf(tx, c.tenantId, plan.ownerUserId, from, to)
          : { working: new Set(eachDay(from, to)), nonWorking: [] as NonWorking[] };
        const perDay = new Map<IsoDay, number>();
        const seen = new Map<string, string[]>();
        for (const i of items) {
          if (!i.date) continue;
          const d = dateToDay(i.date);
          perDay.set(d, (perDay.get(d) ?? 0) + 1);
          const k = `${d}|${i.customer_id}`;
          seen.set(k, [...(seen.get(k) ?? []), i.id]);
        }
        const max = capacityOf(pol);
        const waiting = plan.ownerUserId
          ? await tx.carryForwardRecord.count({
              where: { toItemId: null, closedAt: null, newUserId: plan.ownerUserId, newDate: { lte: dayToDate(to) } },
            })
          : 0;
        const overTarget = await this.plans.commitmentOverTarget(tx, plan);
        const leavePending: PendingLeave[] = [];
        if (plan.ownerUserId)
          for (const p of this.pendingLeave) leavePending.push(...(await p(tx, plan.ownerUserId, from, to)));
        const gaps =
          plan.kind === 'WEEK' && plan.ownerUserId
            ? await this.beatGaps(
                tx,
                plan.ownerUserId,
                from < c.today ? c.today : from,
                to,
                cal.working,
                authz.permissions.has(PERM.beatView),
              )
            : { beatGaps: [], beatGapsTotal: 0 };
        return {
          planId: plan.id,
          ...gaps,
          leavePending,
          policy: policyView(pol),
          waitingCarryForwards: waiting,
          targetWarnings: overTarget.map((o) => ({ ...o, blocking: pol.commitmentOverTarget === 'BLOCK' })),
          days: eachDay(from, to).map((d) => ({
            date: d,
            working: cal.working.has(d),
            reason: cal.nonWorking.find((n) => n.date === d)?.reason ?? null,
            planned: perDay.get(d) ?? 0,
            capacity: max,
            overCapacity: (perDay.get(d) ?? 0) > max,
          })),
          capacity: [...perDay.entries()].filter(([, n]) => n > max).map(([date, planned]) => ({ date, planned, max })),
          duplicates: pol.allowDuplicateVisits
            ? []
            : [...seen.entries()]
                .filter(([, ids]) => ids.length > 1)
                .map(([k, ids]) => ({ date: k.split('|')[0]!, customerId: k.split('|')[1]!, itemIds: ids })),
          nonWorkingConflicts: items
            .filter((i) => i.date && !cal.working.has(dateToDay(i.date)))
            .map((i) => ({
              itemId: i.id,
              date: dateToDay(i.date!),
              reason: cal.nonWorking.find((n) => n.date === dateToDay(i.date!))?.reason ?? 'NOT_WORKING_DAY',
            })),
          inactiveCustomers: items
            .filter((i) => i.active === false || (i.customer_id && i.active === null))
            .map((i) => ({
              itemId: i.id,
              customerId: i.customer_id,
            })),
          ok: false,
        };
      })
      .then((r) => ({
        ...r,
        ok:
          !r.capacity.length &&
          !r.duplicates.length &&
          !r.nonWorkingConflicts.length &&
          !r.inactiveCustomers.length &&
          !r.targetWarnings.length,
      }));
  }

  // ───────────────────────────── daily generation / publish (bulk) ─────────────────────────────

  /** SQL "plan `alias` is in a state of the given workflow category" (states are data). */
  private categorySql(alias: string, category: string): Prisma.Sql {
    const p = Prisma.raw(alias);
    return Prisma.sql`EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
       WHERE wd.key = 'plan' AND wd.version = ${p}.workflow_version AND s ->> 'code' = ${p}.status
         AND s ->> 'category' = ${category})`;
  }

  /**
   * Creates the DAY plans of `day` (draft, initial state) for every employee (or `ownerIds`) with an approved / running
   * weekly plan of that week and no live daily plan yet; items = that week's live VISIT / ACTIVITY items of the day
   * whose customer is still active. Weekly plans with a `start` action whose week has begun are started.
   */
  async generateDailyIn(
    tx: Tx,
    tenantId: string,
    day: IsoDay,
    ownerIds: string[] | null,
    actorId: string | null,
  ): Promise<{ plans: number; items: number; started: number }> {
    const settings = await this.orgSetup.settingsOf(tx, tenantId);
    const period = await this.periods.ensure(tx, tenantId, 'DAY', day, settings.weekStart);
    // one generator per tenant-day at a time (job + endpoint, review M1); the partial unique index on live DAY plans
    // per owner and period is the backstop
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`plan:day:${tenantId}:${period.id}`}, 0))`;
    const { version, spec } = await this.store.spec(tx, tenantId);
    const initial = (spec.states.find((s) => s.initial) ?? spec.states[0]!).code;
    const owners = ownerIds ? Prisma.sql`AND w.owner_user_id = ANY(${ownerIds}::uuid[])` : Prisma.empty;
    // start weekly plans whose week runs today (`start` action of each plan's own workflow version — review M4);
    // only approved plans (SEC8-H1) and never a week that already ended (review M13)
    const startedIds: string[] = [];
    for (const v of await this.versionsOf(tx, Prisma.sql`w.kind = 'WEEK' AND w.deleted_at IS NULL ${owners}`)) {
      const { spec: vs } = await this.store.spec(tx, tenantId, v);
      for (const t of vs.transitions.filter((x) => x.action === 'start')) {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          UPDATE plans w SET status = ${t.to}, version = w.version + 1, updated_at = now()
            FROM planning_periods pp
           WHERE pp.id = w.period_id AND w.tenant_id = ${tenantId}::uuid AND w.kind = 'WEEK' AND w.deleted_at IS NULL
             AND w.status = ${t.from} AND w.workflow_version = ${v} AND w.approved_at IS NOT NULL
             AND pp.start_date <= ${day}::date AND pp.end_date >= ${day}::date ${owners}
          RETURNING w.id::text`;
        startedIds.push(...rows.map((r) => r.id));
      }
    }
    const started = startedIds.length;
    if (started) {
      await this.bulkTrail(tx, tenantId, startedIds, 'START', actorId, 'Week started');
      await tx.$executeRaw`
        INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
        SELECT gen_random_uuid(), p.tenant_id, 'plan', p.id::text, 'plan.start',
               jsonb_build_object('planId', p.id, 'kind', p.kind, 'status', p.status, 'version', p.version,
                                  'ownerUserId', p.owner_user_id, 'periodId', p.period_id)
          FROM plans p WHERE p.id = ANY(${startedIds}::uuid[])`;
    }
    for (const h of this.beforeDailyHooks) await h(tx, tenantId, day, ownerIds);
    const created = await tx.$queryRaw<{ id: string; owner_user_id: string; parent: string }[]>`
      INSERT INTO plans (id, tenant_id, period_id, kind, owner_user_id, parent_plan_id, title, status, workflow_version,
                         created_by, updated_by)
      SELECT gen_random_uuid(), ${tenantId}::uuid, ${period.id}::uuid, 'DAY', w.owner_user_id, w.id, '', ${initial},
             ${version}, ${actorId}::uuid, ${actorId}::uuid
        FROM plans w JOIN planning_periods pp ON pp.id = w.period_id
       WHERE w.tenant_id = ${tenantId}::uuid AND w.kind = 'WEEK' AND w.deleted_at IS NULL AND w.owner_user_id IS NOT NULL
         AND pp.start_date <= ${day}::date AND pp.end_date >= ${day}::date
         AND ${this.categorySql('w', 'IN_PROGRESS')} ${owners}
         AND EXISTS (SELECT 1 FROM plan_items wi WHERE wi.plan_id = w.id AND wi.deleted_at IS NULL AND wi.state = 'PLANNED'
                       AND wi.item_type IN ('VISIT', 'ACTIVITY') AND wi.date <= ${day}::date
                       AND COALESCE(wi.end_date, wi.date) >= ${day}::date)
         AND NOT EXISTS (SELECT 1 FROM plans d WHERE d.period_id = ${period.id}::uuid AND d.owner_user_id = w.owner_user_id
                           AND d.kind = 'DAY' AND d.deleted_at IS NULL AND NOT ${this.categorySql('d', 'CANCELLED')})
      RETURNING id::text, owner_user_id::text, parent_plan_id::text AS parent`;
    if (!created.length) return { plans: 0, items: 0, started };
    const ids = created.map((r) => r.id);
    const items = await tx.$executeRaw`
      INSERT INTO plan_items (id, tenant_id, plan_id, item_type, user_id, customer_id, beat_id, date, end_date, sequence,
                              time_from, time_to, purpose, priority, expected_outcome, task_ref, target_ref, title,
                              source, origin_item_id, source_item_id, created_by)
      SELECT gen_random_uuid(), ${tenantId}::uuid, d.id, i.item_type, i.user_id, i.customer_id, i.beat_id, i.date, i.end_date,
             i.sequence, i.time_from, i.time_to, i.purpose, i.priority, i.expected_outcome, i.task_ref, i.target_ref, i.title,
             i.source, i.origin_item_id, i.id, ${actorId}::uuid
        FROM plans d JOIN plan_items i ON i.plan_id = d.parent_plan_id
        LEFT JOIN customers c ON c.id = i.customer_id
       WHERE d.id = ANY(${ids}::uuid[]) AND i.deleted_at IS NULL AND i.state = 'PLANNED'
         AND i.item_type IN ('VISIT', 'ACTIVITY')
         AND (i.date = ${day}::date OR (i.item_type = 'ACTIVITY' AND i.date <= ${day}::date
              AND COALESCE(i.end_date, i.date) >= ${day}::date))
         AND (i.customer_id IS NULL OR (c.deleted_at IS NULL AND ${customerActiveSql(Prisma.sql`c`)}))`;
    await this.bulkTrail(tx, tenantId, ids, 'GENERATED', actorId, 'Daily plan generated from the weekly plan');
    await this.audit.record(tx, {
      tenantId,
      actorUserId: actorId,
      action: 'plan.daily_generated',
      entity: 'planning_period',
      entityId: period.id,
      after: { date: day, plans: created.length, items, started },
    });
    await this.outbox.enqueue(tx, {
      tenantId,
      aggregateType: 'planning_period',
      aggregateId: period.id,
      eventType: 'plan.daily_generated',
      payload: { date: day, planIds: ids.length <= 500 ? ids : undefined, plans: created.length, items },
    });
    return { plans: created.length, items, started };
  }

  /** Distinct workflow versions of the plans matching `where` (alias `w` unless given). */
  async versionsOf(tx: Tx, where: Prisma.Sql, alias = 'w'): Promise<number[]> {
    const rows = await tx.$queryRaw<{ v: number }[]>`
      SELECT DISTINCT ${Prisma.raw(alias)}.workflow_version AS v FROM plans ${Prisma.raw(alias)} WHERE ${where}`;
    return rows.map((r) => r.v);
  }

  /** plan_versions rows for many plans at once (snapshot built in SQL). */
  async bulkTrail(
    tx: Tx,
    tenantId: string,
    ids: string[],
    action: string,
    actorId: string | null,
    reason: string,
    /** what the change warns about, per plan (as `PlanStore.trail` writes it) */
    warnings: ReadonlyMap<string, PlanLoadWarning[]> = new Map(),
  ) {
    const warned = [...warnings.keys()];
    await tx.$executeRaw`
      INSERT INTO plan_versions (id, tenant_id, plan_id, version, action, status, snapshot, reason, actor_user_id)
      SELECT gen_random_uuid(), ${tenantId}::uuid, p.id, p.version, ${action}, p.status,
             jsonb_build_object('status', p.status, 'title', p.title, 'notes', p.notes, 'ownerUserId', p.owner_user_id,
               'nodeId', p.node_id, 'items', COALESCE((
                 SELECT jsonb_agg(jsonb_build_object('id', i.id, 'itemType', i.item_type, 'customerId', i.customer_id,
                          'date', i.date, 'sequence', i.sequence, 'source', i.source, 'state', i.state,
                          'originItemId', i.origin_item_id, 'visitId', i.visit_id) ORDER BY i.date, i.sequence)
                   FROM plan_items i WHERE i.plan_id = p.id AND i.deleted_at IS NULL), '[]'::jsonb))
             || COALESCE((SELECT jsonb_build_object('warnings', w.list)
                  FROM unnest(${warned}::uuid[], ${warned.map((id) => JSON.stringify(warnings.get(id)))}::jsonb[]) AS w(id, list)
                 WHERE w.id = p.id), '{}'::jsonb),
             ${reason}, ${actorId}::uuid
        FROM plans p WHERE p.id = ANY(${ids}::uuid[])`;
  }

  /**
   * Publishes DAY plans of `day` (all in my scope, or `planIds` / `ownerIds`) that have a `publish` action from their
   * state; creates their visits. Returns how many plans / visits.
   */
  async publishDailyIn(
    tx: Tx,
    tenantId: string,
    day: IsoDay,
    filter: { planIds?: string[]; ownerIds?: string[]; scope?: Prisma.Sql },
    actorId: string | null,
  ): Promise<{ plans: number; visits: number; planIds: string[] }> {
    const conds: Prisma.Sql[] = [
      Prisma.sql`p.tenant_id = ${tenantId}::uuid`,
      Prisma.sql`p.kind = 'DAY'`,
      Prisma.sql`p.deleted_at IS NULL`,
      Prisma.sql`p.approval_request_id IS NULL`,
      // SEC10-2 M1 / H1: an own daily plan is published only after its approval (never a draft nobody submitted)
      Prisma.sql`(p.origin IS DISTINCT FROM ${PLAN_ORIGIN_OWN} OR p.approved_at IS NOT NULL)`,
      Prisma.sql`p.period_id IN (SELECT pp.id FROM planning_periods pp WHERE pp.kind = 'DAY' AND pp.start_date = ${day}::date)`,
    ];
    if (filter.planIds) conds.push(Prisma.sql`p.id = ANY(${filter.planIds}::uuid[])`);
    if (filter.ownerIds) conds.push(Prisma.sql`p.owner_user_id = ANY(${filter.ownerIds}::uuid[])`);
    if (filter.scope) conds.push(filter.scope);
    const ids: string[] = [];
    // each plan moves by its own workflow version's `publish` transition (review M4)
    for (const v of await this.versionsOf(tx, Prisma.join(conds, ' AND '), 'p')) {
      const { spec } = await this.store.spec(tx, tenantId, v);
      for (const t of spec.transitions.filter((x) => x.action === 'publish')) {
        const rows = await tx.$queryRaw<{ id: string }[]>`
          UPDATE plans p SET status = ${t.to}, version = p.version + 1, published_by = ${actorId}::uuid,
                 published_at = now(), locked_at = now(), updated_by = ${actorId}::uuid, updated_at = now()
           WHERE p.status = ${t.from} AND p.workflow_version = ${v} AND ${Prisma.join(conds, ' AND ')}
          RETURNING p.id::text`;
        ids.push(...rows.map((r) => r.id));
      }
    }
    if (!ids.length) return { plans: 0, visits: 0, planIds: [] };
    const visits = await this.createVisitsFor(tx, tenantId, ids, actorId);
    await this.bulkTrail(tx, tenantId, ids, 'PUBLISH', actorId, 'Published');
    await tx.$executeRaw`
      INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
      SELECT gen_random_uuid(), p.tenant_id, 'plan', p.id::text, 'plan.publish',
             jsonb_build_object('planId', p.id, 'kind', p.kind, 'status', p.status, 'version', p.version,
                                'ownerUserId', p.owner_user_id, 'periodId', p.period_id, 'date', ${day}::text)
        FROM plans p WHERE p.id = ANY(${ids}::uuid[])`;
    // I.8 PLAN_NEW (P9-B2): each owner hears that their day plan is live (not when they published it themself)
    await tx.$executeRaw`
      INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
      SELECT gen_random_uuid(), p.tenant_id, 'plan', p.id::text, 'notification.requested',
             jsonb_build_object('templateKey', 'plan.published', 'recipients', jsonb_build_array(p.owner_user_id),
                                'data', jsonb_build_object('planId', p.id, 'date', ${day}::text))
        FROM plans p
       WHERE p.id = ANY(${ids}::uuid[]) AND p.owner_user_id IS NOT NULL
         AND p.owner_user_id IS DISTINCT FROM ${actorId}::uuid`;
    await this.audit.record(tx, {
      tenantId,
      actorUserId: actorId,
      action: 'plan.daily_published',
      entity: 'plan',
      entityId: ids.length === 1 ? ids[0]! : `bulk:${day}`,
      after: { date: day, plans: ids.length, visits },
    });
    return { plans: ids.length, visits, planIds: ids };
  }

  /**
   * Visits for the live VISIT items of the plans that have none: an existing unlinked visit of the same employee,
   * customer and day is linked (P11-C48: also the visit its weekly item carries since a hand-over made before the day
   * was planned: the daily copy takes it over); otherwise a visit is created in the visit workflow's initial state.
   */
  async createVisitsFor(tx: Tx, tenantId: string, planIds: string[], actorId: string | null): Promise<number> {
    const wf = await loadPublishedWorkflow(tx, 'visit');
    if (!wf) throw new AppError('CONFLICT', 'The visit workflow is not published', { reason: 'WORKFLOW_MISSING' });
    const initial = (wf.definition.states.find((s) => s.initial) ?? wf.definition.states[0]!).code;
    const codes = (category: string) => wf.definition.states.filter((s) => s.category === category).map((s) => s.code);
    const open = codes('OPEN');
    const running = codes('IN_PROGRESS');
    await tx.$executeRaw`
      WITH linked AS (
        UPDATE plan_items i SET visit_id = v.id, updated_at = now()
          FROM visits v
         WHERE i.plan_id = ANY(${planIds}::uuid[]) AND i.visit_id IS NULL AND i.deleted_at IS NULL
           AND i.item_type = 'VISIT' AND i.state = 'PLANNED'
           AND v.user_id = i.user_id AND v.customer_id = i.customer_id AND v.planned_date = i.date AND v.deleted_at IS NULL
           -- a visit the weekly item carries can have begun before its day was published: still the same visit
           AND (v.status = ANY(${open}::text[]) OR (v.status = ANY(${running}::text[]) AND EXISTS (
                 SELECT 1 FROM plan_items s WHERE s.id = i.source_item_id AND s.visit_id = v.id)))
           AND NOT EXISTS (SELECT 1 FROM plan_items o WHERE o.visit_id = v.id AND o.deleted_at IS NULL
                             AND o.id IS DISTINCT FROM i.source_item_id)
        RETURNING i.id, i.visit_id, i.purpose, i.source_item_id),
      weekly AS (
        UPDATE plan_items w SET visit_id = NULL, updated_at = now()
          FROM linked l WHERE w.id = l.source_item_id AND w.visit_id = l.visit_id)
      -- Phase 9 (§6.1): the visit knows its plan item and purpose
      UPDATE visits v SET plan_item_id = l.id, purpose_code = COALESCE(v.purpose_code, l.purpose),
                          version = v.version + 1, updated_at = now()
        FROM linked l WHERE v.id = l.visit_id`;
    // `ins` isn't joined: it inserts every row of `src` or fails. Joining the two lists compared each row with each row
    // while a freshly generated day had no statistics yet (20,000 items: 38 s instead of 2.5 s)
    const n = await tx.$executeRaw`
      WITH src AS (
        SELECT i.id AS item_id, gen_random_uuid() AS vid, i.customer_id, i.user_id, i.date, i.sequence, i.purpose
          FROM plan_items i
         WHERE i.plan_id = ANY(${planIds}::uuid[]) AND i.visit_id IS NULL AND i.deleted_at IS NULL
           AND i.item_type = 'VISIT' AND i.state = 'PLANNED' AND i.customer_id IS NOT NULL AND i.date IS NOT NULL
           AND i.user_id IS NOT NULL),
      ins AS (
        INSERT INTO visits (id, tenant_id, customer_id, user_id, planned_date, sequence, status, workflow_version,
                            created_by, updated_by, plan_item_id, purpose_code)
        SELECT vid, ${tenantId}::uuid, customer_id, user_id, date, sequence, ${initial}, ${wf.version},
               ${actorId}::uuid, ${actorId}::uuid, item_id, purpose FROM src)
      UPDATE plan_items i SET visit_id = src.vid, updated_at = now()
        FROM src WHERE i.id = src.item_id`;
    return n;
  }

  /** Removed / cancelled items of a published plan: their still-open visits are cancelled (visit workflow `cancel`). */
  async cancelVisitsOfRemoved(tx: Tx, planId: string, actorId: string | null): Promise<void> {
    const wf = await loadPublishedWorkflow(tx, 'visit');
    if (!wf) return;
    for (const t of wf.definition.transitions.filter((x) => x.action === 'cancel')) {
      await tx.$executeRaw`
        UPDATE visits v SET status = ${t.to}, notes = COALESCE(v.notes, 'Removed from the published plan'),
               version = v.version + 1, updated_by = ${actorId}::uuid, updated_at = now()
          FROM plan_items i
         WHERE i.plan_id = ${planId}::uuid AND i.visit_id = v.id AND i.deleted_at IS NOT NULL AND v.status = ${t.from}
           AND v.check_in_at IS NULL`;
    }
  }

  async generateDaily(auth: AuthContext, input: In<typeof DailyGenerateRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planCreate);
        const owners = await this.ownersInScope(tx, c, input.ownerUserIds);
        return this.generateDailyIn(tx, c.tenantId, input.date, owners, c.actorId);
      },
      { timeoutMs: 300_000 },
    );
  }

  async publishDaily(auth: AuthContext, input: In<typeof DailyPublishRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planPublish);
        const owners = input.ownerUserIds ? await this.ownersInScope(tx, c, input.ownerUserIds) : undefined;
        if (input.date < c.today) throw invalid('Past days cannot be published', [{ path: 'date', code: 'PAST_DAY' }]);
        return this.publishDailyIn(
          tx,
          c.tenantId,
          input.date,
          { planIds: input.planIds, ownerIds: owners ?? undefined, scope: this.store.planSql(c, 'p') },
          c.actorId,
        );
      },
      { timeoutMs: 300_000 },
    );
  }

  /** Requested owners must all be in scope (404 otherwise); null request = everyone in scope (null = ORG). */
  private async ownersInScope(tx: Tx, c: PlanCtx, ids: string[] | undefined): Promise<string[] | null> {
    if (ids?.length) {
      for (const id of ids) await this.store.scope.assertVisible(tx, c.visible, id, 'Employee');
      return ids;
    }
    if (seesAll(c.visible)) return null;
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT u.id::text FROM users u WHERE ${this.store.scope.sql(c.visible, Prisma.sql`u.id`)}`;
    return rows.map((r) => r.id);
  }
}
