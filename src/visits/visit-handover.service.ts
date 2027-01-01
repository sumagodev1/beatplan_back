import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { dateToDay, dayToDate, type IsoDay, startOfDayIn } from '../common/dates.js';
import { paged } from '../common/http/envelope.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import { visitTransition, type VisitWorkflows } from './visit-states.js';
import { VISIT_ACTION_MAX_DOCUMENTS, VISIT_ACTION_MAX_PHOTOS } from '../contracts/records.js';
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
import { hidePositions, PositionAccess } from '../rbac/position-access.js';
import { ScopeService } from '../rbac/scope.service.js';
import type { VisitRow } from '../sync/sync.types.js';
import {
  HandedOverOutcome,
  type HandOverCause,
  type StoredConflict,
  type VisitHandOver,
  type VisitHookCtx,
} from '../sync/visit-hooks.js';
import { TrackingAdminService } from '../tracking/tracking-admin.service.js';
import { retentionCuts, trackPolicyOf } from '../tracking/tracking-policy.js';
import { fileIds, formVersionOf, type KeptField, type KeptPayload, keptPayload, storable } from './refused-work.js';
import { VisitsAdminService } from './visits-admin.service.js';

const PARENT = 'visit_handover_conflict' as const;
const EVIDENCE = { photo: 'VISIT_PHOTO', signature: 'VISIT_SIGNATURE', document: 'VISIT_DOCUMENT', form: 'FORM_FILE' };
const MESSAGE = 'This visit was handed over to someone else. Your work was kept, the visit was not changed.';
/** keys that say where somebody was: the action's own and those of a form's location field */
const POSITION_KEYS = new Set(['lat', 'lng', 'checkInLat', 'checkInLng', 'accuracy', 'accuracyM']);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
/** Times a phone sends can lie outside what the database stores. */
const instant = (d: Date): Date => new Date(Math.min(Math.max(d.getTime() || 0, 0), Date.UTC(2200, 0, 1)));
type OtherFile = { fileId: string; conflictId: string };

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
    private readonly positions: PositionAccess,
  ) {}

  onModuleInit(): void {
    this.files.parents.register({
      type: PARENT,
      module: 'visits',
      visible: async (tx, auth, list) =>
        new Set(
          (
            await tx.$queryRaw<{ id: string }[]>`
              SELECT k.id::text FROM visit_handover_conflicts k
               WHERE k.id = ANY(${list}::uuid[]) AND ${this.readsContent(auth)}`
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
      // retention does not end with the module, nor with the organization's subscription
      retention: true,
      run: async (tx, tenantId, day) => ({ conflictPositions: await this.retention(tx, tenantId, day) }),
    });
  }

  /**
   * Who reads what was sent (payload, positions, files): the sender, and whoever has the SENDER in scope. Never the one
   * who had the visit, and nobody only because they see the visit: it may be with another team by now.
   */
  private readsContent(auth: AuthContext): Prisma.Sql {
    return Prisma.sql`(k.submitted_by = ${auth.userId}::uuid OR (k.held_by <> ${auth.userId}::uuid
      AND ${this.scope.sql(this.scope.visible(auth, PERM.visitView), Prisma.sql`k.submitted_by`)}))`;
  }

  // ───────────────────────────── deciding (inside the push) ─────────────────────────────

  /**
   * Operations of one person on one visit are decided one after the other. Taken before the savepoint, so that a second
   * push finds the record of the first one, whose other locks end when its writes are rolled back.
   */
  async serialize(c: VisitHookCtx): Promise<void> {
    const key = `handover:${c.op.entityId}:${c.actor.userId}`;
    await c.tx.$queryRaw`SELECT 1 FROM (SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))) AS l`;
  }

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

  /** Since when the visit was this person's before `h`: the last time it came to them, else its creation. */
  private async heldSince(tx: Tx, visitId: string, userId: string, h: VisitHandOver): Promise<Date> {
    const [r] = await tx.$queryRaw<{ at: Date }[]>`
      SELECT COALESCE(
        (SELECT max(e.at) FROM visit_events e
          WHERE e.visit_id = v.id AND e.kind IN ('HANDED_OVER', 'HANDED_BACK') AND e.data ->> 'toUserId' = ${userId}
            AND e.at < ${h.at}),
        -- created on a phone without a connection: the moment it was created there
        LEAST(v.created_at, (SELECT min(e.client_at) FROM visit_events e
                              WHERE e.visit_id = v.id AND e.kind = 'CREATED'))) AS at
        FROM visits v WHERE v.id = ${visitId}::uuid`;
    return r!.at;
  }

  /**
   * Gives the visit back to the caller, or throws HandedOverOutcome. `workedAt` null = the time cannot be trusted;
   * `toleranceMs` = how far off a phone's clock may be (attendance.clockSkewToleranceMin).
   */
  async takeBack(
    c: VisitHookCtx,
    h: VisitHandOver,
    workflows: VisitWorkflows,
    workedAt: Date | null,
    toleranceMs: number,
  ): Promise<void> {
    const { tx, op } = c;
    const visitId = op.entityId;
    await this.exceptions.lockWork(tx, visitId);
    // as it is under the lock: whoever checked in at the same moment has won
    const v = await tx.visit.findUniqueOrThrow({ where: { id: visitId } });
    const held = { ...h, holderId: v.userId };
    const stop = (cause: HandOverCause, refusal?: { code: string; reason: string }) => {
      throw new HandedOverOutcome(held, cause, workedAt, refusal ?? null);
    };
    const category = (d: WorkflowDefinition, code: string) => d.states.find((s) => s.code === code)?.category ?? null;
    const now = category(workflows.own.definition, v.status);
    if (v.checkInAt || now === 'IN_PROGRESS' || now === 'DONE') stop('STARTED');
    if (now !== 'OPEN') stop('NOT_ACCEPTED', { code: 'INVALID_TRANSITION', reason: 'VISIT_CLOSED' });
    if (!workedAt) stop('TIME_REFUSED');
    if (workedAt! >= h.at) stop('AFTER_HANDOVER');
    // whoever got one of these answers knows of the hand-over: the same work with another time does not bring the visit back
    const told = await tx.visitHandoverConflict.findFirst({
      where: {
        visitId,
        submittedBy: c.actor.userId,
        handedOverAt: h.at,
        cause: { in: ['AFTER_HANDOVER', 'TIME_REFUSED'] },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { cause: true },
    });
    if (told) stop(told.cause as HandOverCause);
    const since = await this.heldSince(tx, visitId, c.actor.userId, h);
    if (workedAt!.getTime() < since.getTime() - toleranceMs) stop('TIME_REFUSED');
    const t = op.op === 'ACTION' && op.action ? visitTransition(workflows, v.status, op.action) : null;
    const to = t && category(t.definition, t.transition.to);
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
    await this.notify(c, 'visit.handover_returned', h.at, [
      { to: seen, date: h.plannedDate, open: true },
      { to: [v.userId], date: dateToDay(v.plannedDate), open: false },
    ]);
  }

  /** Keeps refused work: the record, its files, the trail, the notices. Returns the answer of the push. */
  async keep(c: VisitHookCtx, o: HandedOverOutcome): Promise<SyncPushResult> {
    const { tx, op, tenantId } = c;
    const h = o.handOver;
    const me = c.actor.userId;
    const { payload, notStored, form } = await this.readable(tx, op);
    const files = this.filesOf(payload, form);
    const named = files.flatMap((f) => f.ids);
    const elsewhere: OtherFile[] = named.length
      ? (
          await tx.fileMetadata.findMany({
            where: { id: { in: named }, ownerUserId: me, parentType: PARENT, deletedAt: null },
            select: { id: true, parentId: true },
            orderBy: { id: 'asc' },
          })
        ).map((f) => ({ fileId: f.id, conflictId: f.parentId! }))
      : [];
    const action = op.action ? storable(op.action) : null;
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
        plannedDate: dayToDate(h.plannedDate),
        cause: o.reason,
        refusal: o.refusal ?? Prisma.DbNull,
        op: op.op,
        action,
        clientTime: instant(new Date(op.clientTime)),
        workedAt: o.workedAt && instant(o.workedAt),
        payload: payload as Prisma.InputJsonObject,
        otherFiles: elsewhere,
        notStored,
        contentHash: c.contentHash ?? null,
        createdAt: c.now,
      },
    });
    await this.files.keepWith(
      tx,
      tenantId,
      me,
      files,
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
      metadata: { operationId: op.operationId, op: op.op, action, ...(notStored.length ? { notStored } : {}) },
    });
    const v = await tx.visit.findUniqueOrThrow({ where: { id: op.entityId }, select: { plannedDate: true } });
    await this.notify(c, 'visit.handover_conflict', h.at, [
      { to: [h.holderId], date: dateToDay(v.plannedDate), open: true },
      { to: [me], date: h.plannedDate, open: false },
    ]);
    return this.answer(tx, row);
  }

  async stored(tx: Tx, operationId: string): Promise<StoredConflict | null> {
    const row = await tx.visitHandoverConflict.findFirst({ where: { operationId } });
    return row
      ? { submittedBy: row.submittedBy, contentHash: row.contentHash, result: await this.answer(tx, row) }
      : null;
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

  /** What is stored of the sent work, by the fields of its action, of its published form and of the visit's own fields. */
  private async readable(tx: Tx, op: VisitHookCtx['op']): Promise<KeptPayload & { form: KeptField[] | null }> {
    const sent = obj(op.payload);
    const f = obj(sent.form);
    const version = formVersionOf(f.formVersion);
    const fields = (schema: unknown): KeptField[] | null => {
      const list = obj(schema).fields;
      return Array.isArray(list) ? (list as KeptField[]) : null;
    };
    const published =
      typeof f.formKey === 'string' && version !== null
        ? await tx.formVersion.findFirst({
            where: { formKey: storable(f.formKey), version },
            select: { schema: true },
          })
        : null;
    const custom = sent.customData
      ? await tx.customFieldSchema.findFirst({
          where: { target: 'visit' },
          orderBy: { version: 'desc' },
          select: { schema: true },
        })
      : null;
    const form = fields(published?.schema);
    return { ...keptPayload(op.op, sent, { form, custom: fields(custom?.schema) ?? [] }), form };
  }

  /** The file ids the stored work names, by purpose (the form's answers by its published schema). */
  private filesOf(payload: Record<string, unknown>, form: KeptField[] | null): { ids: string[]; purposeKey: string }[] {
    return [
      { ids: fileIds(payload.photoFileIds, VISIT_ACTION_MAX_PHOTOS), purposeKey: EVIDENCE.photo },
      { ids: fileIds(payload.signatureFileId, 1), purposeKey: EVIDENCE.signature },
      { ids: fileIds(payload.documentFileIds, VISIT_ACTION_MAX_DOCUMENTS), purposeKey: EVIDENCE.document },
      { ids: form ? fileIdsInValues(form, obj(payload.form).values) : [], purposeKey: EVIDENCE.form },
    ];
  }

  /** `open` can open the visit; the others cannot any more and get the day of their own plan. Once per hand-over. */
  private async notify(
    c: VisitHookCtx,
    templateKey: string,
    at: Date,
    groups: { to: string[]; date: string; open: boolean }[],
  ): Promise<void> {
    const { tx, op } = c;
    const v = await tx.visit.findUniqueOrThrow({
      where: { id: op.entityId },
      select: { id: true, customer: { select: { name: true } } },
    });
    const me = await tx.user.findUnique({ where: { id: c.actor.userId }, select: { name: true } });
    const told = new Set<string>();
    for (const g of groups) {
      const recipients = [...new Set(g.to)].filter((x) => !told.has(x));
      for (const x of recipients) told.add(x);
      if (recipients.length)
        await this.outbox.enqueue(tx, {
          tenantId: c.tenantId,
          aggregateType: 'visit',
          aggregateId: v.id,
          eventType: 'notification.requested',
          payload: {
            templateKey,
            recipients,
            data: { userName: me?.name ?? '', customerName: v.customer.name, date: g.date },
            link: g.open ? { route: 'visit', params: { id: v.id } } : { route: 'plans', params: { date: g.date } },
            dedupeKey: `${v.id}:${at.toISOString()}`,
          },
        });
    }
  }

  // ───────────────────────────── reads ─────────────────────────────

  /** GET /admin/visits/handover-conflicts: the visit or the sender in scope; the content by `readsContent`. */
  async list(auth: AuthContext, q: z.output<typeof VisitHandoverConflictsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const conds = [
        Prisma.sql`vi.deleted_at IS NULL`,
        Prisma.sql`(${this.visits.visibleSql(this.scope.visible(auth, PERM.visitView))} OR ${this.readsContent(auth)})`,
      ];
      if (q.visitId) conds.push(Prisma.sql`k.visit_id = ${q.visitId}::uuid`);
      if (q.userId) conds.push(Prisma.sql`(k.submitted_by = ${q.userId}::uuid OR k.held_by = ${q.userId}::uuid)`);
      if (q.from) conds.push(Prisma.sql`k.planned_date >= ${q.from}::date`);
      if (q.to) conds.push(Prisma.sql`k.planned_date <= ${q.to}::date`);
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
    const page = await tx.$queryRaw<{ id: string; open: boolean }[]>`
      SELECT k.id::text, ${this.readsContent(auth)} AS open FROM visit_handover_conflicts k JOIN visits vi ON vi.id = k.visit_id WHERE ${where}
       ORDER BY k.created_at DESC, k.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
    const found = await tx.visitHandoverConflict.findMany({ where: { id: { in: page.map((r) => r.id) } } });
    const by = new Map(found.map((k) => [k.id, k]));
    const list = page.map((r) => by.get(r.id)!);
    const visits = new Map(
      (
        await tx.visit.findMany({
          where: { id: { in: [...new Set(list.map((k) => k.visitId))] } },
          select: { id: true, customerId: true, customer: { select: { name: true } } },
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
    const readable = new Set(page.filter((r) => r.open).map((r) => r.id));
    const hidden = (k: VisitHandoverConflict) => !readable.has(k.id);
    const open = list.filter((k) => !hidden(k));
    // §4.2d: positions are the sender's; whoever may not see them gets the record without them
    const pos = await this.positions.view(
      tx,
      auth,
      list.map((k) => k.submittedBy),
    );
    const limited = (k: VisitHandoverConflict) => !pos.exact(k.submittedBy);
    const files = await this.files.ofParents(
      tx,
      PARENT,
      open.map((k) => k.id),
    );
    // in what was sent, or in the data of a photo
    const shows = (k: VisitHandoverConflict) =>
      hasPosition(k.payload) ||
      (!k.positionsRemovedAt && (files.get(k.id) ?? []).some((f) => f.exif?.lat != null || f.exif?.lng != null));
    // positions of an employee are shown here as in the visit detail, and noted the same way
    if (auditReads)
      for (const userId of new Set(open.filter((k) => shows(k) && !limited(k)).map((k) => k.submittedBy))) {
        const days = open
          .filter((k) => k.submittedBy === userId && shows(k) && !limited(k))
          .map((k) => dateToDay(k.plannedDate))
          .sort();
        await this.tracking.access(tx, auth, 'VISIT_DETAIL', userId, { from: days[0], to: days[days.length - 1] });
      }
    const rows = list.map((k): z.output<typeof ConflictRow> => {
      const v = visits.get(k.visitId)!;
      const cut = !hidden(k) && limited(k) ? hidePositions(obj(k.payload)) : null;
      const exifCut = limited(k) && (files.get(k.id) ?? []).some((f) => f.exif?.lat != null || f.exif?.lng != null);
      return {
        id: k.id,
        visitId: k.visitId,
        customerId: v.customerId,
        customerName: v.customer.name,
        plannedDate: dateToDay(k.plannedDate),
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
        payload: hidden(k) ? null : (cut?.value ?? obj(k.payload)),
        payloadHidden: hidden(k),
        // as after the retention: also when the caller may not see the sender's positions (§4.2d)
        positionsRemoved: !!k.positionsRemovedAt || !!cut?.hidden || exifCut,
        files: (files.get(k.id) ?? []).map((f) =>
          // a file that came after the retention: cleared by its next run, not shown until then
          (k.positionsRemovedAt || limited(k)) && f.exif ? { ...f, exif: { ...f.exif, lat: null, lng: null } } : f,
        ),
        otherFiles: hidden(k) ? [] : (k.otherFiles as OtherFile[]),
        notStored: hidden(k) ? [] : (k.notStored as string[]),
      };
    });
    return paged(rows, q.page, q.pageSize, n?.n ?? 0);
  }

  // ───────────────────────────── retention ─────────────────────────────

  /**
   * Positions of kept work go as raw positions do (policy gps.rawRetentionDays), in the payload and in the data of its
   * files, also of a file that was uploaded later; the rest of the record stays.
   */
  async retention(tx: Tx, tenantId: string, day: IsoDay): Promise<number> {
    const t = await tx.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { policyDefaults: true, timezone: true },
    });
    // the same raw cut as the positions and the KPI facts (tracking-policy retentionCuts)
    const cut = startOfDayIn(retentionCuts(day, trackPolicyOf(obj(t.policyDefaults))).rawFrom, t.timezone);
    const old = await tx.$queryRaw<{ id: string; payload: unknown }[]>`
      SELECT k.id::text, k.payload FROM visit_handover_conflicts k
       WHERE LEAST(k.worked_at, k.created_at) < ${cut}
         AND ((k.positions_removed_at IS NULL
               AND k.payload::text ~ '"(lat|lng|checkInLat|checkInLng|accuracy|accuracyM)"')
           OR EXISTS (SELECT 1 FROM file_metadata f
                       WHERE f.tenant_id = k.tenant_id AND f.parent_type = ${PARENT} AND f.parent_id = k.id
                         AND (f.capture_lat IS NOT NULL OR f.capture_lng IS NOT NULL
                              OR f.exif ->> 'lat' IS NOT NULL OR f.exif ->> 'lng' IS NOT NULL)))
       ORDER BY k.created_at LIMIT 5000`;
    if (!old.length) return 0;
    await tx.$executeRaw`
      UPDATE file_metadata SET capture_lat = NULL, capture_lng = NULL,
             exif = CASE WHEN jsonb_typeof(exif) = 'object' THEN exif || '{"lat": null, "lng": null}'::jsonb ELSE exif END
       WHERE parent_type = ${PARENT} AND parent_id = ANY(${old.map((k) => k.id)}::uuid[])`;
    for (const k of old)
      await tx.$executeRaw`
        UPDATE visit_handover_conflicts
           SET payload = ${JSON.stringify(withoutPositions(k.payload))}::jsonb, positions_removed_at = now()
         WHERE id = ${k.id}::uuid`;
    return old.length;
  }
}
