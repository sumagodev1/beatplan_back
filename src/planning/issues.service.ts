import { seesAll } from '../rbac/scope.service.js';
import { onUsersBeatSql } from '../beats/beat-records.js';
import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError, invalid, isNotFound } from '../common/errors/app-error.js';
import { ClientRequests, savedComment, uuidOfOperation } from '../common/idempotency/client-requests.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  IssueCommentRequest,
  IssueCreateRequest,
  IssueEscalateRequest,
  IssuesQuery,
  IssueTransitionRequest,
} from '../contracts/planning.js';
import { type Issue, Prisma } from '../generated/prisma/client.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ExceptionsService } from './exceptions.service.js';
import { type PlanCtx, PlanStore, versionConflict } from './plan-store.js';
import { PlanningMaintenanceJob, STEP_ORDER } from './planning-job.js';
import { masterIssues, masterValues } from './planning-masters.js';
import type { Candidate } from './generation-rules.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { VisitEventsHub, type VisitTransitionEvent } from '../sync/visit-events.js';

type In<T extends z.ZodType> = z.output<T>;
const ISSUE_PERMS = [PERM.issueView, PERM.issueCreate, PERM.issueRespond] as const;
const notFound = () => new AppError('NOT_FOUND', 'Issue not found');
const HOUR = 3_600_000;

/**
 * Coordination issues (PHASE8_CONTRACT §5.5 / §11.5). Raised by anyone (field user on the phone, managers on the web,
 * the system on repeated carry-forward); routed up the reporting line by default (the raiser's reporting manager) or
 * down / sideways to an employee in the raiser's scope. Status follows the published `issue` workflow (transition
 * permissions and reasonRequired from data). SLA: policy `planning.issueSlaHours` of the owner; the job reminds the
 * owner at half time and escalates to the next manager up when overdue. The thread (`issue_comments`) is append-only.
 */
