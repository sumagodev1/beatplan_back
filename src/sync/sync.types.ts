import type { AttendanceRecord, CustomerRecord, VisitRecord } from '../contracts/records.js';
import type { TenantPolicies, WorkflowDefinition } from '../contracts/bootstrap.js';
import type { VisitWorkflows } from '../visits/visit-states.js';
import type { SyncEntity, SyncOperation } from '../contracts/sync.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { VisitRules } from './visit-hooks.js';

export type CustomerRow = CustomerRecord & { assignedUserId: string | null; deletedAt: string | null };
export type VisitRow = VisitRecord & { userId: string; deletedAt: string | null };
export type AttendanceRow = AttendanceRecord & { userId: string; deletedAt: string | null };

/** A record of a module-owned sync entity (Phase 9): what the push returns as serverRecord (userId / deletedAt stripped). */
export type SyncHandlerRow = { id: string; version: number; deletedAt?: string | null } & Record<string, unknown>;
export type SyncHandlerContext = {
  op: SyncOperation;
  /** server receipt time of the operation (authority) */
  now: Date;
  /** phone clock − server clock of the batch (ms), null when the phone sent no deviceTime */
  skewMs: number | null;
  actor: { tenantId: string; userId: string; permissions: ReadonlySet<string> | null };
};
/** Module handler of one sync entity, bound to the operation's transaction (throws OpOutcome / AppError). */
export type BoundSyncHandler = {
  get(id: string): Promise<SyncHandlerRow | null>;
  readable?(userId: string, id: string): Promise<boolean>;
  apply(ctx: SyncHandlerContext): Promise<SyncHandlerRow>;
};

export type ProcessedOp = {
  operationId: string;
  entity: SyncEntity;
  entityId: string;
  serverVersion: number | null;
  /** who sent it (SEC9-L7: someone else's operation id is answered without the record); absent in old fakes */
  userId?: string;
  /** what was sent (P11-K43); null / absent = not known */
  contentHash?: string | null;
};

export type TenantSyncSettings = { policies: TenantPolicies; timezone: string };

/** Mutable columns per entity (server-owned fields — id, version, owner, deletedAt — are handled by the store). */
export type CustomerPatch = Partial<Omit<CustomerRecord, 'id' | 'version'>> & { deleted?: boolean };
export type VisitPatch = Partial<Omit<VisitRecord, 'id' | 'version'>> & {
  deleted?: boolean;
  /**
   * P10-BF65 (review 3 C): `flags` is written as a change against the list the writer read (`flagsBase`); flags the
   * writer established itself (`flagsAsserted`, e.g. EVIDENCE_PENDING_UPLOAD for its own pending file) are always set.
   * Never columns.
   */
  flagsBase?: readonly string[];
  flagsAsserted?: readonly string[];
  /** the version of the workflow the new state belongs to, when it is not the one the visit ran in */
  workflowVersion?: number;
};
export type AttendancePatch = Partial<
  Pick<
    AttendanceRecord,
    'date' | 'checkInAt' | 'checkInLat' | 'checkInLng' | 'checkOutAt' | 'checkOutLat' | 'checkOutLng'
  >
> & { deleted?: boolean };

/**
 * Persistence port used by SyncService inside ONE tenant transaction (RLS context already set).
 * Implemented with Prisma (PrismaSyncStore) and with an in-memory fake in unit tests.
 */
export interface SyncStore {
  /** Phase 9: module handler of an entity (null / absent = the built-in rules of this engine). */
  handler?(entity: string): BoundSyncHandler | null;
  /** Phase 9: visit execution rules bound to this transaction (absent = Phase 7 rules only). */
  visitRules?(): { rules: VisitRules; tx: Tx; tenantId: string } | null;
  /**
   * Security audit 3 V1: may the caller read the record NOW (the scope of its pull dataset, `anyOf` = the dataset gate's
   * permissions)? Absent = no rule (test stores).
   */
  readableNow?(entity: 'customer' | 'visit' | 'attendance', id: string, anyOf: readonly string[]): Promise<boolean>;
  /** Phase 9: savepoint before an operation's writes; rolled back when it ends in a business outcome. */
  savepoint?(): Promise<void>;
  rollbackToSavepoint?(): Promise<void>;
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
  /** P10-BF64: the name of a visit's customer for the push answer's `serverRecord.customerName` (optional store) */
  customerName?(id: string): Promise<string | null>;
  /**
   * §4.2d (B6d): a visit or attendance record of an answer as this caller may see it: without the positions of another
   * person, the distance limited (optional store; without it the record is sent as it is)
   */
  limitPositions?(entity: PositionEntity, record: Record<string, unknown>): Promise<Record<string, unknown>>;
  createVisit(
    row: Omit<VisitRow, 'version' | 'deletedAt'>,
    workflowVersion: number,
    actorId: string,
  ): Promise<VisitRow>;
  updateVisit(id: string, expectedVersion: number, patch: VisitPatch, actorId: string): Promise<VisitRow | null>;
  /** Phase 8: tells the in-transaction visit listeners (plan item states, exceptions) that a visit changed state. */
  visitTransitioned?(before: VisitRow, after: VisitRow, category: string | null, action: string): Promise<void>;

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
  /** The workflow version a visit runs in, beside the newest one (absent = there is only one). */
  workflowsOfVisit?(visitId: string, newest: VisitWorkflows['newest']): Promise<VisitWorkflows>;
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

/** §4.2d: push answers whose records hold a place of a person (P11-B179: tasks and claims by their owner) */
export const POSITION_ENTITIES = ['visit', 'attendance', 'task', 'expense_claim'] as const;
export type PositionEntity = (typeof POSITION_ENTITIES)[number];
