import { applyFlagChange, flagChange } from '../common/flag-set.js';
import { legacyView } from '../policy/policy-engine.js';
import { PolicyService } from '../policy/policy.service.js';
import { Injectable, Optional } from '@nestjs/common';
import { VisitEventsHub } from './visit-events.js';
import { TenantPolicies } from '../contracts/bootstrap.js';
import type { SyncEntity } from '../contracts/sync.js';
import { AuditService } from '../common/audit/audit.service.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import {
  Prisma,
  type AttendanceDay,
  type Customer,
  type CustomerContact,
  type Visit,
} from '../generated/prisma/client.js';
import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import { grantsFor } from '../rbac/scope.js';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import { onUsersBeatSql } from '../beats/beat-records.js';
import { RequestContext } from '../common/context/request-context.js';
import { PERM } from '../rbac/permission-keys.js';
import { CustomerWriter, type CustomerFields, type WriterContext } from '../customers/customer-writer.service.js';
import { fieldsOf } from '../customers/customers.service.js';
import { CustomFieldsService } from '../entities/custom-fields.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { workflowsOfVisit, type VisitWorkflows } from '../visits/visit-states.js';
import type {
  AttendancePatch,
  AttendanceRow,
  CustomerPatch,
  CustomerRow,
  SyncStore,
  VisitPatch,
  VisitRow,
} from './sync.types.js';
import { type PositionEntity, SyncUnitOfWork } from './sync.types.js';
import { SyncHandlerRegistry } from './sync-handlers.js';
import { limitRecord, PositionAccess } from '../rbac/position-access.js';

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const day = (d: Date) => d.toISOString().slice(0, 10);
const toDate = (s: string) => new Date(`${s}T00:00:00.000Z`);
const ts = (s: string | null | undefined) => (s === undefined ? undefined : s === null ? null : new Date(s));

/** Labels of the customer's verification state (published customer_verification workflow). */
export type CustomerViewCtx = {
  verification: WorkflowDefinition | null;
  territory?: Map<string, string>;
};

