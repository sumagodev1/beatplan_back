/* Test helper (not a spec): in-memory implementation of the SyncStore port. */
import type { WorkflowDefinition } from '../../src/contracts/bootstrap.js';
import type {
  AttendanceRow,
  CustomerRow,
  ProcessedOp,
  SyncStore,
  TenantSyncSettings,
  VisitRow,
} from '../../src/sync/sync.types.js';
import { SyncUnitOfWork } from '../../src/sync/sync.types.js';

export const WF: WorkflowDefinition = {
  states: [
    { code: 'PLANNED', category: 'OPEN', labels: { en: 'Planned' } },
    { code: 'IN_PROGRESS', category: 'IN_PROGRESS', labels: { en: 'In progress' } },
    { code: 'COMPLETED', category: 'DONE', labels: { en: 'Completed' } },
    { code: 'MISSED', category: 'CANCELLED', labels: { en: 'Missed' } },
  ],
  transitions: [
    { from: 'PLANNED', to: 'IN_PROGRESS', action: 'check_in' },
    { from: 'IN_PROGRESS', to: 'COMPLETED', action: 'complete' },
    { from: 'PLANNED', to: 'MISSED', action: 'mark_missed' },
  ],
};

type Patch = Record<string, unknown> & { deleted?: boolean };

export class MemoryState {
  processed = new Map<string, ProcessedOp>();
  customers = new Map<string, CustomerRow>();
  visits = new Map<string, VisitRow>();
  attendance = new Map<string, AttendanceRow>();
  masters = new Set([
    'customer_category:A',
    'customer_category:B',
    'visit_outcome:ORDER',
    'missed_reason:SHOP_CLOSED',
    'missed_reason:OTHER',
  ]);
  masterMeta = new Map<string, Record<string, unknown>>([['missed_reason:OTHER', { remarkRequired: true }]]);
  audits: { action: string; entityId: string }[] = [];
  visitEvents: { from: string; to: string; category: string | null }[] = [];
  outbox: { eventType: string; aggregateId: string }[] = [];
  settings: TenantSyncSettings = {
    policies: { allowOfflineAttendance: true, visitRadiusMeters: 200 },
    timezone: 'Asia/Kolkata',
  };
  failNext = false;
}

function patchRow<R extends { version: number; deletedAt: string | null }>(
  map: Map<string, R>,
  id: string,
  expected: number,
  patch: Patch,
): R | null {
  const r = map.get(id);
  if (!r || r.version !== expected) return null;
  const { deleted, ...fields } = patch;
  const next = {
    ...r,
    ...fields,
    version: r.version + 1,
    ...(deleted ? { deletedAt: new Date().toISOString() } : {}),
  } as R;
  map.set(id, next);
  return next;
}

export class MemoryStore implements SyncStore {
  constructor(private readonly s: MemoryState) {}
  findProcessed(id: string) {
    return Promise.resolve(this.s.processed.get(id) ?? null);
  }
  /** Single-threaded fake: nothing to serialize. */
  lockOperation() {
    return Promise.resolve();
  }
  insertProcessed(p: ProcessedOp) {
    if (this.s.processed.has(p.operationId)) return Promise.reject(Object.assign(new Error('dup'), { code: 'P2002' }));
    this.s.processed.set(p.operationId, {
      operationId: p.operationId,
      entity: p.entity,
      entityId: p.entityId,
      serverVersion: p.serverVersion,
    });
    return Promise.resolve();
  }
  getCustomer(id: string) {
    if (this.s.failNext) {
      this.s.failNext = false;
      return Promise.reject(new Error('connection reset'));
    }
    return Promise.resolve(this.s.customers.get(id) ?? null);
  }
  createCustomer(row: Omit<CustomerRow, 'version' | 'deletedAt'>) {
    const r = { ...row, version: 1, deletedAt: null };
    this.s.customers.set(row.id, r);
    return Promise.resolve(r);
  }
  updateCustomer(id: string, v: number, p: Patch) {
    return Promise.resolve(patchRow(this.s.customers, id, v, p));
  }
  getVisit(id: string) {
    return Promise.resolve(this.s.visits.get(id) ?? null);
  }
  createVisit(row: Omit<VisitRow, 'version' | 'deletedAt'>) {
    const r = { ...row, version: 1, deletedAt: null };
    this.s.visits.set(row.id, r);
    return Promise.resolve(r);
  }
  updateVisit(id: string, v: number, p: Patch) {
    const { flagsBase: _b, flagsAsserted: _a, ...rest } = p as Patch & { flagsBase?: unknown; flagsAsserted?: unknown };
    return Promise.resolve(patchRow(this.s.visits, id, v, rest));
  }
  getAttendance(id: string) {
    return Promise.resolve(this.s.attendance.get(id) ?? null);
  }
  findAttendanceByDate(userId: string, date: string) {
    return Promise.resolve([...this.s.attendance.values()].find((a) => a.userId === userId && a.date === date) ?? null);
  }
  createAttendance(row: Omit<AttendanceRow, 'version' | 'deletedAt'>) {
    const r = { ...row, version: 1, deletedAt: null };
    this.s.attendance.set(row.id, r);
    return Promise.resolve(r);
  }
  updateAttendance(id: string, v: number, p: Patch) {
    return Promise.resolve(patchRow(this.s.attendance, id, v, p));
  }
  masterCodeExists(listKey: string, code: string) {
    return Promise.resolve(this.s.masters.has(`${listKey}:${code}`));
  }
  masterMetadata(listKey: string, code: string) {
    const k = `${listKey}:${code}`;
    return Promise.resolve(this.s.masters.has(k) ? (this.s.masterMeta.get(k) ?? {}) : null);
  }
  visitTransitioned(before: VisitRow, after: VisitRow, category: string | null) {
    this.s.visitEvents.push({ from: before.status, to: after.status, category });
    return Promise.resolve();
  }
  loadWorkflow() {
    return Promise.resolve({ version: 1, definition: WF });
  }
  getSettings() {
    return Promise.resolve(this.s.settings);
  }
  audit(e: { action: string; entityId: string }) {
    this.s.audits.push({ action: e.action, entityId: e.entityId });
    return Promise.resolve();
  }
  outbox(m: { eventType: string; aggregateId: string }) {
    this.s.outbox.push({ eventType: m.eventType, aggregateId: m.aggregateId });
    return Promise.resolve();
  }
}

/** Mimics a transaction: on error, audit/outbox entries written in that run are rolled back. */
export class MemoryUnitOfWork extends SyncUnitOfWork {
  runs = 0;
  constructor(readonly state: MemoryState) {
    super();
  }
  async run<T>(_tenantId: string, _actor: string, fn: (store: SyncStore) => Promise<T>): Promise<T> {
    this.runs++;
    const a = this.state.audits.length;
    const o = this.state.outbox.length;
    try {
      return await fn(new MemoryStore(this.state));
    } catch (e) {
      this.state.audits.length = a;
      this.state.outbox.length = o;
      throw e;
    }
  }
}
