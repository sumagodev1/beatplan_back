import { PolicyService } from '../policy/policy.service.js';
import { doneTaskStates, recheckProductive } from '../visits/visit-productive.js';
import { assertChangedDatesInRange } from '../common/date-range.js';
import { randomUUID } from 'node:crypto';
import { SYSTEM_ACTOR } from '../notifications/catalogue.js';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { OutboxDispatcher, type OutboxRow } from '../notifications/outbox-dispatcher.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, invalid, isNotFound } from '../common/errors/app-error.js';
import { ClientRequests, savedComment } from '../common/idempotency/client-requests.js';
import { paged } from '../common/http/envelope.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import {
  TaskActionPayload,
  type TaskCommentRequest,
  type TaskCreateRequest,
  type TaskReassignRequest,
  type TasksQuery,
  type TaskTransitionRequest,
  TaskUpdatePayload,
  type TaskUpdateRequest,
} from '../contracts/tasks.js';
import { CustomFieldsService } from '../entities/custom-fields.service.js';
import { FilesService } from '../files/files.service.js';
import { Prisma, type Task } from '../generated/prisma/client.js';
import { FieldMaintenanceJob } from '../jobs/field-jobs.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { SyncHandlerRegistry } from '../sync/sync-handlers.js';
import { conflictWith, reject, syncDetails } from '../sync/sync-outcome.js';
import { PullProviders } from '../sync/visit-events.js';
import { hidePositions, PositionAccess } from '../rbac/position-access.js';
import { PlanGenerationService } from '../planning/plan-generation.service.js';
import type { Candidate } from '../planning/generation-rules.js';

type In<T extends z.ZodType> = z.output<T>;
type Authz = { permissions: ReadonlySet<string> };
type Wf = { version: number; definition: WorkflowDefinition };
type Tr = WorkflowDefinition['transitions'][number];
export const TASK_MODULE = 'tasks';
export const TASK_EVIDENCE_PURPOSE = 'TASK_EVIDENCE';
const notFound = () => new AppError('NOT_FOUND', 'Task not found');
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const uniq = <T>(a: T[]) => [...new Set(a)];
/** actions the assignee runs (phone or web); the rest are supervisor / creator actions — by permission, not by name */
const EXECUTOR_PERMS = new Set<string>([PERM.taskExecute]);
/** Workflow action the code runs as a manual escalation (P9-B3): state kept, next manager up the reporting chain. */
export const TASK_ESCALATE_ACTION = 'escalate';

export type EvidenceRule = { photo: boolean; gps: boolean; comment: boolean; minPhotos: number };
export function evidenceRuleOf(md: unknown): EvidenceRule {
  const e = obj(obj(md).evidence);
  const photo = e.photo === true;
  return {
    photo,
    gps: e.gps === true,
    comment: e.comment === true,
    minPhotos: typeof e.minPhotos === 'number' ? e.minPhotos : photo ? 1 : 0,
  };
}
export function missingTaskEvidence(
  rule: EvidenceRule,
  tr: Pick<Tr, 'evidence' | 'reasonRequired'> | null,
  got: { photos: number; gps: boolean; comment: boolean },
): string[] {
  const missing: string[] = [];
  if (got.photos < rule.minPhotos) missing.push('photo');
  if ((rule.gps || tr?.evidence?.gps) && !got.gps) missing.push('gps');
  if ((rule.comment || tr?.evidence?.comment || tr?.reasonRequired) && !got.comment) missing.push('comment');
  return missing;
}

/**
 * Tasks (PHASE9_CONTRACT §7): one row per assignee (a batch shares `batch_id`), workflow `task` (states, labels,
 * permissions are data), append-only history, evidence per category, overdue job, phone sync entity `task` + pull
 * dataset `tasks`, optional approval rule on core entity `task` action `submit`.
 */