export const customerRow = (c: Customer, contacts?: CustomerContact[], v?: CustomerViewCtx): CustomerRow => {
  const state = c.verificationStatus ? v?.verification?.states.find((x) => x.code === c.verificationStatus) : undefined;
  return {
    id: c.id,
    code: c.code,
    name: c.name,
    phone: c.phone,
    category: c.category,
    address: c.address,
    lat: c.lat,
    lng: c.lng,
    customData: (c.customData && typeof c.customData === 'object' ? c.customData : {}) as Record<string, unknown>,
    version: c.version,
    assignedUserId: c.assignedUserId,
    deletedAt: iso(c.deletedAt),
    type: c.type,
    customerClass: c.customerClass,
    priority: c.priority,
    visitFrequency: c.visitFrequency,
    visitEveryDays: c.visitEveryDays,
    parentCustomerId: c.parentCustomerId,
    territoryNodeId: c.territoryNodeId,
    territoryName: c.territoryNodeId ? (v?.territory?.get(c.territoryNodeId) ?? null) : null,
    status: c.status,
    verificationStatus: c.verificationStatus,
    verificationLabels: state?.labels ?? null,
    verificationCategory: state?.category ?? null,
    taxId: c.taxId,
    email: c.email,
    addressLine2: c.addressLine2,
    city: c.city,
    district: c.district,
    state: c.state,
    pinCode: c.pinCode,
    pincode: c.pinCode,
    locationAccuracyM: c.locationAccuracyM,
    locationCapturedAt: iso(c.locationCapturedAt),
    ...(contacts
      ? {
          contacts: contacts.map((x) => ({
            id: x.id,
            name: x.name,
            designation: x.designation,
            phone: x.phone,
            email: x.email,
            isPrimary: x.isPrimary,
          })),
        }
      : {}),
  };
};
export const visitRow = (v: Visit): VisitRow => ({
  id: v.id,
  customerId: v.customerId,
  plannedDate: day(v.plannedDate),
  sequence: v.sequence,
  status: v.status,
  outcome: v.outcome,
  notes: v.notes,
  missedReason: v.missedReason,
  checkInAt: iso(v.checkInAt),
  checkInLat: v.checkInLat,
  checkInLng: v.checkInLng,
  completedAt: iso(v.completedAt),
  checkOutAt: iso(v.checkOutAt),
  checkOutLat: v.checkOutLat,
  checkOutLng: v.checkOutLng,
  purposeCode: v.purposeCode,
  source: v.source,
  planItemId: v.planItemId,
  radiusResult: v.radiusResult,
  noFixReason: v.noFixReason,
  checkInDistanceM: v.checkInDistanceM,
  checkInAccuracyM: v.checkInAccuracyM,
  durationMin: v.durationMin,
  productive: v.productive,
  formSubmissionId: v.formSubmissionId,
  flags: v.flags,
  customData: (v.customData as Record<string, unknown> | null) ?? {},
  version: v.version,
  userId: v.userId,
  deletedAt: iso(v.deletedAt),
});
export const attendanceRow = (a: AttendanceDay): AttendanceRow => ({
  id: a.id,
  date: day(a.date),
  checkInAt: iso(a.checkInAt),
  checkInLat: a.checkInLat,
  checkInLng: a.checkInLng,
  checkOutAt: iso(a.checkOutAt),
  checkOutLat: a.checkOutLat,
  checkOutLng: a.checkOutLng,
  version: a.version,
  // Phase 9 (§3.3): computed status and evidence (labels: master attendance_status in the masters dataset)
  statusCode: a.statusCode,
  statusCodes: a.statusCodes,
  workTypeCode: a.workTypeCode,
  expectedStart: iso(a.expectedStart),
  expectedEnd: iso(a.expectedEnd),
  lateMinutes: a.lateMinutes,
  earlyExitMinutes: a.earlyExitMinutes,
  workedMinutes: a.workedMinutes,
  breakMinutes: a.breakMinutes,
  onBreakSince: iso(a.onBreakSince),
  // Phase 10 (§7.4; simulator report C2a): without it the phone forgot the start after the next pull
  fieldWorkStartedAt: iso(a.fieldWorkStartedAt),
  checkInAccuracyM: a.checkInAccuracyM,
  checkOutAccuracyM: a.checkOutAccuracyM,
  checkInGeofence: (a.checkInGeofence as Record<string, unknown> | null) ?? null,
  checkOutGeofence: (a.checkOutGeofence as Record<string, unknown> | null) ?? null,
  selfieFileId: a.selfieFileId,
  flags: a.flags,
  autoCheckedOut: a.autoCheckedOut,
  clientCheckInAt: iso(a.clientCheckInAt),
  clientCheckOutAt: iso(a.clientCheckOutAt),
  source: a.source,
  leaveTypeCode: a.leaveTypeCode,
  userId: a.userId,
  deletedAt: iso(a.deletedAt),
});

/** Prisma implementation of the sync persistence port. All queries run inside the caller's RLS transaction. */
export class PrismaSyncStore implements SyncStore {
  constructor(
    private readonly tx: Tx,
    private readonly tenantId: string,
    private readonly actorUserId: string,
    private readonly auditSvc: AuditService,
    private readonly outboxSvc: OutboxService,
    private readonly policy: Pick<PolicyService, 'effectiveFor' | 'fields'>,
    private readonly customFields?: CustomFieldsService,
    private readonly writer?: CustomerWriter,
    private readonly scope?: ScopeService,
    private readonly visitEvents?: VisitEventsHub,
    private readonly handlers?: SyncHandlerRegistry,
    private readonly positions?: PositionAccess,
  ) {
    if (writer) this.customerRules = this.rules(writer);
  }

  async limitPositions(entity: PositionEntity, record: Record<string, unknown>) {
    if (!this.positions || typeof record.id !== 'string') return record;
    const id = record.id;
    const [row] = await {
      visit: () => this.tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text FROM visits WHERE id = ${id}::uuid`,
      attendance: () =>
        this.tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text FROM attendance_days WHERE id = ${id}::uuid`,
      // P11-B179: the places of a task's or a claim's custom fields are its owner's
      task: () =>
        this.tx.$queryRaw<
          { user_id: string }[]
        >`SELECT assignee_user_id::text AS user_id FROM tasks WHERE id = ${id}::uuid`,
      expense_claim: () =>
        this.tx.$queryRaw<{ user_id: string }[]>`SELECT user_id::text FROM expense_claims WHERE id = ${id}::uuid`,
    }[entity]();
    const owner = row?.user_id ?? null;
    const pos = await this.positions.viewFor(this.tx, this.tenantId, this.actorUserId, [owner]);
    return limitRecord(record, owner, pos, entity);
  }

