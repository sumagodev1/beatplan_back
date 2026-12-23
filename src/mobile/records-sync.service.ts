import { createHash } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { RequestContext } from '../common/context/request-context.js';
import { type AuthContext, systemActor } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import {
  EntityRecordCreatePayload,
  EntityRecordTransitionPayload,
  EntityRecordUpdatePayload,
  FormSubmissionCreatePayload,
} from '../contracts/sync-payloads.js';
import { EntityRecordsService } from '../entities/entity-records.service.js';
import { entityPermissionKey } from '../entities/entity-permissions.js';
import { FormNotVisible, FormsService } from '../forms/forms.service.js';
import { type EntityRecord, Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { ScopeService } from '../rbac/scope.service.js';
import { SyncHandlerRegistry } from '../sync/sync-handlers.js';
import { COMMITTED } from '../sync/sync-pull.service.js';
import { blocked, conflictWith, reject } from '../sync/sync-outcome.js';
import { rejectFrom } from '../sync/sync-push.service.js';
import type { SyncHandlerContext, SyncHandlerRow } from '../sync/sync.types.js';
import { PullProviders } from '../sync/visit-events.js';
import { WorkflowRuntimeService } from '../workflows/workflow-runtime.service.js';

/** Pull window of offline records (PHASE10_CONTRACT §7.3): changed in the last 90 days, newest 5 000 per entity. */
export const RECORDS_PULL_DAYS = 90;
export const RECORDS_PULL_PER_ENTITY = 5000;

type Authz = { permissions: ReadonlySet<string> };

function parse<S extends z.ZodType>(schema: S, payload: unknown): z.output<S> {
  const r = schema.safeParse(payload);
  if (!r.success) {
    const i = r.error.issues[0];
    throw reject('VALIDATION_FAILED', `payload.${i?.path.join('.') ?? ''}: ${i?.message ?? 'invalid'}`);
  }
  return r.data;
}
const reasonOf = (e: AppError) =>
  e.details && typeof e.details === 'object' && !Array.isArray(e.details)
    ? (e.details as { reason?: unknown }).reason
    : undefined;

/**
 * Phase 10 (PHASE10_CONTRACT §7.3, module B3): offline custom records and standalone form submissions on the phone.
 * Sync entities `entity_record` (CREATE / UPDATE / ACTION transition) and `form_submission` (CREATE) run the very
 * web services inside the operation's transaction (validation by the shared form engine + AJV, approval rules,
 * evidence, scope, audit, outbox); pull dataset `entity_records` = records the caller owns or created of entities
 * marked `mobileOffline`, changed in the last 90 days, newest 5 000 per entity, tombstones for the rest.
 */
@Injectable()
export class RecordsSyncService implements OnModuleInit {
  constructor(
    private readonly records: EntityRecordsService,
    private readonly workflow: WorkflowRuntimeService,
    private readonly forms: FormsService,
    private readonly scope: ScopeService,
    private readonly registry: SyncHandlerRegistry,
    private readonly pull: PullProviders,
  ) {}

  onModuleInit(): void {
    this.registry.register('entity_record', {
      get: async (tx, id) => {
        const r = await tx.entityRecord.findUnique({ where: { id } });
        return r ? this.row(r) : null;
      },
      // security audit M1: a replay returns the record only while the caller reads it on the web (view + scope)
      readable: async (tx, userId, id) => {
        const r = await tx.entityRecord.findUnique({ where: { id }, select: { entityKey: true, tenantId: true } });
        if (!r) return false;
        const rows = await tx.$queryRaw<{ id: string }[]>`
          SELECT r.id::text FROM entity_records r WHERE r.id = ${id}::uuid AND r.deleted_at IS NULL
             AND ${await this.records.visibleAmong(tx, systemActor(r.tenantId, userId), [r.entityKey], 'view')}`;
        return rows.length > 0;
      },
      apply: (tx, c) => this.applyRecord(tx, c),
    });
    this.registry.register('form_submission', {
      get: async (tx, id) => {
        const s = await tx.formSubmission.findUnique({ where: { id } });
        return s ? this.submissionRow(s) : null;
      },
      readable: async (tx, userId, id) =>
        !!(await tx.formSubmission.findFirst({ where: { id, submittedBy: userId }, select: { id: true } })),
      apply: (tx, c) => this.applySubmission(tx, c),
    });
    this.pull.provide(
      'entity_records',
      (tx, auth, pos, take) => this.pullRecords(tx, auth, pos, take),
      // review H4: the cursor is bound to the entities delivered (offline + viewable): turning mobileOffline on or
      // granting entity.<key>.view gives resetRequired, so records written before reach the phone
      async (tx) =>
        'e:' +
        createHash('sha256')
          .update((await this.deliveredKeys(tx)).join(','))
          .digest('base64url')
          .slice(0, 16),
    );
  }

  private row(r: EntityRecord): SyncHandlerRow {
    return { ...this.records.view(r), deletedAt: r.deletedAt?.toISOString() ?? null };
  }
  private submissionRow(s: {
    id: string;
    formKey: string;
    formVersion: number;
    entityKey: string | null;
    recordId: string | null;
    customerId: string | null;
    data: unknown;
    submittedBy: string;
    createdAt: Date;
  }): SyncHandlerRow {
    return {
      id: s.id,
      version: 1,
      formKey: s.formKey,
      formVersion: s.formVersion,
      entityKey: s.entityKey,
      recordId: s.recordId,
      customerId: s.customerId,
      values: s.data && typeof s.data === 'object' ? s.data : {},
      submittedBy: s.submittedBy,
      createdAt: s.createdAt.toISOString(),
    };
  }

  private actor(c: SyncHandlerContext): { auth: AuthContext; authz: Authz } {
    return {
      auth: systemActor(c.actor.tenantId, c.actor.userId),
      authz: { permissions: c.actor.permissions ?? new Set<string>() },
    };
  }

  /** entity.<key>.<action> (with its channel) — missing → BLOCKED_BY_POLICY (kept on the phone, liftable). */
  private async need(auth: AuthContext, authz: Authz, key: string, action: 'create' | 'update' | 'view') {
    try {
      return await this.records.need(auth, authz, key, action);
    } catch (e) {
      if (e instanceof AppError && (e.code === 'FORBIDDEN' || e.code === 'CHANNEL_NOT_ALLOWED'))
        throw blocked('You do not have access to this function', { permission: entityPermissionKey(key, action) });
      throw e;
    }
  }

  /** The record's current copy (visible to the caller by the service's own check) as a CONFLICT with the server. */
  private async conflict(tx: Tx, id: string): Promise<never> {
    const fresh = await tx.entityRecord.findUnique({ where: { id } });
    throw conflictWith(fresh?.version, fresh ? this.records.view(fresh) : undefined);
  }

  private async applyRecord(tx: Tx, c: SyncHandlerContext): Promise<SyncHandlerRow> {
    const { op } = c;
    const { auth, authz } = this.actor(c);
    if (op.op === 'CREATE') {
      const p = parse(EntityRecordCreatePayload, op.payload);
      if (await tx.entityRecord.findUnique({ where: { id: op.entityId }, select: { id: true } }))
        throw reject('DUPLICATE', 'Record already exists');
      const perm = await this.need(auth, authz, p.entityKey, 'create');
      const pub = await this.records.published(tx, p.entityKey);
      const r = await this.records.createIn(
        tx,
        auth,
        authz,
        pub,
        this.scope.visible(auth, perm),
        { data: p.data, nodeId: p.nodeId ?? null, ownerUserId: p.ownerUserId ?? null },
        { id: op.entityId, offline: true },
      );
      return this.row(r);
    }
    if (op.op === 'DELETE') throw reject('VALIDATION_FAILED', 'Records are deleted on the web');
    const cur = await tx.entityRecord.findUnique({ where: { id: op.entityId } });
    if (!cur || cur.deletedAt) throw reject('NOT_FOUND', 'Record not found');
    if (op.baseVersion === null) throw reject('VALIDATION_FAILED', 'baseVersion: required');
    if (op.op === 'UPDATE') {
      const p = parse(EntityRecordUpdatePayload, op.payload);
      const perm = await this.need(auth, authz, cur.entityKey, 'update');
      const pub = await this.records.published(tx, cur.entityKey);
      try {
        const r = await this.records.updateIn(
          tx,
          auth,
          authz,
          pub,
          this.scope.visible(auth, perm),
          op.entityId,
          {
            data: p.data,
            ...(p.nodeId !== undefined ? { nodeId: p.nodeId } : {}),
            ...(p.ownerUserId !== undefined ? { ownerUserId: p.ownerUserId } : {}),
            version: op.baseVersion,
          },
          { offline: true },
        );
        return this.row(r);
      } catch (e) {
        // stale copy or a record waiting for an approval: the server copy wins, visibly (Conflict Manager)
        if (e instanceof AppError && e.code === 'CONFLICT' && reasonOf(e) !== 'RECORD_LOCKED')
          return this.conflict(tx, op.entityId);
        throw e;
      }
    }
    // ACTION transition
    if (op.action !== 'transition') throw reject('VALIDATION_FAILED', `action: unknown "${op.action ?? ''}"`);
    const p = parse(EntityRecordTransitionPayload, op.payload);
    try {
      await this.workflow.transitionIn(tx, auth, authz, cur.entityKey, op.entityId, {
        transition: p.transitionKey,
        operationId: op.operationId,
        version: op.baseVersion,
        comment: p.comment,
        evidence: p.evidence,
        formValues: p.formValues,
      });
      // APPLIED → the new state; an approval rule → ACCEPTED with the state kept and pendingApprovalRequestId set
      return this.row(await tx.entityRecord.findUniqueOrThrow({ where: { id: op.entityId } }));
    } catch (e) {
      if (!(e instanceof AppError)) throw e;
      const reason = reasonOf(e);
      if (e.code === 'CONFLICT' && (reason === 'VERSION_CONFLICT' || reason === 'PENDING_APPROVAL'))
        return this.conflict(tx, op.entityId);
      if (e.code === 'FORBIDDEN') {
        const perm = (e.details as { permission?: unknown } | undefined)?.permission;
        const first: unknown = Array.isArray(perm) ? perm[0] : perm;
        throw blocked('You may not run this action', {
          ...(typeof first === 'string' ? { permission: first } : {}),
          ...(typeof reason === 'string' ? { reason } : {}),
        });
      }
      if (e.code === 'EVIDENCE_REQUIRED') {
        const d = (e.details ?? {}) as { missing?: string[] };
        throw reject('EVIDENCE_REQUIRED', e.message, { missing: d.missing ?? [] });
      }
      throw rejectFrom(e);
    }
  }

  private async applySubmission(tx: Tx, c: SyncHandlerContext): Promise<SyncHandlerRow> {
    const { op } = c;
    if (op.op !== 'CREATE') throw reject('VALIDATION_FAILED', 'A form submission is only created');
    const p = parse(FormSubmissionCreatePayload, op.payload);
    const { auth, authz } = this.actor(c);
    if (await tx.formSubmission.findUnique({ where: { id: op.entityId }, select: { id: true } }))
      throw reject('DUPLICATE', 'Record already exists');
    try {
      await this.forms.submitIn(
        tx,
        auth,
        authz,
        p.formKey,
        {
          operationId: op.operationId,
          formVersion: p.formVersion,
          values: p.values,
          recordId: p.context?.recordId ?? null,
          customerId: p.context?.customerId ?? null,
          clientTime: op.clientTime,
        },
        undefined,
        { id: op.entityId },
      );
    } catch (e) {
      // review M6: the form (or the version filled offline) was withdrawn → sending again can never succeed; a form
      // the person cannot open right now (view permission of its entity missing) stays queued, it may come back
      if (e instanceof FormNotVisible)
        throw blocked('You cannot open this form right now', { reason: 'FORM_NOT_VISIBLE' });
      const reason = e instanceof AppError ? (e.details as { reason?: string } | undefined)?.reason : undefined;
      if (
        e instanceof AppError &&
        e.code === 'NOT_FOUND' &&
        (reason === 'FORM_WITHDRAWN' || reason === 'FORM_VERSION_GONE')
      )
        throw reject('CONFLICT', 'This form is no longer available', { reason: 'STALE_VERSION' });
      throw e;
    }
    return this.submissionRow(await tx.formSubmission.findUniqueOrThrow({ where: { id: op.entityId } }));
  }

  /**
   * Pull dataset `entity_records` (commit-ordered cursor on sync_xid): every record the caller owns, created or owned
   * before (departures); live when its entity is ACTIVE with `mobileOffline`, the caller holds entity.<key>.view and
   * the record is visible under its data scope (the web rule, SEC L3), it is not deleted, changed in
   * the last 90 days and among the newest 5 000 of that entity — anything else is a tombstone (scope / setting
   * change, deletion, ageing out).
   */
  /** Keys of ACTIVE entities marked mobileOffline whose view permission the caller holds, sorted. */
  private async deliveredKeys(tx: Tx): Promise<string[]> {
    const held = RequestContext.get()?.scopes;
    const offline = await tx.$queryRaw<{ key: string }[]>`
      SELECT e.key FROM dynamic_entities e
        JOIN dynamic_entity_versions v ON v.entity_key = e.key AND v.version = e.published_version
       WHERE e.status = 'ACTIVE' AND (v.definition ->> 'mobileOffline') = 'true'
       ORDER BY e.key`;
    return offline.map((o) => o.key).filter((k) => held?.has(entityPermissionKey(k, 'view')));
  }

  private async pullRecords(tx: Tx, auth: AuthContext, pos: { x: string; id: string } | null, take: number) {
    const keys = await this.deliveredKeys(tx);
    const after = pos
      ? Prisma.sql`AND (r.sync_xid > ${pos.x}::bigint OR (r.sync_xid = ${pos.x}::bigint AND r.id > ${pos.id}::uuid))`
      : Prisma.empty;
    const live = keys.length
      ? Prisma.sql`r.id IN (SELECT w.id FROM unnest(${keys}::text[]) k(key), LATERAL (
            SELECT x.id FROM entity_records x
             WHERE x.entity_key = k.key AND x.deleted_at IS NULL
               AND (x.owner_user_id = ${auth.userId}::uuid OR x.created_by = ${auth.userId}::uuid)
               AND x.updated_at >= now() - make_interval(days => ${RECORDS_PULL_DAYS})
             ORDER BY x.updated_at DESC, x.id DESC LIMIT ${RECORDS_PULL_PER_ENTITY}) w)
          -- security audit L3: the phone follows the web — still visible under entity.<key>.view + its data scope
          AND ${await this.records.visibleAmong(tx, auth, keys, 'view')}`
      : Prisma.sql`FALSE`;
    const rows = await tx.$queryRaw<{ id: string; x: string; version: number; live: boolean }[]>`
      SELECT r.id::text, r.sync_xid::text AS x, r.version, (${live}) AS live
        FROM entity_records r
       WHERE r.tenant_id = ${auth.tenantId}::uuid
         AND (r.owner_user_id = ${auth.userId}::uuid OR r.created_by = ${auth.userId}::uuid
              -- review M1: owned before, reassigned away → its tombstone (the owner change moved sync_xid)
              OR EXISTS (SELECT 1 FROM entity_record_departures d
                          WHERE d.tenant_id = r.tenant_id AND d.user_id = ${auth.userId}::uuid AND d.record_id = r.id))
         AND r.sync_xid < ${COMMITTED} ${after}
       ORDER BY r.sync_xid, r.id LIMIT ${take}`;
    const liveIds = rows.filter((r) => r.live).map((r) => r.id);
    const list = liveIds.length ? await tx.entityRecord.findMany({ where: { id: { in: liveIds } } }) : [];
    const byId = new Map(list.map((r) => [r.id, r]));
    return rows.map((r) => {
      const rec = r.live ? byId.get(r.id) : undefined;
      return {
        entity: 'entity_record',
        id: r.id,
        version: rec?.version ?? r.version,
        deleted: !rec,
        x: r.x,
        ...(rec ? { record: this.records.view(rec) } : {}),
      };
    });
  }
}