@Injectable()
export class TasksService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly files: FilesService,
    private readonly customFields: CustomFieldsService,
    private readonly approvals: ApprovalsService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly registry: SyncHandlerRegistry,
    private readonly pull: PullProviders,
    private readonly field: FieldMaintenanceJob,
    private readonly generation: PlanGenerationService,
    private readonly clientRequests: ClientRequests,
    private readonly policy: PolicyService,
    @Optional() private readonly dispatcher?: OutboxDispatcher,
    @Optional() private readonly positions?: PositionAccess,
  ) {}

  onModuleInit(): void {
    this.dispatcher?.registerConsumer('workflow.createTask', (tx, row) => this.fromWorkflowEffect(tx, row));
    this.approvals.registerCore('task', {
      decided: (tx, req, outcome, actor, comment) => this.engineDecided(tx, req.recordId, outcome, actor, comment),
    });
    const ids = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
    this.files.parents.register({
      type: 'task',
      module: TASK_MODULE,
      visible: async (tx, auth, list) =>
        ids(
          await tx.$queryRaw<{ id: string }[]>`
            SELECT t.id::text FROM tasks t WHERE t.id = ANY(${list}::uuid[]) AND t.deleted_at IS NULL
               AND (t.assignee_user_id = ${auth.userId}::uuid OR t.assigned_by_user_id = ${auth.userId}::uuid
                 OR ${this.scope.sql(this.scope.visible(auth, PERM.taskView), Prisma.sql`t.assignee_user_id`)})`,
        ),
      canAttach: async (tx, auth, id) =>
        !!(await tx.task.findFirst({
          where: { id, deletedAt: null, OR: [{ assigneeUserId: auth.userId }, { assignedByUserId: auth.userId }] },
          select: { id: true },
        })),
    });
    this.registry.register('task', {
      get: async (tx, id) => {
        const t = await tx.task.findUnique({ where: { id } });
        return t ? { ...(await this.records(tx, [t]))[0]!, deletedAt: iso(t.deletedAt) } : null;
      },
      apply: (tx, c) => this.applySync(tx, c),
    });
    this.pull.provide('tasks', async (tx, auth, pos, take) => {
      const after = pos
        ? Prisma.sql`AND (t.sync_xid > ${pos.x}::bigint OR (t.sync_xid = ${pos.x}::bigint AND t.id > ${pos.id}::uuid))`
        : Prisma.empty;
      // mine: open states + closed / cancelled in the last 30 days; reassigned away → tombstone
      // review M18: two index-friendly branches (assignee via (tenant, assignee, sync_xid, id); tasks reassigned away
      // via the partial index on task_history.reassigned_from) instead of one OR over the table
      // (as an ARRAY: found first and once, never task by task through the history)
      const filt = Prisma.sql`(t.closed_at IS NULL OR t.closed_at >= now() - interval '30 days')
           AND t.sync_xid < pg_snapshot_xmin(pg_current_snapshot())::text::bigint ${after}`;
      const rows = await tx.$queryRaw<{ id: string; x: string; mine: boolean }[]>`
        SELECT id::text, x::text, mine FROM (
          (SELECT t.id, t.sync_xid AS x, (t.deleted_at IS NULL) AS mine
             FROM tasks t
            WHERE t.tenant_id = ${auth.tenantId}::uuid AND t.assignee_user_id = ${auth.userId}::uuid AND ${filt}
            ORDER BY t.sync_xid, t.id LIMIT ${take})
          UNION
          (SELECT t.id, t.sync_xid AS x, false AS mine
             FROM tasks t
            WHERE t.id = ANY(ARRAY(SELECT h.task_id FROM task_history h
                                    WHERE h.tenant_id = ${auth.tenantId}::uuid AND h.reassigned_from = ${auth.userId}))
              AND t.assignee_user_id <> ${auth.userId}::uuid AND ${filt}
            ORDER BY t.sync_xid, t.id LIMIT ${take})
        ) u ORDER BY x, id LIMIT ${take}`;
      const list = rows.length ? await tx.task.findMany({ where: { id: { in: rows.map((r) => r.id) } } }) : [];
      const recs = new Map((await this.records(tx, list)).map((r) => [r.id, r]));
      const ver = new Map(list.map((l) => [l.id, l.version]));
      return rows.map((r) => ({
        entity: 'task',
        id: r.id,
        version: ver.get(r.id) ?? 1,
        deleted: !r.mine,
        x: r.x,
        record: recs.get(r.id) as unknown as Record<string, unknown>,
      }));
    });
    // P8-D5: weekly generation plans a visit for each open task of the owner with a customer, due inside the week,
    // when no visit to that customer is planned on or before the due day
    this.generation.registerInputs((tx, owner, from, to) => this.planInputs(tx, owner, from, to));
    this.field.addStep({
      key: 'taskOverdue',
      order: 50,
      modules: [TASK_MODULE],
      everyMinutes: 15,
      run: async (tx, tenantId, _d, _h, now) => ({ taskOverdue: await this.overdue(tx, tenantId, now) }),
    });
  }

  // ───────────────────────────── workflow helpers ─────────────────────────────

  async wf(tx: Tx): Promise<Wf> {
    const wf = await loadPublishedWorkflow(tx, 'task');
    if (!wf) throw new AppError('CONFLICT', 'The task workflow is not published', { reason: 'WORKFLOW_MISSING' });
    return wf;
  }
  private catOf(wf: Wf, code: string) {
    return wf.definition.states.find((s) => s.code === code)?.category ?? null;
  }
  private isExecutor(tr: Tr) {
    return !tr.permissions?.length || tr.permissions.some((p) => EXECUTOR_PERMS.has(p));
  }

  async states(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const wf = await this.wf(tx);
      return wf.definition.states.map((s) => ({
        code: s.code,
        labels: s.labels ?? {},
        category: s.category,
        initial: !!s.initial,
        terminal: !!s.terminal,
        version: wf.version,
      }));
    });
  }

  private async masterMeta(tx: Tx, list: string, code: string): Promise<Record<string, unknown> | null> {
    const [r] = await tx.$queryRaw<{ metadata: unknown }[]>`
      SELECT mv.metadata FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.key = ${list} AND mv.code = ${code} AND mv.active AND mv.deleted_at IS NULL AND ml.deleted_at IS NULL LIMIT 1`;
    return r ? obj(r.metadata) : null;
  }

  /** Label of a task category in the organization's default language (review L7), else null. */
  private async categoryLabel(tx: Tx, code: string): Promise<string | null> {
    const [r] = await tx.$queryRaw<{ label: string | null }[]>`
      SELECT COALESCE(mv.labels ->> COALESCE((SELECT o.default_language FROM org_settings o LIMIT 1), 'en'),
                      mv.labels ->> 'en') AS label
        FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.key = 'task_category' AND mv.code = ${code} AND mv.deleted_at IS NULL AND ml.deleted_at IS NULL LIMIT 1`;
    return r?.label ?? null;
  }

  // ───────────────────────────── create ─────────────────────────────

  async create(auth: AuthContext, input: In<typeof TaskCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const wf = await this.wf(tx);
      const initial = wf.definition.states.find((s) => s.initial) ?? wf.definition.states[0]!;
      if (!(await this.masterMeta(tx, 'task_category', input.categoryCode)))
        throw invalid('Unknown category', [
          { path: 'categoryCode', code: 'OPTION', params: { list: 'task_category' } },
        ]);
      if (input.priorityCode && !(await this.masterMeta(tx, 'priority', input.priorityCode)))
        throw invalid('Unknown priority', [{ path: 'priorityCode', code: 'OPTION', params: { list: 'priority' } }]);
      if (Date.parse(input.dueAt) < Date.now() - 60_000)
        throw invalid('The due time is in the past', [{ path: 'dueAt', code: 'MIN' }]);
      const v = this.scope.visible(auth, PERM.taskCreate);
      // team members resolved now (the lead's reporting subtree, the lead excluded) and listed on each task
      const team = input.assignees.teamId
        ? (
            await tx.$queryRaw<{ id: string }[]>`
              SELECT s.id::text FROM (${this.scope.subtree(input.assignees.teamId)}) s WHERE s.id <> ${input.assignees.teamId}::uuid`
          ).map((r) => r.id)
        : [];
      if (input.assignees.teamId && !(await this.scope.isVisible(tx, v, input.assignees.teamId)))
        throw invalid('Team not found', [{ path: 'assignees.teamId', code: 'NOT_FOUND' }]);
      const people = uniq([...(input.assignees.userIds ?? []), ...team]);
      if (!people.length) throw invalid('The team has nobody to assign', [{ path: 'assignees', code: 'EMPTY' }]);
      if (people.length > 500)
        throw invalid('At most 500 people', [{ path: 'assignees', code: 'MAX', params: { max: 500 } }]);
      const ok = await tx.$queryRaw<{ id: string }[]>`
        SELECT u.id::text FROM users u WHERE u.id = ANY(${people}::uuid[]) AND u.status = 'ACTIVE'
           AND ${this.scope.sql(v, Prisma.sql`u.id`)}`;
      const okSet = new Set(ok.map((r) => r.id));
      const bad = people.filter((p) => !okSet.has(p));
      if (bad.length)
        throw invalid('Some people are not in your scope or not active', [
          { path: 'assignees.userIds', code: 'NOT_FOUND', params: { userIds: bad.slice(0, 20) } },
        ]);
      if (input.customerId && !(await tx.customer.findFirst({ where: { id: input.customerId, deletedAt: null } })))
        throw invalid('Customer not found', [{ path: 'customerId', code: 'NOT_FOUND' }]);
      if (input.visitId && !(await tx.visit.findFirst({ where: { id: input.visitId } })))
        throw invalid('Visit not found', [{ path: 'visitId', code: 'NOT_FOUND' }]);
      if (input.planItemId && !(await tx.planItem.findFirst({ where: { id: input.planItemId } })))
        throw invalid('Plan item not found', [{ path: 'planItemId', code: 'NOT_FOUND' }]);
      const customData = await this.customFields.prepare(tx, auth.tenantId, 'task', input.customData);
      const batchId = randomUUID();
      const now = new Date();
      const tasks: Task[] = [];
      const me = await tx.user.findUnique({ where: { id: auth.userId }, select: { name: true } });
      for (const userId of people) {
        const t = await tx.task.create({
          data: {
            tenantId: auth.tenantId,
            batchId,
            title: input.title,
            description: input.description ?? null,
            categoryCode: input.categoryCode,
            priorityCode: input.priorityCode ?? null,
            dueAt: new Date(input.dueAt),
            assigneeUserId: userId,
            assignedByUserId: auth.userId,
            teamId: input.assignees.teamId ?? null,
            customerId: input.customerId ?? null,
            visitId: input.visitId ?? null,
            planItemId: input.planItemId ?? null,
            territoryNodeId: input.territoryNodeId ?? null,
            status: initial.code,
            workflowVersion: wf.version,
            customData: customData as Prisma.InputJsonObject,
            createdAt: now,
            updatedAt: now,
          },
        });
        // shared attachments: each task references the same files (first task owns the parent link)
        await this.history(tx, t, { kind: 'CREATED', toState: t.status, actorUserId: auth.userId, source: 'WEB' });
        tasks.push(t);
      }
      if (input.attachmentFileIds?.length)
        await this.files.reference(tx, auth.tenantId, auth.userId, input.attachmentFileIds, TASK_EVIDENCE_PURPOSE, {
          type: 'task',
          id: tasks[0]!.id,
        });
      await this.notify(
        tx,
        auth.tenantId,
        tasks,
        'task.assigned',
        (t) => [t.assigneeUserId],
        (t) => ({
          title: t.title,
          dueAt: t.dueAt.toISOString(),
          actorName: me?.name ?? '',
        }),
      );
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'task.created',
        entity: 'task',
        entityId: batchId,
        after: { title: input.title, categoryCode: input.categoryCode, assignees: people.length, dueAt: input.dueAt },
      });
      return { batchId, tasks: await this.rows(tx, tasks, wf) };
    });
  }

  /**
   * Follow-up task asked at a visit's completion (§6.2): assigned to the visit owner, due `date` (end of day in the
   * organization's time zone is the caller's choice), category = the given one or the first active task category.
   */
  /**
   * Phase 9 (§9) consumer of `workflow.createTask`: one task per outbox row (batchId = row id, so a retried row never
   * doubles it), assignee by the effect's audience (OWNER / ACTOR / MANAGER of the owner), first active category.
   */
  async fromWorkflowEffect(tx: Tx, row: OutboxRow): Promise<void> {
    const p = row.payload as {
      entityKey?: string;
      recordId?: string;
      ownerUserId?: string | null;
      actorUserId?: string | null;
      config?: { title?: string; assignTo?: string; dueInHours?: number };
    };
    const cfg = p.config ?? {};
    if (!cfg.title || (await tx.task.findFirst({ where: { batchId: row.id }, select: { id: true } }))) return;
    let to: string | null = null;
    if (cfg.assignTo === 'OWNER') to = p.ownerUserId ?? null;
    else if (cfg.assignTo === 'ACTOR') to = p.actorUserId ?? null;
    else if (cfg.assignTo === 'MANAGER' && p.ownerUserId)
      to =
        (await tx.user.findUnique({ where: { id: p.ownerUserId }, select: { reportsToUserId: true } }))
          ?.reportsToUserId ?? null;
    const user = to ? await tx.user.findUnique({ where: { id: to }, select: { status: true } }) : null;
    if (!to || user?.status !== 'ACTIVE') return;
    const [cat] = await tx.$queryRaw<{ code: string }[]>`
      SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.key = 'task_category' AND mv.active AND mv.deleted_at IS NULL AND ml.deleted_at IS NULL
       ORDER BY mv.sort_order, mv.code LIMIT 1`;
    if (!cat) return;
    const wf = await this.wf(tx);
    const initial = wf.definition.states.find((s) => s.initial) ?? wf.definition.states[0]!;
    const t = await tx.task.create({
      data: {
        tenantId: row.tenantId,
        batchId: row.id,
        title: cfg.title.slice(0, 200),
        categoryCode: cat.code,
        dueAt: new Date(Date.now() + (cfg.dueInHours ?? 24) * 3_600_000),
        assigneeUserId: to,
        assignedByUserId: p.actorUserId ?? null,
        sourceEntityKey: p.entityKey ?? null,
        sourceRecordId: p.recordId ?? null,
        status: initial.code,
        workflowVersion: wf.version,
      },
    });
    await this.history(tx, t, {
      kind: 'CREATED',
      toState: t.status,
      actorUserId: p.actorUserId ?? null,
      source: 'SYSTEM',
      data: { entityKey: p.entityKey ?? null, recordId: p.recordId ?? null },
    });
    await this.notify(
      tx,
      row.tenantId,
      [t],
      'task.assigned',
      (x) => [x.assigneeUserId],
      (x) => ({
        title: x.title,
        dueAt: x.dueAt.toISOString(),
        // simulator re-test: who assigned it (the transition's actor, else "a workflow rule")
        ...(p.actorUserId ? { actorUserId: p.actorUserId } : { actorName: SYSTEM_ACTOR }),
      }),
    );
  }

  async createFollowUp(
    tx: Tx,
    tenantId: string,
    actorId: string,
    f: {
      userId: string;
      customerId: string;
      visitId: string;
      dueAt: Date;
      categoryCode: string | null;
      note: string | null;
    },
  ): Promise<Task> {
    const wf = await this.wf(tx);
    const initial = wf.definition.states.find((s) => s.initial) ?? wf.definition.states[0]!;
    let category = f.categoryCode;
    if (category && !(await this.masterMeta(tx, 'task_category', category)))
      throw invalid('Unknown task category', [
        { path: 'payload.followUp.taskCategoryCode', code: 'OPTION', params: { list: 'task_category' } },
      ]);
    if (!category) {
      const [first] = await tx.$queryRaw<{ code: string }[]>`
        SELECT mv.code FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'task_category' AND mv.active AND mv.deleted_at IS NULL AND ml.deleted_at IS NULL ORDER BY mv.sort_order, mv.code LIMIT 1`;
      if (!first) throw invalid('No task category is configured', [{ path: 'payload.followUp', code: 'NO_CATEGORY' }]);
      category = first.code;
    }
    // review L7: no English / generated text in data — the title is the employee's note, else the category label of
    // the organization's default language (customer + visit stay linked fields the clients show)
    const label = await this.categoryLabel(tx, category);
    const t = await tx.task.create({
      data: {
        tenantId,
        batchId: randomUUID(),
        title: (f.note?.trim() || label || category).slice(0, 200),
        description: f.note,
        categoryCode: category,
        dueAt: f.dueAt,
        assigneeUserId: f.userId,
        assignedByUserId: actorId,
        customerId: f.customerId,
        visitId: f.visitId,
        status: initial.code,
        workflowVersion: wf.version,
      },
    });
    await this.history(tx, t, {
      kind: 'CREATED',
      toState: t.status,
      actorUserId: actorId,
      source: 'SYNC',
      data: { visitId: f.visitId },
    });
    return t;
  }

  private async planInputs(tx: Tx, owner: string, from: string, to: string): Promise<Candidate[]> {
    const wf = await loadPublishedWorkflow(tx, 'task');
    if (!wf) return [];
    const open = wf.definition.states
      .filter((s) => s.category === 'OPEN' || s.category === 'IN_PROGRESS')
      .map((s) => s.code);
    const rows = await tx.$queryRaw<{ id: string; customer_id: string; due_day: string }[]>`
      SELECT t.id::text, t.customer_id::text, (t.due_at AT TIME ZONE tn.timezone)::date::text AS due_day
        FROM tasks t JOIN tenants tn ON tn.id = t.tenant_id
       WHERE t.assignee_user_id = ${owner}::uuid AND t.deleted_at IS NULL AND t.closed_at IS NULL
         AND t.customer_id IS NOT NULL AND t.status = ANY(${open}::text[])
         AND (t.due_at AT TIME ZONE tn.timezone)::date BETWEEN ${from}::date AND ${to}::date
         AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.user_id = t.assignee_user_id AND v.customer_id = t.customer_id
                           AND v.deleted_at IS NULL AND v.planned_date BETWEEN ${from}::date AND (t.due_at AT TIME ZONE tn.timezone)::date)
         AND NOT EXISTS (SELECT 1 FROM plan_items i JOIN plans p ON p.id = i.plan_id AND p.deleted_at IS NULL
                          WHERE i.user_id = t.assignee_user_id AND i.customer_id = t.customer_id AND i.deleted_at IS NULL
                            AND i.item_type = 'VISIT' AND i.date BETWEEN ${from}::date AND (t.due_at AT TIME ZONE tn.timezone)::date)
       ORDER BY t.due_at, t.id`;
    const seen = new Set<string>();
    return rows
      .filter((r) => (seen.has(r.customer_id) ? false : (seen.add(r.customer_id), true)))
      .map((r, n) => ({
        customerId: r.customer_id,
        date: r.due_day,
        rank: 1,
        sequence: n,
        source: 'TASK',
        beatId: null,
      }));
  }

  // ───────────────────────────── reads ─────────────────────────────

  private visibleSql(auth: AuthContext) {
    const v = this.scope.visible(auth, PERM.taskView);
    return Prisma.sql`(t.assignee_user_id = ${auth.userId}::uuid OR t.assigned_by_user_id = ${auth.userId}::uuid
      OR ${this.scope.sql(v, Prisma.sql`t.assignee_user_id`)})`;
  }

  /** `othersOnly` (Phase 10 mobile scope=team): tasks of other people (not assigned to me). */
  async list(auth: AuthContext, q: In<typeof TasksQuery>, opts: { othersOnly?: boolean } = {}) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const wf = await this.wf(tx);
      const conds: Prisma.Sql[] = [Prisma.sql`t.deleted_at IS NULL`, this.visibleSql(auth)];
      if (q.status) conds.push(Prisma.sql`t.status = ${q.status}`);
      if (q.category) conds.push(Prisma.sql`t.category_code = ${q.category}`);
      if (q.assigneeUserId) conds.push(Prisma.sql`t.assignee_user_id = ${q.assigneeUserId}::uuid`);
      if (q.mine) conds.push(Prisma.sql`t.assignee_user_id = ${auth.userId}::uuid`);
      if (opts.othersOnly) conds.push(Prisma.sql`t.assignee_user_id <> ${auth.userId}::uuid`);
      if (q.createdByMe) conds.push(Prisma.sql`t.assigned_by_user_id = ${auth.userId}::uuid`);
      if (q.overdue !== undefined)
        conds.push(
          q.overdue
            ? Prisma.sql`t.overdue_at IS NOT NULL AND t.closed_at IS NULL`
            : Prisma.sql`(t.overdue_at IS NULL OR t.closed_at IS NOT NULL)`,
        );
      if (q.customerId) conds.push(Prisma.sql`t.customer_id = ${q.customerId}::uuid`);
      if (q.batchId) conds.push(Prisma.sql`t.batch_id = ${q.batchId}::uuid`);
      // review re-check S4: due days are the organization's days (a session runs in UTC)
      const orgTz = Prisma.sql`(SELECT tz.timezone FROM tenants tz WHERE tz.id = t.tenant_id)`;
      if (q.dueFrom) conds.push(Prisma.sql`t.due_at >= (${q.dueFrom}::date::timestamp AT TIME ZONE ${orgTz})`);
      if (q.dueTo) conds.push(Prisma.sql`t.due_at < ((${q.dueTo}::date + 1)::timestamp AT TIME ZONE ${orgTz})`);
      if (q.q) {
        const like = `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
        conds.push(Prisma.sql`t.title ILIKE ${like}`);
      }
      const where = Prisma.join(conds, ' AND ');
      const [cnt] = await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM tasks t WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT t.id::text FROM tasks t WHERE ${where}
         ORDER BY t.closed_at IS NOT NULL, t.due_at, t.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const list = ids.length ? await tx.task.findMany({ where: { id: { in: ids.map((r) => r.id) } } }) : [];
      const by = new Map(list.map((t) => [t.id, t]));
      return paged(
        await this.rows(
          tx,
          ids.map((r) => by.get(r.id)!),
          wf,
        ),
        q.page,
        q.pageSize,
        cnt?.n ?? 0,
      );
    });
  }

  private async load(tx: Tx, auth: AuthContext, id: string, lock = false): Promise<Task> {
    const [ok] = await tx.$queryRaw<{ id: string }[]>`
      SELECT t.id::text FROM tasks t WHERE t.id = ${id}::uuid AND t.deleted_at IS NULL AND ${this.visibleSql(auth)}
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!ok) throw notFound();
    return tx.task.findUniqueOrThrow({ where: { id } });
  }

  async detail(auth: AuthContext, authz: Authz, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) =>
      this.detailIn(tx, auth, authz, await this.load(tx, auth, id)),
    );
  }

  private async detailIn(tx: Tx, auth: AuthContext, authz: Authz, t: Task) {
    const wf = await this.wf(tx);
    const [row] = await this.rows(tx, [t], wf);
    const [history, attachments, cat] = await Promise.all([
      tx.taskHistory.findMany({ where: { taskId: t.id }, orderBy: [{ at: 'asc' }, { id: 'asc' }] }),
      this.files.ofParent(tx, 'task', t.id).then((m) => this.files.describedFor(tx, auth, m)),
      this.masterMeta(tx, 'task_category', t.categoryCode),
    ]);
    // batch attachments live on the first task of the batch
    const shared =
      attachments.length || !t.batchId
        ? []
        : await (async () => {
            const first = await tx.task.findFirst({
              where: { batchId: t.batchId },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            });
            return first && first.id !== t.id
              ? this.files.describedFor(tx, auth, await this.files.ofParent(tx, 'task', first.id))
              : [];
          })();
    const names = new Map(
      (
        await tx.user.findMany({
          where: {
            id: {
              in: uniq(
                history
                  .flatMap((h) => [h.actorUserId, escalationOf(h.data).escalatedTo])
                  .filter((x): x is string => !!x),
              ),
            },
          },
          select: { id: true, name: true },
        })
      ).map((u) => [u.id, u.name] as const),
    );
    const comments = history.filter((h) => h.kind === 'COMMENT').map((h) => h.id);
    const clientIds = await this.clientRequests.idsOf(tx, 'TASK_COMMENT', comments);
    // §4.2d (P11-B179): a place somebody filled in is that person's. The custom fields are filled in by the creator of
    // the task (assignedBy; the assignee keeps the exact target it is given); the evidence of a step is its actor's
    const pos = this.positions
      ? await this.positions.view(tx, auth, [
          t.assigneeUserId,
          t.assignedByUserId,
          ...history.map((h) => h.actorUserId),
        ])
      : null;
    let positionsHidden = false;
    const exactOthers = new Set<string>();
    const shown = <T>(v: T, who: string | null): T => {
      const person = who ?? t.assigneeUserId;
      if (!pos) return v;
      const r = hidePositions(v);
      if (!r.hidden) return v;
      if (pos.exact(person)) {
        if (person !== auth.userId) exactOthers.add(person);
        return v;
      }
      positionsHidden = true;
      return r.value;
    };
    const actions = wf.definition.transitions
      .filter((tr) => tr.from === t.status)
      .filter((tr) => this.allowed(auth, authz, t, tr))
      .map((tr) => ({
        action: tr.action,
        to: tr.to,
        labels: tr.labels ?? {},
        reasonRequired: !!tr.reasonRequired,
        evidence: (tr.evidence as Record<string, unknown> | undefined) ?? null,
      }));
    const detail = {
      ...row!,
      description: t.description,
      actions,
      history: history.map((h) => ({
        id: h.id,
        kind: h.kind,
        action: h.action,
        fromState: h.fromState,
        toState: h.toState,
        comment: h.comment,
        evidence: shown(obj(h.evidence), h.actorUserId),
        actorUserId: h.actorUserId,
        actorName: h.actorUserId ? (names.get(h.actorUserId) ?? null) : null,
        source: h.source,
        at: h.at.toISOString(),
        ...((e) => ({ ...e, escalatedToName: e.escalatedTo ? (names.get(e.escalatedTo) ?? null) : null }))(
          escalationOf(h.data),
        ),
        clientId: clientIds.get(h.id) ?? null,
      })),
      attachments: [...shared, ...attachments],
      evidenceRule: evidenceRuleOf(cat),
      customData:
        t.assigneeUserId === auth.userId
          ? obj(t.customData)
          : shown(obj(t.customData), t.assignedByUserId ?? t.assigneeUserId),
      ...(positionsHidden ? { positionsHidden: true as const } : {}),
    };
    // exact places of other people shown: the location access log, like form answers (P11-B179)
    if (exactOthers.size && this.positions) await this.positions.logShown(tx, auth, 'FORM_ANSWER', exactOthers);
    return detail;
  }

  /** May the caller run this transition on the task (executor = assignee; others = scope, never on own task)? */
  private allowed(auth: AuthContext, authz: Authz, t: Task, tr: Tr): boolean {
    const perms = tr.permissions?.length ? tr.permissions : [PERM.taskExecute];
    if (!perms.some((p) => authz.permissions.has(p))) return false;
    if (tr.action === TASK_ESCALATE_ACTION)
      return authz.permissions.has(PERM.taskEscalate) || t.assigneeUserId === auth.userId;
    if (this.isExecutor(tr)) return t.assigneeUserId === auth.userId;
    return true;
  }

  async rows(tx: Tx, list: Task[], wf?: Wf) {
    if (!list.length) return [];
    const w = wf ?? (await this.wf(tx));
    const st = new Map(w.definition.states.map((s) => [s.code, s]));
    const ids = list.map((t) => t.id);
    const [users, customers, files, comments] = await Promise.all([
      tx.user.findMany({
        where: {
          id: { in: uniq(list.flatMap((t) => [t.assigneeUserId, t.assignedByUserId].filter((x): x is string => !!x))) },
        },
        select: { id: true, name: true },
      }),
      tx.customer.findMany({
        where: { id: { in: uniq(list.map((t) => t.customerId).filter((x): x is string => !!x)) } },
        select: { id: true, name: true },
      }),
      tx.fileMetadata.groupBy({
        by: ['parentId'],
        where: { parentType: 'task', parentId: { in: ids }, deletedAt: null, status: { not: 'DELETED' } },
        _count: { _all: true },
      }),
      tx.taskHistory.groupBy({
        by: ['taskId'],
        where: { taskId: { in: ids }, kind: 'COMMENT' },
        _count: { _all: true },
      }),
    ]);
    const un = new Map(users.map((u) => [u.id, u.name]));
    const cn = new Map(customers.map((c) => [c.id, c.name]));
    const fc = new Map(files.map((f) => [f.parentId, f._count._all]));
    const cc = new Map(comments.map((c) => [c.taskId, c._count._all]));
    const now = Date.now();
    return list.map((t) => {
      const s = st.get(t.status);
      return {
        id: t.id,
        batchId: t.batchId,
        title: t.title,
        categoryCode: t.categoryCode,
        priorityCode: t.priorityCode,
        dueAt: t.dueAt.toISOString(),
        overdue: !t.closedAt && t.dueAt.getTime() < now,
        status: t.status,
        statusLabels: s?.labels ?? {},
        statusCategory: s?.category ?? null,
        assignee: { id: t.assigneeUserId, name: un.get(t.assigneeUserId) ?? null },
        assignedBy: t.assignedByUserId ? { id: t.assignedByUserId, name: un.get(t.assignedByUserId) ?? null } : null,
        customer: t.customerId ? { id: t.customerId, name: cn.get(t.customerId) ?? '' } : null,
        visitId: t.visitId,
        planItemId: t.planItemId,
        territoryNodeId: t.territoryNodeId,
        attachmentCount: fc.get(t.id) ?? 0,
        commentCount: cc.get(t.id) ?? 0,
        version: t.version,
        createdAt: t.createdAt.toISOString(),
        updatedAt: t.updatedAt.toISOString(),
      };
    });
  }

  /** Phone record (pull `tasks`, push serverRecord). */
  async records(tx: Tx, list: Task[], wf?: Wf) {
    if (!list.length) return [];
    const st = new Map((wf ?? (await this.wf(tx))).definition.states.map((x) => [x.code, x]));
    const ids = list.map((t) => t.id);
    const batches = uniq(list.map((t) => t.batchId));
    const firsts = await tx.$queryRaw<{ batch_id: string; id: string }[]>`
      SELECT DISTINCT ON (batch_id) batch_id::text, id::text FROM tasks WHERE batch_id = ANY(${batches}::uuid[])
       ORDER BY batch_id, created_at, id`;
    const firstOf = new Map(firsts.map((f) => [f.batch_id, f.id]));
    const parents = uniq([...ids, ...firsts.map((f) => f.id)]);
    const [users, files, cats, last, esc] = await Promise.all([
      tx.user.findMany({
        where: { id: { in: uniq(list.map((t) => t.assignedByUserId).filter((x): x is string => !!x)) } },
        select: { id: true, name: true },
      }),
      tx.fileMetadata.findMany({
        where: { parentType: 'task', parentId: { in: parents }, deletedAt: null, status: { not: 'DELETED' } },
        select: { id: true, parentId: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      tx.$queryRaw<{ code: string; metadata: unknown }[]>`
        SELECT mv.code, mv.metadata FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
         WHERE ml.key = 'task_category' AND mv.code = ANY(${uniq(list.map((t) => t.categoryCode))}::text[])`,
      tx.$queryRaw<{ task_id: string; comment: string | null }[]>`
        SELECT DISTINCT ON (task_id) task_id::text, comment FROM task_history
         WHERE task_id = ANY(${ids}::uuid[]) AND comment IS NOT NULL ORDER BY task_id, at DESC, id DESC`,
      tx.$queryRaw<{ task_id: string; data: unknown; at: Date; name: string | null }[]>`
        SELECT DISTINCT ON (h.task_id) h.task_id::text, h.data, h.at, u.full_name AS name FROM task_history h
          LEFT JOIN users u ON u.id::text = h.data ->> 'escalatedTo'
         WHERE h.task_id = ANY(${ids}::uuid[]) AND h.action = ${TASK_ESCALATE_ACTION}
         ORDER BY h.task_id, h.at DESC, h.id DESC`,
    ]);
    const escalations = new Map(
      esc.map((e) => [
        e.task_id,
        { ...escalationOf(e.data), escalatedToName: e.name, at: new Date(e.at).toISOString() },
      ]),
    );
    const un = new Map(users.map((u) => [u.id, u.name]));
    const cm = new Map(cats.map((c) => [c.code, c.metadata]));
    const lc = new Map(last.map((l) => [l.task_id, l.comment]));
    const now = Date.now();
    return list.map((t) => {
      const fs = files.filter((f) => f.parentId === t.id || f.parentId === firstOf.get(t.batchId));
      return {
        id: t.id,
        batchId: t.batchId,
        title: t.title,
        description: t.description,
        categoryCode: t.categoryCode,
        priorityCode: t.priorityCode,
        dueAt: t.dueAt.toISOString(),
        overdue: !t.closedAt && t.dueAt.getTime() < now,
        status: t.status,
        statusLabels: st.get(t.status)?.labels ?? {},
        statusCategory: st.get(t.status)?.category ?? null,
        assignedByUserId: t.assignedByUserId,
        assignedByName: t.assignedByUserId ? (un.get(t.assignedByUserId) ?? null) : null,
        customerId: t.customerId,
        visitId: t.visitId,
        evidenceRule: evidenceRuleOf(cm.get(t.categoryCode)),
        attachmentFileIds: uniq(fs.map((f) => f.id)),
        progressNote: t.progressNote,
        lastComment: lc.get(t.id) ?? null,
        escalation: escalations.get(t.id) ?? null,
        customData: obj(t.customData),
        closedAt: iso(t.closedAt),
        version: t.version,
      };
    });
  }

  // ───────────────────────────── writes ─────────────────────────────

  async transition(auth: AuthContext, authz: Authz, id: string, input: In<typeof TaskTransitionRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const t = await this.load(tx, auth, id, true);
      if (t.version !== input.version)
        throw new AppError('CONFLICT', 'The task changed', { reason: 'VERSION_CONFLICT', currentVersion: t.version });
      const saved = await this.transitionIn(tx, auth, authz, t, {
        action: input.action,
        comment: input.comment ?? null,
        fileIds: input.evidence?.fileIds ?? [],
        lat: input.evidence?.lat ?? null,
        lng: input.evidence?.lng ?? null,
        accuracyM: input.evidence?.accuracyM ?? null,
        source: 'WEB',
      });
      return this.detailIn(tx, auth, authz, saved);
    });
  }

  /** One transition (web or phone). Throws AppError (the sync handler maps it to REJECTED). */
  async transitionIn(
    tx: Tx,
    auth: Pick<AuthContext, 'tenantId' | 'userId'>,
    authz: Authz,
    t: Task,
    a: {
      action: string;
      comment: string | null;
      fileIds: string[];
      lat: number | null;
      lng: number | null;
      accuracyM: number | null;
      source: 'WEB' | 'SYNC';
      operationId?: string;
    },
  ): Promise<Task> {
    const wf = await this.wf(tx);
    const tr = wf.definition.transitions.find((x) => x.from === t.status && x.action === a.action);
    if (!tr)
      throw new AppError('INVALID_TRANSITION', `${t.status} → ${a.action} is not allowed`, {
        from: t.status,
        action: a.action,
      });
    const perms = tr.permissions?.length ? tr.permissions : [PERM.taskExecute];
    if (!perms.some((p) => authz.permissions.has(p)))
      throw new AppError('FORBIDDEN', 'You may not run this action', { permission: perms[0], anyOf: perms });
    const escalating = tr.action === TASK_ESCALATE_ACTION;
    if (escalating) {
      // P9-B3: managers in scope escalate with task.record.escalate; the assignee escalates their own task
      if (!authz.permissions.has(PERM.taskEscalate) && t.assigneeUserId !== auth.userId)
        throw new AppError('FORBIDDEN', 'Only the assignee can do this', { reason: 'NOT_ASSIGNEE' });
    } else if (this.isExecutor(tr)) {
      if (t.assigneeUserId !== auth.userId)
        throw new AppError('FORBIDDEN', 'Only the assignee can do this', { reason: 'NOT_ASSIGNEE' });
    } else if (
      !escalating &&
      t.assigneeUserId === auth.userId &&
      tr.to !== 'CANCELLED' &&
      this.catOf(wf, tr.to) !== 'CANCELLED'
    ) {
      throw new AppError('FORBIDDEN', 'You cannot decide your own task', { reason: 'SELF_APPROVAL_FORBIDDEN' });
    }
    if (!escalating && !this.isExecutor(tr) && t.approvalRequestId)
      throw new AppError('CONFLICT', 'This task waits in the approvals inbox', { reason: 'APPROVAL_PENDING' });
    if (tr.reasonRequired && !a.comment?.trim())
      throw invalid('Add a comment', [{ path: 'comment', code: 'REQUIRED' }]);
    // evidence per category at the transition that declares evidence (seed: submit)
    if (a.fileIds.length) {
      await this.files.reference(tx, auth.tenantId, auth.userId, a.fileIds, TASK_EVIDENCE_PURPOSE, {
        type: 'task',
        id: t.id,
      });
    }
    const escalateTo = escalating ? await this.escalationTarget(tx, t, auth.userId) : null;
    const toCat = this.catOf(wf, tr.to);
    if (tr.evidence || (this.isExecutor(tr) && a.action === this.submitAction(wf))) {
      const rule = evidenceRuleOf(await this.masterMeta(tx, 'task_category', t.categoryCode));
      const photos = await tx.fileMetadata.count({
        where: {
          parentType: 'task',
          parentId: t.id,
          purpose: TASK_EVIDENCE_PURPOSE,
          ownerUserId: t.assigneeUserId,
          deletedAt: null,
          status: { notIn: ['DELETED', 'REJECTED', 'QUARANTINED'] },
        },
      });
      const missing = missingTaskEvidence(rule, tr, {
        photos,
        gps: a.lat != null && a.lng != null,
        comment: !!a.comment?.trim(),
      });
      if (missing.length) throw new AppError('EVIDENCE_REQUIRED', 'Add the required evidence', { missing });
    }
    const now = new Date();
    const saved = await tx.task.update({
      where: { id: t.id },
      data: {
        status: tr.to,
        closedAt: toCat === 'DONE' || toCat === 'CANCELLED' ? now : null,
        version: { increment: 1 },
        updatedAt: now,
      },
    });
    await this.history(tx, saved, {
      kind: 'TRANSITION',
      action: tr.action,
      fromState: t.status,
      toState: tr.to,
      comment: a.comment,
      evidence: {
        ...(a.fileIds.length ? { fileIds: a.fileIds } : {}),
        ...(a.lat != null && a.lng != null ? { lat: a.lat, lng: a.lng, accuracyM: a.accuracyM } : {}),
      },
      actorUserId: auth.userId,
      source: a.source,
      operationId: a.operationId,
      ...(escalateTo ? { data: { escalatedTo: escalateTo.userId, level: escalateTo.level } } : {}),
    });
    if (escalateTo) {
      const user = await tx.user.findUnique({ where: { id: auth.userId }, select: { name: true } });
      await this.notify(
        tx,
        auth.tenantId,
        [saved],
        'task.escalated',
        (x) => [escalateTo.userId, x.assignedByUserId].filter((u) => u !== auth.userId),
        (x) => ({ title: x.title, userName: user?.name ?? '', comment: a.comment ?? '' }),
      );
    }
    // optional approval rule on core entity `task` (none seeded): the submit waits in the inbox for close / return
    if (this.isExecutor(tr) && tr.action === this.submitAction(wf)) {
      const req = await this.approvals.requestCore(tx, {
        auth: { tenantId: auth.tenantId, userId: auth.userId },
        entityKey: 'task',
        record: {
          id: t.id,
          version: saved.version,
          title: t.title,
          stateKey: saved.status,
          data: {
            title: t.title,
            categoryCode: t.categoryCode,
            dueAt: t.dueAt.toISOString(),
            assigneeName:
              (await tx.user.findUnique({ where: { id: t.assigneeUserId }, select: { name: true } }))?.name ?? null,
            evidenceCount: await tx.fileMetadata.count({
              where: { parentType: 'task', parentId: t.id, deletedAt: null },
            }),
          },
          ownerUserId: t.assigneeUserId,
          nodeId: null,
          entityVersion: saved.version,
        },
        workflowKey: 'task',
        workflowVersion: wf.version,
        transition: { from: t.status, to: tr.to, action: 'submit', labels: tr.labels ?? {} },
        comment: a.comment,
      });
      if (req) await tx.task.update({ where: { id: t.id }, data: { approvalRequestId: req.requestId } });
    }
    const user = await tx.user.findUnique({ where: { id: t.assigneeUserId }, select: { name: true } });
    const template = escalating
      ? null
      : toCat === 'DONE'
        ? 'task.closed'
        : toCat === 'CANCELLED'
          ? 'task.cancelled'
          : this.isExecutor(tr) && tr.action === this.submitAction(wf)
            ? 'task.submitted'
            : !this.isExecutor(tr)
              ? 'task.returned'
              : null;
    if (template)
      await this.notify(
        tx,
        auth.tenantId,
        [saved],
        template,
        (x) => (template === 'task.submitted' ? [x.assignedByUserId] : [x.assigneeUserId]),
        (x) => ({ title: x.title, userName: user?.name ?? '', comment: a.comment ?? '' }),
      );
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: `task.${tr.action}`,
      entity: 'task',
      entityId: t.id,
      before: { status: t.status },
      after: { status: tr.to },
    });
    return tx.task.findUniqueOrThrow({ where: { id: t.id } });
  }

  /**
   * P9-B3: the manager the task goes to — one step further up the ASSIGNEE's reporting chain per escalation, and always
   * above the person escalating (a manager escalating their report's task sends it to their own manager).
   */
  private async escalationTarget(tx: Tx, t: Task, actorId: string): Promise<{ userId: string; level: number }> {
    const chain = (
      await tx.$queryRaw<{ id: string }[]>`
        WITH RECURSIVE up AS (
          SELECT u.reports_to_user_id AS id, 1 AS depth FROM users u WHERE u.id = ${t.assigneeUserId}::uuid
          UNION ALL
          SELECT u.reports_to_user_id, up.depth + 1 FROM users u JOIN up ON u.id = up.id
           WHERE up.depth < 15 AND u.reports_to_user_id IS NOT NULL)
        SELECT up.id::text FROM up JOIN users m ON m.id = up.id AND m.status = 'ACTIVE' ORDER BY up.depth`
    ).map((r) => r.id);
    const done = await tx.taskHistory.count({ where: { taskId: t.id, action: TASK_ESCALATE_ACTION } });
    const start = Math.max(done, chain.indexOf(actorId) + 1);
    const userId = chain[start];
    if (!userId)
      throw new AppError('CONFLICT', 'There is no manager above to escalate to', {
        reason: 'NO_ESCALATION_TARGET',
        level: done,
      });
    return { userId, level: done + 1 };
  }

  /** The executor transition that declares evidence (seed: `submit`); data-driven by the workflow. */
  private submitAction(wf: Wf): string {
    return wf.definition.transitions.find((x) => x.evidence && this.isExecutor(x))?.action ?? 'submit';
  }

  async update(auth: AuthContext, id: string, input: In<typeof TaskUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const t = await this.load(tx, auth, id, true);
      const wf = await this.wf(tx);
      if (t.version !== input.version)
        throw new AppError('CONFLICT', 'The task changed', { reason: 'VERSION_CONFLICT', currentVersion: t.version });
      if (this.catOf(wf, t.status) !== 'OPEN')
        throw new AppError('CONFLICT', 'Only open tasks can be edited', { reason: 'NOT_EDITABLE', status: t.status });
      if (!(await this.canManage(tx, auth, t))) throw notFound();
      // an old due time outside the year range may come back unchanged; a changed one must be in range
      assertChangedDatesInRange([{ path: 'dueAt', next: input.dueAt, stored: t.dueAt }]);
      if (input.priorityCode && !(await this.masterMeta(tx, 'priority', input.priorityCode)))
        throw invalid('Unknown priority', [{ path: 'priorityCode', code: 'OPTION', params: { list: 'priority' } }]);
      const saved = await tx.task.update({
        where: { id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.priorityCode !== undefined ? { priorityCode: input.priorityCode } : {}),
          ...(input.dueAt !== undefined
            ? { dueAt: new Date(input.dueAt), overdueAt: null, overdueNotifiedAt: null }
            : {}),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.history(tx, saved, {
        kind: 'UPDATED',
        actorUserId: auth.userId,
        source: 'WEB',
        data: { before: { title: t.title, dueAt: t.dueAt.toISOString(), priorityCode: t.priorityCode } },
      });
      return (await this.rows(tx, [saved], wf))[0]!;
    });
  }

  /** Creator, or task.record.create in scope of the assignee. */
  private async canManage(tx: Tx, auth: AuthContext, t: Task): Promise<boolean> {
    if (t.assignedByUserId === auth.userId) return true;
    return this.scope.isVisible(tx, this.scope.visible(auth, PERM.taskCreate), t.assigneeUserId);
  }

  async reassign(auth: AuthContext, id: string, input: In<typeof TaskReassignRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const t = await this.load(tx, auth, id, true);
      const wf = await this.wf(tx);
      if (t.version !== input.version)
        throw new AppError('CONFLICT', 'The task changed', { reason: 'VERSION_CONFLICT', currentVersion: t.version });
      if (t.closedAt) throw new AppError('CONFLICT', 'The task is closed', { reason: 'CLOSED' });
      if (!(await this.canManage(tx, auth, t))) throw notFound();
      if (input.userId === t.assigneeUserId) throw invalid('Already assigned', [{ path: 'userId', code: 'SAME' }]);
      const [u] = await tx.$queryRaw<{ id: string; name: string | null }[]>`
        SELECT u.id::text, u.full_name AS name FROM users u WHERE u.id = ${input.userId}::uuid AND u.status = 'ACTIVE'
           AND ${this.scope.sql(this.scope.visible(auth, PERM.taskCreate), Prisma.sql`u.id`)}`;
      if (!u) throw invalid('Person not found', [{ path: 'userId', code: 'NOT_FOUND' }]);
      const initial = wf.definition.states.find((s) => s.initial) ?? wf.definition.states[0]!;
      const saved = await tx.task.update({
        where: { id },
        data: {
          assigneeUserId: input.userId,
          status: initial.code,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.history(tx, saved, {
        kind: 'REASSIGNED',
        fromState: t.status,
        toState: saved.status,
        comment: input.reason,
        actorUserId: auth.userId,
        source: 'WEB',
        data: { fromUserId: t.assigneeUserId, toUserId: input.userId },
      });
      const me = await tx.user.findUnique({ where: { id: auth.userId }, select: { name: true } });
      await this.notify(
        tx,
        auth.tenantId,
        [saved],
        'task.assigned',
        (x) => [x.assigneeUserId],
        (x) => ({
          title: x.title,
          dueAt: x.dueAt.toISOString(),
          actorName: me?.name ?? '',
        }),
      );
      return (await this.rows(tx, [saved], wf))[0]!;
    });
  }

  /** `source` MOBILE for the phone's POST /mobile/tasks/:id/comments (PHASE10_CONTRACT §11.9.3). */
  async comment(auth: AuthContext, id: string, input: In<typeof TaskCommentRequest>, source: 'WEB' | 'MOBILE' = 'WEB') {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const { tenantId, userId } = auth;
      const recordId = randomUUID();
      const sent = input.clientId
        ? { tenantId, userId, kind: 'TASK_COMMENT' as const, clientId: input.clientId, content: [id, input.body] }
        : null;
      // asked before the task: it may belong to somebody else by now, and a saved comment must not look like a failed one
      const earlier = sent && (await this.clientRequests.earlier(tx, sent));
      const t = await this.load(tx, auth, id).catch((e: unknown) => {
        if (earlier && source === 'MOBILE' && isNotFound(e)) return null;
        throw e;
      });
      if (!t) return savedComment(id, earlier!);
      if (earlier || (sent && !(await this.clientRequests.claim(tx, { ...sent, recordId }))))
        return (await this.rows(tx, [t]))[0]!;
      const saved = await tx.task.update({ where: { id }, data: { version: { increment: 1 }, updatedAt: new Date() } });
      await this.history(tx, saved, {
        id: recordId,
        kind: 'COMMENT',
        comment: input.body,
        actorUserId: userId,
        source,
      });
      return (await this.rows(tx, [saved]))[0]!;
    });
  }

  // ───────────────────────────── phone sync ─────────────────────────────

  private async applySync(tx: Tx, c: Parameters<Parameters<SyncHandlerRegistry['register']>[1]['apply']>[1]) {
    const t = await tx.task.findUnique({ where: { id: c.op.entityId } });
    if (!t || t.deletedAt || t.assigneeUserId !== c.actor.userId) throw reject('NOT_FOUND', 'Task not found');
    if (c.op.baseVersion != null && c.op.baseVersion !== t.version)
      throw conflictWith(t.version, (await this.records(tx, [t]))[0]);
    const authz = { permissions: c.actor.permissions ?? new Set<string>([PERM.taskExecute]) };
    try {
      let saved: Task;
      if (c.op.op === 'ACTION') {
        const p = TaskActionPayload.safeParse(c.op.payload ?? {});
        if (!p.success) throw reject('VALIDATION_FAILED', p.error.issues[0]?.message ?? 'invalid payload');
        saved = await this.transitionIn(tx, { tenantId: c.actor.tenantId, userId: c.actor.userId }, authz, t, {
          action: c.op.action ?? '',
          comment: p.data.comment ?? null,
          fileIds: p.data.evidenceFileIds ?? [],
          lat: p.data.lat ?? null,
          lng: p.data.lng ?? null,
          accuracyM: p.data.accuracyM ?? null,
          source: 'SYNC',
          operationId: c.op.operationId,
        });
      } else if (c.op.op === 'UPDATE') {
        const p = TaskUpdatePayload.safeParse(c.op.payload ?? {});
        if (!p.success) throw reject('VALIDATION_FAILED', p.error.issues[0]?.message ?? 'invalid payload');
        saved = await tx.task.update({
          where: { id: t.id },
          data: { progressNote: p.data.progressNote ?? null, version: { increment: 1 }, updatedAt: c.now },
        });
        await this.history(tx, saved, {
          kind: 'PROGRESS',
          comment: p.data.progressNote ?? null,
          actorUserId: c.actor.userId,
          source: 'SYNC',
          operationId: c.op.operationId,
        });
      } else throw reject('FORBIDDEN', 'Tasks are created on the web');
      return { ...(await this.records(tx, [saved]))[0]!, deletedAt: null };
    } catch (e) {
      if (e instanceof AppError && e.code !== 'INTERNAL_ERROR') throw reject(e.code, e.message, syncDetails(e.details));
      throw e;
    }
  }

  // ───────────────────────────── engine / jobs ─────────────────────────────

  private async engineDecided(
    tx: Tx,
    id: string,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<void> {
    const t = await tx.task.findUnique({ where: { id } });
    if (!t) return;
    await tx.task.update({ where: { id }, data: { approvalRequestId: null } });
    if (outcome === 'CANCELLED') return;
    const wf = await this.wf(tx);
    // approve → the supervisor transition into DONE; reject / return → the supervisor transition back to work
    const tr = wf.definition.transitions.find(
      (x) =>
        x.from === t.status &&
        !this.isExecutor(x) &&
        (outcome === 'APPROVED'
          ? this.catOf(wf, x.to) === 'DONE'
          : this.catOf(wf, x.to) !== 'DONE' && this.catOf(wf, x.to) !== 'CANCELLED'),
    );
    if (!tr) return;
    const now = new Date();
    const toCat = this.catOf(wf, tr.to);
    const saved = await tx.task.update({
      where: { id },
      data: { status: tr.to, closedAt: toCat === 'DONE' ? now : null, version: { increment: 1 }, updatedAt: now },
    });
    await this.history(tx, saved, {
      kind: 'TRANSITION',
      action: tr.action,
      fromState: t.status,
      toState: tr.to,
      comment,
      actorUserId: actor,
      source: 'SYSTEM',
    });
    await this.notify(
      tx,
      t.tenantId,
      [saved],
      toCat === 'DONE' ? 'task.closed' : 'task.returned',
      (x) => [x.assigneeUserId],
      (x) => ({
        title: x.title,
        comment: comment ?? '',
      }),
    );
  }

  /** Overdue (S05-278): open tasks past due get overdue_at; assignee + creator notified once. */
  async overdue(tx: Tx, tenantId: string, now: Date): Promise<number> {
    const rows = await tx.task.findMany({
      where: { tenantId, closedAt: null, deletedAt: null, dueAt: { lt: now }, overdueNotifiedAt: null },
      take: 2000,
    });
    if (!rows.length) return 0;
    await tx.task.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { overdueAt: now, overdueNotifiedAt: now, version: { increment: 1 }, updatedAt: now },
    });
    for (const t of rows)
      await tx.taskHistory.create({
        data: { tenantId, taskId: t.id, kind: 'OVERDUE', source: 'JOB', at: now },
      });
    await this.notify(
      tx,
      tenantId,
      rows,
      'task.overdue',
      (t) => [t.assigneeUserId, t.assignedByUserId],
      (t) => ({ title: t.title, dueAt: t.dueAt.toISOString() }),
    );
    return rows.length;
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private async history(
    tx: Tx,
    t: Task,
    h: {
      id?: string;
      kind: string;
      action?: string | null;
      fromState?: string | null;
      toState?: string | null;
      comment?: string | null;
      evidence?: Record<string, unknown>;
      actorUserId: string | null;
      source: 'WEB' | 'MOBILE' | 'SYNC' | 'JOB' | 'SYSTEM';
      operationId?: string;
      data?: Record<string, unknown>;
    },
  ) {
    await tx.taskHistory.create({
      data: {
        ...(h.id ? { id: h.id } : {}),
        tenantId: t.tenantId,
        taskId: t.id,
        kind: h.kind,
        action: h.action ?? null,
        fromState: h.fromState ?? null,
        toState: h.toState ?? null,
        comment: h.comment ?? null,
        evidence: (h.evidence ?? {}) as Prisma.InputJsonObject,
        data: (h.data ?? {}) as Prisma.InputJsonObject,
        actorUserId: h.actorUserId,
        source: h.source,
        operationId: h.operationId ?? null,
      },
    });
    // B3d (§2.4, decided D15): a task of a visit that enters or leaves a DONE state may make the visit productive or not
    // any more (rule OUTCOME_OR_TASK / OUTCOME_OR_FORM_OR_TASK); every state change of a task writes this history row,
    // so this is the one hook. Any other change of state leaves the visit alone (B3d review). The visit's own trigger
    // marks its day for the KPI facts.
    if (t.visitId && h.toState != null && h.toState !== h.fromState) {
      const done = await doneTaskStates(tx);
      if (done.includes(h.toState) !== (h.fromState != null && done.includes(h.fromState)))
        await recheckProductive(tx, this.policy, t.tenantId, [t.visitId], { bump: true });
    }
  }

  private async notify(
    tx: Tx,
    tenantId: string,
    tasks: Task[],
    templateKey: string,
    to: (t: Task) => (string | null)[],
    data: (t: Task) => Record<string, unknown>,
  ) {
    for (const t of tasks) {
      const recipients = uniq(to(t).filter((x): x is string => !!x));
      if (!recipients.length) continue;
      await this.outbox.enqueue(tx, {
        tenantId,
        aggregateType: 'task',
        aggregateId: t.id,
        eventType: 'notification.requested',
        payload: { templateKey, recipients, data: data(t), link: { route: 'tasks', params: { id: t.id } } },
      });
    }
  }
}

/** §11.13: escalation facts of a history row (`data: { escalatedTo, level }` on action escalate). */
function escalationOf(data: unknown): { escalatedTo: string | null; level: number | null } {
  const d = (data && typeof data === 'object' ? data : {}) as { escalatedTo?: unknown; level?: unknown };
  return {
    escalatedTo: typeof d.escalatedTo === 'string' ? d.escalatedTo : null,
    level: typeof d.level === 'number' ? d.level : null,
  };
}
