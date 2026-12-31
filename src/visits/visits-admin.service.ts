import { Injectable } from '@nestjs/common';
import { movedVisitIds, sumOf, visitsOfDay } from '../insights/facts/day-visits.js';
import { visitInCategory, visitStates, visitWorkflows } from './visit-states.js';
import type { z } from 'zod';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, todayIn } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import type { VisitDetail, VisitRow, VisitSummary, VisitSummaryQuery, VisitsQuery } from '../contracts/visits.js';
import { FilesService } from '../files/files.service.js';
import { Prisma, type Visit } from '../generated/prisma/client.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { ExceptionsService } from '../planning/exceptions.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import {
  fileMetaFor,
  geoKeysOf,
  hidePositions,
  limitDistance,
  PositionAccess,
  type PositionView,
} from '../rbac/position-access.js';
import { TrackingAdminService } from '../tracking/tracking-admin.service.js';

type In<T extends z.ZodType> = z.output<T>;
type Out<T extends z.ZodType> = z.output<T>;
type States = { code: string; category: string; labels?: Record<string, string> }[];
const notFound = () => new AppError('NOT_FOUND', 'Visit not found');
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/**
 * Web reads of visit execution (PHASE9_CONTRACT §6.4): visit.record.view, scope = the visit owner or a participant in
 * my scope. No web creation / execution — managers act through Phase 8 exceptions and the approvals inbox.
 */