  handler(entity: string) {
    const h = this.handlers?.get(entity);
    if (!h) return null;
    return {
      get: (id: string) => h.get(this.tx, id),
      ...(h.readable ? { readable: (userId: string, id: string) => h.readable!(this.tx, userId, id) } : {}),
      apply: (ctx: Parameters<typeof h.apply>[1]) => h.apply(this.tx, ctx),
    };
  }
  async readableNow(entity: 'customer' | 'visit' | 'attendance', id: string, anyOf: readonly string[]) {
    if (!this.scope) return false;
    const v = this.scope.visible({ userId: this.actorUserId }, anyOf, 'any');
    // the same rules as the pull of the dataset (sync-pull.service scopedIds)
    const where =
      entity === 'customer'
        ? Prisma.sql`SELECT 1 FROM customers c WHERE c.id = ${id}::uuid AND ${this.scope.customerSql(v, 'c')}`
        : entity === 'visit'
          ? Prisma.sql`SELECT 1 FROM visits t WHERE t.id = ${id}::uuid AND (${this.scope.visitSql(v, 't')}
              OR EXISTS (SELECT 1 FROM visit_participants vp WHERE vp.visit_id = t.id
                AND vp.user_id = ${this.actorUserId}::uuid AND vp.role = 'JOINT' AND vp.left_at IS NULL))`
          : Prisma.sql`SELECT 1 FROM attendance_days a WHERE a.id = ${id}::uuid
              AND ${this.scope.sql(v, Prisma.sql`a.user_id`)}`;
    const [r] = await this.tx.$queryRaw<{ ok: boolean }[]>`SELECT EXISTS (${where}) AS ok`;
    return !!r?.ok;
  }

  visitRules() {
    const rules = this.visitEvents?.rules;
    return rules ? { rules, tx: this.tx, tenantId: this.tenantId } : null;
  }
  async savepoint() {
    await this.tx.$executeRawUnsafe('SAVEPOINT sync_op');
  }
  async rollbackToSavepoint() {
    await this.tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT sync_op');
  }

  async visitTransitioned(before: VisitRow, after: VisitRow, category: string | null, action: string): Promise<void> {
    if (!this.visitEvents) return;
    await this.visitEvents.transitioned(this.tx, {
      tenantId: this.tenantId,
      actorUserId: this.actorUserId,
      visitId: after.id,
      userId: after.userId,
      customerId: after.customerId,
      plannedDate: after.plannedDate,
      from: before.status,
      to: after.status,
      category,
      action,
      missedReason: after.missedReason ?? null,
      notes: after.notes ?? null,
    });
  }

  async canVisitCustomer(customerId: string, day: string): Promise<boolean> {
    if (!this.scope) return false;
    const keys = [PERM.customerView, PERM.customerFieldCreate, PERM.visitExecute];
    const v: Visible = { actorId: this.actorUserId, grants: grantsFor(RequestContext.get()?.scopes, keys, 'any') };
    const [row] = await this.tx.$queryRaw<{ ok: boolean }[]>`
      SELECT (${this.scope.customerSql(v, 'c')} OR ${onUsersBeatSql(Prisma.sql`c.id`, this.actorUserId, day)}) AS ok
        FROM customers c WHERE c.id = ${customerId}::uuid AND c.deleted_at IS NULL`;
    return row?.ok === true;
  }

  customerRules?: SyncStore['customerRules'];
  private view?: CustomerViewCtx;

  /** The caller's customer scope on the phone (customer.record.view or customer.field.create; OWN otherwise). */
  private seeScope(): Visible {
    const keys = [PERM.customerView, PERM.customerFieldCreate];
    return { actorId: this.actorUserId, grants: grantsFor(RequestContext.get()?.scopes, keys, 'any') };
  }
  private writerCtx?: WriterContext;

