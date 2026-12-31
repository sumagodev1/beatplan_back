import { AppError } from '../common/errors/app-error.js';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import {
  AttendanceCreatePayload,
  AttendanceUpdatePayload,
  CustomerCreatePayload,
  CustomerUpdatePayload,
  VisitActionPayload,
  VisitCreatePayload,
  VisitUpdatePayload,
} from '../contracts/records.js';
import { SyncOperation, type SyncPushResult } from '../contracts/sync.js';
import { logger } from '../common/logging/logger.js';
import { ClientRequests } from '../common/idempotency/client-requests.js';
import { isUniqueViolation, isUnstorableValue } from '../common/prisma-errors.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { enabledModules } from '../saas/entitlements.js';
import { SYNC_ENTITY_MODULE } from '../saas/module-keys.js';
import { holdsKey } from '../rbac/navigation.js';
import { PERM, SYNC_PULL_GATES, SYNC_PUSH_GATES } from '../rbac/permission-keys.js';
import { applyLogic } from '../form-engine/index.js';
import { visitTransition, type VisitWorkflows } from '../visits/visit-states.js';
import { orderedEffects } from '../workflows/workflow-spec.js';
import { exprContext } from '../forms-runtime/form-runtime.service.js';
import type { AttendanceRow, CustomerRow, ProcessedOp, SyncStore, VisitRow } from './sync.types.js';
import { POSITION_ENTITIES, type PositionEntity, SyncUnitOfWork, type SyncHandlerRow } from './sync.types.js';
import { blocked, OpOutcome, reject } from './sync-outcome.js';
import { HandedOverOutcome, type VisitHookCtx } from './visit-hooks.js';

/**
 * `authz` = the caller's effective permissions + location-disclosure state (set by the controller from the request;
 * absent in unit tests of the push engine itself).
 */
type Actor = {
  tenantId: string;
  userId: string;
  authz?: {
    permissions: ReadonlySet<string>;
    locationDisclosureAccepted: boolean;
    /** permission_gates (data): gate key → any-of permission keys */
    gates: ReadonlyMap<string, readonly string[]>;
  };
};
const DATASET_OF = { customer: 'customers', visit: 'visits', attendance: 'attendance' } as const;
type Row = CustomerRow | VisitRow | AttendanceRow | SyncHandlerRow;
/** Subscription + module state of the organization, read once per push. */
type PushPolicy = { subscriptionActive: boolean; modules: ReadonlySet<string> };

/** A business error of the shared customer writer → the operation's REJECTED result (other ops go on). */
export function rejectFrom(e: AppError): OpOutcome {
  if (e.code === 'VALIDATION_FAILED' && Array.isArray(e.details)) {
    const issues = e.details as { path: string; code?: string }[];
    return reject('VALIDATION_FAILED', issues.map((x) => `${x.path}: ${x.code ?? 'invalid'}`).join('; ') || e.message, {
      issues: issues,
    });
  }
  const d = (e.details ?? {}) as {
    candidates?: Record<string, unknown>[];
    hiddenMatches?: number;
    field?: string;
    reason?: string;
  };
  return reject(e.code, e.message, {
    // already redacted by the writer (security H1): out-of-scope candidates carry only matchedOn + outOfScope
    ...(d.candidates ? { candidates: d.candidates } : {}),
    ...(typeof d.hiddenMatches === 'number' ? { hiddenMatches: d.hiddenMatches } : {}),
    ...(d.field ? { field: d.field } : {}),
    ...(d.reason ? { reason: d.reason } : {}),
  });
}

/** Strips server-internal fields before a record is sent to the client. */
export function toClientRecord(row: Row): Record<string, unknown> {
  const { deletedAt: _d, ...rest } = row as Row & { assignedUserId?: unknown; userId?: unknown };
  const out: Record<string, unknown> = { ...rest };
  // Phase 7 (§11.0): customers carry assignedUserId; visits / attendance stay without the owner id.
  delete out.userId;
  return out;
}

export function todayIn(timezone: string, at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

/**
 * Offline sync push (F.7). One result per operation, same order. Each operation runs in its own tenant transaction:
 * idempotency record + business change + audit + outbox commit together. Server time wins for timestamps.
 */
/** The operation id of a not-applied earlier operation this raw operation builds on, if any. */
function dependencyIn(raw: unknown, pending: Map<string, string>, created: Map<string, string>): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { entity?: unknown; entityId?: unknown; payload?: unknown };
  if (typeof r.entityId === 'string') {
    const hit = pending.get(`${String(r.entity)}:${r.entityId.toLowerCase()}`);
    if (hit) return hit;
  }
  if (!created.size) return null;
  let text: string;
  try {
    text = JSON.stringify(r.payload ?? null).toLowerCase();
  } catch {
    return null;
  }
  for (const [id, opId] of created) if (text.includes(id)) return opId;
  return null;
}

@Injectable()
export class SyncPushService {
  constructor(
    private readonly uow: SyncUnitOfWork,
    @Inject(APP_CONFIG) private readonly config: Pick<AppConfig, 'SYNC_OFFLINE_THRESHOLD_SECONDS'>,
    @Optional() private readonly entitlements?: EntitlementService,
    @Optional() private readonly clientRequests?: ClientRequests,
  ) {}

