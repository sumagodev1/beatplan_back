import { seesAll } from '../rbac/scope.service.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { onUsersBeatSql } from '../beats/beat-records.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, type IsoDay } from '../common/dates.js';
import { eachDay } from './period-math.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  ReplanningCreateRequest,
  ReplanningEventsQuery,
  ReplanningTransitionRequest,
} from '../contracts/planning.js';
import { Prisma, type ReplanningEvent } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ExceptionsService } from './exceptions.service.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { capacityOf, intPolicy, type PlanCtx, PlanStore, versionConflict } from './plan-store.js';
import { PlanningMaintenanceJob, STEP_ORDER } from './planning-job.js';
import { LIVE_ITEM_STATES, PlansService } from './plans.service.js';

type In<T extends z.ZodType> = z.output<T>;

export type SuggestionBasis = 'SAME_BEAT' | 'NEAREST' | 'CAPACITY';
/** Best teammates first: same beat that day, then nearest (km), then most free capacity, then name; top `max`. */
export function rankSuggestions<
  T extends { basis: SuggestionBasis; distanceKm: number | null; free: number; userName: string },
>(list: T[], max = 3): T[] {
  const rank: Record<SuggestionBasis, number> = { SAME_BEAT: 0, NEAREST: 1, CAPACITY: 2 };
  return [...list]
    .sort(
      (x, y) =>
        rank[x.basis] - rank[y.basis] ||
        (x.distanceKm ?? Infinity) - (y.distanceKm ?? Infinity) ||
        y.free - x.free ||
        x.userName.localeCompare(y.userName),
    )
    .slice(0, max);
}
const notFound = () => new AppError('NOT_FOUND', 'Replanning event not found');

/**
 * Absence replanning (PHASE8_CONTRACT §5.4 / §11.5): a manager marks an employee absent for a date range (Phase 9 adds
 * approved leave and no-check-in-by-cut-off as triggers). Every planned visit of the employee in the range (today
 * onwards) gets an ABSENCE exception linked to the event; the manager sees team availability (capacity left per
 * teammate per day = policy maxVisitsPerDay − planned) and suggestions (teammate on the same beat that day, then the
 * nearest teammate with capacity), then acts in bulk with the exception actions (reassign / reschedule / carry
 * forward). The absence also removes those days from weekly generation. Present-no-visit: job step after policy
 * `planning.presentNoVisitCutoff` — checked in today, planned visits today, none started → PRESENT_NO_VISIT exception.
 */