  private async viewCtx(): Promise<CustomerViewCtx> {
    this.view ??= { verification: (await loadPublishedWorkflow(this.tx, 'customer_verification'))?.definition ?? null };
    return this.view;
  }

  /** Customer rules of the shared writer (mobile source: verification per policy, owner = the caller). */
  private rules(writer: CustomerWriter): NonNullable<SyncStore['customerRules']> {
    const ctx = async () =>
      (this.writerCtx ??= await writer.context(this.tx, {
        tenantId: this.tenantId,
        actorId: this.actorUserId,
        source: 'MOBILE',
        // Owner and territory are server-derived (the caller, the caller's primary territory): no scope lookup.
        visible: null,
        // Security H1: duplicate candidates (and a parent customer) only by name inside what the phone may see
        see: this.seeScope(),
        quiet: true,
      }));
    const row = async (c: Customer | null) => (c ? this.getCustomer(c.id) : null);
    return {
      create: async (id, payload, actorId) => {
        const { fields, contacts, override } = fieldsOf(payload);
        const c = await writer.create(
          this.tx,
          await ctx(),
          { ...(fields as CustomerFields & { name: string }), assignedUserId: actorId },
          { id, contacts, override },
        );
        return (await row(c))!;
      },
      update: async (id, expectedVersion, payload) => {
        const before = await this.tx.customer.findUnique({ where: { id } });
        if (!before) return null;
        const { fields, contacts, override } = fieldsOf(payload);
        return row(await writer.update(this.tx, await ctx(), before, expectedVersion, fields, { contacts, override }));
      },
      remove: async (id, expectedVersion) => {
        const before = await this.tx.customer.findUnique({ where: { id } });
        if (!before) return null;
        return row(await writer.softDelete(this.tx, await ctx(), before, expectedVersion));
      },
    };
  }

  async prepareCustomData(
    target: 'customer',
    values: Record<string, unknown> | undefined,
    existing: Record<string, unknown>,
  ) {
    if (!this.customFields) return existing;
    return this.customFields.prepare(this.tx, this.tenantId, target, values, existing);
  }

  async findProcessed(operationId: string) {
    const p = await this.tx.processedSyncOperation.findUnique({
      where: { tenantId_operationId: { tenantId: this.tenantId, operationId } },
    });
    return p
      ? {
          operationId,
          entity: p.entity as SyncEntity,
          entityId: p.entityId,
          serverVersion: p.serverVersion,
          userId: p.userId,
          contentHash: p.contentHash,
        }
      : null;
  }

  async lockOperation(operationId: string) {
    // 64-bit key from (tenant, operation id); pg_advisory_xact_lock waits until a concurrent holder commits.
    const key = `sync-op:${this.tenantId}:${operationId}`;
    await this.tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
  }

  async insertProcessed(p: Parameters<SyncStore['insertProcessed']>[0]) {
    await this.tx.processedSyncOperation.create({
      data: {
        tenantId: this.tenantId,
        userId: p.userId,
        operationId: p.operationId,
        entity: p.entity,
        entityId: p.entityId,
        op: p.op,
        action: p.action,
        status: p.status,
        serverVersion: p.serverVersion,
        clientTime: p.clientTime,
        contentHash: p.contentHash ?? null,
      },
    });
  }

  // customers
  async getCustomer(id: string) {
    const c = await this.tx.customer.findUnique({ where: { id } });
    if (!c) return null;
    const contacts = await this.tx.customerContact.findMany({
      where: { customerId: id, deletedAt: null },
      orderBy: { sortOrder: 'asc' },
    });
    return customerRow(c, contacts, await this.viewCtx());
  }
  async createCustomer(row: Omit<CustomerRow, 'version' | 'deletedAt'>, actorId: string) {
    const now = new Date();
    const c = await this.tx.customer.create({
      data: {
        ...row,
        customData: (row.customData ?? {}) as Prisma.InputJsonValue,
        tenantId: this.tenantId,
        version: 1,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      },
    });
    return customerRow(c);
  }
  async updateCustomer(id: string, expectedVersion: number, patch: CustomerPatch, actorId: string) {
    const { deleted, customData, ...fields } = patch;
    const n = await this.tx.customer.updateMany({
      where: { id, version: expectedVersion },
      data: {
        ...fields,
        ...(customData !== undefined ? { customData: customData as Prisma.InputJsonValue } : {}),
        ...(deleted ? { deletedAt: new Date() } : {}),
        version: { increment: 1 },
        updatedBy: actorId,
        updatedAt: new Date(),
      },
    });
    return n.count === 1 ? this.getCustomer(id) : null;
  }