  /**
   * `deviceTime` (Phase 9 §3.2): the phone's clock when it sent the batch; skew = deviceTime − server receipt, used by
   * entity handlers to correct the client times of late offline operations.
   */
  async push(
    actor: Actor,
    operations: unknown[],
    now: () => Date = () => new Date(),
    opts: { deviceTime?: string | null } = {},
  ): Promise<SyncPushResult[]> {
    // Entitlements are read once per push (cached by entitlement_version); null = not wired (unit tests).
    const policy = await this.policy(actor.tenantId);
    const received = now();
    const skewMs = opts.deviceTime ? Date.parse(opts.deviceTime) - received.getTime() : null;
    const results: SyncPushResult[] = [];
    // Review (missing test): a later operation of the same batch that builds on an entity whose operation was not
    // applied for a passing reason (RETRYABLE_FAILURE / BLOCKED_BY_POLICY) is not applied either — it would end in a
    // final NOT_FOUND and be lost. It is answered RETRYABLE_FAILURE (reason DEPENDENCY_PENDING) and sent again later.
    // "Builds on" = same entityId, or the id appears in its payload (the wire carries no dependsOn).
    // same entity (type + id): any not-applied earlier op (order); payload reference: only a not-applied CREATE (the entity does
    // not exist yet — a reference to an existing entity whose change is held does not need to wait)
    const pending = new Map<string, string>();
    const created = new Map<string, string>();
    for (const raw of operations) {
      const dep = pending.size ? dependencyIn(raw, pending, created) : null;
      const r = raw as { operationId?: unknown; entityId?: unknown; op?: unknown; entity?: unknown };
      const id = typeof r.entityId === 'string' ? r.entityId.toLowerCase() : null;
      const key = id ? `${String(r.entity)}:${id}` : null;
      if (dep) {
        if (key && !pending.has(key)) pending.set(key, String(r.operationId));
        if (id && r.op === 'CREATE' && !created.has(id)) created.set(id, String(r.operationId));
        results.push({
          operationId: String(r.operationId),
          status: 'RETRYABLE_FAILURE',
          error: {
            code: 'CONFLICT',
            message: 'Waiting for an earlier change of this batch',
            details: { reason: 'DEPENDENCY_PENDING', dependsOn: dep },
          },
        });
        continue;
      }
      const res = await this.pushOne(actor, raw, now(), policy, Number.isFinite(skewMs) ? skewMs : null);
      if ((res.status === 'RETRYABLE_FAILURE' || res.status === 'BLOCKED_BY_POLICY') && key) {
        pending.set(key, res.operationId);
        if (r.op === 'CREATE' && id) created.set(id, res.operationId);
      }
      results.push(res);
    }
    return results;
  }

  private async policy(tenantId: string): Promise<PushPolicy | null> {
    if (!this.entitlements) return null;
    const s = await this.entitlements.snapshot(tenantId);
    return { subscriptionActive: s.subscriptionActive, modules: new Set(enabledModules(s.entitlements)) };
  }

  /**
   * Why an operation may not be processed now (null = allowed). Blocked operations are NOT recorded: the device keeps
   * them in its outbox and they succeed once the subscription / module is active again (no data loss).
   */
  private blockedBy(op: SyncOperation, policy: PushPolicy | null): SyncPushResult | null {
    if (!policy) return null;
    if (!policy.subscriptionActive) {
      return {
        operationId: op.operationId,
        status: 'BLOCKED_BY_POLICY',
        error: { code: 'SUBSCRIPTION_EXPIRED', message: 'The subscription of your organization is not active' },
      };
    }
    const moduleKey = SYNC_ENTITY_MODULE[op.entity];
    if (!policy.modules.has(moduleKey)) {
      return {
        operationId: op.operationId,
        status: 'BLOCKED_BY_POLICY',
        error: { code: 'MODULE_NOT_ENABLED', message: `The ${moduleKey} module is not enabled for your organization` },
      };
    }
    return null;
  }

  /**
   * Permission (any-of set per entity + op) and location disclosure (Phase 4 §7 / §11). Like a module block, the
   * operation is NOT recorded: it stays in the device outbox (pending work never disappears) and succeeds once the
   * Org Admin gives the permission back / the user accepts the disclosure.
   */
  private deniedBy(op: SyncOperation, actor: Actor): SyncPushResult | null {
    if (!actor.authz) return null;
    const gate = SYNC_PUSH_GATES[op.entity][op.op];
    // Unknown gate / empty set: nobody passes (fail closed).
    const anyOf = (gate && actor.authz.gates.get(gate)) || [];
    if (!anyOf.some((k) => holdsKey(actor.authz!.permissions, k))) {
      return {
        operationId: op.operationId,
        status: 'BLOCKED_BY_POLICY',
        error: {
          code: 'FORBIDDEN',
          message: 'You do not have access to this function',
          details: { permission: anyOf[0] },
        },
      };
    }
    if (!actor.authz.locationDisclosureAccepted) {
      return {
        operationId: op.operationId,
        status: 'BLOCKED_BY_POLICY',
        error: {
          code: 'FORBIDDEN',
          message: 'Accept the location disclosure first',
          details: { reason: 'LOCATION_DISCLOSURE' },
        },
      };
    }
    return null;
  }

  async pushOne(
    actor: Actor,
    raw: unknown,
    now: Date,
    policy: PushPolicy | null = null,
    skewMs: number | null = null,
  ): Promise<SyncPushResult> {
    const rawId = (raw as { operationId?: unknown }).operationId;
    const operationId = typeof rawId === 'string' ? rawId : '';
    const parsed = SyncOperation.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return {
        operationId,
        status: 'REJECTED',
        error: {
          code: 'VALIDATION_FAILED',
          message: `${first?.path.join('.') ?? 'operation'}: ${first?.message ?? 'invalid'}`,
        },
      };
    }
    const op = parsed.data;

