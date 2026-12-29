import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, type IsoDay, startOfDayIn } from '../common/dates.js';
import { paged } from '../common/http/envelope.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import type { SyncPushResult } from '../contracts/sync.js';
import type {
  MobileVisitHandoverConflictsQuery,
  VisitHandoverConflict as ConflictRow,
  VisitHandoverConflictsQuery,
} from '../contracts/visits.js';
import { fileIdsInValues } from '../files/content.js';
import { FilesService } from '../files/files.service.js';
import { Prisma, type VisitHandoverConflict } from '../generated/prisma/client.js';
import { TrackingMaintenanceJob } from '../jobs/field-jobs.js';
import { ExceptionsService } from '../planning/exceptions.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import type { VisitRow } from '../sync/sync.types.js';
import { HandedOverOutcome, type HandOverCause, type VisitHandOver, type VisitHookCtx } from '../sync/visit-hooks.js';
import { TrackingAdminService } from '../tracking/tracking-admin.service.js';
import { trackPolicyOf } from '../tracking/tracking-policy.js';
import { VisitsAdminService } from './visits-admin.service.js';

const PARENT = 'visit_handover_conflict' as const;
const EVIDENCE = { photo: 'VISIT_PHOTO', signature: 'VISIT_SIGNATURE', document: 'VISIT_DOCUMENT', form: 'FORM_FILE' };
const MESSAGE = 'This visit was handed over to someone else. Your work was kept, the visit was not changed.';
/** keys that say where somebody was: the action's own and those of a form's location field */
const POSITION_KEYS = new Set(['lat', 'lng', 'checkInLat', 'checkInLng', 'accuracy', 'accuracyM']);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const ids = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && /^[0-9a-f-]{36}$/i.test(x));

export const hasPosition = (v: unknown): boolean =>
  Array.isArray(v)
    ? v.some(hasPosition)
    : !!v &&
      typeof v === 'object' &&
      Object.entries(v).some(([k, x]) => (POSITION_KEYS.has(k) && typeof x === 'number') || hasPosition(x));
export const withoutPositions = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(withoutPositions)
    : v && typeof v === 'object'
      ? Object.fromEntries(
          Object.entries(v)
            .filter(([k, x]) => !(POSITION_KEYS.has(k) && typeof x === 'number'))
            .map(([k, x]) => [k, withoutPositions(x)]),
        )
      : v;

/**
 * Decision P11-C49: offline work that arrives after the visit was handed over. Work done before the hand-over takes the
 * visit back as long as nobody started it since; everything else is kept as a conflict record: the visit stays as it
 * is, both people are told, their manager finds the record.
 */