@Injectable()
export class ReplanningService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PlanStore,
    private readonly exceptions: ExceptionsService,
    private readonly generation: PlanGenerationService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly job: PlanningMaintenanceJob,
    private readonly plans: PlansService,
  ) {}

  onModuleInit(): void {
    this.generation.registerUnavailable(
      (tx, userId, from, to) => this.absentDays(tx, userId, from, to),
      async (tx, userIds, from, to) => {
        const evs = await tx.replanningEvent.findMany({
          where: {
            userId: { in: userIds },
            status: { not: 'CANCELLED' },
            fromDate: { lte: dayToDate(to) },
            toDate: { gte: dayToDate(from) },
          },
          select: { userId: true, fromDate: true, toDate: true },
        });
        const out = new Map<string, Set<IsoDay>>();
        for (const e of evs)
          for (const d of eachDay(dateToDay(e.fromDate), dateToDay(e.toDate)))
            if (d >= from && d <= to) out.set(e.userId, (out.get(e.userId) ?? new Set()).add(d));
        return out;
      },
    );
    this.job.addStep({
      key: 'presentNoVisit',
      order: STEP_ORDER.presentNoVisit,
      modules: ['beat_planning'],
      run: async (tx, tenantId, day, now) => ({ presentNoVisit: await this.presentNoVisit(tx, tenantId, day, now) }),
    });
  }

  private async absentDays(tx: Tx, userId: string, from: IsoDay, to: IsoDay): Promise<Set<IsoDay>> {
    const evs = await tx.replanningEvent.findMany({
      where: {
        userId,
        status: { not: 'CANCELLED' },
        fromDate: { lte: dayToDate(to) },
        toDate: { gte: dayToDate(from) },
      },
      select: { fromDate: true, toDate: true },
    });
    const out = new Set<IsoDay>();
    for (const e of evs)
      for (const d of eachDay(dateToDay(e.fromDate), dateToDay(e.toDate))) if (d >= from && d <= to) out.add(d);
    return out;
  }

  private evSql(c: PlanCtx): Prisma.Sql {
    if (seesAll(c.visible)) return Prisma.sql`TRUE`;
    return Prisma.sql`(r.owner_user_id = ${c.actorId}::uuid OR ${this.store.scope.sql(c.visible, Prisma.sql`r.user_id`)})`;
  }

  private async load(tx: Tx, c: PlanCtx, id: string, lock = false): Promise<ReplanningEvent> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id::text FROM replanning_events r WHERE r.id = ${id}::uuid AND ${this.evSql(c)}
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!r) throw notFound();
    return tx.replanningEvent.findUniqueOrThrow({ where: { id } });
  }

  private async rows(tx: Tx, list: ReplanningEvent[]) {
    const users = await tx.user.findMany({
      where: {
        id: { in: [...new Set(list.flatMap((e) => [e.userId, e.ownerUserId].filter((x): x is string => !!x)))] },
      },
      select: { id: true, name: true },
    });
    const un = new Map(users.map((u) => [u.id, u.name]));
    const open = await tx.$queryRaw<{ r: string; n: bigint }[]>`
      SELECT replanning_event_id::text AS r, count(*) AS n FROM exception_events
       WHERE replanning_event_id = ANY(${list.map((e) => e.id)}::uuid[]) AND status = 'OPEN' GROUP BY replanning_event_id`;
    const om = new Map(open.map((x) => [x.r, Number(x.n)]));
    return list.map((e) => ({
      id: e.id,
      userId: e.userId,
      userName: un.get(e.userId) ?? null,
      fromDate: dateToDay(e.fromDate),
      toDate: dateToDay(e.toDate),
      trigger: e.trigger,
      leaveRequestId: e.leaveRequestId,
      reason: e.reason,
      remark: e.remark,
      status: e.status,
      ownerUserId: e.ownerUserId,
      ownerName: e.ownerUserId ? (un.get(e.ownerUserId) ?? null) : null,
      affectedCount: e.affectedCount,
      openCount: om.get(e.id) ?? 0,
      version: e.version,
      createdAt: e.createdAt.toISOString(),
      updatedAt: e.updatedAt.toISOString(),
      closedAt: e.closedAt?.toISOString() ?? null,
    }));
  }

  async list(auth: AuthContext, q: In<typeof ReplanningEventsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.replanManage, PERM.exceptionView]);
      const conds = [this.evSql(c)];
      if (q.status) conds.push(Prisma.sql`r.status = ${q.status}`);
      if (q.userId) conds.push(Prisma.sql`r.user_id = ${q.userId}::uuid`);
      if (q.from) conds.push(Prisma.sql`r.to_date >= ${q.from}::date`);
      if (q.to) conds.push(Prisma.sql`r.from_date <= ${q.to}::date`);
      const where = Prisma.join(conds, ' AND ');
      const [n] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM replanning_events r WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id::text FROM replanning_events r WHERE ${where} ORDER BY r.from_date DESC, r.created_at DESC, r.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const list = await tx.replanningEvent.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
      const by = new Map(list.map((e) => [e.id, e]));
      return {
        items: await this.rows(
          tx,
          ids.map((r) => by.get(r.id)!),
        ),
        total: Number(n?.n ?? 0),
      };
    });
  }

  async detail(auth: AuthContext, id: string, page: { page: number; pageSize: number } = { page: 1, pageSize: 100 }) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, [PERM.replanManage, PERM.exceptionView]);
        return this.detailOf(tx, c, await this.load(tx, c, id), page);
      },
      { timeoutMs: 60_000 },
    );
  }

  private async detailOf(
    tx: Tx,
    c: PlanCtx,
    ev: ReplanningEvent,
    page: { page: number; pageSize: number } = { page: 1, pageSize: 100 },
  ) {
    const [row] = await this.rows(tx, [ev]);
    // paged (review: no silent 500 cap) — affectedTotal / affectedHasMore tell the client there is more
    const affected = await this.exceptions.listIn(tx, c, { replanningEventId: ev.id, ...page });
    const from = dateToDay(ev.fromDate) < c.today ? c.today : dateToDay(ev.fromDate);
    // team: the absent employee's peers (same reporting manager), active and visible to me
    const team = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT u.id::text, u.full_name AS name FROM users u
       WHERE u.status = 'ACTIVE' AND u.id <> ${ev.userId}::uuid
         AND u.reports_to_user_id = (SELECT reports_to_user_id FROM users WHERE id = ${ev.userId}::uuid)
         AND ${this.store.scope.sql(c.visible, Prisma.sql`u.id`)}
       ORDER BY u.full_name LIMIT 200`;
    const horizon = addDays(dateToDay(ev.toDate), 7);
    const days = from <= horizon ? eachDay(from, horizon) : [];
    const loads = team.length
      ? await tx.$queryRaw<{ user_id: string; date: Date; n: bigint }[]>`
          SELECT i.user_id::text, i.date, count(*) AS n FROM plan_items i JOIN plans p ON p.id = i.plan_id AND p.kind = 'WEEK'
           WHERE p.deleted_at IS NULL AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
             AND i.state = ANY(${LIVE_ITEM_STATES}::text[]) AND i.user_id = ANY(${team.map((t) => t.id)}::uuid[])
             AND i.date BETWEEN ${from}::date AND ${horizon}::date
           GROUP BY i.user_id, i.date`
      : [];
    const lm = new Map(loads.map((l) => [`${l.user_id}|${dateToDay(l.date)}`, Number(l.n)]));
    const availability: {
      userId: string;
      userName: string;
      days: { date: IsoDay; planned: number; capacity: number; free: number; available: boolean }[];
    }[] = [];
    // absences of the whole team in one query (set-based)
    const offRows = team.length
      ? await tx.replanningEvent.findMany({
          where: {
            userId: { in: team.map((t) => t.id) },
            status: { not: 'CANCELLED' },
            fromDate: { lte: dayToDate(horizon) },
            toDate: { gte: dayToDate(from) },
          },
          select: { userId: true, fromDate: true, toDate: true },
        })
      : [];
    const offOf = new Map<string, Set<IsoDay>>();
    for (const e of offRows)
      for (const d of eachDay(dateToDay(e.fromDate), dateToDay(e.toDate)))
        if (d >= from && d <= horizon) offOf.set(e.userId, (offOf.get(e.userId) ?? new Set()).add(d));
    for (const t of team) {
      const pol = await this.store.policyOf(tx, c.tenantId, t.id);
      const cap = capacityOf(pol);
      const off = offOf.get(t.id) ?? new Set<IsoDay>();
      availability.push({
        userId: t.id,
        userName: t.name,
        days: days.map((d) => {
          const planned = lm.get(`${t.id}|${d}`) ?? 0;
          return { date: d, planned, capacity: cap, free: Math.max(0, cap - planned), available: !off.has(d) };
        }),
      });
    }
    const suggestions: {
      exceptionId: string;
      customerId: string | null;
      customerName: string | null;
      userId: string;
      userName: string;
      date: IsoDay;
      basis: 'SAME_BEAT' | 'NEAREST' | 'CAPACITY';
      distanceKm: number | null;
      free: number;
    }[] = [];
    // every (exception, free teammate) pair scored in ONE statement: same beat that day, nearest planned customer
    const pairs: {
      ex: (typeof affected.items)[number];
      userId: string;
      userName: string;
      date: IsoDay;
      free: number;
    }[] = [];
    for (const ex of affected.items.filter((e) => e.status === 'OPEN' && e.customerId)) {
      const date = ex.date < c.today ? c.today : ex.date;
      for (const a of availability) {
        const d = a.days.find((x) => x.date === date);
        if (d && d.available && d.free > 0)
          pairs.push({ ex, userId: a.userId, userName: a.userName, date, free: d.free });
      }
    }
    const scores = pairs.length
      ? await tx.$queryRaw<{ idx: bigint; beat: boolean; km: number | null }[]>`
          SELECT x.idx, ${onUsersBeatSql(Prisma.sql`x.cid`, Prisma.sql`x.uid`, Prisma.sql`x.d`)} AS beat,
                 (SELECT min(6371 * acos(LEAST(1, cos(radians(c0.lat)) * cos(radians(c1.lat))
                                * cos(radians(c1.lng) - radians(c0.lng)) + sin(radians(c0.lat)) * sin(radians(c1.lat)))))::float8
                    FROM customers c0, plan_items i JOIN customers c1 ON c1.id = i.customer_id
                   WHERE c0.id = x.cid AND c0.lat IS NOT NULL AND c1.lat IS NOT NULL
                     AND i.user_id = x.uid AND i.date = x.d AND i.deleted_at IS NULL
                     AND i.item_type = 'VISIT' AND i.state = ANY(${LIVE_ITEM_STATES}::text[])) AS km
            FROM unnest(${pairs.map((p) => p.ex.customerId!)}::uuid[], ${pairs.map((p) => p.userId)}::uuid[],
                        ${pairs.map((p) => p.date)}::date[]) WITH ORDINALITY AS x(cid, uid, d, idx)`
      : [];
    const sm = new Map(scores.map((r) => [Number(r.idx) - 1, r]));
    const byEx = new Map<string, (typeof suggestions)[number][]>();
    for (const [n, p] of pairs.entries()) {
      const r = sm.get(n);
      const list = byEx.get(p.ex.id) ?? [];
      list.push({
        exceptionId: p.ex.id,
        customerId: p.ex.customerId,
        customerName: p.ex.customerName,
        userId: p.userId,
        userName: p.userName,
        date: p.date,
        basis: r?.beat ? 'SAME_BEAT' : r?.km != null ? 'NEAREST' : 'CAPACITY',
        distanceKm: r?.km != null ? Math.round(r.km * 10) / 10 : null,
        free: p.free,
      });
      byEx.set(p.ex.id, list);
    }
    const top = intPolicy(await this.store.policyOf(tx, c.tenantId, null), 'replanSuggestions');
    for (const list of byEx.values()) suggestions.push(...rankSuggestions(list, top));
    return {
      ...row!,
      affected: affected.items,
      affectedTotal: affected.total,
      affectedHasMore: page.page * page.pageSize < affected.total,
      availability,
      suggestions,
    };
  }

  async create(auth: AuthContext, input: In<typeof ReplanningCreateRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.replanManage);
        if (input.toDate < input.fromDate)
          throw invalid('The range ends before it starts', [{ path: 'toDate', code: 'BEFORE_START' }]);
        if (input.toDate < c.today) throw invalid('The range is in the past', [{ path: 'toDate', code: 'PAST_DAY' }]);
        const maxDays = intPolicy(await this.store.policyOf(tx, c.tenantId, null), 'absenceMaxDays');
        if (eachDay(input.fromDate, input.toDate).length > maxDays)
          throw invalid(`At most ${maxDays} days`, [
            { path: 'toDate', code: 'OUT_OF_RANGE', params: { max: maxDays } },
          ]);
        await this.store.scope.assertVisible(tx, c.visible, input.userId, 'Employee');
        if (input.userId === c.actorId) throw invalid('Choose a team member', [{ path: 'userId', code: 'SAME_USER' }]);
        const dup = await tx.replanningEvent.findFirst({
          where: {
            userId: input.userId,
            status: 'OPEN',
            fromDate: { lte: dayToDate(input.toDate) },
            toDate: { gte: dayToDate(input.fromDate) },
          },
          select: { id: true },
        });
        if (dup)
          throw new AppError('CONFLICT', 'An open absence overlaps this range', {
            reason: 'DUPLICATE',
            existingId: dup.id,
          });
        const ev = await tx.replanningEvent.create({
          data: {
            tenantId: c.tenantId,
            userId: input.userId,
            fromDate: dayToDate(input.fromDate),
            toDate: dayToDate(input.toDate),
            trigger: 'MANUAL',
            reason: input.reason ?? null,
            remark: input.remark ?? null,
            ownerUserId: c.actorId,
            createdBy: c.actorId,
          },
        });
        const n = await this.raiseAffected(tx, c, ev);
        const saved = await tx.replanningEvent.update({ where: { id: ev.id }, data: { affectedCount: n } });
        await this.audit.record(tx, {
          tenantId: c.tenantId,
          actorUserId: c.actorId,
          action: 'replanning.created',
          entity: 'replanning_event',
          entityId: ev.id,
          after: { userId: input.userId, fromDate: input.fromDate, toDate: input.toDate, affected: n },
        });
        await this.outbox.enqueue(tx, {
          tenantId: c.tenantId,
          aggregateType: 'replanning_event',
          aggregateId: ev.id,
          eventType: 'replanning.created',
          payload: { replanningEventId: ev.id, userId: input.userId, affected: n },
        });
        await this.exceptions.notify(tx, c.tenantId, 'planning.absence_replanning', [input.userId], {
          replanningEventId: ev.id,
          from: input.fromDate,
          to: input.toDate,
        });
        return this.detailOf(tx, c, saved);
      },
      { timeoutMs: 60_000 },
    );
  }

  /** ABSENCE exceptions for the employee's live planned visits in the range, from today (idempotent per item). */
  private async raiseAffected(tx: Tx, c: PlanCtx, ev: ReplanningEvent): Promise<number> {
    const from = dateToDay(ev.fromDate) < c.today ? c.today : dateToDay(ev.fromDate);
    const items = await tx.$queryRaw<{ id: string; customer_id: string | null; date: Date; visit_id: string | null }[]>`
      SELECT i.id::text, i.customer_id::text, i.date,
             -- the weekly item carries the visit itself since a hand-over, else its daily copy does
             COALESCE(i.visit_id, (SELECT d.visit_id FROM plan_items d WHERE d.source_item_id = i.id
                 AND d.deleted_at IS NULL AND d.visit_id IS NOT NULL LIMIT 1))::text AS visit_id
        FROM plan_items i JOIN plans p ON p.id = i.plan_id AND p.kind = 'WEEK' AND p.deleted_at IS NULL
       WHERE i.user_id = ${ev.userId}::uuid AND i.deleted_at IS NULL AND i.item_type = 'VISIT' AND i.state = 'PLANNED'
         AND i.date BETWEEN ${from}::date AND ${dateToDay(ev.toDate)}::date
         AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                          WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND s ->> 'code' = p.status
                            AND s ->> 'category' IN ('CANCELLED', 'DONE'))
       ORDER BY i.date, i.sequence NULLS LAST`;
    let n = 0;
    for (const i of items) {
      const ex = await this.exceptions.raise(tx, {
        tenantId: c.tenantId,
        kind: 'ABSENCE',
        userId: ev.userId,
        customerId: i.customer_id,
        visitId: i.visit_id,
        planItemId: i.id,
        date: dateToDay(i.date),
        reasonCode: ev.reason,
        remark: ev.remark,
        source: 'USER',
        createdBy: c.actorId,
        replanningEventId: ev.id,
        ownerUserId: ev.ownerUserId ?? c.actorId,
      });
      if (ex) n++;
    }
    return n;
  }

  /** Live PLANNED weekly VISIT items of an employee in [from, to] (today onwards). */
  private async plannedCount(tx: Tx, userId: string, from: IsoDay, to: IsoDay): Promise<number> {
    const [{ n }] = (await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM plan_items i JOIN plans p ON p.id = i.plan_id AND p.kind = 'WEEK' AND p.deleted_at IS NULL
       WHERE i.user_id = ${userId}::uuid AND i.deleted_at IS NULL AND i.item_type = 'VISIT' AND i.state = 'PLANNED'
         AND i.date BETWEEN ${from}::date AND ${to}::date
         AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                          WHERE wd.key = 'plan' AND wd.version = p.workflow_version AND s ->> 'code' = p.status
                            AND s ->> 'category' IN ('CANCELLED', 'DONE'))`) as [{ n: bigint }];
    return Number(n);
  }

  /**
   * Phase 9 absence triggers (PHASE9_CONTRACT §4): approved leave (LEAVE) and no check-in by the cut-off (NO_CHECK_IN)
   * open a replanning event owned by the reporting manager, only when the employee has planned visits in the range;
   * ranges longer than `planning.absenceMaxDays` are split. Returns the events created (none when nothing is planned).
   */
  async systemRaise(
    tx: Tx,
    tenantId: string,
    e: {
      userId: string;
      fromDate: IsoDay;
      toDate: IsoDay;
      trigger: 'LEAVE' | 'NO_CHECK_IN';
      reason: string | null;
      leaveRequestId?: string | null;
      actorId: string | null;
    },
  ): Promise<ReplanningEvent[]> {
    const c = await this.plans.systemCtx(tx, tenantId, e.actorId);
    const from = e.fromDate < c.today ? c.today : e.fromDate;
    if (e.toDate < from || !(await this.plannedCount(tx, e.userId, from, e.toDate))) return [];
    const u = await tx.user.findUnique({ where: { id: e.userId }, select: { reportsToUserId: true } });
    const owner = u?.reportsToUserId ?? null;
    const maxDays = Math.max(1, intPolicy(await this.store.policyOf(tx, tenantId, null), 'absenceMaxDays'));
    const out: ReplanningEvent[] = [];
    const days = eachDay(from, e.toDate);
    for (let i = 0; i < days.length; i += maxDays) {
      const chunk = days.slice(i, i + maxDays);
      const ev = await tx.replanningEvent.create({
        data: {
          tenantId,
          userId: e.userId,
          fromDate: dayToDate(chunk[0]!),
          toDate: dayToDate(chunk[chunk.length - 1]!),
          trigger: e.trigger,
          reason: e.reason,
          leaveRequestId: e.leaveRequestId ?? null,
          ownerUserId: owner,
          createdBy: e.actorId,
        },
      });
      const n = await this.raiseAffected(tx, c, ev);
      out.push(await tx.replanningEvent.update({ where: { id: ev.id }, data: { affectedCount: n } }));
      await this.audit.record(tx, {
        tenantId,
        actorUserId: e.actorId,
        action: 'replanning.created',
        entity: 'replanning_event',
        entityId: ev.id,
        after: {
          userId: e.userId,
          fromDate: chunk[0],
          toDate: chunk[chunk.length - 1],
          affected: n,
          trigger: e.trigger,
        },
      });
      await this.outbox.enqueue(tx, {
        tenantId,
        aggregateType: 'replanning_event',
        aggregateId: ev.id,
        eventType: 'replanning.created',
        payload: { replanningEventId: ev.id, userId: e.userId, affected: n, trigger: e.trigger },
      });
      // approved leave: like a manager-marked absence, the employee hears their work is replanned; no check-in: the
      // manager decides what happens to today's work
      if (e.trigger === 'LEAVE')
        await this.exceptions.notify(tx, tenantId, 'planning.absence_replanning', [e.userId], {
          replanningEventId: ev.id,
          from: chunk[0],
          to: chunk[chunk.length - 1],
        });
      else if (owner) {
        const name = await tx.user.findUnique({ where: { id: e.userId }, select: { name: true } });
        await this.exceptions.notify(tx, tenantId, 'planning.no_check_in', [owner], {
          replanningEventId: ev.id,
          userName: name?.name ?? '',
          date: chunk[0],
        });
      }
    }
    return out;
  }

  /**
   * Cancels open system events (approved leave cancelled, a late check-in after NO_CHECK_IN): their open ABSENCE
   * exceptions CLOSE with `closeReason`; exceptions already acted on (or waiting for approval) stay as they are.
   */
  async systemCancel(
    tx: Tx,
    tenantId: string,
    where: { leaveRequestId?: string; userId?: string; date?: IsoDay; trigger: 'LEAVE' | 'NO_CHECK_IN' },
    closeReason: string,
    actorId: string | null,
  ): Promise<number> {
    const evs = await tx.replanningEvent.findMany({
      where: {
        status: 'OPEN',
        trigger: where.trigger,
        ...(where.leaveRequestId ? { leaveRequestId: where.leaveRequestId } : {}),
        ...(where.userId ? { userId: where.userId } : {}),
        ...(where.date ? { fromDate: { lte: dayToDate(where.date) }, toDate: { gte: dayToDate(where.date) } } : {}),
      },
    });
    if (!evs.length) return 0;
    const c = await this.plans.systemCtx(tx, tenantId, actorId);
    for (const ev of evs) {
      const open = await tx.exceptionEvent.findMany({
        where: { replanningEventId: ev.id, status: 'OPEN', approvalRequestId: null },
      });
      for (const x of open) await this.exceptions.actIn(tx, c, x, { action: 'CLOSE', reason: closeReason });
      await tx.replanningEvent.update({
        where: { id: ev.id },
        data: { status: 'CANCELLED', closedAt: new Date(), version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.audit.record(tx, {
        tenantId,
        actorUserId: actorId,
        action: 'replanning.cancel',
        entity: 'replanning_event',
        entityId: ev.id,
        before: { status: ev.status },
        after: { status: 'CANCELLED', reason: closeReason },
      });
    }
    return evs.length;
  }

  async transition(auth: AuthContext, id: string, input: In<typeof ReplanningTransitionRequest>) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.replanManage);
        const ev = await this.load(tx, c, id, true);
        if (ev.version !== input.version) throw versionConflict(ev.version, 'replanning event');
        if (ev.status !== 'OPEN')
          throw new AppError('INVALID_TRANSITION', 'The event is not open', { from: ev.status, action: input.action });
        if (input.action === 'cancel') {
          // the employee is available after all: the open absence exceptions close, the work stays planned
          const open = await tx.exceptionEvent.findMany({ where: { replanningEventId: ev.id, status: 'OPEN' } });
          for (const e of open)
            await this.exceptions.actIn(tx, c, e, {
              action: 'CLOSE',
              reason: 'ABSENCE_CANCELLED',
              remark: input.comment,
            });
        }
        const saved = await tx.replanningEvent.update({
          where: { id: ev.id },
          data: {
            status: input.action === 'cancel' ? 'CANCELLED' : 'DONE',
            closedAt: new Date(),
            version: { increment: 1 },
            updatedAt: new Date(),
          },
        });
        await this.audit.record(tx, {
          tenantId: c.tenantId,
          actorUserId: c.actorId,
          action: `replanning.${input.action}`,
          entity: 'replanning_event',
          entityId: ev.id,
          before: { status: ev.status },
          after: { status: saved.status, comment: input.comment ?? null },
        });
        await this.outbox.enqueue(tx, {
          tenantId: c.tenantId,
          aggregateType: 'replanning_event',
          aggregateId: ev.id,
          eventType: `replanning.${input.action}`,
          payload: { replanningEventId: ev.id, status: saved.status },
        });
        return this.detailOf(tx, c, saved);
      },
      { timeoutMs: 60_000 },
    );
  }

  /**
   * Job step: after the organization's `planning.presentNoVisitCutoff` (HH:MM) — employees checked in today with
   * planned visits today on a published daily plan and no visit started → PRESENT_NO_VISIT (once per employee per day).
   */
  async presentNoVisit(tx: Tx, tenantId: string, day: IsoDay, now: string): Promise<number> {
    const pol = await this.store.policyOf(tx, tenantId, null);
    const cutoff = String(pol.presentNoVisitCutoff ?? '');
    if (!/^\d{2}:\d{2}$/.test(cutoff) || now < cutoff) return 0;
    const tz = (await tx.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } }))?.timezone ?? 'UTC';
    const rows = await tx.$queryRaw<{ user_id: string; n: bigint }[]>`
      SELECT a.user_id::text, count(DISTINCT i.id) AS n
        FROM attendance_days a
        JOIN plans p ON p.owner_user_id = a.user_id AND p.kind = 'DAY' AND p.deleted_at IS NULL AND p.published_at IS NOT NULL
        JOIN planning_periods pp ON pp.id = p.period_id AND pp.start_date = ${day}::date
        JOIN plan_items i ON i.plan_id = p.id AND i.deleted_at IS NULL AND i.item_type = 'VISIT'
       WHERE a.date = ${day}::date AND a.check_in_at IS NOT NULL AND a.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.user_id = a.user_id AND v.deleted_at IS NULL
                          AND v.check_in_at IS NOT NULL AND (v.check_in_at AT TIME ZONE ${tz})::date = ${day}::date)
         AND NOT EXISTS (SELECT 1 FROM exception_events e WHERE e.user_id = a.user_id AND e.date = ${day}::date
                          AND e.kind = 'PRESENT_NO_VISIT')
       GROUP BY a.user_id`;
    let n = 0;
    for (const r of rows) {
      const ex = await this.exceptions.raise(tx, {
        tenantId,
        kind: 'PRESENT_NO_VISIT',
        userId: r.user_id,
        date: day,
        remark: `Checked in, ${Number(r.n)} planned visits, none started by ${cutoff}`,
        source: 'JOB',
        createdBy: null,
      });
      if (ex) n++;
    }
    return n;
  }
}