@Injectable()
export class VisitsAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly files: FilesService,
    private readonly exceptions: ExceptionsService,
    private readonly tracking: TrackingAdminService,
    private readonly positions: PositionAccess,
  ) {}

  /** The visit is mine, I am on it, or its owner / a participant is in my scope. */
  visibleSql(v: Visible, alias = 'vi'): Prisma.Sql {
    const a = Prisma.raw(alias);
    return this.seesSql(v, Prisma.sql`${a}.user_id`, Prisma.sql`${a}.id`);
  }

  private seesSql(v: Visible, owner: Prisma.Sql, visitId: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`(${this.scope.sql(v, owner)}
      OR EXISTS (SELECT 1 FROM visit_participants vp WHERE vp.visit_id = ${visitId} AND vp.left_at IS NULL
                   AND (vp.user_id = ${v.actorId}::uuid OR ${this.scope.sql(v, Prisma.sql`vp.user_id`)})))`;
  }

  private async states(tx: Tx): Promise<States> {
    const wf = await loadPublishedWorkflow(tx, 'visit');
    return wf?.definition.states ?? [];
  }

  /**
   * GET /admin/visits/states (web ask, §11.12): the published visit workflow's states; after them those that only an
   * older version knows and a visit still has (P11-C78), so that such a visit has a name and a filter too. Each code
   * once, and only the published workflow says where a visit begins.
   */
  async stateViews(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const states = await this.states(tx);
      return [...states, ...(await this.olderStates(tx, states))].map((st) => {
        const s = st as typeof st & { color?: string | null; initial?: boolean; terminal?: boolean };
        return {
          code: s.code,
          category: s.category,
          labels: s.labels ?? {},
          color: s.color ?? null,
          initial: !!s.initial,
          terminal: !!s.terminal,
        };
      });
    });
  }

  /** States of older versions with a code the published one does not have, of visits that are there; newest version first. */
  private async olderStates(tx: Tx, published: States): Promise<States> {
    const known = new Set(published.map((s) => s.code));
    const all = [...(await visitWorkflows(tx)).all.values()].flatMap((w) =>
      w.definition.states.filter((s) => !known.has(s.code)).map((state) => ({ version: w.version, state })),
    );
    if (!all.length) return [];
    const used = await tx.$queryRaw<{ version: number; code: string }[]>`
      SELECT x.version, x.code FROM unnest(${all.map((x) => x.version)}::int[], ${all.map((x) => x.state.code)}::text[]) x(version, code)
       WHERE EXISTS (SELECT 1 FROM visits v WHERE v.workflow_version = x.version AND v.status = x.code AND v.deleted_at IS NULL)`;
    const has = new Set(used.map((x) => `${x.version}:${x.code}`));
    return all.flatMap(({ version, state }) => {
      if (known.has(state.code) || !has.has(`${version}:${state.code}`)) return [];
      known.add(state.code);
      return [{ ...state, initial: false }];
    });
  }

  private async tz(tx: Tx, tenantId: string): Promise<string> {
    return (await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } })).timezone;
  }

  private teamNodeSql(q: { teamId?: string; nodeId?: string }, col: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`
      ${q.teamId ? Prisma.sql`AND (${col} = ${q.teamId}::uuid OR ${col} IN (${this.scope.subtree(q.teamId)}))` : Prisma.empty}
      ${
        q.nodeId
          ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments na JOIN hierarchy_closure hc ON hc.descendant_id = na.node_id
               WHERE na.user_id = ${col} AND hc.ancestor_id = ${q.nodeId}::uuid AND na.effective_to IS NULL)`
          : Prisma.empty
      }`;
  }

  async list(auth: AuthContext, q: In<typeof VisitsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const today = todayIn(await this.tz(tx, auth.tenantId), new Date());
      const from = q.date ?? q.from ?? today;
      const to = q.date ?? q.to ?? from;
      if (to < from) throw invalid('Choose a valid date range', [{ path: 'to', code: 'RANGE' }]);
      if (addDays(from, 31) <= to)
        throw invalid('Choose at most 31 days', [{ path: 'to', code: 'MAX_DAYS', params: { max: 31 } }]);
      const v = this.scope.visible(auth, PERM.visitView);
      const conds: Prisma.Sql[] = [
        Prisma.sql`vi.deleted_at IS NULL`,
        Prisma.sql`vi.planned_date BETWEEN ${from}::date AND ${to}::date`,
        this.visibleSql(v),
      ];
      if (q.mine)
        conds.push(Prisma.sql`(vi.user_id = ${auth.userId}::uuid OR EXISTS (SELECT 1 FROM visit_participants mp
          WHERE mp.visit_id = vi.id AND mp.user_id = ${auth.userId}::uuid AND mp.left_at IS NULL))`);
      if (q.userId) conds.push(Prisma.sql`vi.user_id = ${q.userId}::uuid`);
      if (q.customerId) conds.push(Prisma.sql`vi.customer_id = ${q.customerId}::uuid`);
      if (q.status) conds.push(Prisma.sql`vi.status = ${q.status}`);
      if (q.category) conds.push(visitInCategory(Prisma.sql`vi`, q.category));
      if (q.source) conds.push(Prisma.sql`vi.source = ${q.source}`);
      if (q.flag) conds.push(Prisma.sql`${q.flag} = ANY(vi.flags)`);
      if (q.productive !== undefined) conds.push(Prisma.sql`vi.productive = ${q.productive}`);
      if (q.q) {
        const like = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
        conds.push(Prisma.sql`(c.name ILIKE ${like} OR c.code ILIKE ${like} OR u.full_name ILIKE ${like})`);
      }
      const where = Prisma.sql`${Prisma.join(conds, ' AND ')} ${this.teamNodeSql(q, Prisma.sql`vi.user_id`)}`;
      const [cnt] = await tx.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM visits vi JOIN customers c ON c.id = vi.customer_id JOIN users u ON u.id = vi.user_id
         WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT vi.id::text FROM visits vi JOIN customers c ON c.id = vi.customer_id JOIN users u ON u.id = vi.user_id
         WHERE ${where}
         ORDER BY vi.planned_date DESC, u.full_name, vi.sequence NULLS LAST, vi.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const list = ids.length ? await tx.visit.findMany({ where: { id: { in: ids.map((r) => r.id) } } }) : [];
      const by = new Map(list.map((x) => [x.id, x]));
      const pos = await this.positions.view(
        tx,
        auth,
        list.map((x) => x.userId),
      );
      const rows = await this.rows(
        tx,
        ids.map((r) => by.get(r.id)!),
        pos,
      );
      return paged(rows, q.page, q.pageSize, cnt?.n ?? 0);
    });
  }

  private async rows(tx: Tx, list: Visit[], pos: PositionView): Promise<Out<typeof VisitRow>[]> {
    if (!list.length) return [];
    const ids = list.map((v) => v.id);
    const [states, moved] = [await visitStates(tx), await movedVisitIds(tx, ids)];
    const [users, customers, outcomes, parts, items, exceptions] = await Promise.all([
      tx.user.findMany({
        where: { id: { in: [...new Set(list.map((v) => v.userId))] } },
        select: { id: true, name: true },
      }),
      tx.customer.findMany({
        where: { id: { in: [...new Set(list.map((v) => v.customerId))] } },
        select: { id: true, code: true, name: true },
      }),
      tx.visitOutcome.findMany({ where: { visitId: { in: ids } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      tx.visitParticipant.groupBy({
        by: ['visitId'],
        where: { visitId: { in: ids }, leftAt: null },
        _count: { _all: true },
      }),
      tx.planItem.findMany({
        where: { id: { in: list.map((v) => v.planItemId).filter((x): x is string => !!x) } },
        select: { id: true, originItemId: true },
      }),
      tx.exceptionEvent.findMany({
        where: { visitId: { in: ids } },
        orderBy: { createdAt: 'desc' },
        select: { id: true, visitId: true },
      }),
    ]);
    const roots = new Map(items.map((i) => [i.id, i.originItemId ?? i.id]));
    const cf = roots.size
      ? await tx.carryForwardRecord.groupBy({
          by: ['originItemId'],
          where: { originItemId: { in: [...new Set(roots.values())] } },
          _count: { _all: true },
        })
      : [];
    const cfn = new Map(cf.map((r) => [r.originItemId, r._count._all]));
    const un = new Map(users.map((u) => [u.id, u.name]));
    const cn = new Map(customers.map((c) => [c.id, c]));
    const pn = new Map(parts.map((p) => [p.visitId, p._count._all]));
    const ex = new Map<string, string>();
    for (const e of exceptions) if (e.visitId && !ex.has(e.visitId)) ex.set(e.visitId, e.id);
    return list.map((v) => {
      const s = states.of(v);
      const root = v.planItemId ? roots.get(v.planItemId) : undefined;
      return {
        id: v.id,
        date: dateToDay(v.plannedDate),
        sequence: v.sequence,
        userId: v.userId,
        userName: un.get(v.userId) ?? null,
        customerId: v.customerId,
        customerCode: cn.get(v.customerId)?.code ?? null,
        customerName: cn.get(v.customerId)?.name ?? null,
        purposeCode: v.purposeCode,
        status: v.status,
        statusLabels: s?.labels ?? {},
        statusCategory: s?.category ?? null,
        source: v.source as 'PLANNED' | 'UNPLANNED',
        moved: moved.has(v.id),
        checkInAt: iso(v.checkInAt),
        checkOutAt: iso(v.checkOutAt),
        completedAt: iso(v.completedAt),
        durationMin: v.durationMin,
        outcomeCodes: [...new Set(outcomes.filter((o) => o.visitId === v.id).map((o) => o.code))],
        productive: v.productive,
        radiusResult: v.radiusResult,
        noFixReason: v.noFixReason,
        ...this.distance(v, pos),
        flags: v.flags,
        participantCount: pn.get(v.id) ?? 0,
        planItemId: v.planItemId,
        carryForwardCount: root ? (cfn.get(root) ?? 0) : 0,
        exceptionId: ex.get(v.id) ?? null,
        version: v.version,
      };
    });
  }

  /**
   * The day in counts. Planned, done, missed and productive are those of the KPIs (P11-C78, `visitsOfDay`); the others
   * describe the visits of the list: a visit moved to another day is in it, but not planned here any more.
   */
  async summary(auth: AuthContext, q: In<typeof VisitSummaryQuery>): Promise<Out<typeof VisitSummary>> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const today = todayIn(await this.tz(tx, auth.tenantId), new Date());
      const date = q.date ?? today;
      const v = this.scope.visible(auth, PERM.visitView);
      const of = (owner: Prisma.Sql, visitId: Prisma.Sql) =>
        Prisma.sql`${this.seesSql(v, owner, visitId)} ${this.teamNodeSql(q, owner)}`;
      const people = await visitsOfDay(tx, date, today, {
        visits: of(Prisma.sql`v.user_id`, Prisma.sql`v.id`),
        items: of(Prisma.sql`i.user_id`, Prisma.sql`i.visit_id`),
      });
      const rows = await tx.$queryRaw<
        {
          version: number;
          status: string;
          n: number;
          out_radius: number;
          ev_missing: number;
        }[]
      >`
        SELECT vi.workflow_version AS version, vi.status, count(*)::int AS n,
               count(*) FILTER (WHERE 'OUT_OF_RADIUS' = ANY(vi.flags))::int AS out_radius,
               count(*) FILTER (WHERE 'EVIDENCE_MISSING' = ANY(vi.flags))::int AS ev_missing
          FROM visits vi
         WHERE vi.deleted_at IS NULL AND vi.planned_date = ${date}::date
           AND ${of(Prisma.sql`vi.user_id`, Prisma.sql`vi.id`)}
         GROUP BY 1, 2 ORDER BY 1 DESC, 2`;
      const states = await visitStates(tx);
      // a code of two versions is one line, with the text of the newer one, unless it means something else there
      const byStatus = new Map<string, Out<typeof VisitSummary>['byStatus'][number]>();
      for (const r of rows) {
        const s = states.of({ workflowVersion: r.version, status: r.status });
        const key = `${r.status}:${s?.category ?? ''}`;
        const line = byStatus.get(key) ?? {
          status: r.status,
          labels: s?.labels ?? {},
          category: s?.category ?? null,
          count: 0,
        };
        line.count += r.n;
        byStatus.set(key, line);
      }
      const names = await tx.user.findMany({
        where: { id: { in: [...people.keys()] } },
        select: { id: true, name: true },
      });
      const name = new Map(names.map((u) => [u.id, u.name]));
      const total = sumOf(people.values());
      const sum = (k: 'out_radius' | 'ev_missing') => rows.reduce((a, r) => a + r[k], 0);
      return {
        date,
        planned: total.planned,
        completed: total.done,
        plannedDone: total.plannedDone,
        unplannedDone: total.unplannedDone,
        inProgress: total.inProgress,
        missed: total.missed,
        pending: total.open,
        unplanned: total.unplanned,
        rejected: total.rejected,
        productive: total.productive,
        outOfRadius: sum('out_radius'),
        evidenceMissing: sum('ev_missing'),
        byStatus: [...byStatus.values()],
        byUser: [...people]
          .map(([userId, x]) => ({
            userId,
            userName: name.get(userId) ?? null,
            planned: x.planned,
            completed: x.done,
            plannedDone: x.plannedDone,
            unplannedDone: x.unplannedDone,
            missed: x.missed,
            productive: x.productive,
          }))
          .sort((a, b) => (a.userName ?? '').localeCompare(b.userName ?? '')),
      };
    });
  }

  /** §4.2d: the check-in distance as this caller may see it (exact, or rounded up and limited, with the markers). */
  private distance(v: Visit, pos: PositionView) {
    if (pos.exact(v.userId)) return { checkInDistanceM: v.checkInDistanceM };
    const d = limitDistance(v.checkInDistanceM, v.radiusResult, pos.limitM);
    return {
      checkInDistanceM: d.value,
      ...(d.rounded ? { checkInDistanceRounded: true as const } : {}),
      ...(d.over ? { checkInDistanceOver: true as const } : {}),
    };
  }

  async detail(auth: AuthContext, id: string): Promise<Out<typeof VisitDetail>> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.visitView);
      const [ok] = await tx.$queryRaw<{ id: string }[]>`
        SELECT vi.id::text FROM visits vi WHERE vi.id = ${id}::uuid AND vi.deleted_at IS NULL AND ${this.visibleSql(v)}`;
      if (!ok) throw notFound();
      const visit = await tx.visit.findUniqueOrThrow({ where: { id } });
      const [customer, events, outcomes, parts, files, followUps, exception] = await Promise.all([
        tx.customer.findUniqueOrThrow({
          where: { id: visit.customerId },
          select: { id: true, code: true, name: true, lat: true, lng: true, address: true },
        }),
        tx.visitEvent.findMany({ where: { visitId: id }, orderBy: [{ at: 'asc' }, { id: 'asc' }] }),
        tx.visitOutcome.findMany({ where: { visitId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
        tx.visitParticipant.findMany({ where: { visitId: id }, orderBy: { joinedAt: 'asc' } }),
        this.files.ofParent(tx, 'visit', id),
        tx.carryForwardRecord.findMany({
          where: { fromVisitId: id, decision: 'FOLLOW_UP' },
          orderBy: { createdAt: 'asc' },
        }),
        tx.exceptionEvent.findFirst({ where: { visitId: id }, orderBy: { createdAt: 'desc' } }),
      ]);
      // §4.2d: the person of the visit, and the people whose photos are on it
      // an event is of the person who made it (a joint participant's JOINED / LEFT), else of the visit's person
      const personOf = (e: { actorUserId: string | null }) => e.actorUserId ?? visit.userId;
      // the form of the visit is of the person who filled it in (review of B6d)
      const formBy = visit.formSubmissionId
        ? ((
            await tx.formSubmission.findUnique({
              where: { id: visit.formSubmissionId },
              select: { submittedBy: true },
            })
          )?.submittedBy ?? visit.userId)
        : visit.userId;
      const pos = await this.positions.view(tx, auth, [
        visit.userId,
        formBy,
        ...events.map(personOf),
        ...files.map((f) => f.ownerUserId),
      ]);
      const [row] = await this.rows(tx, [visit], pos);
      const limited = !pos.exact(visit.userId);
      const evidence = files.map((f) => fileMetaFor(f, pos));
      const names = new Map(
        (
          await tx.user.findMany({
            where: {
              id: {
                in: [
                  ...new Set([
                    ...events.map((e) => e.actorUserId).filter((x): x is string => !!x),
                    ...parts.map((p) => p.userId),
                  ]),
                ],
              },
            },
            select: { id: true, name: true },
          })
        ).map((u) => [u.id, u.name] as const),
      );
      const outcomeLabels = await this.masterLabels(
        tx,
        'visit_outcome',
        outcomes.map((o) => o.code),
      );
      let form: Out<typeof VisitDetail>['form'] = null;
      if (visit.formSubmissionId) {
        const s = await tx.formSubmission.findUnique({ where: { id: visit.formSubmissionId } });
        if (s) {
          const fv = await tx.formVersion.findFirst({ where: { formKey: s.formKey, version: s.formVersion } });
          form = {
            formKey: s.formKey,
            formVersion: s.formVersion,
            submissionId: s.id,
            values: obj(s.data),
            schema: fv?.schema ?? null,
          };
        }
      }
      // follow-up visits: the item placed (or waiting), its state; task follow-ups from the trail until module 7
      const placed = followUps.length
        ? await tx.planItem.findMany({
            where: { id: { in: followUps.map((f) => f.toItemId).filter((x): x is string => !!x) } },
            select: { id: true, state: true },
          })
        : [];
      const ps = new Map(placed.map((p) => [p.id, p.state]));
      const taskIds = events
        .filter((e) => e.kind === 'FOLLOW_UP_CREATED' && obj(e.data).kind === 'TASK')
        .map((e) => obj(e.data))
        .filter((d) => typeof d.taskId === 'string');
      const taskRows = taskIds.length
        ? await tx.task.findMany({
            where: { id: { in: taskIds.map((d) => d.taskId as string) } },
            select: { id: true, status: true },
          })
        : [];
      const ts = new Map(taskRows.map((t) => [t.id, t.status]));
      const taskFollowUps = taskIds.map((d) => ({
        kind: 'TASK' as const,
        id: d.taskId as string,
        date: typeof d.date === 'string' ? d.date : '',
        status: ts.get(d.taskId as string) ?? null,
      }));
      let planItem: Out<typeof VisitDetail>['planItem'] = null;
      if (visit.planItemId) {
        const item = await tx.planItem.findUnique({ where: { id: visit.planItemId } });
        if (item) {
          const origin = (await this.exceptions.origins(tx, [item])).get(item.id) ?? null;
          planItem = {
            id: item.id,
            planId: item.planId,
            source: item.source,
            state: item.state,
            origin: origin as never,
          };
        }
      }
      let unplannedApproval: Out<typeof VisitDetail>['unplannedApproval'] = null;
      if (visit.unplannedApprovalRequestId) {
        const r = await tx.approvalRequest.findUnique({
          where: { id: visit.unplannedApprovalRequestId },
          select: { id: true, status: true },
        });
        if (r) unplannedApproval = { status: r.status, requestId: r.id };
      }
      // §4.2d: positions of somebody else the caller may not see are left out, wherever they are stored
      const hide = <T>(x: T) => (limited ? hidePositions(x) : { value: x, hidden: false });
      const own = [visit.checkInLat, visit.checkInLng, visit.checkInAccuracyM, visit.checkOutLat, visit.checkOutLng];
      const shownEvents = events.map((e) => {
        const cut = !pos.exact(personOf(e));
        return {
          e,
          cut,
          data: cut ? hidePositions(obj(e.data)) : { value: obj(e.data), hidden: false },
          hidden: cut && [e.lat, e.lng, e.accuracyM].some((x) => x !== null),
        };
      });
      const formCut = !pos.exact(formBy);
      const formValues = form
        ? formCut
          ? hidePositions(form.values, { geoKeys: geoKeysOf(form.schema) })
          : { value: form.values, hidden: false }
        : null;
      const custom = hide(obj(visit.customData));
      const hiddenAny =
        (limited && own.some((x) => x !== null)) ||
        shownEvents.some((x) => x.hidden || x.data.hidden) ||
        !!formValues?.hidden ||
        custom.hidden ||
        evidence.some((x) => x.hidden);
      // positions of an employee were shown → location access audit (§5.4), once for each person whose place is in the
      // answer; none sent, nobody's place shown (§4.2d)
      const shown = new Set<string>();
      if (!limited && own.some((x) => x !== null)) shown.add(visit.userId);
      for (const x of shownEvents) if (!x.cut && (x.e.lat !== null || x.e.lng !== null)) shown.add(personOf(x.e));
      if (form && !formCut && hidePositions(form.values, { geoKeys: geoKeysOf(form.schema) }).hidden) shown.add(formBy);
      for (const [i, x] of evidence.entries())
        if (!x.hidden && x.meta.exif?.lat != null) shown.add(files[i]!.ownerUserId ?? visit.userId);
      for (const person of shown)
        await this.tracking.access(tx, auth, 'VISIT_DETAIL', person, {
          from: dateToDay(visit.plannedDate),
          to: dateToDay(visit.plannedDate),
        });
      return {
        ...row!,
        ...(hiddenAny ? { positionsHidden: true as const } : {}),
        notes: visit.notes,
        missedReason: visit.missedReason,
        checkInLat: limited ? null : visit.checkInLat,
        checkInLng: limited ? null : visit.checkInLng,
        checkInAccuracyM: limited ? null : visit.checkInAccuracyM,
        checkOutLat: limited ? null : visit.checkOutLat,
        checkOutLng: limited ? null : visit.checkOutLng,
        clientCheckInAt: iso(visit.clientCheckInAt),
        clientCheckOutAt: iso(visit.clientCheckOutAt),
        customer,
        events: shownEvents.map(({ e, data, cut }) => ({
          id: e.id,
          kind: e.kind,
          at: e.at.toISOString(),
          clientAt: iso(e.clientAt),
          lat: cut ? null : e.lat,
          lng: cut ? null : e.lng,
          accuracyM: cut ? null : e.accuracyM,
          fromState: e.fromState,
          toState: e.toState,
          actorUserId: e.actorUserId,
          actorName: e.actorUserId ? (names.get(e.actorUserId) ?? null) : null,
          source: e.source,
          data: data.value,
        })),
        outcomes: outcomes.map((o) => ({
          code: o.code,
          labels: outcomeLabels.get(o.code) ?? {},
          value: o.value === null ? null : Number(o.value),
          note: o.note,
        })),
        form: form && formValues ? { ...form, values: formValues.value } : form,
        evidence: evidence.map((x) => x.meta),
        participants: parts.map((p) => ({
          userId: p.userId,
          name: names.get(p.userId) ?? null,
          role: p.role as 'PRIMARY' | 'JOINT',
          joinedAt: p.joinedAt.toISOString(),
          leftAt: iso(p.leftAt),
        })),
        followUps: [
          ...followUps.map((f) => ({
            kind: 'VISIT' as const,
            id: f.toItemId,
            date: dateToDay(f.newDate),
            status: f.toItemId ? (ps.get(f.toItemId) ?? null) : 'WAITING',
          })),
          ...taskFollowUps,
        ],
        planItem,
        exception: exception ? ((await this.exceptions.rows(tx, [exception]))[0] as never) : null,
        unplannedApproval,
        customData: custom.value,
      };
    });
  }

  private async masterLabels(tx: Tx, list: string, codes: string[]): Promise<Map<string, Record<string, string>>> {
    if (!codes.length) return new Map();
    const rows = await tx.$queryRaw<{ code: string; labels: Record<string, string> }[]>`
      SELECT mv.code, mv.labels FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.key = ${list} AND mv.code = ANY(${codes}::text[])`;
    return new Map(rows.map((r) => [r.code, r.labels]));
  }
}