@Injectable()
export class VisitHandoverService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly exceptions: ExceptionsService,
    private readonly files: FilesService,
    private readonly visits: VisitsAdminService,
    private readonly scope: ScopeService,
    private readonly tracking: TrackingAdminService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly maintenance: TrackingMaintenanceJob,
  ) {}

  onModuleInit(): void {
    this.files.parents.register({
      type: PARENT,
      module: 'visits',
      // as the payload: the one who sent it, and whoever sees the visit — never the other one of the two
      visible: async (tx, auth, list) =>
        new Set(
          (
            await tx.$queryRaw<{ id: string }[]>`
              SELECT k.id::text FROM visit_handover_conflicts k JOIN visits vi ON vi.id = k.visit_id
               WHERE k.id = ANY(${list}::uuid[])
                 AND (k.submitted_by = ${auth.userId}::uuid
                   OR (k.held_by <> ${auth.userId}::uuid
                       AND ${this.visits.visibleSql(this.scope.visible(auth, PERM.visitView))}))`
          ).map((r) => r.id),
        ),
      // only the server puts files here
      canAttach: () => Promise.resolve(false),
      keptFor: async (tx, id, target) =>
        target.type === 'visit' &&
        !!(await tx.visitHandoverConflict.findFirst({ where: { id, visitId: target.id }, select: { id: true } })),
      position: async (tx, id) => {
        const [c] = await tx.$queryRaw<{ lat: number | null; lng: number | null }[]>`
          SELECT c.lat, c.lng FROM visit_handover_conflicts k JOIN visits v ON v.id = k.visit_id
            JOIN customers c ON c.id = v.customer_id WHERE k.id = ${id}::uuid`;
        return c?.lat != null && c.lng != null ? { lat: c.lat, lng: c.lng } : null;
      },
    });
    this.maintenance.addStep({
      key: 'handoverConflicts',
      order: 40,
      modules: ['visits'],
      run: async (tx, tenantId, day) => ({ conflictPositions: await this.retention(tx, tenantId, day) }),
    });
  }

  // ───────────────────────────── deciding (inside the push) ─────────────────────────────

  /** The hand-over (or return) that took the visit from this person last; null = it never was theirs. */
  async latest(tx: Tx, visit: VisitRow, userId: string): Promise<VisitHandOver | null> {
    const [e] = await tx.$queryRaw<{ at: Date; by: string | null; data: Record<string, unknown> }[]>`
      SELECT at, actor_user_id::text AS by, data FROM visit_events
       WHERE visit_id = ${visit.id}::uuid AND kind IN ('HANDED_OVER', 'HANDED_BACK')
         AND data ->> 'fromUserId' = ${userId}
       ORDER BY at DESC, id LIMIT 1`;
    return e
      ? {
          at: e.at,
          byUserId: e.by,
          holderId: visit.userId,
          version: Number(e.data.version),
          plannedDate: String(e.data.plannedDate),
          planItemId: typeof e.data.planItemId === 'string' ? e.data.planItemId : null,
        }
      : null;
  }

  /** Gives the visit back to the caller, or throws HandedOverOutcome. `workedAt` null = the time was refused. */
  async takeBack(c: VisitHookCtx, h: VisitHandOver, wf: WorkflowDefinition, workedAt: Date | null): Promise<void> {
    const { tx, op } = c;
    const visitId = op.entityId;
    await this.exceptions.lockHandOvers(tx, visitId);
    await tx.$queryRaw`SELECT 1 FROM visits WHERE id = ${visitId}::uuid FOR UPDATE`;
    // as it is under the lock: whoever checked in at the same moment has won
    const v = await tx.visit.findUniqueOrThrow({ where: { id: visitId } });
    const held = { ...h, holderId: v.userId };
    const stop = (cause: HandOverCause, refusal?: { code: string; reason: string }) => {
      throw new HandedOverOutcome(held, cause, workedAt, refusal ?? null);
    };
    const category = (code: string) => wf.states.find((s) => s.code === code)?.category ?? null;
    const now = category(v.status);
    if (v.checkInAt || now === 'IN_PROGRESS' || now === 'DONE') stop('STARTED');
    if (now !== 'OPEN') stop('NOT_ACCEPTED', { code: 'INVALID_TRANSITION', reason: 'VISIT_CLOSED' });
    if (!workedAt) stop('TIME_REFUSED');
    if (workedAt! >= h.at) stop('AFTER_HANDOVER');
    const t = op.op === 'ACTION' ? wf.transitions.find((x) => x.from === v.status && x.action === op.action) : null;
    const to = t ? category(t.to) : null;
    // notes, or "missed" set by the first person, do not take planned work from the new one
    if (to !== 'IN_PROGRESS' && to !== 'DONE')
      stop('NOT_ACCEPTED', { code: 'INVALID_TRANSITION', reason: 'NO_WORK_STARTED' });
    if (op.baseVersion !== h.version) stop('NOT_ACCEPTED', { code: 'CONFLICT', reason: 'VERSION_CONFLICT' });

    const me = c.actor.userId;
    const back = await this.exceptions.returnHandedOver(
      tx,
      { tenantId: c.tenantId, actorUserId: me },
      { visitId, toUserId: me, planItemId: h.planItemId },
    );
    await tx.visit.update({
      where: { id: visitId },
      data: {
        userId: me,
        plannedDate: dayToDate(h.plannedDate),
        planItemId: back.planItemId,
        version: { increment: 1 },
        updatedBy: me,
        updatedAt: new Date(),
      },
    });
    await tx.visitEvent.create({
      data: {
        tenantId: c.tenantId,
        visitId,
        kind: 'HANDED_BACK',
        at: c.now,
        actorUserId: me,
        source: 'SYNC',
        operationId: op.operationId,
        data: {
          fromUserId: v.userId,
          toUserId: me,
          version: v.version,
          plannedDate: dateToDay(v.plannedDate),
          planItemId: v.planItemId,
        },
      },
    });
    await this.audit.record(tx, {
      tenantId: c.tenantId,
      actorUserId: me,
      action: 'visit.handed_back',
      entity: 'visit',
      entityId: visitId,
      before: { userId: v.userId, planItemId: v.planItemId },
      after: { userId: me, planItemId: back.planItemId },
      reason: 'HANDOVER_CONFLICT',
      metadata: {
        operationId: op.operationId,
        handedOverAt: h.at.toISOString(),
        workedAt: workedAt!.toISOString(),
        cancelledItems: back.cancelledItems,
      },
    });
    const seen = [me, ...(h.byUserId && h.byUserId !== v.userId ? [h.byUserId] : [])];
    await this.notify(c, 'visit.handover_returned', seen, [v.userId], h.at);
  }

  /** Keeps refused work: the record, its files, the trail, the notices. Returns the answer of the push. */
  async keep(c: VisitHookCtx, o: HandedOverOutcome): Promise<SyncPushResult> {
    const { tx, op, tenantId } = c;
    const h = o.handOver;
    const me = c.actor.userId;
    const row = await tx.visitHandoverConflict.create({
      data: {
        id: randomUUID(),
        tenantId,
        visitId: op.entityId,
        operationId: op.operationId,
        submittedBy: me,
        heldBy: h.holderId,
        handedOverBy: h.byUserId,
        handedOverAt: h.at,
        cause: o.reason,
        refusal: o.refusal ?? Prisma.DbNull,
        op: op.op,
        action: op.action ?? null,
        clientTime: new Date(op.clientTime),
        workedAt: o.workedAt,
        payload: (op.payload ?? {}) as Prisma.InputJsonObject,
        createdAt: c.now,
      },
    });
    await this.files.keepWith(
      tx,
      tenantId,
      me,
      await this.filesOf(tx, op.payload),
      { type: PARENT, id: row.id },
      { type: 'visit', id: op.entityId },
    );
    await tx.visitEvent.create({
      data: {
        tenantId,
        visitId: op.entityId,
        kind: 'CONFLICT',
        at: c.now,
        actorUserId: me,
        source: 'SYNC',
        operationId: op.operationId,
        data: { conflictId: row.id, cause: row.cause, heldBy: row.heldBy },
      },
    });
    // the payload stays in the record: whoever may not see it there does not find it here
    await this.audit.record(tx, {
      tenantId,
      actorUserId: me,
      action: 'visit.handover_conflict',
      entity: 'visit',
      entityId: op.entityId,
      after: { conflictId: row.id, cause: row.cause, refusal: o.refusal, heldBy: row.heldBy },
      metadata: { operationId: op.operationId, op: op.op, action: op.action ?? null },
    });
    await this.notify(c, 'visit.handover_conflict', [h.holderId], [me], h.at);
    return this.answer(tx, row);
  }

  async stored(tx: Tx, operationId: string): Promise<{ submittedBy: string; result: SyncPushResult } | null> {
    const row = await tx.visitHandoverConflict.findFirst({ where: { operationId } });
    return row ? { submittedBy: row.submittedBy, result: await this.answer(tx, row) } : null;
  }

  private async answer(tx: Tx, k: VisitHandoverConflict): Promise<SyncPushResult> {
    const u = await tx.user.findUnique({ where: { id: k.heldBy }, select: { name: true } });
    return {
      operationId: k.operationId,
      status: 'CONFLICT',
      error: {
        code: 'CONFLICT',
        message: MESSAGE,
        details: {
          reason: 'HANDED_OVER',
          permanent: true,
          toUserId: k.heldBy,
          toUserName: u?.name ?? null,
          handedOverAt: k.handedOverAt.toISOString(),
          conflictId: k.id,
        },
      },
    };
  }

  /** The file ids the sent work names, by purpose (the form's answers by its published schema). */
  private async filesOf(tx: Tx, payload: unknown): Promise<{ ids: string[]; purposeKey: string }[]> {
    const p = obj(payload);
    const form = obj(p.form);
    const version =
      typeof form.formKey === 'string' && Number.isInteger(form.formVersion)
        ? await tx.formVersion.findFirst({
            where: { formKey: form.formKey, version: form.formVersion as number },
            select: { schema: true },
          })
        : null;
    const fields = obj(version?.schema).fields;
    return [
      { ids: ids(p.photoFileIds), purposeKey: EVIDENCE.photo },
      { ids: ids(p.signatureFileId), purposeKey: EVIDENCE.signature },
      { ids: ids(p.documentFileIds), purposeKey: EVIDENCE.document },
      { ids: Array.isArray(fields) ? fileIdsInValues(fields, form.values) : [], purposeKey: EVIDENCE.form },
    ];
  }

  /** `open` can open the visit; `others` cannot any more and get the day of their plan instead. Once per hand-over. */
  private async notify(c: VisitHookCtx, templateKey: string, open: string[], others: string[], at: Date) {
    const { tx, op } = c;
    const v = await tx.visit.findUniqueOrThrow({
      where: { id: op.entityId },
      select: { id: true, plannedDate: true, customer: { select: { name: true } } },
    });
    const me = await tx.user.findUnique({ where: { id: c.actor.userId }, select: { name: true } });
    const date = dateToDay(v.plannedDate);
    for (const [recipients, link] of [
      [open, { route: 'visit', params: { id: v.id } }],
      [others.filter((x) => !open.includes(x)), { route: 'plans', params: { date } }],
    ] as const)
      if (recipients.length)
        await this.outbox.enqueue(tx, {
          tenantId: c.tenantId,
          aggregateType: 'visit',
          aggregateId: v.id,
          eventType: 'notification.requested',
          payload: {
            templateKey,
            recipients: [...new Set(recipients)],
            data: { userName: me?.name ?? '', customerName: v.customer.name, date },
            link,
            dedupeKey: `${v.id}:${at.toISOString()}`,
          },
        });
  }

  // ───────────────────────────── reads ─────────────────────────────

  /** GET /admin/visits/handover-conflicts: scope as for the visit. */
  async list(auth: AuthContext, q: z.output<typeof VisitHandoverConflictsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const conds = [
        Prisma.sql`vi.deleted_at IS NULL`,
        this.visits.visibleSql(this.scope.visible(auth, PERM.visitView)),
      ];
      if (q.visitId) conds.push(Prisma.sql`k.visit_id = ${q.visitId}::uuid`);
      if (q.userId) conds.push(Prisma.sql`(k.submitted_by = ${q.userId}::uuid OR k.held_by = ${q.userId}::uuid)`);
      if (q.from) conds.push(Prisma.sql`vi.planned_date >= ${q.from}::date`);
      if (q.to) conds.push(Prisma.sql`vi.planned_date <= ${q.to}::date`);
      return this.page(tx, auth, Prisma.join(conds, ' AND '), q, true);
    });
  }

  /** GET /mobile/visits/handover-conflicts: records I am part of. */
  async mine(auth: AuthContext, q: z.output<typeof MobileVisitHandoverConflictsQuery>) {
    return this.prisma.withTenant(auth.tenantId, (tx) =>
      this.page(
        tx,
        auth,
        Prisma.sql`(k.submitted_by = ${auth.userId}::uuid OR k.held_by = ${auth.userId}::uuid)`,
        q,
        false,
      ),
    );
  }

  private async page(
    tx: Tx,
    auth: AuthContext,
    where: Prisma.Sql,
    q: { page: number; pageSize: number },
    auditReads: boolean,
  ) {
    const [n] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM visit_handover_conflicts k JOIN visits vi ON vi.id = k.visit_id WHERE ${where}`;
    const page = await tx.$queryRaw<{ id: string }[]>`
      SELECT k.id::text FROM visit_handover_conflicts k JOIN visits vi ON vi.id = k.visit_id WHERE ${where}
       ORDER BY k.created_at DESC, k.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
    const found = await tx.visitHandoverConflict.findMany({ where: { id: { in: page.map((r) => r.id) } } });
    const by = new Map(found.map((k) => [k.id, k]));
    const list = page.map((r) => by.get(r.id)!);
    const visits = new Map(
      (
        await tx.visit.findMany({
          where: { id: { in: [...new Set(list.map((k) => k.visitId))] } },
          select: { id: true, plannedDate: true, customerId: true, customer: { select: { name: true } } },
        })
      ).map((v) => [v.id, v]),
    );
    const people = [
      ...new Set(list.flatMap((k) => [k.submittedBy, k.heldBy, ...(k.handedOverBy ? [k.handedOverBy] : [])])),
    ];
    const names = new Map(
      (await tx.user.findMany({ where: { id: { in: people } }, select: { id: true, name: true } })).map((u) => [
        u.id,
        u.name,
      ]),
    );
    const person = (id: string) => ({ id, name: names.get(id) ?? null });
    // what was sent is for the sender and for those above both: the other one only learns that it exists
    const hidden = (k: VisitHandoverConflict) => k.heldBy === auth.userId && k.submittedBy !== auth.userId;
    const open = list.filter((k) => !hidden(k));
    const files = await this.files.ofParents(
      tx,
      PARENT,
      open.map((k) => k.id),
    );
    // positions of an employee are shown here as in the visit detail, and noted the same way
    if (auditReads)
      for (const userId of new Set(open.filter((k) => hasPosition(k.payload)).map((k) => k.submittedBy))) {
        const days = open
          .filter((k) => k.submittedBy === userId && hasPosition(k.payload))
          .map((k) => dateToDay(visits.get(k.visitId)!.plannedDate))
          .sort();
        await this.tracking.access(tx, auth, 'VISIT_DETAIL', userId, { from: days[0], to: days[days.length - 1] });
      }
    const rows = list.map((k): z.output<typeof ConflictRow> => {
      const v = visits.get(k.visitId)!;
      return {
        id: k.id,
        visitId: k.visitId,
        customerId: v.customerId,
        customerName: v.customer.name,
        plannedDate: dateToDay(v.plannedDate),
        submittedBy: person(k.submittedBy),
        heldBy: person(k.heldBy),
        handedOverBy: k.handedOverBy ? person(k.handedOverBy) : null,
        handedOverAt: k.handedOverAt.toISOString(),
        cause: k.cause as z.output<typeof ConflictRow>['cause'],
        refusal: (k.refusal ?? null) as z.output<typeof ConflictRow>['refusal'],
        op: k.op,
        action: k.action,
        clientTime: k.clientTime.toISOString(),
        workedAt: k.workedAt?.toISOString() ?? null,
        receivedAt: k.createdAt.toISOString(),
        payload: hidden(k) ? null : obj(k.payload),
        payloadHidden: hidden(k),
        positionsRemoved: !!k.positionsRemovedAt,
        files: hidden(k) ? [] : (files.get(k.id) ?? []),
      };
    });
    return paged(rows, q.page, q.pageSize, n?.n ?? 0);
  }

  // ───────────────────────────── retention ─────────────────────────────

  /** Positions inside kept work go as raw positions do (policy gps.rawRetentionDays); the rest of the record stays. */
  async retention(tx: Tx, tenantId: string, day: IsoDay): Promise<number> {
    const t = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { policyDefaults: true, timezone: true },
    });
    const cut = startOfDayIn(addDays(day, -trackPolicyOf(obj(t.policyDefaults)).rawRetentionDays), t.timezone);
    const old = await tx.$queryRaw<{ id: string; payload: unknown }[]>`
      SELECT id::text, payload FROM visit_handover_conflicts
       WHERE positions_removed_at IS NULL AND COALESCE(worked_at, created_at) < ${cut}
         AND payload::text ~ '"(lat|lng|checkInLat|checkInLng|accuracy|accuracyM)"'
       ORDER BY created_at LIMIT 5000`;
    let n = 0;
    for (const k of old) {
      if (!hasPosition(k.payload)) continue;
      await tx.$executeRaw`
        UPDATE visit_handover_conflicts
           SET payload = ${JSON.stringify(withoutPositions(k.payload))}::jsonb, positions_removed_at = now()
         WHERE id = ${k.id}::uuid`;
      n++;
    }
    return n;
  }
}
