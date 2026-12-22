import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { WorkflowCreateRequest, WorkflowPublishRequest, WorkflowUpdateRequest } from '../contracts/workflows.js';
import type { Prisma, WorkflowDefinition, WorkflowDraft } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PermissionCatalogueService } from '../rbac/catalogue.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { CORE_WORKFLOWS, coreWorkflowIssues, liveStatesOf } from './core-workflows.js';
import { parseWorkflow, type WorkflowIssue, workflowDiff, workflowIssues, type WorkflowSpec } from './workflow-spec.js';

type In<T extends z.ZodType> = z.output<T>;
const labels = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, string>) : {});
const conflict = (current: number) =>
  new AppError('CONFLICT', 'The workflow was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });

export const WORKFLOW_LIMIT_KEY = 'max_workflows';
/**
 * The mobile visit workflow runs in the sync push (Phase 7): transition permissions, guards, gps / comment evidence and
 * reasonRequired apply there. Side effects, approvals, rejectTo, state hooks and photo / signature / form evidence
 * need the field-execution work of Phase 9 and are refused on it with NOT_SUPPORTED_FOR_VISIT.
 */
export const VISIT_WORKFLOW_KEY = 'visit';
const ENGINE_ONLY_FIELDS = ['sideEffects', 'approvalRule', 'rejectTo'] as const;
const VISIT_EVIDENCE_LATER = ['photo', 'signature', 'form'] as const;
const lock = (tenantId: string, key: string) => `workflow:${tenantId}:${key}`;

/** Extra publish-time reference checks registered by the approval engine (approval rule keys). */
export type WorkflowReferenceCheck = (tx: Tx, spec: WorkflowSpec) => Promise<WorkflowIssue[]>;

/**
 * Workflow studio (PHASE6_CONTRACT §4): a draft per workflow key, published as immutable versions
 * (workflow_definitions rows; the current one is_published). Records stay on the version they started with.
 */
@Injectable()
export class WorkflowStudioService {
  private extraChecks: WorkflowReferenceCheck[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly config: TenantConfigService,
    private readonly catalogue: PermissionCatalogueService,
    private readonly entitlements: EntitlementService,
  ) {}

  registerCheck(check: WorkflowReferenceCheck): void {
    this.extraChecks.push(check);
  }

  private async state(tx: Tx, key: string) {
    const [versions, draft] = await Promise.all([
      tx.workflowDefinition.findMany({ where: { key }, orderBy: { version: 'desc' } }),
      tx.workflowDraft.findFirst({ where: { key } }),
    ]);
    return { versions, draft, current: versions.find((v) => v.isPublished) ?? null };
  }

  /** Entities whose PUBLISHED definition follows each workflow (L3; a draft reference is not a use yet). */
  private async usedBy(tx: Tx): Promise<Map<string, string[]>> {
    const rows = await tx.$queryRaw<{ key: string; wf: string }[]>`
      SELECT e.key, v.definition->>'workflowKey' AS wf
        FROM dynamic_entities e JOIN dynamic_entity_versions v ON v.entity_key = e.key AND v.version = e.published_version
       WHERE v.definition->>'workflowKey' IS NOT NULL`;
    const m = new Map<string, string[]>();
    for (const r of rows) m.set(r.wf, [...(m.get(r.wf) ?? []), r.key]);
    return m;
  }

  private summary(
    key: string,
    current: WorkflowDefinition | null,
    draft: WorkflowDraft | null,
    usedBy: string[],
    updatedAt: Date,
  ) {
    const def = parseWorkflow(draft?.definition ?? current?.definition);
    return {
      key,
      labels: labels(draft?.labels ?? current?.labels),
      publishedVersion: current?.version ?? null,
      hasDraftChanges: draft?.dirty ?? false,
      version: draft?.version ?? 0,
      stateCount: def?.states.length ?? 0,
      usedBy,
      updatedAt: updatedAt.toISOString(),
    };
  }

  async list(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const [current, drafts, used] = await Promise.all([
        tx.workflowDefinition.findMany({ where: { isPublished: true } }),
        tx.workflowDraft.findMany(),
        this.usedBy(tx),
      ]);
      const keys = [...new Set([...current.map((c) => c.key), ...drafts.map((d) => d.key)])].sort();
      return keys.map((k) => {
        const c = current.find((x) => x.key === k) ?? null;
        const d = drafts.find((x) => x.key === k) ?? null;
        return this.summary(k, c, d, used.get(k) ?? [], d?.updatedAt ?? c?.createdAt ?? new Date());
      });
    });
  }

  async get(auth: AuthContext, key: string) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.detail(tx, key));
  }

  private async detail(tx: Tx, key: string) {
    const { versions, draft, current } = await this.state(tx, key);
    if (!versions.length && !draft) throw new AppError('NOT_FOUND', 'Workflow not found');
    const used = await this.usedBy(tx);
    return {
      ...this.summary(key, current, draft, used.get(key) ?? [], draft?.updatedAt ?? current?.createdAt ?? new Date()),
      draft: draft ? parseWorkflow(draft.definition) : null,
      published: current ? parseWorkflow(current.definition) : null,
      versions: versions.map((v) => ({
        version: v.version,
        publishedAt: v.createdAt.toISOString(),
        publishedBy: v.publishedBy,
        reason: v.reason,
      })),
    };
  }

  /**
   * Engine checks + references (permission keys of this organization, published forms, approval rules); webhook side
   * effects need the endpoint registry (Phase 12: refused until then); the visit workflow keeps the Phase 1 shape.
   */
  async checkOrThrow(tx: Tx, key: string, spec: WorkflowSpec, prefix = 'definition'): Promise<void> {
    const issues = workflowIssues(spec, { openEntryStates: key === VISIT_WORKFLOW_KEY });
    const cat = await this.catalogue.loadTx(tx);
    for (const [i, st] of spec.states.entries()) {
      for (const on of ['onEnter', 'onExit'] as const) {
        if (st[on] === undefined) continue;
        if (key === VISIT_WORKFLOW_KEY) {
          issues.push({ path: `states.${i}.${on}`, code: 'NOT_SUPPORTED_FOR_VISIT', params: { untilPhase: 9 } });
          continue;
        }
        for (const [j, e] of (st[on] ?? []).entries())
          if (e.type === 'webhook')
            issues.push({ path: `states.${i}.${on}.${j}`, code: 'WEBHOOK_NOT_AVAILABLE', params: { untilPhase: 12 } });
      }
    }
    for (const [i, t] of spec.transitions.entries()) {
      if (key === VISIT_WORKFLOW_KEY) {
        for (const f of ENGINE_ONLY_FIELDS) {
          if (t[f] !== undefined)
            issues.push({ path: `transitions.${i}.${f}`, code: 'NOT_SUPPORTED_FOR_VISIT', params: { untilPhase: 9 } });
        }
        for (const f of VISIT_EVIDENCE_LATER) {
          if (t.evidence?.[f])
            issues.push({
              path: `transitions.${i}.evidence.${f}`,
              code: 'NOT_SUPPORTED_FOR_VISIT',
              params: { untilPhase: 9 },
            });
        }
      }
      for (const [j, e] of (t.sideEffects ?? []).entries()) {
        if (e.type === 'webhook')
          issues.push({
            path: `transitions.${i}.sideEffects.${j}`,
            code: 'WEBHOOK_NOT_AVAILABLE',
            params: { untilPhase: 12 },
          });
      }
      for (const [j, p] of (t.permissions ?? []).entries()) {
        if (!cat.byKey.has(p))
          issues.push({ path: `transitions.${i}.permissions.${j}`, code: 'UNKNOWN_PERMISSION', params: { key: p } });
      }
      const form = t.evidence?.form;
      if (form && !(await tx.formDefinition.findFirst({ where: { key: form, publishedVersion: { not: null } } }))) {
        issues.push({ path: `transitions.${i}.evidence.form`, code: 'FORM_NOT_FOUND', params: { form } });
      }
    }
    for (const c of this.extraChecks) issues.push(...(await c(tx, spec)));
    if (CORE_WORKFLOWS[key]) {
      // review M12 / M13: core workflows stay within the code's vocabulary; live states cannot be dropped
      const current = (await this.state(tx, key)).current;
      issues.push(
        ...coreWorkflowIssues(
          key,
          spec,
          current ? parseWorkflow(current.definition) : null,
          await liveStatesOf(tx, key),
        ),
      );
    }
    if (issues.length) {
      throw new AppError(
        'VALIDATION_FAILED',
        'The workflow has errors',
        issues.map((x) => ({ ...x, path: `${prefix}.${x.path}` })),
      );
    }
  }

  async create(auth: AuthContext, input: In<typeof WorkflowCreateRequest>) {
    const withinLimit = await this.entitlements.limitGuard(auth.tenantId, WORKFLOW_LIMIT_KEY);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`quota:${WORKFLOW_LIMIT_KEY}:${auth.tenantId}`}))`;
      const { versions, draft } = await this.state(tx, input.key);
      if (versions.length || draft)
        throw new AppError('DUPLICATE', 'A workflow with this key exists', { key: input.key });
      // max_workflows (M20): distinct workflow keys (published or draft) of the organization.
      const [count] = await tx.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM (SELECT key FROM workflow_definitions UNION SELECT key FROM workflow_drafts) k`;
      withinLimit(Number(count?.n ?? 0), 1);
      await this.checkOrThrow(tx, input.key, input.definition);
      await tx.workflowDraft.create({
        data: {
          tenantId: auth.tenantId,
          key: input.key,
          labels: input.labels,
          definition: input.definition as Prisma.InputJsonValue,
          createdBy: auth.userId,
        },
      });
      await this.changed(tx, auth, 'workflow.created', input.key, null, { key: input.key }, input.reason);
      return this.detail(tx, input.key);
    });
  }

  async update(auth: AuthContext, key: string, input: In<typeof WorkflowUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lock(auth.tenantId, key)}))`;
      const { versions, draft, current } = await this.state(tx, key);
      if (!versions.length && !draft) throw new AppError('NOT_FOUND', 'Workflow not found');
      if ((draft?.version ?? 0) !== input.version) throw conflict(draft?.version ?? 0);
      if (input.definition) await this.checkOrThrow(tx, key, input.definition);
      const definition = (input.definition ?? draft?.definition ?? current?.definition) as Prisma.InputJsonValue;
      const lbl = input.labels ?? labels(draft?.labels ?? current?.labels);
      if (draft) {
        await tx.workflowDraft.update({
          where: { id: draft.id },
          data: {
            labels: lbl,
            definition,
            dirty: draft.dirty || !!input.definition,
            version: { increment: 1 },
            updatedAt: new Date(),
          },
        });
      } else {
        await tx.workflowDraft.create({
          data: {
            tenantId: auth.tenantId,
            key,
            labels: lbl,
            definition,
            dirty: !!input.definition,
            createdBy: auth.userId,
          },
        });
      }
      await this.changed(
        tx,
        auth,
        'workflow.draft_saved',
        key,
        { labels: draft?.labels ?? current?.labels },
        { labels: input.labels, definition: input.definition },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  async publish(auth: AuthContext, key: string, input: In<typeof WorkflowPublishRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lock(auth.tenantId, key)}))`;
      const { versions, draft, current } = await this.state(tx, key);
      if (!draft) {
        if (!versions.length) throw new AppError('NOT_FOUND', 'Workflow not found');
        throw new AppError('CONFLICT', 'Nothing to publish: save a draft first', { reason: 'NO_DRAFT' });
      }
      if (draft.version !== input.version) throw conflict(draft.version);
      const spec = parseWorkflow(draft.definition);
      if (!spec)
        throw new AppError('VALIDATION_FAILED', 'The draft is not a valid workflow', [
          { path: 'definition', code: 'INVALID' },
        ]);
      await this.checkOrThrow(tx, key, spec);
      const from = current ? parseWorkflow(current.definition) : null;
      const toVersion = (versions[0]?.version ?? 0) + 1;
      const groups = await tx.entityRecord.groupBy({
        by: ['workflowVersion', 'stateKey'],
        where: { workflowKey: key, deletedAt: null },
        _count: { _all: true },
      });
      const byVersionState = groups.map((g) => ({
        version: g.workflowVersion ?? 0,
        state: g.stateKey,
        records: g._count._all,
      }));
      const result = {
        dryRun: input.dryRun,
        fromVersion: current?.version ?? null,
        toVersion,
        diff: workflowDiff(from, spec),
        impact: { records: byVersionState.reduce((n, g) => n + g.records, 0), byVersionState },
      };
      if (input.dryRun) return result;
      await tx.workflowDefinition.updateMany({ where: { key, isPublished: true }, data: { isPublished: false } });
      const row = await tx.workflowDefinition.create({
        data: {
          tenantId: auth.tenantId,
          key,
          version: toVersion,
          isPublished: true,
          definition: spec as Prisma.InputJsonValue,
          labels: labels(draft.labels),
          publishedBy: auth.userId,
          reason: input.reason,
        },
      });
      const saved = await tx.workflowDraft.update({
        where: { id: draft.id },
        data: { dirty: false, version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.changed(
        tx,
        auth,
        'workflow.published',
        key,
        { version: current?.version ?? null },
        { version: toVersion, diff: result.diff },
        input.reason,
      );
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'workflow',
        aggregateId: row.id,
        eventType: 'workflow.published',
        payload: { key, version: toVersion },
      });
      const used = await this.usedBy(tx);
      return { ...result, workflow: this.summary(key, row, saved, used.get(key) ?? [], saved.updatedAt) };
    });
  }

  private async changed(
    tx: Tx,
    auth: AuthContext,
    action: string,
    key: string,
    before: unknown,
    after: unknown,
    reason: string,
  ) {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action,
      entity: 'workflow',
      entityId: null,
      before,
      after: { key, ...(after && typeof after === 'object' ? after : {}) },
      reason,
    });
    await this.config.bump(tx, auth.tenantId, {
      changeType: action,
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
  }
}