@Injectable()
export class IssuesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PlanStore,
    private readonly exceptions: ExceptionsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly job: PlanningMaintenanceJob,
    private readonly generation: PlanGenerationService,
    private readonly hub: VisitEventsHub,
    private readonly clientRequests: ClientRequests,
  ) {}

  onModuleInit(): void {
    // Phase 10 (PHASE10_CONTRACT §7.4, D-13): plannable issues → weekly plan items (source ISSUE), linked on completion
    this.generation.registerInputs((tx, owner, from, to) => this.planInputs(tx, owner, from, to));
    this.hub.onTransition((tx, e) => this.visitDone(tx, e));
    this.exceptions.onEscalation((tx, ex, _from, to, reason) => this.fromEscalation(tx, ex, to, reason));
    this.job.addStep({
      key: 'issues',
      order: STEP_ORDER.issues,
      modules: ['beat_planning'],
      run: async (tx, tenantId) => this.slaSweep(tx, tenantId, new Date()),
    });
  }

  // ───────────────────────────── reads ─────────────────────────────

  private visibleSql(c: PlanCtx, alias = 'i'): Prisma.Sql {
    const a = Prisma.raw(alias);
    if (seesAll(c.visible)) return Prisma.sql`TRUE`;
    return Prisma.sql`(${a}.raised_by_user_id = ${c.actorId}::uuid OR ${a}.owner_user_id = ${c.actorId}::uuid
      OR ${this.store.scope.perGrant(
        c.visible,
        (one) => Prisma.sql`(${this.store.scope.sql(one, Prisma.sql`${a}.raised_by_user_id`)}
          OR ${this.store.scope.sql(one, Prisma.sql`${a}.owner_user_id`)})`,
      )})`;
  }

  private async load(tx: Tx, c: PlanCtx, id: string, lock = false): Promise<Issue> {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      SELECT i.id::text FROM issues i WHERE i.id = ${id}::uuid AND ${this.visibleSql(c)}
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!r) throw notFound();
    return tx.issue.findUniqueOrThrow({ where: { id } });
  }

  private async rows(tx: Tx, list: Issue[]) {
    if (!list.length) return [];
    const wf = await loadPublishedWorkflow(tx, 'issue');
    const states = new Map((wf?.definition.states ?? []).map((s) => [s.code, s]));
    const ids = [...new Set(list.flatMap((i) => [i.raisedByUserId, i.ownerUserId].filter((x): x is string => !!x)))];
    const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    const un = new Map(users.map((u) => [u.id, u.name]));
    const person = (id: string | null) => (id ? { id, name: un.get(id) ?? '' } : null);
    return list.map((i) => ({
      id: i.id,
      typeCode: i.typeCode,
      title: i.title,
      description: i.description,
      status: i.status,
      statusLabels: states.get(i.status)?.labels ?? null,
      statusCategory: states.get(i.status)?.category ?? null,
      raisedBy: person(i.raisedByUserId),
      owner: person(i.ownerUserId),
      customerId: i.customerId,
      visitId: i.visitId,
      exceptionId: i.exceptionId,
      escalationLevel: i.escalationLevel,
      slaDueAt: i.slaDueAt?.toISOString() ?? null,
      overdue: !!i.slaDueAt && i.slaDueAt.getTime() < Date.now() && states.get(i.status)?.category !== 'DONE',
      resolvedAt: i.resolvedAt?.toISOString() ?? null,
      commentCount: i.commentCount,
      version: i.version,
      createdAt: i.createdAt.toISOString(),
      updatedAt: i.updatedAt.toISOString(),
    }));
  }

  /**
   * SEC8-M4: who may write on an issue (view-only holders never): the raiser, the owner (routed to me), or an
   * issue.record.respond holder who sees it. A transition with permissions needs one of them; a permission-less
   * transition (reopen / close of the raiser's own issue) only the raiser.
   */
  private canComment(i: Issue, actorId: string, perms: ReadonlySet<string>): boolean {
    return i.raisedByUserId === actorId || i.ownerUserId === actorId || perms.has(PERM.issueRespond);
  }
  private canRun(i: Issue, t: { permissions?: string[] | null }, actorId: string, perms: ReadonlySet<string>) {
    if (t.permissions?.length) return t.permissions.some((k) => perms.has(k));
    return i.raisedByUserId === actorId;
  }

  private async detailOf(tx: Tx, i: Issue, perms: ReadonlySet<string>, actorId = '') {
    const [row] = await this.rows(tx, [i]);
    const cs = await tx.issueComment.findMany({
      where: { issueId: i.id },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const users = await tx.user.findMany({
      where: { id: { in: cs.map((x) => x.authorUserId).filter((x): x is string => !!x) } },
      select: { id: true, name: true },
    });
    const un = new Map(users.map((u) => [u.id, u.name]));
    const said = cs.filter((x) => x.kind === 'COMMENT').map((x) => x.id);
    const clientIds = await this.clientRequests.idsOf(tx, 'ISSUE_COMMENT', said);
    const wf = await loadPublishedWorkflow(tx, 'issue');
    const actions = (wf?.definition.transitions ?? [])
      .filter((t) => t.from === i.status && this.canRun(i, t, actorId, perms))
      .map((t) => ({
        action: t.action,
        to: t.to,
        labels: t.labels ?? null,
        reasonRequired: !!t.reasonRequired,
      }));
    return {
      ...row!,
      actions,
      canComment: this.canComment(i, actorId, perms),
      comments: cs.map((x) => ({
        id: x.id,
        kind: x.kind,
        author: x.authorUserId ? { id: x.authorUserId, name: un.get(x.authorUserId) ?? '' } : null,
        body: x.body,
        metadata: (x.metadata ?? {}) as Record<string, unknown>,
        createdAt: x.createdAt.toISOString(),
        clientId: clientIds.get(x.id) ?? null,
      })),
    };
  }

  async list(auth: AuthContext, q: In<typeof IssuesQuery> & { box?: 'all' | 'raised' | 'assigned' }) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, ISSUE_PERMS);
      const conds = [this.visibleSql(c)];
      if (q.status) conds.push(Prisma.sql`i.status = ${q.status}`);
      if (q.typeCode) conds.push(Prisma.sql`i.type_code = ${q.typeCode}`);
      if (q.ownerUserId) conds.push(Prisma.sql`i.owner_user_id = ${q.ownerUserId}::uuid`);
      if (q.raisedByUserId) conds.push(Prisma.sql`i.raised_by_user_id = ${q.raisedByUserId}::uuid`);
      if (q.mine === 'raised') conds.push(Prisma.sql`i.raised_by_user_id = ${c.actorId}::uuid`);
      if (q.mine === 'owned') conds.push(Prisma.sql`i.owner_user_id = ${c.actorId}::uuid`);
      // phone inbox (§11.9): all = raised by me or routed to me; raised; assigned (routed to me)
      if (q.box === 'all')
        conds.push(Prisma.sql`(i.raised_by_user_id = ${c.actorId}::uuid OR i.owner_user_id = ${c.actorId}::uuid)`);
      if (q.box === 'raised') conds.push(Prisma.sql`i.raised_by_user_id = ${c.actorId}::uuid`);
      if (q.box === 'assigned') conds.push(Prisma.sql`i.owner_user_id = ${c.actorId}::uuid`);
      if (q.open === 'true')
        conds.push(Prisma.sql`NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
          WHERE wd.key = 'issue' AND wd.version = i.workflow_version AND s ->> 'code' = i.status AND s ->> 'category' = 'DONE')`);
      if (q.overdue === 'true') conds.push(Prisma.sql`i.sla_due_at < now() AND i.resolved_at IS NULL`);
      const where = Prisma.join(conds, ' AND ');
      const [n] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM issues i WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT i.id::text FROM issues i WHERE ${where} ORDER BY i.updated_at DESC, i.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const list = await tx.issue.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
      const by = new Map(list.map((i) => [i.id, i]));
      return {
        items: await this.rows(
          tx,
          ids.map((r) => by.get(r.id)!),
        ),
        total: Number(n?.n ?? 0),
      };
    });
  }

  async detail(auth: AuthContext, perms: ReadonlySet<string>, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, ISSUE_PERMS);
      return this.detailOf(tx, await this.load(tx, c, id), perms, c.actorId);
    });
  }

  // ───────────────────────────── writes ─────────────────────────────

  async create(auth: AuthContext, perms: ReadonlySet<string>, input: In<typeof IssueCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, ISSUE_PERMS);
      const id = randomUUID();
      if (input.operationId) {
        const { operationId, ...content } = input;
        const sent = {
          tenantId: c.tenantId,
          userId: c.actorId,
          kind: 'ISSUE_CREATE' as const,
          clientId: uuidOfOperation(operationId),
          content: [content],
        };
        if (!(await this.clientRequests.claim(tx, { ...sent, recordId: id }))) {
          const { recordId } = (await this.clientRequests.earlier(tx, sent))!;
          return this.detailOf(tx, await this.load(tx, c, recordId), perms, c.actorId);
        }
      }
      if (input.typeCode) {
        const issues = await masterIssues(tx, [{ list: 'issue_type', code: input.typeCode, path: 'typeCode' }]);
        if (issues.length) throw invalid('Unknown issue type', issues);
      }
      let owner: string | null;
      if (input.toUserId) {
        // routed to someone: up my reporting line, or down into my scope (respond permission)
        const up = await this.store.managersOf(tx, c.actorId, 10);
        if (!up.includes(input.toUserId)) {
          if (!perms.has(PERM.issueRespond)) throw notFound();
          await this.store.scope.assertVisible(tx, c.visible, input.toUserId, 'Employee');
        }
        if (input.toUserId === c.actorId)
          throw invalid('Choose someone else', [{ path: 'toUserId', code: 'SAME_USER' }]);
        owner = input.toUserId;
      } else {
        [owner = null] = await this.store.managersOf(tx, c.actorId, 1);
        if (!owner)
          throw new AppError('CONFLICT', 'You have no reporting manager to raise this to', { reason: 'NO_MANAGER' });
      }
      // SEC8-L3: the visit / customer must be mine or in my scope (same rule as reading them)
      if (input.visitId) {
        const v = await tx.visit.findFirst({ where: { id: input.visitId, deletedAt: null }, select: { userId: true } });
        if (!v || (v.userId !== c.actorId && !(await this.store.scope.isVisible(tx, c.visible, v.userId))))
          throw invalid('Unknown visit', [{ path: 'visitId', code: 'NOT_FOUND' }]);
      }
      if (input.customerId) {
        const [cu] = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT (c.assigned_user_id = ${c.actorId}::uuid
                  OR ${onUsersBeatSql(Prisma.sql`c.id`, c.actorId, c.today)}
                  OR ${this.store.scope.customerSql(c.visible, 'c')}) AS ok
            FROM customers c WHERE c.id = ${input.customerId}::uuid AND c.deleted_at IS NULL`;
        if (!cu?.ok) throw invalid('Unknown customer', [{ path: 'customerId', code: 'NOT_FOUND' }]);
      }
      const issue = await this.insert(tx, c.tenantId, {
        typeCode: input.typeCode ?? null,
        title: input.title,
        description: input.description ?? null,
        raisedBy: c.actorId,
        owner,
        customerId: input.customerId ?? null,
        visitId: input.visitId ?? null,
        exceptionId: null,
        id,
      });
      return this.detailOf(tx, issue, perms, c.actorId);
    });
  }

  private async insert(
    tx: Tx,
    tenantId: string,
    x: {
      typeCode: string | null;
      title: string;
      description: string | null;
      raisedBy: string | null;
      owner: string | null;
      customerId: string | null;
      visitId: string | null;
      exceptionId: string | null;
      id?: string;
    },
  ): Promise<Issue> {
    const wf = await loadPublishedWorkflow(tx, 'issue');
    if (!wf) throw new AppError('CONFLICT', 'The issue workflow is not published', { reason: 'WORKFLOW_MISSING' });
    const initial = wf.definition.states.find((s) => s.initial) ?? wf.definition.states[0]!;
    const sla = await this.slaHours(tx, tenantId, x.owner);
    const issue = await tx.issue.create({
      data: {
        id: x.id,
        tenantId,
        typeCode: x.typeCode,
        title: x.title,
        description: x.description,
        status: initial.code,
        workflowVersion: wf.version,
        raisedByUserId: x.raisedBy,
        ownerUserId: x.owner,
        customerId: x.customerId,
        visitId: x.visitId,
        exceptionId: x.exceptionId,
        slaDueAt: sla > 0 ? new Date(Date.now() + sla * HOUR) : null,
      },
    });
    await this.audit.record(tx, {
      tenantId,
      actorUserId: x.raisedBy,
      action: 'issue.raised',
      entity: 'issue',
      entityId: issue.id,
      after: { title: issue.title, ownerUserId: issue.ownerUserId, typeCode: issue.typeCode },
    });
    await this.event(tx, issue, 'issue.raised');
    await this.exceptions.notify(
      tx,
      tenantId,
      'issue.raised',
      [x.owner].filter((u): u is string => !!u),
      {
        issueId: issue.id,
        title: issue.title,
        userId: x.raisedBy,
      },
    );
    return issue;
  }

  private async slaHours(tx: Tx, tenantId: string, userId: string | null): Promise<number> {
    const pol = await this.store.policyOf(tx, tenantId, userId);
    return Number(pol.issueSlaHours) || 0;
  }

  /** `source` MOBILE: the phone repeats what got no answer, so a repetition is also answered without the issue. */
  async comment(
    auth: AuthContext,
    perms: ReadonlySet<string>,
    id: string,
    input: In<typeof IssueCommentRequest>,
    source: 'WEB' | 'MOBILE' = 'WEB',
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, ISSUE_PERMS);
      const recordId = randomUUID();
      const sent = input.operationId
        ? {
            tenantId: c.tenantId,
            userId: c.actorId,
            kind: 'ISSUE_COMMENT' as const,
            clientId: uuidOfOperation(input.operationId),
            content: [id, input.body],
          }
        : null;
      const earlier = sent && (await this.clientRequests.earlier(tx, sent));
      const issue = await this.load(tx, c, id, true).catch((e: unknown) => {
        if (earlier && source === 'MOBILE' && isNotFound(e)) return null;
        throw e;
      });
      if (!issue) return savedComment(id, earlier!);
      if (earlier) return this.detailOf(tx, issue, perms, c.actorId);
      if (!this.canComment(issue, c.actorId, perms))
        throw new AppError('FORBIDDEN', 'You may not reply on this issue', {
          permission: PERM.issueRespond,
          anyOf: [PERM.issueCreate, PERM.issueRespond],
        });
      if (sent && !(await this.clientRequests.claim(tx, { ...sent, recordId })))
        return this.detailOf(tx, issue, perms, c.actorId);
      await this.thread(tx, issue, 'COMMENT', c.actorId, input.body, {}, recordId);
      const saved = await tx.issue.update({
        where: { id: issue.id },
        data: { commentCount: { increment: 1 }, version: { increment: 1 }, updatedAt: new Date() },
      });
      const others = [saved.raisedByUserId, saved.ownerUserId].filter((u): u is string => !!u && u !== c.actorId);
      await this.exceptions.notify(tx, c.tenantId, 'issue.comment', others, {
        issueId: issue.id,
        title: saved.title,
        actorUserId: c.actorId,
      });
      await this.event(tx, saved, 'issue.commented');
      return this.detailOf(tx, saved, perms, c.actorId);
    });
  }

  async transition(
    auth: AuthContext,
    perms: ReadonlySet<string>,
    id: string,
    input: In<typeof IssueTransitionRequest>,
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, ISSUE_PERMS);
      const issue = await this.load(tx, c, id, true);
      if (issue.version !== input.version) throw versionConflict(issue.version, 'issue');
      const wf = await loadPublishedWorkflow(tx, 'issue');
      const t = wf?.definition.transitions.find((x) => x.from === issue.status && x.action === input.action);
      if (!wf || !t)
        throw new AppError('INVALID_TRANSITION', `${issue.status} → ${input.action} is not allowed`, {
          from: issue.status,
          action: input.action,
          allowed: (wf?.definition.transitions ?? []).filter((x) => x.from === issue.status).map((x) => x.action),
        });
      if (!this.canRun(issue, t, c.actorId, perms))
        throw new AppError('FORBIDDEN', 'You may not run this action', {
          permission: t.permissions?.[0] ?? PERM.issueCreate,
          anyOf: t.permissions?.length ? t.permissions : [PERM.issueCreate],
          ...(t.permissions?.length ? {} : { reason: 'RAISER_ONLY' }),
        });
      if (t.reasonRequired && !input.comment) throw invalid('Add a comment', [{ path: 'comment', code: 'REQUIRED' }]);
      const category = wf.definition.states.find((s) => s.code === t.to)?.category;
      const sla = category === 'DONE' ? 0 : await this.slaHours(tx, c.tenantId, issue.ownerUserId);
      const saved = await tx.issue.update({
        where: { id: issue.id },
        data: {
          status: t.to,
          resolvedAt: category === 'DONE' ? (issue.resolvedAt ?? new Date()) : null,
          ...(category === 'DONE'
            ? {}
            : { slaDueAt: sla > 0 ? new Date(Date.now() + sla * HOUR) : null, remindedAt: null }),
          commentCount: { increment: 1 },
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.thread(tx, saved, 'TRANSITION', c.actorId, input.comment ?? '', {
        from: issue.status,
        to: t.to,
        action: t.action,
      });
      await this.audit.record(tx, {
        tenantId: c.tenantId,
        actorUserId: c.actorId,
        action: `issue.${t.action}`,
        entity: 'issue',
        entityId: issue.id,
        before: { status: issue.status },
        after: { status: t.to },
      });
      const others = [saved.raisedByUserId, saved.ownerUserId].filter((u): u is string => !!u && u !== c.actorId);
      // simulator re-test: the issue's title + the action's label (workflow `issue`), never the code
      await this.exceptions.notify(tx, c.tenantId, `issue.${t.action}`, others, {
        issueId: issue.id,
        title: saved.title,
        workflowKey: 'issue',
        action: t.action,
        actorUserId: c.actorId,
      });
      await this.event(tx, saved, `issue.${t.action}`);
      return this.detailOf(tx, saved, perms, c.actorId);
    });
  }

  async escalate(auth: AuthContext, perms: ReadonlySet<string>, id: string, input: In<typeof IssueEscalateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, ISSUE_PERMS);
      const issue = await this.load(tx, c, id, true);
      if (issue.version !== input.version) throw versionConflict(issue.version, 'issue');
      if (issue.resolvedAt)
        throw new AppError('INVALID_TRANSITION', 'The issue is resolved', { from: issue.status, action: 'escalate' });
      const saved = await this.escalateIn(tx, c.tenantId, issue, c.actorId, input.comment ?? null, false);
      if (!saved)
        throw new AppError('CONFLICT', 'There is nobody above to escalate to', { reason: 'NO_HIGHER_MANAGER' });
      return this.detailOf(tx, saved, perms, c.actorId);
    });
  }

  /** Owner → the next manager up (of the current owner, else of the raiser). Null when nobody is above. */
  private async escalateIn(
    tx: Tx,
    tenantId: string,
    issue: Issue,
    actorId: string | null,
    comment: string | null,
    auto: boolean,
  ) {
    const base = issue.ownerUserId ?? issue.raisedByUserId;
    if (!base) return null;
    const [next] = await this.store.managersOf(tx, base, 1);
    if (!next) return null;
    const sla = await this.slaHours(tx, tenantId, next);
    const saved = await tx.issue.update({
      where: { id: issue.id },
      data: {
        ownerUserId: next,
        escalationLevel: { increment: 1 },
        slaDueAt: sla > 0 ? new Date(Date.now() + sla * HOUR) : null,
        remindedAt: null,
        commentCount: { increment: 1 },
        version: { increment: 1 },
        updatedAt: new Date(),
      },
    });
    await this.thread(tx, saved, 'ESCALATION', actorId, comment ?? '', { from: issue.ownerUserId, to: next, auto });
    await this.audit.record(tx, {
      tenantId,
      actorUserId: actorId,
      action: 'issue.escalated',
      entity: 'issue',
      entityId: issue.id,
      before: { ownerUserId: issue.ownerUserId },
      after: { ownerUserId: next, escalationLevel: saved.escalationLevel, auto },
    });
    await this.exceptions.notify(
      tx,
      tenantId,
      'issue.escalated',
      [next, issue.raisedByUserId].filter((u): u is string => !!u),
      { issueId: issue.id, title: issue.title },
    );
    await this.event(tx, saved, 'issue.escalated');
    return saved;
  }

  /** Repeated carry-forward escalation of an exception → an issue to the new owner (PHASE8 §5.3). */
  private async fromEscalation(
    tx: Tx,
    ex: { id: string; tenantId: string; userId: string; customerId: string | null; visitId: string | null },
    to: string,
    reason: string,
  ) {
    if (reason !== 'CARRY_FORWARD_LIMIT') return;
    const exists = await tx.issue.findFirst({ where: { exceptionId: ex.id }, select: { id: true } });
    if (exists) return;
    const user = await tx.user.findUnique({ where: { id: ex.userId }, select: { name: true } });
    const cust = ex.customerId
      ? await tx.customer.findUnique({ where: { id: ex.customerId }, select: { name: true } })
      : null;
    await this.insert(tx, ex.tenantId, {
      typeCode: (await masterIssues(tx, [{ list: 'issue_type', code: 'ESCALATION', path: 't' }])).length
        ? null
        : 'ESCALATION',
      title: `Repeated carry-forward: ${cust?.name ?? 'visit'} (${user?.name ?? ''})`.slice(0, 200),
      description:
        'The same planned work was carried forward the number of times set by planning.carryForwardEscalateAfter.',
      raisedBy: null,
      owner: to,
      customerId: ex.customerId,
      visitId: ex.visitId,
      exceptionId: ex.id,
    });
  }

  private async thread(
    tx: Tx,
    issue: Issue,
    kind: string,
    author: string | null,
    body: string,
    metadata: Record<string, unknown>,
    id: string = randomUUID(),
  ) {
    await tx.issueComment.create({
      data: {
        id,
        tenantId: issue.tenantId,
        issueId: issue.id,
        kind,
        authorUserId: author,
        body,
        metadata: metadata as Prisma.InputJsonValue,
      },
    });
  }

  private async event(tx: Tx, issue: Issue, eventType: string) {
    await this.outbox.enqueue(tx, {
      tenantId: issue.tenantId,
      aggregateType: 'issue',
      aggregateId: issue.id,
      eventType,
      payload: { issueId: issue.id, status: issue.status, ownerUserId: issue.ownerUserId, version: issue.version },
    });
  }

  /** Plannable issue types (`issue_type` metadata `plannable: true`) and the OPEN / IN_PROGRESS states of `issue`. */
  private async plannable(tx: Tx): Promise<{ types: string[]; open: string[] } | null> {
    const types = [...(await masterValues(tx, 'issue_type')).entries()]
      .filter(([, v]) => v.metadata.plannable === true)
      .map(([code]) => code);
    if (!types.length) return null;
    const wf = await loadPublishedWorkflow(tx, 'issue');
    if (!wf) return null;
    const open = wf.definition.states
      .filter((s) => s.category === 'OPEN' || s.category === 'IN_PROGRESS')
      .map((s) => s.code);
    return { types, open };
  }

  /**
   * Weekly-generation input (P8-D5 second half): open issues of a type whose `issue_type` metadata says
   * `plannable: true`, with a customer, owned by the plan owner, not visited yet and not already planned → one visit
   * item per customer (`source = ISSUE`, `originIssueId` = the oldest issue), placed like carried work on the first
   * working day with room (rank 0; the existing duplicate rule merges it with a beat visit the same day).
   *
   * Review H3: "already planned" follows the chain — an open item (PLANNED / PENDING / EXECUTED) that is the issue's
   * item, a copy of it (daily plan: `source_item_id`) or a later link of its chain (carry-forward / reschedule /
   * reassign: `origin_item_id`), or moved work still waiting for its week (`carry_forward_records`). Review L3: any open visit item for the same person and customer from the issue's day
   * on also covers it (one visit serves every open issue of that customer; see `visitDone`).
   */
  private async planInputs(tx: Tx, owner: string, from: string, _to: string): Promise<Candidate[]> {
    const pl = await this.plannable(tx);
    if (!pl) return [];
    const live = ['PLANNED', 'EXECUTED', 'PENDING'];
    const rows = await tx.$queryRaw<{ id: string; customer_id: string }[]>`
      SELECT i.id::text, i.customer_id::text FROM issues i
        JOIN customers c ON c.id = i.customer_id AND c.deleted_at IS NULL
       WHERE i.owner_user_id = ${owner}::uuid AND i.customer_id IS NOT NULL AND i.resolved_at IS NULL
         AND i.visit_id IS NULL
         AND i.type_code = ANY(${pl.types}::text[]) AND i.status = ANY(${pl.open}::text[]) AND i.created_at <= now()
         AND NOT EXISTS (
           SELECT 1 FROM plan_items o
             JOIN plan_items y ON y.deleted_at IS NULL AND y.state = ANY(${live}::text[])
                              AND (y.id = o.id OR y.source_item_id = o.id OR y.origin_item_id = o.id)
             JOIN plans p ON p.id = y.plan_id AND p.deleted_at IS NULL
            WHERE o.origin_issue_id = i.id)
         -- moved work waiting for its week's generation (reassigned / carried into a week without a plan yet)
         AND NOT EXISTS (
           SELECT 1 FROM carry_forward_records r JOIN plan_items o ON o.id = r.origin_item_id
            WHERE o.origin_issue_id = i.id AND r.to_item_id IS NULL AND r.closed_at IS NULL)
         AND NOT EXISTS (
           SELECT 1 FROM plan_items y JOIN plans p ON p.id = y.plan_id AND p.deleted_at IS NULL
            WHERE y.user_id = i.owner_user_id AND y.customer_id = i.customer_id AND y.item_type = 'VISIT'
              AND y.deleted_at IS NULL AND y.state = ANY(${['PLANNED', 'PENDING']}::text[])
              -- the issue's day in the organization's timezone (the UTC date was a day behind 00:00-05:30 IST)
              AND y.date >= (i.created_at AT TIME ZONE (SELECT t.timezone FROM tenants t WHERE t.id = i.tenant_id))::date)
       ORDER BY i.created_at, i.id`;
    const seen = new Set<string>();
    return rows
      .filter((r) => (seen.has(r.customer_id) ? false : (seen.add(r.customer_id), true)))
      .map((r, n) => ({
        customerId: r.customer_id,
        date: from,
        rank: 0,
        sequence: n,
        source: 'ISSUE',
        beatId: null,
        originIssueId: r.id,
      }));
  }

  /**
   * A completed visit closes the visit step of the issues behind it (review H3 / L3): the issues named on its plan
   * item's chain (the item, its weekly source, the chain root — whatever path carried it: daily copy, carry-forward,
   * reschedule, reassign) and every other open plannable issue of that customer owned by the visiting person raised before the check-in. Each gets
   * the visit linked and a thread entry, once.
   */
  private async visitDone(tx: Tx, e: VisitTransitionEvent): Promise<void> {
    if (e.category !== 'DONE') return;
    const chain = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT x.origin_issue_id::text AS id FROM plan_items d
        LEFT JOIN plan_items s ON s.id = d.source_item_id
        JOIN plan_items x ON x.id IN (d.id, d.source_item_id, d.origin_item_id, s.origin_item_id)
       WHERE d.visit_id = ${e.visitId}::uuid AND d.deleted_at IS NULL AND x.origin_issue_id IS NOT NULL
      UNION
      -- handed over to somebody without a weekly plan: only the record knows which planned work the visit is
      SELECT x.origin_issue_id::text FROM carry_forward_records r
        JOIN plan_items x ON x.id IN (r.origin_item_id, r.from_item_id)
       WHERE r.new_user_id = ${e.userId}::uuid AND r.from_visit_id = ${e.visitId}::uuid AND r.decision <> 'FOLLOW_UP'
         AND x.origin_issue_id IS NOT NULL`;
    const pl = await this.plannable(tx);
    const same = pl
      ? await tx.$queryRaw<{ id: string }[]>`
          SELECT i.id::text FROM issues i
           WHERE i.customer_id = ${e.customerId}::uuid AND i.owner_user_id = ${e.userId}::uuid
             AND i.resolved_at IS NULL AND i.visit_id IS NULL
             AND i.type_code = ANY(${pl.types}::text[]) AND i.status = ANY(${pl.open}::text[])
             -- an issue raised during this visit (a follow-up) is not closed by it
             AND i.created_at < (SELECT COALESCE(v.check_in_at, v.created_at) FROM visits v WHERE v.id = ${e.visitId}::uuid)`
      : [];
    for (const id of new Set([...chain, ...same].map((r) => r.id))) {
      const issue = await tx.issue.findUnique({ where: { id } });
      if (!issue || issue.visitId) continue;
      const saved = await tx.issue.update({
        where: { id },
        data: { visitId: e.visitId, version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.thread(tx, saved, 'VISIT_COMPLETED', e.actorUserId, '', { visitId: e.visitId });
      await this.event(tx, saved, 'issue.visit_completed');
    }
  }

  /** Job step: reminder at half of the SLA, escalation one level up when overdue (once per SLA window). */
  async slaSweep(tx: Tx, tenantId: string, now: Date): Promise<Record<string, number>> {
    const open = await tx.$queryRaw<{ id: string }[]>`
      SELECT i.id::text FROM issues i
       WHERE i.tenant_id = ${tenantId}::uuid AND i.sla_due_at IS NOT NULL AND i.resolved_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
                          WHERE wd.key = 'issue' AND wd.version = i.workflow_version AND s ->> 'code' = i.status
                            AND s ->> 'category' = 'DONE')
       ORDER BY i.sla_due_at LIMIT 5000`;
    let reminded = 0;
    let escalated = 0;
    for (const r of open) {
      const issue = await tx.issue.findUniqueOrThrow({ where: { id: r.id } });
      const due = issue.slaDueAt!.getTime();
      if (due <= now.getTime()) {
        const s = await this.escalateIn(tx, tenantId, issue, null, 'SLA overdue', true);
        if (s) escalated++;
        else await tx.issue.update({ where: { id: issue.id }, data: { slaDueAt: null } });
        continue;
      }
      const hours = await this.slaHours(tx, tenantId, issue.ownerUserId);
      const half = due - (hours * HOUR) / 2;
      if (!issue.remindedAt && now.getTime() >= half) {
        await tx.issue.update({ where: { id: issue.id }, data: { remindedAt: now } });
        await this.thread(tx, issue, 'REMINDER', null, '', { dueAt: issue.slaDueAt!.toISOString() });
        await this.exceptions.notify(
          tx,
          tenantId,
          'issue.sla_reminder',
          [issue.ownerUserId].filter((u): u is string => !!u),
          { issueId: issue.id, title: issue.title },
        );
        reminded++;
      }
    }
    return { issueReminders: reminded, issueEscalations: escalated };
  }
}
