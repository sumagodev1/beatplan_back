import { isCoreApprovalEntity } from '../planning/planning-defaults.js';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import {
  ApprovalRuleDefinition,
  type ApprovalRuleCreateRequest,
  type ApprovalRulePublishRequest,
  type ApprovalRuleStatusRequest,
  type ApprovalRuleUpdateRequest,
  type RuleTestRequest,
} from '../contracts/approvals.js';
import { applyLogic, checkLogic, fieldIndex, type Logic } from '../form-engine/index.js';
import { exprContext, tenantToday } from '../forms-runtime/form-runtime.service.js';
import type { ApprovalRule, Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { WorkflowStudioService } from '../workflows/workflow-studio.service.js';
import { ApprovalRoutingService, type ScopeTarget } from './approval-routing.service.js';
import { asDefinition } from '../entities/entity-studio.service.js';
import { parseWorkflow } from '../workflows/workflow-spec.js';

type In<T extends z.ZodType> = z.output<T>;
export type RuleDef = ApprovalRuleDefinition;
/** Plan limit of approval levels per rule (CR-004): default when not granted explicitly, and the absolute ceiling. */
export const APPROVAL_LEVELS_KEY = 'max_approval_levels';
export const APPROVAL_LEVELS_DEFAULT = 5;
export const APPROVAL_LEVELS_CEILING = 15;

export type MatchInput = {
  entityKey: string;
  action: string;
  boundRule?: string | null;
  data: Record<string, unknown>;
  state: string | null;
  requesterUserId: string;
  recordId?: string | null;
  /** `$ctx.roles` of the requester when they are not the caller (rule tester); default = the caller's */
  requesterRoles?: string[];
};
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** Names a rule condition reads that are not record fields (legacy aliases + $ctx). */
const NON_FIELD_VARS = new Set(['$ctx', 'state', 'requester', 'today', 'record']);

/**
 * Record fields a condition reads: `x`, `x.y` → x; `record.x` → x (the documented alias). Variables inside some / all /
 * none bodies refer to the array item, not the record.
 */
export function conditionFields(logic: Logic): Set<string> {
  const out = new Set<string>();
  const walk = (n: unknown) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!isPlainObject(n)) return;
    for (const [op, arg] of Object.entries(n)) {
      if (op === 'var') {
        const p: unknown = Array.isArray(arg) ? (arg as unknown[])[0] : arg;
        if (typeof p === 'string' && p) {
          const seg = p.split('.');
          const key = seg[0] === 'record' ? seg[1] : seg[0];
          if (key && !(seg[0] !== 'record' && NON_FIELD_VARS.has(key))) out.add(key);
        } else walk(arg);
      } else if (op === 'some' || op === 'all' || op === 'none') {
        walk(Array.isArray(arg) ? (arg as unknown[])[0] : arg);
      } else walk(arg);
    }
  };
  walk(logic);
  return out;
}
const labels = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, string>) : {});
const conflict = (current: number) =>
  new AppError('CONFLICT', 'The rule was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });
export function parseRule(v: unknown): RuleDef | null {
  const r = ApprovalRuleDefinition.safeParse(v);
  return r.success ? r.data : null;
}

/**
 * Approval rules (PHASE6_CONTRACT §5): a draft per rule key, published as immutable versions. Matching: ACTIVE rules
 * of the entity whose trigger actions contain the transition (or the rule bound by the transition), condition true;
 * highest priority wins (then key).
 */
/**
 * Rule resolution (pure, §5 / §11.6): candidates sorted by priority (highest first, then organization-saved before
 * seeded defaults, then key); a rule is triggered by
 * its entity + one of its trigger actions, or by the transition's bound rule; its condition (JSONLogic over `data`)
 * must be truthy (non-empty array). The first triggered + true rule matches; later true ones are LOWER_PRIORITY.
 * A condition that throws never matches (CONDITION_ERROR).
 */
export function pickRule<
  T extends { rule: { key: string; entityKey: string; createdBy?: string | null }; def: RuleDef },
>(
  list: readonly T[],
  m: Pick<MatchInput, 'entityKey' | 'action' | 'boundRule'>,
  data: Record<string, unknown>,
  today: string,
): { matched: T | null; candidates: { ruleKey: string; matched: boolean; reason: string }[] } {
  // SEC10-2 M3: at equal priority a rule a person of the organization saved (createdBy set) goes before a Sumago
  // default (seeded, createdBy null); then the key
  const seeded = (x: T) => (x.rule.createdBy ? 0 : 1);
  const sorted = [...list].sort(
    (a, b) => b.def.priority - a.def.priority || seeded(a) - seeded(b) || a.rule.key.localeCompare(b.rule.key),
  );
  const candidates: { ruleKey: string; matched: boolean; reason: string }[] = [];
  let matched: T | null = null;
  for (const c of sorted) {
    const triggered =
      c.rule.entityKey === m.entityKey && (c.def.triggerActions.includes(m.action) || m.boundRule === c.rule.key);
    if (!triggered) {
      candidates.push({ ruleKey: c.rule.key, matched: false, reason: 'TRIGGER_MISMATCH' });
      continue;
    }
    let ok = true;
    let reason = 'MATCHED';
    if (c.def.condition !== undefined) {
      try {
        const v = applyLogic(c.def.condition, data, { today });
        ok = !!v && !(Array.isArray(v) && v.length === 0);
        if (!ok) reason = 'CONDITION_FALSE';
      } catch {
        ok = false;
        reason = 'CONDITION_ERROR';
      }
    }
    candidates.push({
      ruleKey: c.rule.key,
      matched: ok && !matched,
      reason: ok && matched ? 'LOWER_PRIORITY' : reason,
    });
    if (ok && !matched) matched = c;
  }
  return { matched, candidates };
}

@Injectable()
export class ApprovalRulesService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
    private readonly routing: ApprovalRoutingService,
    private readonly workflows: WorkflowStudioService,
    private readonly entitlements: EntitlementService,
  ) {}

  /**
   * Approval levels a rule may have (CR-004, §11.9): the plan limit `max_approval_levels` (tenant overrides apply),
   * default 5 when the organization's entitlements do not carry it, unlimited (null) = the absolute ceiling.
   */
  async maxLevels(tenantId: string): Promise<number> {
    const r = await this.entitlements.checkEntitlement(tenantId, APPROVAL_LEVELS_KEY);
    if (r.kind !== 'LIMIT' || r.limit === undefined) return APPROVAL_LEVELS_DEFAULT;
    if (r.limit === null) return APPROVAL_LEVELS_CEILING;
    return Math.min(Math.max(r.limit, 1), APPROVAL_LEVELS_CEILING);
  }

  onModuleInit(): void {
    // Workflow publish: a transition's approvalRule must exist.
    this.workflows.registerCheck(async (tx, spec) => {
      const issues = [];
      for (const [i, t] of spec.transitions.entries()) {
        if (
          t.approvalRule &&
          !(await tx.approvalRule.findFirst({ where: { key: t.approvalRule }, select: { id: true } }))
        ) {
          issues.push({
            path: `transitions.${i}.approvalRule`,
            code: 'RULE_NOT_FOUND',
            params: { rule: t.approvalRule },
          });
        }
      }
      return issues;
    });
  }

  private async pendingCounts(tx: Tx) {
    const rows = await tx.approvalRequest.groupBy({
      by: ['ruleKey'],
      where: { status: 'PENDING' },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.ruleKey, r._count._all]));
  }

  private summary(r: ApprovalRule, pending: number) {
    const d = parseRule(r.draft);
    return {
      id: r.id,
      key: r.key,
      labels: labels(r.labels),
      entityKey: r.entityKey,
      status: r.status,
      publishedVersion: r.publishedVersion,
      hasDraftChanges: r.draftDirty,
      priority: d?.priority ?? 0,
      triggerActions: d?.triggerActions ?? [],
      pendingRequests: pending,
      version: r.version,
      updatedAt: r.updatedAt.toISOString(),
    };
  }

  async list(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const [rows, pending] = await Promise.all([
        tx.approvalRule.findMany({ orderBy: [{ entityKey: 'asc' }, { key: 'asc' }] }),
        this.pendingCounts(tx),
      ]);
      return rows.map((r) => this.summary(r, pending.get(r.key) ?? 0));
    });
  }

  private async require(tx: Tx, key: string, lock = false) {
    const r = await tx.approvalRule.findFirst({ where: { key } });
    if (!r) throw new AppError('NOT_FOUND', 'Rule not found');
    if (lock) await tx.$queryRaw`SELECT id FROM approval_rules WHERE id = ${r.id}::uuid FOR UPDATE`;
    return r;
  }

  async get(auth: AuthContext, key: string) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.detail(tx, key));
  }

  private async detail(tx: Tx, key: string) {
    const r = await this.require(tx, key);
    const [versions, pending] = await Promise.all([
      tx.approvalRuleVersion.findMany({ where: { ruleKey: key }, orderBy: { version: 'desc' } }),
      this.pendingCounts(tx),
    ]);
    const pub = versions.find((v) => v.version === r.publishedVersion);
    const draft = parseRule(r.draft)!;
    return {
      ...this.summary(r, pending.get(key) ?? 0),
      warnings: await this.warnings(tx, r.entityKey, draft),
      draft,
      published: pub ? parseRule(pub.definition) : null,
      versions: versions.map((v) => ({
        version: v.version,
        publishedAt: v.publishedAt.toISOString(),
        publishedBy: v.publishedBy,
        reason: v.reason,
      })),
    };
  }

  /**
   * Non-blocking checks (L12): trigger actions the entity's published workflow does not have (UNKNOWN_ACTION) and
   * condition variables that are no field of the entity's published definition (UNKNOWN_FIELD).
   */
  private async warnings(tx: Tx, entityKey: string, d: RuleDef) {
    const out: { path: string; code: string; params?: Record<string, unknown> }[] = [];
    const e = await tx.dynamicEntity.findFirst({ where: { key: entityKey } });
    const v = e?.publishedVersion
      ? await tx.dynamicEntityVersion.findFirst({ where: { entityKey, version: e.publishedVersion } })
      : null;
    if (!v) return out;
    const def = asDefinition(v.definition);
    const wf = def.workflowKey
      ? await tx.workflowDefinition.findFirst({ where: { key: def.workflowKey, isPublished: true } })
      : null;
    const spec = wf ? parseWorkflow(wf.definition) : null;
    const actions = new Set(spec?.transitions.map((t) => t.action) ?? []);
    d.triggerActions.forEach((a, i) => {
      if (!actions.has(a))
        out.push({ path: `definition.triggerActions.${i}`, code: 'UNKNOWN_ACTION', params: { action: a } });
    });
    if (d.condition !== undefined) {
      const fields = fieldIndex(def.schema);
      for (const k of conditionFields(d.condition))
        if (!fields.has(k)) out.push({ path: 'definition.condition', code: 'UNKNOWN_FIELD', params: { key: k } });
    }
    return out;
  }

  /** Save-time checks: entity exists, condition is safe JSONLogic, named users / roles exist, tree exists. */
  private async check(tx: Tx, entityKey: string, d: RuleDef, maxLevels: number) {
    if (d.steps.length > maxLevels) {
      throw new AppError('QUOTA_EXCEEDED', 'This rule has more approval levels than your plan allows', {
        key: APPROVAL_LEVELS_KEY,
        limit: maxLevels,
        used: d.steps.length,
        path: 'definition.steps',
        upgradeHint: maxLevels < APPROVAL_LEVELS_CEILING,
      });
    }
    const issues: { path: string; code: string; params?: Record<string, unknown> }[] = [];
    // Phase 8: core objects (plans, plan changes, …) are routed by the engine without a dynamic entity
    if (
      !isCoreApprovalEntity(entityKey) &&
      !(await tx.dynamicEntity.findFirst({ where: { key: entityKey }, select: { id: true } }))
    ) {
      issues.push({ path: 'entityKey', code: 'ENTITY_NOT_FOUND', params: { entity: entityKey } });
    }
    if (d.condition !== undefined) issues.push(...checkLogic(d.condition, 'definition.condition'));
    if (!(await tx.hierarchyTree.findFirst({ where: { key: d.treeKey }, select: { id: true } }))) {
      issues.push({ path: 'definition.treeKey', code: 'TREE_NOT_FOUND', params: { tree: d.treeKey } });
    }
    for (const [i, s] of d.steps.entries()) {
      const p = `definition.steps.${i}`;
      if (s.route.type === 'USERS') {
        const found = await tx.user.count({ where: { id: { in: s.route.userIds } } });
        if (found !== new Set(s.route.userIds).size)
          issues.push({ path: `${p}.route.userIds`, code: 'USER_NOT_FOUND' });
      }
      if (s.route.type === 'ROLE_AT_ANCESTOR') {
        const role = await tx.role.findFirst({
          where: { key: s.route.roleKey, deletedAt: null },
          select: { id: true },
        });
        if (!role)
          issues.push({ path: `${p}.route.roleKey`, code: 'ROLE_NOT_FOUND', params: { role: s.route.roleKey } });
      }
      if ([...s.reminderHours].sort((a, b) => a - b).join() !== s.reminderHours.join()) {
        issues.push({ path: `${p}.reminderHours`, code: 'NOT_ASCENDING' });
      }
    }
    if (issues.length) throw new AppError('VALIDATION_FAILED', 'The rule has errors', issues);
  }

  async create(auth: AuthContext, input: In<typeof ApprovalRuleCreateRequest>) {
    const maxLevels = await this.maxLevels(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (await tx.approvalRule.findFirst({ where: { key: input.key }, select: { id: true } })) {
        throw new AppError('DUPLICATE', 'A rule with this key exists', { key: input.key });
      }
      await this.check(tx, input.entityKey, input.definition, maxLevels);
      const r = await tx.approvalRule.create({
        data: {
          tenantId: auth.tenantId,
          key: input.key,
          labels: input.labels,
          entityKey: input.entityKey,
          draft: input.definition as Prisma.InputJsonValue,
          createdBy: auth.userId,
        },
      });
      await this.changed(
        tx,
        auth,
        'approval_rule.created',
        r.id,
        null,
        { key: r.key, entityKey: r.entityKey },
        input.reason,
      );
      return this.detail(tx, r.key);
    });
  }

  async update(auth: AuthContext, key: string, input: In<typeof ApprovalRuleUpdateRequest>) {
    const maxLevels = await this.maxLevels(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const r = await this.require(tx, key, true);
      if (r.version !== input.version) throw conflict(r.version);
      if (input.definition) await this.check(tx, r.entityKey, input.definition, maxLevels);
      await tx.approvalRule.update({
        where: { id: r.id },
        data: {
          ...(input.labels ? { labels: input.labels } : {}),
          ...(input.definition ? { draft: input.definition as Prisma.InputJsonValue, draftDirty: true } : {}),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.changed(
        tx,
        auth,
        'approval_rule.draft_saved',
        r.id,
        { draft: r.draft },
        { draft: input.definition, labels: input.labels },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  /** Publish the draft as version n+1; the first publish activates the rule. Pending requests keep their version. */
  async publish(auth: AuthContext, key: string, input: In<typeof ApprovalRulePublishRequest>) {
    const maxLevels = await this.maxLevels(auth.tenantId);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const r = await this.require(tx, key, true);
      if (r.version !== input.version) throw conflict(r.version);
      const d = parseRule(r.draft);
      if (!d)
        throw new AppError('VALIDATION_FAILED', 'The draft is not a valid rule', [
          { path: 'definition', code: 'INVALID' },
        ]);
      await this.check(tx, r.entityKey, d, maxLevels);
      const last = await tx.approvalRuleVersion.aggregate({ where: { ruleKey: key }, _max: { version: true } });
      const toVersion = (last._max.version ?? 0) + 1;
      await tx.approvalRuleVersion.create({
        data: {
          tenantId: auth.tenantId,
          ruleId: r.id,
          ruleKey: key,
          version: toVersion,
          definition: d as Prisma.InputJsonValue,
          publishedBy: auth.userId,
          reason: input.reason,
        },
      });
      await tx.approvalRule.update({
        where: { id: r.id },
        data: {
          publishedVersion: toVersion,
          draftDirty: false,
          status: r.status === 'DRAFT' ? 'ACTIVE' : r.status,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.changed(
        tx,
        auth,
        'approval_rule.published',
        r.id,
        { version: r.publishedVersion },
        { version: toVersion },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  async setStatus(auth: AuthContext, key: string, active: boolean, input: In<typeof ApprovalRuleStatusRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const r = await this.require(tx, key, true);
      if (r.version !== input.version) throw conflict(r.version);
      if (active && !r.publishedVersion)
        throw new AppError('CONFLICT', 'Publish the rule first', { reason: 'NOT_PUBLISHED' });
      const status = active ? 'ACTIVE' : 'INACTIVE';
      if (r.status === status) throw new AppError('CONFLICT', `The rule is already ${status}`, { reason: 'NO_CHANGE' });
      await tx.approvalRule.update({
        where: { id: r.id },
        data: { status, version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.changed(
        tx,
        auth,
        active ? 'approval_rule.activated' : 'approval_rule.deactivated',
        r.id,
        { status: r.status },
        { status },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  private async changed(
    tx: Tx,
    auth: AuthContext,
    action: string,
    id: string,
    before: unknown,
    after: unknown,
    reason: string,
  ) {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action,
      entity: 'approval_rule',
      entityId: id,
      before,
      after,
      reason,
    });
    await this.config.bump(tx, auth.tenantId, {
      changeType: action,
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
  }

  // ───────────────────────────── matching ─────────────────────────────

  /**
   * Fields of `entityKey` records that the ACTIVE published rules triggered by `transitions` read (by action or bound
   * rule); '*' when such a rule has no condition (it approves the record as a whole). Used for locked fields (§11.8).
   */
  async watchedFields(
    tx: Tx,
    entityKey: string,
    transitions: readonly { action: string; approvalRule?: string }[],
  ): Promise<Set<string>> {
    const out = new Set<string>();
    if (!transitions.length) return out;
    const rules = await tx.approvalRule.findMany({
      where: { entityKey, status: 'ACTIVE', publishedVersion: { not: null } },
    });
    if (!rules.length) return out;
    const versions = await tx.approvalRuleVersion.findMany({
      where: { OR: rules.map((r) => ({ ruleKey: r.key, version: r.publishedVersion ?? 0 })) },
    });
    for (const r of rules) {
      const def = parseRule(versions.find((v) => v.ruleKey === r.key)?.definition);
      if (!def) continue;
      const hit = transitions.some((t) => def.triggerActions.includes(t.action) || t.approvalRule === r.key);
      if (!hit) continue;
      if (def.condition === undefined) out.add('*');
      else for (const k of conditionFields(def.condition)) out.add(k);
    }
    return out;
  }

  /** Evaluates candidates (published ACTIVE rules, or one rule's draft); first match = highest priority. */
  async evaluate(
    tx: Tx,
    m: MatchInput,
    draftOf?: string,
  ): Promise<{
    matched: { rule: ApprovalRule; def: RuleDef; version: number | null } | null;
    candidates: { ruleKey: string; matched: boolean; reason: string }[];
  }> {
    const rules = await tx.approvalRule.findMany({
      where: draftOf ? { key: draftOf } : { entityKey: m.entityKey, status: 'ACTIVE', publishedVersion: { not: null } },
    });
    if (!rules.length) return { matched: null, candidates: [] };
    const versions = draftOf
      ? []
      : await tx.approvalRuleVersion.findMany({
          where: { OR: rules.map((r) => ({ ruleKey: r.key, version: r.publishedVersion ?? 0 })) },
        });
    const today = await tenantToday(tx);
    // §11.1: fields at the top level and under `record`, legacy aliases state / requester / today, and $ctx.
    const data = {
      ...m.data,
      record: m.data,
      state: m.state,
      requester: { id: m.requesterUserId },
      today,
      $ctx: exprContext({
        userId: m.requesterUserId,
        state: m.state,
        entityKey: m.entityKey,
        recordId: m.recordId ?? null,
        ...(m.requesterRoles ? { roles: m.requesterRoles } : {}),
      }),
    };
    const list = rules
      .map((r) => {
        const v = versions.find((x) => x.ruleKey === r.key);
        const def = parseRule(draftOf ? r.draft : v?.definition);
        return def ? { rule: r, def, version: draftOf ? null : (v?.version ?? null) } : null;
      })
      .filter((x): x is NonNullable<typeof x> => !!x);
    return pickRule(list, m, data, today);
  }

  /** The rule a transition of the entity's current workflow binds (`approvalRule`), for the tester. */
  private async boundRule(tx: Tx, entityKey: string, action: string, state: string | null): Promise<string | null> {
    const e = await tx.dynamicEntity.findFirst({ where: { key: entityKey } });
    const v = e?.publishedVersion
      ? await tx.dynamicEntityVersion.findFirst({ where: { entityKey, version: e.publishedVersion } })
      : null;
    const wfKey = v ? asDefinition(v.definition).workflowKey : null;
    const wf = wfKey ? await tx.workflowDefinition.findFirst({ where: { key: wfKey, isPublished: true } }) : null;
    const spec = wf ? parseWorkflow(wf.definition) : null;
    const t = spec?.transitions.find((x) => x.action === action && (state == null || x.from === state));
    return t?.approvalRule ?? null;
  }

  /** Keys of the granting roles a person holds (`$ctx.roles` when the rule tester names another requester). */
  private async roleKeysOf(tx: Tx, userId: string): Promise<string[]> {
    const links = await tx.userRole.findMany({ where: { userId }, select: { roleId: true } });
    if (!links.length) return [];
    const roles = await tx.role.findMany({
      where: {
        id: { in: links.map((l) => l.roleId) },
        deletedAt: null,
        status: { in: ['ACTIVE', 'RECONFIRMATION_REQUIRED'] },
      },
      select: { key: true },
    });
    return roles.map((r) => r.key).sort();
  }

  /** Rule tester (no side effects, read-only transaction work): matched rule and the approvers each step would get now. */
  async test(auth: AuthContext, input: In<typeof RuleTestRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const requester = await tx.user.findFirst({
        where: { id: input.requesterUserId },
        select: { id: true, name: true },
      });
      if (!requester)
        throw new AppError('VALIDATION_FAILED', 'Unknown requester', [{ path: 'requesterUserId', code: 'NOT_FOUND' }]);
      if (input.ownerUserId && !(await tx.user.findFirst({ where: { id: input.ownerUserId }, select: { id: true } }))) {
        throw new AppError('VALIDATION_FAILED', 'Unknown owner', [{ path: 'ownerUserId', code: 'NOT_FOUND' }]);
      }
      if (input.ruleKey) await this.require(tx, input.ruleKey);
      const { matched, candidates } = await this.evaluate(
        tx,
        {
          entityKey: input.entityKey,
          action: input.transition,
          boundRule: await this.boundRule(tx, input.entityKey, input.transition, input.state ?? null),
          data: input.record,
          state: input.state ?? null,
          requesterUserId: requester.id,
          requesterRoles: await this.roleKeysOf(tx, requester.id),
        },
        input.ruleKey,
      );
      const node = await this.routing.primaryNode(tx, requester.id, matched?.def.treeKey ?? 'ORG_REPORTING');
      const target = await this.target(tx, input.entityKey, input.ownerUserId ?? requester.id, input.nodeId ?? null);
      const steps = [];
      if (matched) {
        const exclude = matched.def.selfApproval === 'FORBIDDEN' ? [requester.id] : [];
        for (const [index, s] of matched.def.steps.entries()) {
          const resolved = await this.routing.resolveStep(tx, matched.def, s, requester.id, node, target);
          const all = matched.def.delegationAllowed
            ? [
                ...resolved,
                ...(await this.routing.delegatesOf(
                  tx,
                  resolved.map((r) => r.userId),
                  input.entityKey,
                  exclude,
                  target,
                )),
              ]
            : resolved;
          const names = await tx.user.findMany({
            where: { id: { in: all.map((r) => r.userId) } },
            select: { id: true, name: true },
          });
          steps.push({
            index,
            mode: s.mode,
            slaHours: s.slaHours ?? null,
            approvers: all.map((r) => ({
              userId: r.userId,
              name: names.find((n) => n.id === r.userId)?.name ?? '',
              via: r.via,
              reason: r.reason,
            })),
          });
        }
      }
      return {
        matched: matched
          ? { ruleKey: matched.rule.key, version: matched.version, priority: matched.def.priority }
          : null,
        candidates,
        requester: { id: requester.id, name: requester.name, nodeId: node?.id ?? null, nodeName: node?.name ?? null },
        steps,
      };
    });
  }

  /** Scope target of a record of `entityKey` (owner + node of the entity's tree). */
  async target(tx: Tx, entityKey: string, ownerUserId: string, nodeId: string | null): Promise<ScopeTarget> {
    const e = await tx.dynamicEntity.findFirst({ where: { key: entityKey } });
    const v = e?.publishedVersion
      ? await tx.dynamicEntityVersion.findFirst({ where: { entityKey, version: e.publishedVersion } })
      : null;
    const nodeTreeKey = v ? (asDefinition(v.definition).nodeTreeKey ?? null) : null;
    return { ownerUserId, nodeId: nodeTreeKey ? nodeId : null, nodeTreeKey };
  }
}