  // visits
  async customerName(id: string) {
    return (await this.tx.customer.findUnique({ where: { id }, select: { name: true } }))?.name ?? null;
  }
  async getVisit(id: string) {
    const v = await this.tx.visit.findUnique({ where: { id } });
    return v ? visitRow(v) : null;
  }
  async createVisit(row: Omit<VisitRow, 'version' | 'deletedAt'>, workflowVersion: number, actorId: string) {
    const now = new Date();
    const v = await this.tx.visit.create({
      data: {
        id: row.id,
        tenantId: this.tenantId,
        customerId: row.customerId,
        userId: row.userId,
        plannedDate: toDate(row.plannedDate),
        sequence: row.sequence,
        status: row.status,
        workflowVersion,
        outcome: row.outcome,
        notes: row.notes,
        missedReason: row.missedReason,
        checkInAt: ts(row.checkInAt),
        checkInLat: row.checkInLat,
        checkInLng: row.checkInLng,
        completedAt: ts(row.completedAt),
        version: 1,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      },
    });
    return visitRow(v);
  }
  async updateVisit(id: string, expectedVersion: number, patch: VisitPatch, actorId: string) {
    const {
      deleted,
      plannedDate,
      checkInAt,
      completedAt,
      checkOutAt,
      // read-side fields of the phone record (Phase 9) — never columns
      outcomes: _o,
      photoFileIds: _p,
      signatureFileId: _s,
      documentFileIds: _d,
      participants: _pa,
      role: _r,
      customData,
      flags,
      flagsBase,
      flagsAsserted,
      ...fields
    } = patch;
    const n = await this.tx.visit.updateMany({
      where: { id, version: expectedVersion },
      data: {
        ...(customData !== undefined ? { customData: customData as Prisma.InputJsonObject } : {}),
        ...fields,
        ...(plannedDate !== undefined ? { plannedDate: toDate(plannedDate) } : {}),
        ...(checkInAt !== undefined ? { checkInAt: ts(checkInAt) } : {}),
        ...(completedAt !== undefined ? { completedAt: ts(completedAt) } : {}),
        ...(checkOutAt !== undefined ? { checkOutAt: ts(checkOutAt) } : {}),
        ...(deleted ? { deletedAt: new Date() } : {}),
        version: { increment: 1 },
        updatedBy: actorId,
        updatedAt: new Date(),
      },
    });
    if (n.count !== 1) return null;
    if (flags !== undefined) {
      // P10-BF65: a change against what the writer read; without `flagsBase` the list read now (this row is locked by
      // the update above) — i.e. the whole list is replaced
      const base = flagsBase ?? (await this.tx.visit.findUnique({ where: { id }, select: { flags: true } }))?.flags;
      await applyFlagChange(this.tx, 'visits', id, flagChange(base, flags, flagsAsserted ?? []));
    }
    return this.getVisit(id);
  }

