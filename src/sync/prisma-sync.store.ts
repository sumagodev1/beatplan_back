import { legacyView } from '../policy/policy-engine.js';
import { PolicyService } from '../policy/policy.service.js';
import { Injectable } from '@nestjs/common';
import { TenantPolicies } from '../contracts/bootstrap.js';
import type { SyncEntity } from '../contracts/sync.js';
import { AuditService } from '../common/audit/audit.service.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { AttendanceDay, Customer, Prisma, Visit } from '../generated/prisma/client.js';
import { CustomFieldsService } from '../entities/custom-fields.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import type {
  AttendancePatch,
  AttendanceRow,
  CustomerPatch,
  CustomerRow,
  SyncStore,
  VisitPatch,
  VisitRow,
} from './sync.types.js';
import { SyncUnitOfWork } from './sync.types.js';

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const day = (d: Date) => d.toISOString().slice(0, 10);
const toDate = (s: string) => new Date(`${s}T00:00:00.000Z`);
const ts = (s: string | null | undefined) => (s === undefined ? undefined : s === null ? null : new Date(s));

export const customerRow = (c: Customer): CustomerRow => ({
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
});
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
  ) {}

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
      ? { operationId, entity: p.entity as SyncEntity, entityId: p.entityId, serverVersion: p.serverVersion }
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
      },
    });
  }

  // customers
  async getCustomer(id: string) {
    const c = await this.tx.customer.findUnique({ where: { id } });
    return c ? customerRow(c) : null;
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
    const { deleted, plannedDate, checkInAt, completedAt, ...fields } = patch;
    const n = await this.tx.visit.updateMany({
      where: { id, version: expectedVersion },
      data: {
        ...fields,
        ...(plannedDate !== undefined ? { plannedDate: toDate(plannedDate) } : {}),
        ...(checkInAt !== undefined ? { checkInAt: ts(checkInAt) } : {}),
        ...(completedAt !== undefined ? { completedAt: ts(completedAt) } : {}),
        ...(deleted ? { deletedAt: new Date() } : {}),
        version: { increment: 1 },
        updatedBy: actorId,
        updatedAt: new Date(),
      },
    });
    return n.count === 1 ? this.getVisit(id) : null;
  }

  // attendance
  async getAttendance(id: string) {
    const a = await this.tx.attendanceDay.findUnique({ where: { id } });
    return a ? attendanceRow(a) : null;
  }
  async findAttendanceByDate(userId: string, date: string) {
    const a = await this.tx.attendanceDay.findFirst({ where: { userId, date: toDate(date) } });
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

  loadWorkflow(key: string) {
    return loadPublishedWorkflow(this.tx, key);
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
  ) {
    super();
  }

  run<T>(tenantId: string, actorUserId: string, fn: (store: SyncStore) => Promise<T>): Promise<T> {
    return this.prisma.withTenant(tenantId, (tx) =>
      fn(new PrismaSyncStore(tx, tenantId, actorUserId, this.auditSvc, this.outboxSvc, this.policy, this.customFields)),
    );
  }
}