    try {
      return await this.uow.run(actor.tenantId, actor.userId, async (store) =>
        this.withoutPositions(
          store,
          op.entity,
          await this.withCustomerName(
            store,
            op.entity,
            await this.guardRecord(store, actor, op.entity, await this.process(store, actor, op, now, policy, skewMs)),
          ),
        ),
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        // Either a concurrent request processed the same operationId, or the entityId / natural key is taken
        // (possibly by another tenant — invisible under RLS, so we never reveal which).
        try {
          const dup = await this.uow.run(actor.tenantId, actor.userId, async (store) => {
            const prior = await store.findProcessed(op.operationId);
            if (prior && foreign(prior, actor.userId)) return foreignDuplicate(op.operationId);
            return prior
              ? this.withoutPositions(store, prior.entity, await this.duplicate(store, prior, { op, actor, policy }))
              : null;
          });
          if (dup) return dup;
        } catch {
          /* fall through */
        }
        return {
          operationId: op.operationId,
          status: 'REJECTED',
          error: { code: 'DUPLICATE', message: 'Record already exists' },
        };
      }
      logger.error({ err: e, operationId: op.operationId, entity: op.entity }, 'sync push operation failed');
      return {
        operationId: op.operationId,
        status: 'RETRYABLE_FAILURE',
        error: { code: 'INTERNAL_ERROR', message: 'Temporary server error, will retry' },
      };
    }
  }

  /** One operation inside its transaction (steps 1–5 of `push`). */
  private async process(
    store: SyncStore,
    actor: Actor,
    op: SyncOperation,
    now: Date,
    policy: PushPolicy | null,
    skewMs: number | null,
  ): Promise<SyncPushResult> {
    // 1. Already processed? Answered BEFORE the subscription / module check: an operation the server accepted
    //    earlier is a duplicate even if its module has been switched off since (review L12).
    const seen = await store.findProcessed(op.operationId);
    if (seen && foreign(seen, actor.userId)) return foreignDuplicate(op.operationId);
    if (seen) return this.duplicate(store, seen, { op, actor, policy });
    const kept = await this.keptConflict(store, actor, op);
    if (kept) return kept;
    // 2. Subscription / module (nothing written, nothing recorded).
    const blocked = this.blockedBy(op, policy) ?? this.deniedBy(op, actor);
    if (blocked) return blocked;
    // 3. Serialize concurrent re-sends of the same operation (transaction advisory lock per tenant + operationId),
    //    then re-check: a copy that waited for the lock sees the committed result → DUPLICATE_ALREADY_PROCESSED.
    await store.lockOperation(op.operationId);
    const prior = await store.findProcessed(op.operationId);
    if (prior && foreign(prior, actor.userId)) return foreignDuplicate(op.operationId);
    if (prior) return this.duplicate(store, prior, { op, actor, policy });
    const keptNow = await this.keptConflict(store, actor, op);
    if (keptNow) return keptNow;
    if (op.entity === 'visit' && op.op !== 'CREATE') {
      const hc = this.visitCtx(store, actor, op, now, skewMs);
      if (hc) await store.visitRules?.()?.rules.serialize?.(hc);
    }
    // The operation's writes roll back to here when it ends in a business outcome (REJECTED / CONFLICT / …).
    await store.savepoint?.();
    const first = await this.attempt(store, actor, op, now, skewMs);
    // P11-C49: the visit changed hands while this operation was decided (handed over, or taken back by the first
    // person's check-in): decided once more on what is saved now. Without this the loser of two check-ins at the same
    // moment heard "outside your scope", and nobody else heard anything.
    const mayHaveMoved = first.status === 'CONFLICT' || first.error?.code === 'SCOPE_VIOLATION';
    if (mayHaveMoved && op.entity === 'visit' && store.visitRules?.()?.rules.handedOver) {
      const v = await store.getVisit(op.entityId);
      if (v && !v.deletedAt && v.userId !== actor.userId && !first.error?.details?.reason)
        return this.attempt(store, actor, op, now, skewMs);
    }
    return first;
  }

  /** P11-C49: an operation already kept as a conflict record gets the same answer again (nobody else's). */
  private async keptConflict(store: SyncStore, actor: Actor, op: SyncOperation): Promise<SyncPushResult | null> {
    if (op.entity !== 'visit') return null;
    const bound = store.visitRules?.();
    const c = await bound?.rules.storedConflict?.(bound.tx, op.operationId);
    if (!c) return null;
    if (c.submittedBy !== actor.userId) return foreignDuplicate(op.operationId);
    // the same id with other content was never kept: the answer to the first one must not close it on the phone
    if (this.isOther(c.contentHash, actor, op))
      return {
        operationId: op.operationId,
        status: 'CONFLICT',
        error: {
          code: 'CONFLICT',
          message: 'This change was already sent with other content',
          details: { reason: 'OPERATION_ID_REUSED' },
        },
      };
    return c.result;
  }

  /** Hash of what was sent; null when it is nested too deep to be written as text (the push must not fail for ever). */
  private hashOf(actor: Actor, op: SyncOperation): string | null {
    try {
      return this.clientRequests?.contentHash(sentBy(actor, op)) ?? null;
    } catch (e) {
      if (e instanceof RangeError) return null;
      throw e;
    }
  }

  /** Other content than the stored hash was made of? Unknown (no hash) = no. */
  private isOther(stored: string | null | undefined, actor: Actor, op: SyncOperation): boolean {
    try {
      return this.clientRequests?.differs(stored, sentBy(actor, op)) ?? false;
    } catch (e) {
      if (e instanceof RangeError) return true; // nested too deep now, and it was not then
      throw e;
    }
  }

  /** Applies the operation; a business outcome rolls its writes back to the savepoint and is answered. */
  private async attempt(
    store: SyncStore,
    actor: Actor,
    op: SyncOperation,
    now: Date,
    skewMs: number | null,
  ): Promise<SyncPushResult> {
    try {
      const row = await this.apply(store, actor, op, now, skewMs);
      await store.insertProcessed({
        operationId: op.operationId,
        entity: op.entity,
        entityId: op.entityId,
        serverVersion: row.version,
        userId: actor.userId,
        op: op.op,
        action: op.action ?? null,
        status: 'ACCEPTED',
        clientTime: new Date(op.clientTime),
        contentHash: this.hashOf(actor, op),
      });
      return {
        operationId: op.operationId,
        status: 'ACCEPTED' as const,
        serverVersion: row.version,
        serverRecord: toClientRecord(row),
      };
    } catch (e) {
      if (e instanceof HandedOverOutcome) {
        await store.rollbackToSavepoint?.();
        const bound = store.visitRules!()!;
        return bound.rules.keepConflict!(this.visitCtx(store, actor, op, now, skewMs)!, e);
      }
      if (e instanceof OpOutcome || (e instanceof AppError && e.code !== 'INTERNAL_ERROR')) {
        await store.rollbackToSavepoint?.();
        const r = e instanceof OpOutcome ? e.result : rejectFrom(e).result;
        return { operationId: op.operationId, ...r };
      }
      throw e;
    }
  }

  /**
   * P10-BF64: a visit's `serverRecord` carries its customer's name (as the visits pull does), whatever path built it —
   * accepted, conflict, duplicate. Only the name, and only on a record the answer already returns.
   */
  private async withCustomerName(store: SyncStore, entity: string, res: SyncPushResult): Promise<SyncPushResult> {
    const rec = res.serverRecord;
    if (entity !== 'visit' || !rec || !store.customerName || 'customerName' in rec) return res;
    if (typeof rec.customerId !== 'string') return res;
    return { ...res, serverRecord: { ...rec, customerName: await store.customerName(rec.customerId) } };
  }

  /**
   * §4.2d (B6d): every answer's visit or attendance record as the caller may see it — accepted, conflict, duplicate,
   * joining a visit — so a joint participant never gets the owner's place.
   */
  private async withoutPositions(store: SyncStore, entity: string, res: SyncPushResult): Promise<SyncPushResult> {
    if (!res.serverRecord || !store.limitPositions) return res;
    if (!(POSITION_ENTITIES as readonly string[]).includes(entity)) return res;
    return { ...res, serverRecord: await store.limitPositions(entity as PositionEntity, res.serverRecord) };
  }

  /** Security audit 3 V1: the record of a built-in entity, readable by the caller now (scope of its pull dataset)? */
  private async readableNow(store: SyncStore, actor: Actor, entity: string, id: string): Promise<boolean> {
    if (entity !== 'customer' && entity !== 'visit' && entity !== 'attendance') return true;
    if (!store.readableNow) return true;
    const gate = SYNC_PULL_GATES[DATASET_OF[entity]];
    const anyOf = (gate && actor.authz?.gates.get(gate)) || [];
    return store.readableNow(entity, id, anyOf);
  }

  /**
   * Security audit 3 V1: an answer that is not the caller's own accepted write (conflict, refusal, replay) carries the
   * record only while the caller may read it now; otherwise the same answer without `serverRecord` (the operation is
   * still settled; the phone's copy goes with the pull's tombstone or reset).
   */
  private async guardRecord(
    store: SyncStore,
    actor: Actor,
    entity: string,
    res: SyncPushResult,
  ): Promise<SyncPushResult> {
    if (!res.serverRecord || res.status === 'ACCEPTED') return res;
    const id = typeof res.serverRecord.id === 'string' ? res.serverRecord.id : null;
    if (id && (await this.readableNow(store, actor, entity, id))) return res;
    if (!id && entity !== 'customer' && entity !== 'visit' && entity !== 'attendance') return res;
    const { serverRecord: _drop, ...rest } = res;
    return rest;
  }

  /**
   * An operation that was applied before. With other content (P11-K43; no build of the app does this: a changed operation
   * gets a new id) it is no repetition: CONFLICT with the server's record, so the person sees it in the conflict list
   * and decides — "keep mine" sends the change under a new id. Never "already processed": the phone would close it and
   * the change would be gone.
   */
  private async duplicate(
    store: SyncStore,
    prior: ProcessedOp,
    who: { op: SyncOperation; actor: Actor; policy: PushPolicy | null },
  ): Promise<SyncPushResult> {
    const { operationId, entity, entityId, serverVersion } = prior;
    const other = this.isOther(prior.contentHash, who.actor, who.op);
    if (other)
      logger.warn(
        { tenantId: who.actor.tenantId, operationId, entity: who.op.entity, op: who.op.op, before: entity },
        'sync push: operation id used again with other content',
      );
    const h = store.handler?.(entity);
    // Security audit M1: the replay is still answered (the phone closes its operation), but the record comes back only
    // while the caller may read it now — module on, gate held, and the record visible to them (handler rule).
    // Security audit 3 V1: customers, visits and attendance days by the scope of their pull dataset, now
    const mayRead =
      !this.blockedBy(who.op, who.policy) &&
      !this.deniedBy(who.op, who.actor) &&
      (h
        ? !h.readable || (await h.readable(who.actor.userId, entityId))
        : await this.readableNow(store, who.actor, entity, entityId));
    const current = !mayRead
      ? null
      : h
        ? await h.get(entityId)
        : entity === 'customer'
          ? await store.getCustomer(entityId)
          : entity === 'visit'
            ? await store.getVisit(entityId)
            : await store.getAttendance(entityId);
    return {
      operationId,
      ...(other
        ? {
            status: 'CONFLICT' as const,
            error: {
              code: 'CONFLICT',
              message: 'This change was already saved with other content',
              details: { reason: 'OPERATION_ID_REUSED' },
            },
          }
        : { status: 'DUPLICATE_ALREADY_PROCESSED' as const }),
      ...(serverVersion === null ? {} : { serverVersion }),
      ...(current && !current.deletedAt ? { serverRecord: toClientRecord(current) } : {}),
    };
  }

  private payload<S extends z.ZodType>(schema: S, payload: unknown): z.output<S> {
    const r = schema.safeParse(payload);
    if (!r.success) {
      const i = r.error.issues[0];
      throw reject('VALIDATION_FAILED', `payload.${i?.path.join('.') ?? ''}: ${i?.message ?? 'invalid'}`);
    }
    return r.data;
  }

  /** Existing, visible, not deleted, owned by the caller, and at the version the client edited. */
  private checkExisting<R extends Row>(row: R | null, op: SyncOperation, isOwner: (r: R) => boolean): R {
    if (!row || row.deletedAt) throw reject('NOT_FOUND', 'Record not found');
    if (!isOwner(row)) throw reject('SCOPE_VIOLATION', 'Record is outside your scope');
    if (op.baseVersion !== row.version) {
      throw new OpOutcome({
        status: 'CONFLICT',
        serverVersion: row.version,
        serverRecord: toClientRecord(row),
        error: { code: 'CONFLICT', message: 'Record changed on server' },
      });
    }
    return row;
  }

  private async lostRace<R extends Row>(reload: () => Promise<R | null>): Promise<never> {
    const fresh = await reload();
    throw new OpOutcome({
      status: 'CONFLICT',
      ...(fresh ? { serverVersion: fresh.version, serverRecord: toClientRecord(fresh) } : {}),
      error: { code: 'CONFLICT', message: 'Record changed on server' },
    });
  }

  private async assertMaster(store: SyncStore, listKey: string, code: string | null | undefined, field: string) {
    if (code === null || code === undefined) return;
    if (!(await store.masterCodeExists(listKey, code)))
      throw reject('VALIDATION_FAILED', `${field}: unknown value "${code}"`);
  }

  /** Custom fields (Phase 6): validated through the store hook; a field error rejects the operation with its paths. */
  private async customData(
    store: SyncStore,
    values: Record<string, unknown> | undefined,
    existing: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    if (!store.prepareCustomData) return undefined;
    try {
      return await store.prepareCustomData('customer', values, existing);
    } catch (e) {
      if (e instanceof AppError && e.code === 'VALIDATION_FAILED') {
        const d = Array.isArray(e.details) ? (e.details as { path: string; code?: string }[]) : [];
        throw reject('VALIDATION_FAILED', d.map((x) => `${x.path}: ${x.code ?? 'invalid'}`).join('; ') || e.message);
      }
      throw e;
    }
  }

  private async apply(
    store: SyncStore,
    actor: Actor,
    op: SyncOperation,
    now: Date,
    skewMs: number | null,
  ): Promise<Row> {
    // Phase 9: entities owned by a module handler (attendance rules, corrections, leave, tasks, claims)
    const h = store.handler?.(op.entity);
    if (h)
      return h.apply({
        op,
        now,
        skewMs,
        actor: { tenantId: actor.tenantId, userId: actor.userId, permissions: actor.authz?.permissions ?? null },
      });
    switch (op.entity) {
      case 'customer':
        return this.applyCustomer(store, actor, op);
      case 'visit':
        return this.applyVisit(store, actor, op, now, skewMs);
      case 'attendance':
        return this.applyAttendance(store, actor, op, now);
      default:
        throw reject('FORBIDDEN', `${op.entity} is not supported here`);
    }
  }

  // ───────────────────────── customer ─────────────────────────
  private async applyCustomer(store: SyncStore, actor: Actor, op: SyncOperation): Promise<CustomerRow> {
    const owner = (r: CustomerRow) => r.assignedUserId === actor.userId;
    if (store.customerRules) return this.applyCustomerRules(store, store.customerRules, actor, op, owner);
    if (op.op === 'CREATE') {
      const p = this.payload(CustomerCreatePayload, op.payload);
      if (await store.getCustomer(op.entityId)) throw reject('DUPLICATE', 'Record already exists');
      await this.assertMaster(store, 'customer_category', p.category, 'category');
      // An app that does not send customData at all (older build) creates the customer without custom data: required
      // custom fields are enforced on the next edit that sends them (offline data is never lost — DECISIONS 2026-12-16).
      const customData = p.customData === undefined ? undefined : await this.customData(store, p.customData, {});
      const row = await store.createCustomer(
        {
          id: op.entityId,
          code: p.code ?? null,
          name: p.name,
          phone: p.phone ?? null,
          category: p.category ?? null,
          address: p.address ?? null,
          lat: p.lat ?? null,
          lng: p.lng ?? null,
          ...(customData ? { customData } : {}),
          assignedUserId: actor.userId,
        },
        actor.userId,
      );
      await this.record(store, op, 'customer.created', null, row);
      return row;
    }
    if (op.op === 'UPDATE') {
      const p = this.payload(CustomerUpdatePayload, op.payload);
      const before = this.checkExisting(await store.getCustomer(op.entityId), op, owner);
      await this.assertMaster(store, 'customer_category', p.category, 'category');
      // Legacy store (unit tests): the Phase 7 extras need the customer rules.
      const { customData: cd, contacts: _c, duplicateOverride: _d, pincode: _p, ...rest } = p;
      const customData = cd === undefined ? undefined : await this.customData(store, cd, before.customData ?? {});
      const patch = { ...rest, ...(customData ? { customData } : {}) };
      const after =
        (await store.updateCustomer(op.entityId, before.version, patch, actor.userId)) ??
        (await this.lostRace(() => store.getCustomer(op.entityId)));
      await this.record(store, op, 'customer.updated', before, after);
      return after;
    }
    if (op.op === 'DELETE') {
      const before = this.checkExisting(await store.getCustomer(op.entityId), op, owner);
      const after =
        (await store.updateCustomer(op.entityId, before.version, { deleted: true }, actor.userId)) ??
        (await this.lostRace(() => store.getCustomer(op.entityId)));
      await this.record(store, op, 'customer.deleted', before, after);
      return after;
    }
    throw reject('VALIDATION_FAILED', 'ACTION is not supported for customer');
  }

  /**
   * Phase 7 path (PHASE7_CONTRACT §4 / §11.0): the shared customer writer validates, checks duplicates (per-op
   * DUPLICATE_SUSPECTED with details.candidates; `duplicateOverride` creates anyway and queues a review), starts
   * verification per policy and writes contacts, assignment and field history. It throws before writing anything.
   */
  private async applyCustomerRules(
    store: SyncStore,
    rules: NonNullable<SyncStore['customerRules']>,
    actor: Actor,
    op: SyncOperation,
    owner: (r: CustomerRow) => boolean,
  ): Promise<CustomerRow> {
    const run = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        if (e instanceof AppError && e.code !== 'INTERNAL_ERROR') throw rejectFrom(e);
        throw e;
      }
    };
    if (op.op === 'CREATE') {
      const p = this.payload(CustomerCreatePayload, op.payload);
      if (await store.getCustomer(op.entityId)) throw reject('DUPLICATE', 'Record already exists');
      const row = await run(() => rules.create(op.entityId, p, actor.userId));
      await this.record(store, op, 'customer.created', null, row);
      return row;
    }
    if (op.op === 'UPDATE') {
      const p = this.payload(CustomerUpdatePayload, op.payload);
      const before = this.checkExisting(await store.getCustomer(op.entityId), op, owner);
      const after =
        (await run(() => rules.update(op.entityId, before.version, p, actor.userId))) ??
        (await this.lostRace(() => store.getCustomer(op.entityId)));
      await this.record(store, op, 'customer.updated', before, after);
      return after;
    }
    if (op.op === 'DELETE') {
      const before = this.checkExisting(await store.getCustomer(op.entityId), op, owner);
      const after =
        (await run(() => rules.remove(op.entityId, before.version, actor.userId))) ??
        (await this.lostRace(() => store.getCustomer(op.entityId)));
      await this.record(store, op, 'customer.deleted', before, after);
      return after;
    }
    throw reject('VALIDATION_FAILED', 'ACTION is not supported for customer');
  }

  // ───────────────────────── visit ─────────────────────────
  /** Phase 9 (§6.2): context of the visit execution rules, bound to this transaction (null = rules not wired). */
  private visitCtx(
    store: SyncStore,
    actor: Actor,
    op: SyncOperation,
    now: Date,
    skewMs: number | null,
  ): VisitHookCtx | null {
    const bound = store.visitRules?.() ?? null;
    return bound
      ? {
          tx: bound.tx,
          tenantId: bound.tenantId,
          actor: { userId: actor.userId, permissions: actor.authz?.permissions ?? null },
          op,
          now,
          skewMs,
          contentHash: this.hashOf(actor, op),
        }
      : null;
  }

  /**
   * P11-C49: an edit or action on a visit that was handed over to someone else since. Work done before the hand-over on
   * a visit nobody has started since takes it back and is applied as usual; everything else, also what the visit rules
   * refuse, is kept as a conflict record. Blocks that can be lifted stay blocks (the phone sends again).
   */
  private async applyVisit(
    store: SyncStore,
    actor: Actor,
    op: SyncOperation,
    now: Date,
    skewMs: number | null = null,
  ): Promise<VisitRow> {
    const own = (o: SyncOperation) => this.applyOwnVisit(store, actor, o, now, skewMs);
    const hc = this.visitCtx(store, actor, op, now, skewMs);
    const rules = store.visitRules?.()?.rules;
    if (!hc || !rules?.handedOver || !rules.takeBack || (op.op !== 'UPDATE' && op.op !== 'ACTION')) return own(op);
    const v = await store.getVisit(op.entityId);
    if (!v || v.deletedAt || v.userId === actor.userId) return own(op);
    const h = await rules.handedOver(hc, v);
    const wf = h && (await store.loadWorkflow('visit'));
    if (!h || !wf) return own(op);
    const { row, workedAt } = await rules.takeBack(hc, h, await this.workflowsOf(store, op.entityId, wf));
    try {
      return await own({ ...op, baseVersion: row.version });
    } catch (e) {
      const r: Pick<SyncPushResult, 'status' | 'error'> | null =
        e instanceof OpOutcome
          ? e.result
          : e instanceof AppError && e.code !== 'INTERNAL_ERROR'
            ? rejectFrom(e).result
            : // it would fail the same way for ever
              isUnstorableValue(e)
              ? { status: 'REJECTED', error: { code: 'VALIDATION_FAILED', message: 'Unreadable value' } }
              : null;
      if (!r?.error || (r.status !== 'REJECTED' && r.status !== 'CONFLICT')) throw e;
      const reason = r.error.details?.reason;
      throw new HandedOverOutcome(h, 'NOT_ACCEPTED', workedAt, {
        code: r.error.code,
        reason: typeof reason === 'string' ? reason : null,
      });
    }
  }

  private async applyOwnVisit(
    store: SyncStore,
    actor: Actor,
    op: SyncOperation,
    now: Date,
    skewMs: number | null = null,
  ): Promise<VisitRow> {
    const owner = (r: VisitRow) => r.userId === actor.userId;
    const bound = store.visitRules?.() ?? null;
    const hc = this.visitCtx(store, actor, op, now, skewMs);
    const raw = op.payload ?? {};
    const wf = await store.loadWorkflow('visit');
    if (!wf)
      throw new OpOutcome({
        status: 'RETRYABLE_FAILURE',
        error: { code: 'INTERNAL_ERROR', message: 'Visit workflow not configured' },
      });

    if (op.op === 'CREATE') {
      const p = this.payload(VisitCreatePayload, op.payload);
      if (await store.getVisit(op.entityId)) throw reject('DUPLICATE', 'Record already exists');
      const customer = await store.getCustomer(p.customerId);
      if (!customer || customer.deletedAt) throw reject('NOT_FOUND', 'Customer not found');
      // Review M11: the caller's own customer, one inside their customer scope (territory / team), or one on a beat
      // assigned to them on the planned day.
      if (customer.assignedUserId !== actor.userId && !(await store.canVisitCustomer?.(p.customerId, p.plannedDate)))
        throw reject('SCOPE_VIOLATION', 'Customer is outside your scope');
      const firstOpen = wf.definition.states.find((s) => s.category === 'OPEN');
      if (!firstOpen) throw reject('INVALID_TRANSITION', 'Visit workflow has no initial state');
      let initial = firstOpen;
      if (p.status && p.status !== firstOpen.code) {
        // Phase 7: another entry state (OPEN, no transition leads to it), e.g. an unplanned visit
        const target = new Set(wf.definition.transitions.map((t) => t.to));
        const st = wf.definition.states.find((s) => s.code === p.status);
        if (!st || st.category !== 'OPEN' || target.has(st.code))
          throw reject('INVALID_TRANSITION', `A visit cannot start in ${p.status}`);
        if (actor.authz && !actor.authz.permissions.has(PERM.visitUnplanned))
          throw reject('FORBIDDEN', 'You may not add unplanned visits', { permission: PERM.visitUnplanned });
        initial = st;
      }
      const row = await store.createVisit(
        {
          id: op.entityId,
          customerId: p.customerId,
          userId: actor.userId,
          plannedDate: p.plannedDate,
          // No position given (unplanned visit) → no stop number, not stop 0
          sequence: p.sequence ?? null,
          status: initial.code,
          outcome: null,
          notes: p.notes ?? null,
          missedReason: null,
          checkInAt: null,
          checkInLat: null,
          checkInLng: null,
          completedAt: null,
        },
        wf.version,
        actor.userId,
      );
      const created = bound && hc ? await bound.rules.created(hc, row, raw, initial.code !== firstOpen.code) : row;
      await this.record(store, op, 'visit.created', null, created);
      return created;
    }
    if (op.op === 'UPDATE') {
      const p = this.payload(VisitUpdatePayload, op.payload);
      const before = this.checkExisting(await store.getVisit(op.entityId), op, owner);
      if (p.status !== undefined && p.status !== before.status) {
        throw reject('INVALID_TRANSITION', 'Status changes require an ACTION (workflow transition)');
      }
      await this.assertMaster(store, 'visit_outcome', p.outcome, 'outcome');
      const patch = { notes: p.notes, outcome: p.outcome, sequence: p.sequence };
      const after =
        (await store.updateVisit(op.entityId, before.version, stripUndefined(patch), actor.userId)) ??
        (await this.lostRace(() => store.getVisit(op.entityId)));
      await this.record(store, op, 'visit.updated', before, after);
      return after;
    }
    if (op.op === 'ACTION') {
      if (!op.action) throw reject('VALIDATION_FAILED', 'action is required for ACTION');
      const p = this.payload(VisitActionPayload, op.payload);
      // Phase 9: technical actions (join / leave_joint) change no workflow state
      if (bound && hc) {
        const tech = await bound.rules.technical(hc);
        if (tech) return tech;
      }
      const before = this.checkExisting(await store.getVisit(op.entityId), op, owner);
      const workflows = await this.workflowsOf(store, op.entityId, wf);
      const found = visitTransition(workflows, before.status, op.action);
      const t = found?.transition;
      // the phone names the state as the newest version calls it; the action decides which one that is for this visit
      const renamed =
        found?.version !== wf.version &&
        wf.definition.transitions.some((x) => x.action === op.action && x.to === p.status);
      if (!found || !t || (p.status !== undefined && p.status !== t.to && !renamed)) {
        throw reject('INVALID_TRANSITION', `${before.status} → ${p.status ?? op.action} is not allowed`);
      }
      const moved = found.version !== workflows.own.version;
      await this.assertMaster(store, 'visit_outcome', p.outcome, 'outcome');
      await this.assertMaster(store, 'missed_reason', p.missedReason, 'missedReason');
      // Phase 8: a missed reason whose master metadata says remarkRequired (seed: OTHER) needs a remark.
      if (p.missedReason && store.masterMetadata) {
        const meta = await store.masterMetadata('missed_reason', p.missedReason);
        if (meta?.remarkRequired === true && !(p.notes ?? p.comment)?.trim())
          throw reject('VALIDATION_FAILED', 'Add a remark for this reason', {
            issues: [{ path: 'payload.notes', code: 'REMARK_REQUIRED', params: { reason: p.missedReason } }],
          });
      }
      // Phase 7 engine rules on the visit workflow: transition permissions, guard, gps / comment evidence.
      if (t.permissions?.length && actor.authz && !t.permissions.some((k) => actor.authz!.permissions.has(k)))
        throw reject('FORBIDDEN', 'You may not run this action', {
          permission: t.permissions[0],
          anyOf: t.permissions,
        });
      if (t.guard !== undefined) {
        const settings = await store.getSettings();
        const today = todayIn(settings.timezone, now);
        let ok = false;
        try {
          const v = applyLogic(
            t.guard,
            {
              record: toClientRecord(before),
              state: before.status,
              actor: { id: actor.userId },
              today,
              $ctx: exprContext({
                userId: actor.userId,
                state: before.status,
                entityKey: 'visit',
                recordId: before.id,
              }),
            },
            { today },
          );
          ok = !!v && !(Array.isArray(v) && v.length === 0);
        } catch {
          ok = false;
        }
        if (!ok)
          throw reject('INVALID_TRANSITION', 'The conditions for this action are not met', { reason: 'GUARD_FAILED' });
      }
      const missing: string[] = [];
      const lat = p.lat ?? p.checkInLat;
      const lng = p.lng ?? p.checkInLng;
      if (t.evidence?.gps && (lat == null || lng == null)) missing.push('gps');
      if ((t.evidence?.comment || t.reasonRequired) && !(p.comment ?? p.notes)) missing.push('comment');
      if (missing.length) throw reject('EVIDENCE_REQUIRED', 'Add the required evidence', { missing });
      const category = categoryOf(found.definition, t.to);
      const patch: Record<string, unknown> = {
        status: t.to,
        // code and version always fit together
        workflowVersion: moved ? found.version : undefined,
        notes: p.notes ?? (p.comment !== undefined ? p.comment : undefined),
        outcome: p.outcome,
        missedReason: p.missedReason,
      };
      // Server time wins: lifecycle timestamps follow the target state's category (data-driven, not state names).
      // Review M12: GPS evidence is kept for every transition — check-in fields when entering IN_PROGRESS, check-out
      // fields otherwise (a DONE / MISSED with evidence.gps no longer drops it).
      if (category === 'IN_PROGRESS') {
        Object.assign(patch, { checkInAt: now.toISOString(), checkInLat: lat, checkInLng: lng });
      } else if (lat != null && lng != null) {
        Object.assign(patch, { checkOutAt: now.toISOString(), checkOutLat: lat, checkOutLng: lng });
      }
      if (category === 'DONE') patch.completedAt = now.toISOString();
      const ref = {
        from: t.from,
        to: t.to,
        action: t.action,
        evidence: t.evidence,
        // P9-B4: state hooks + transition side effects of the visit workflow (run by the visit rules)
        effects: orderedEffects(found.definition, t.from, t.to, t, true),
      };
      if (bound && hc) Object.assign(patch, await bound.rules.beforeTransition(hc, before, ref, category, raw));
      let after =
        (await store.updateVisit(op.entityId, before.version, stripUndefined(patch), actor.userId)) ??
        (await this.lostRace(() => store.getVisit(op.entityId)));
      if (bound && hc) after = await bound.rules.afterTransition(hc, before, after, ref, category, raw);
      await store.visitTransitioned?.(before, after, category, t.action);
      const versions = { workflowVersion: { from: workflows.own.version, to: found.version } };
      await this.record(store, op, `visit.${op.action}`, before, after, moved ? versions : {});
      return after;
    }
    throw reject('FORBIDDEN', 'Visits cannot be deleted; use a workflow action');
  }

  /** The workflow version the visit runs in and the newest one (test stores know only one). */
  private async workflowsOf(
    store: SyncStore,
    visitId: string,
    newest: VisitWorkflows['newest'],
  ): Promise<VisitWorkflows> {
    return (await store.workflowsOfVisit?.(visitId, newest)) ?? { own: newest, newest };
  }

  // ───────────────────────── attendance ─────────────────────────
  private async applyAttendance(store: SyncStore, actor: Actor, op: SyncOperation, now: Date): Promise<AttendanceRow> {
    const owner = (r: AttendanceRow) => r.userId === actor.userId;
    const settings = await store.getSettings();
    const offlineMs = now.getTime() - Date.parse(op.clientTime);
    if (!settings.policies.allowOfflineAttendance && offlineMs > this.config.SYNC_OFFLINE_THRESHOLD_SECONDS * 1000) {
      throw blocked('Offline attendance is not allowed by your organization policy', { reason: 'OFFLINE_NOT_ALLOWED' });
    }
    if (op.op === 'CREATE') {
      const p = this.payload(AttendanceCreatePayload, op.payload);
      if (p.date > todayIn(settings.timezone, now))
        throw reject('VALIDATION_FAILED', 'payload.date: cannot be in the future');
      if (await store.getAttendance(op.entityId)) throw reject('DUPLICATE', 'Record already exists');
      if (await store.findAttendanceByDate(actor.userId, p.date))
        throw reject('DUPLICATE', 'Attendance already marked for this date');
      const row = await store.createAttendance(
        {
          id: op.entityId,
          userId: actor.userId,
          date: p.date,
          checkInAt: now.toISOString(),
          checkInLat: p.checkInLat ?? null,
          checkInLng: p.checkInLng ?? null,
          checkOutAt: null,
          checkOutLat: null,
          checkOutLng: null,
        },
        actor.userId,
      );
      await this.record(store, op, 'attendance.check_in', null, row);
      return row;
    }
    if (op.op === 'UPDATE') {
      const p = this.payload(AttendanceUpdatePayload, op.payload);
      const before = this.checkExisting(await store.getAttendance(op.entityId), op, owner);
      if (!p.checkOut) throw reject('VALIDATION_FAILED', 'payload.checkOut: must be true');
      if (before.checkOutAt) throw reject('INVALID_TRANSITION', 'Already checked out');
      const after =
        (await store.updateAttendance(
          op.entityId,
          before.version,
          stripUndefined({ checkOutAt: now.toISOString(), checkOutLat: p.checkOutLat, checkOutLng: p.checkOutLng }),
          actor.userId,
        )) ?? (await this.lostRace(() => store.getAttendance(op.entityId)));
      await this.record(store, op, 'attendance.check_out', before, after);
      return after;
    }
    throw reject('FORBIDDEN', `${op.op} is not supported for attendance`);
  }

  private async record(
    store: SyncStore,
    op: SyncOperation,
    action: string,
    before: Row | null,
    after: Row,
    more: Record<string, unknown> = {},
  ) {
    const metadata = { ...more, operationId: op.operationId, clientTime: op.clientTime, source: 'mobile_sync' };
    await store.audit({
      action,
      entity: op.entity,
      entityId: op.entityId,
      before: before ? toClientRecord(before) : undefined,
      after: toClientRecord(after),
      metadata,
    });
    await store.outbox({
      aggregateType: op.entity,
      aggregateId: op.entityId,
      eventType: action,
      payload: { version: after.version, ...metadata },
    });
  }
}

function categoryOf(def: WorkflowDefinition, code: string) {
  return def.states.find((s) => s.code === code)?.category ?? null;
}

function stripUndefined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** What the phone sent. Not in it: `baseVersion` (moved on when an earlier change is accepted) and `clientTime`. */
const sentBy = (actor: Actor, op: SyncOperation) => ({
  tenantId: actor.tenantId,
  userId: actor.userId,
  kind: 'SYNC_OPERATION' as const,
  clientId: op.operationId,
  content: [op.entity, op.entityId, op.op, op.action ?? null, op.payload],
});
/** SEC9-L7: an operation id someone else already used — rejected, nothing of their record revealed. */
const foreign = (p: { userId?: string }, userId: string) => !!p.userId && p.userId !== userId;
const foreignDuplicate = (operationId: string): SyncPushResult => ({
  operationId,
  status: 'REJECTED',
  error: { code: 'DUPLICATE', message: 'Record already exists' },
});