  // attendance
  async getAttendance(id: string) {
    const a = await this.tx.attendanceDay.findUnique({ where: { id } });
    return a ? attendanceRow(a) : null;
  }
  async findAttendanceByDate(userId: string, date: string) {
    const a = await this.tx.attendanceDay.findFirst({ where: { userId, date: toDate(date), deletedAt: null } });
    return a ? attendanceRow(a) : null;
  }
  async createAttendance(row: Omit<AttendanceRow, 'version' | 'deletedAt'>, actorId: string) {
    const now = new Date();
    const a = await this.tx.attendanceDay.create({
      data: {
        id: row.id,
        tenantId: this.tenantId,
        userId: row.userId,
        date: toDate(row.date),
        checkInAt: ts(row.checkInAt),
        checkInLat: row.checkInLat,
        checkInLng: row.checkInLng,
        checkOutAt: ts(row.checkOutAt),
        checkOutLat: row.checkOutLat,
        checkOutLng: row.checkOutLng,
        version: 1,
        createdBy: actorId,
        updatedBy: actorId,
        createdAt: now,
        updatedAt: now,
      },
    });
    return attendanceRow(a);
  }
  async updateAttendance(id: string, expectedVersion: number, patch: AttendancePatch, actorId: string) {
    const { deleted, date, checkInAt, checkOutAt, ...fields } = patch;
    const n = await this.tx.attendanceDay.updateMany({
      where: { id, version: expectedVersion },
      data: {
        ...fields,
        ...(date !== undefined ? { date: toDate(date) } : {}),
        ...(checkInAt !== undefined ? { checkInAt: ts(checkInAt) } : {}),
        ...(checkOutAt !== undefined ? { checkOutAt: ts(checkOutAt) } : {}),
        ...(deleted ? { deletedAt: new Date() } : {}),
        version: { increment: 1 },
        updatedBy: actorId,
        updatedAt: new Date(),
      },
    });
    return n.count === 1 ? this.getAttendance(id) : null;
  }

  async masterCodeExists(listKey: string, code: string) {
    const v = await this.tx.masterValue.findFirst({
      where: { code, active: true, deletedAt: null, list: { key: listKey, deletedAt: null } },
      select: { id: true },
    });
    return v !== null;
  }

  async masterMetadata(listKey: string, code: string) {
    const v = await this.tx.masterValue.findFirst({
      where: { code, active: true, deletedAt: null, list: { key: listKey, deletedAt: null } },
      select: { metadata: true },
    });
    return v ? ((v.metadata ?? {}) as Record<string, unknown>) : null;
  }

  loadWorkflow(key: string) {
    return loadPublishedWorkflow(this.tx, key);
  }

  workflowsOfVisit(visitId: string, newest: VisitWorkflows['newest']) {
    return workflowsOfVisit(this.tx, visitId, newest);
  }

  async getSettings() {
    const t = await this.tx.tenant.findUnique({ where: { id: this.tenantId } });
    if (!t) throw new AppError('INTERNAL_ERROR', 'Organization not found');
    // The actor's effective policy (Organization → Role → Employee, §6) — e.g. an employee override of offline attendance.
    const { effective } = await this.policy.effectiveFor(this.tx, this.tenantId, this.actorUserId);
    // Flat keys derived from policy_fields.legacy_key (one mapping, review M11).
    const policies = TenantPolicies.safeParse(legacyView(await this.policy.fields(), effective));
    if (!policies.success) throw new AppError('INTERNAL_ERROR', 'Organization policies are not configured');
    return { policies: policies.data, timezone: t.timezone };
  }

  async audit(e: Parameters<SyncStore['audit']>[0]) {
    await this.auditSvc.record(this.tx, { tenantId: this.tenantId, actorUserId: this.actorUserId, ...e });
  }
  async outbox(m: Parameters<SyncStore['outbox']>[0]) {
    await this.outboxSvc.enqueue(this.tx, { tenantId: this.tenantId, ...m });
  }
}

@Injectable()
export class PrismaSyncUnitOfWork extends SyncUnitOfWork {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditSvc: AuditService,
    private readonly outboxSvc: OutboxService,
    private readonly policy: PolicyService,
    private readonly customFields: CustomFieldsService,
    private readonly writer: CustomerWriter,
    private readonly scope: ScopeService,
    @Optional() private readonly visitEvents?: VisitEventsHub,
    @Optional() private readonly handlers?: SyncHandlerRegistry,
    @Optional() private readonly positions?: PositionAccess,
  ) {
    super();
  }

  run<T>(tenantId: string, actorUserId: string, fn: (store: SyncStore) => Promise<T>): Promise<T> {
    return this.prisma.withTenant(tenantId, (tx) =>
      fn(
        new PrismaSyncStore(
          tx,
          tenantId,
          actorUserId,
          this.auditSvc,
          this.outboxSvc,
          this.policy,
          this.customFields,
          this.writer,
          this.scope,
          this.visitEvents,
          this.handlers,
          this.positions,
        ),
      ),
    );
  }
}
