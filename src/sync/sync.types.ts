import type { AttendanceRecord, CustomerRecord, VisitRecord } from '../contracts/records.js';
import type { TenantPolicies, WorkflowDefinition } from '../contracts/bootstrap.js';
import type { SyncEntity } from '../contracts/sync.js';

export type CustomerRow = CustomerRecord & { assignedUserId: string | null; deletedAt: string | null };
export type VisitRow = VisitRecord & { userId: string; deletedAt: string | null };
export type AttendanceRow = AttendanceRecord & { userId: string; deletedAt: string | null };

export type ProcessedOp = { operationId: string; entity: SyncEntity; entityId: string; serverVersion: number | null };

export type TenantSyncSettings = { policies: TenantPolicies; timezone: string };

/** Mutable columns per entity (server-owned fields — id, version, owner, deletedAt — are handled by the store). */
export type CustomerPatch = Partial<Omit<CustomerRecord, 'id' | 'version'>> & { deleted?: boolean };
export type VisitPatch = Partial<Omit<VisitRecord, 'id' | 'version'>> & { deleted?: boolean };
export type AttendancePatch = Partial<Omit<AttendanceRecord, 'id' | 'version'>> & { deleted?: boolean };

/**
 * Persistence port used by SyncService inside ONE tenant transaction (RLS context already set).
 * Implemented with Prisma (PrismaSyncStore) and with an in-memory fake in unit tests.
 */
export interface SyncStore {
  findProcessed(operationId: string): Promise<ProcessedOp | null>;
  /**
   * Serializes concurrent processing of one operation id (transaction-scoped lock; released at commit / rollback).
   * Callers re-check findProcessed() after acquiring it.
   */
  lockOperation(operationId: string): Promise<void>;
  insertProcessed(
    p: ProcessedOp & { userId: string; op: string; action: string | null; status: string; clientTime: Date },
  ): Promise<void>;

  getCustomer(id: string): Promise<CustomerRow | null>;
  /**
   * Review M11: may the caller plan / record a visit at this customer on `day` although it is not assigned to them —
   * inside their customer scope (customer.record.view / customer.field.create / visit.record.create), or on a beat
   * assigned to them (directly or through a team) on that day. Absent = only the assignee.
   */
  canVisitCustomer?(customerId: string, day: string): Promise<boolean>;
  /** Custom-field hook (Phase 6): cleaned + validated values to store; absent = custom fields not supported here. */
  prepareCustomData?(
    target: 'customer',
    values: Record<string, unknown> | undefined,
    existing: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  createCustomer(row: Omit<CustomerRow, 'version' | 'deletedAt'>, actorId: string): Promise<CustomerRow>;
  /**
   * Phase 7 customer rules (PHASE7_CONTRACT §4): master codes, duplicate detection (throws AppError
   * DUPLICATE_SUSPECTED unless `duplicateOverride`), verification start, contacts, assignment + field history. When
   * present the push delegates CREATE / UPDATE / DELETE of customers to them (absent in the in-memory unit store).
   */
  customerRules?: {
    create(id: string, payload: Record<string, unknown>, actorId: string): Promise<CustomerRow>;
    update(
      id: string,
      expectedVersion: number,
      payload: Record<string, unknown>,
      actorId: string,
    ): Promise<CustomerRow | null>;
    remove(id: string, expectedVersion: number, actorId: string): Promise<CustomerRow | null>;
  };
  /** Returns null when the row's version is no longer `expectedVersion` (lost the race). */
  updateCustomer(
    id: string,
    expectedVersion: number,
    patch: CustomerPatch,
    actorId: string,
  ): Promise<CustomerRow | null>;

  getVisit(id: string): Promise<VisitRow | null>;
  createVisit(
    row: Omit<VisitRow, 'version' | 'deletedAt'>,
    workflowVersion: number,
    actorId: string,
  ): Promise<VisitRow>;
  updateVisit(id: string, expectedVersion: number, patch: VisitPatch, actorId: string): Promise<VisitRow | null>;
  /** Phase 8: tells the in-transaction visit listeners (plan item states, exceptions) that a visit changed state. */
  visitTransitioned?(before: VisitRow, after: VisitRow, category: string | null): Promise<void>;

  getAttendance(id: string): Promise<AttendanceRow | null>;
  findAttendanceByDate(userId: string, date: string): Promise<AttendanceRow | null>;
  createAttendance(row: Omit<AttendanceRow, 'version' | 'deletedAt'>, actorId: string): Promise<AttendanceRow>;
  updateAttendance(
    id: string,
    expectedVersion: number,
    patch: AttendancePatch,
    actorId: string,
  ): Promise<AttendanceRow | null>;

  masterCodeExists(listKey: string, code: string): Promise<boolean>;
  /** Metadata of an active master value (e.g. missed_reason `remarkRequired`); absent = not supported here. */
  masterMetadata?(listKey: string, code: string): Promise<Record<string, unknown> | null>;
  loadWorkflow(key: string): Promise<{ version: number; definition: WorkflowDefinition } | null>;
  getSettings(): Promise<TenantSyncSettings>;

  audit(e: {
    action: string;
    entity: string;
    entityId: string;
    before?: unknown;
    after?: unknown;
    metadata?: Record<string, unknown>;
  }): Promise<void>;
  outbox(m: {
    aggregateType: string;
    aggregateId: string;
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
}

export abstract class SyncUnitOfWork {
  /** Runs fn inside one tenant-scoped transaction; everything written commits or rolls back together. */
  abstract run<T>(tenantId: string, actorUserId: string, fn: (store: SyncStore) => Promise<T>): Promise<T>;
}
