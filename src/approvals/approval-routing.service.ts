import { Injectable } from '@nestjs/common';
import type { ApprovalRuleDefinition } from '../contracts/approvals.js';
import { type DataScope, Prisma } from '../generated/prisma/client.js';
import { validOn } from '../hierarchy/hierarchy-sql.js';
import type { Tx } from '../prisma/prisma.service.js';
import { GRANTING_ROLE_STATUSES } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { broadestGrant, grantOf } from '../rbac/scope.js';
import { ScopeService } from '../rbac/scope.service.js';

export type Step = ApprovalRuleDefinition['steps'][number];
export type Via = 'ROUTE' | 'FALLBACK' | 'DELEGATED' | 'ESCALATED' | 'REROUTED';
export type Resolved = {
  userId: string;
  nodeId: string | null;
  via: Via;
  delegatedFromUserId?: string | null;
  /** Standing delegation the row comes from (revoking it removes only its rows, L4 / M10) */
  delegationId?: string | null;
  reason: { code: string; params: Record<string, unknown> };
};
/** What an approver must have in scope: the record owner and (entities linked to a tree) the record node. */
export type ScopeTarget = { ownerUserId: string; nodeId: string | null; nodeTreeKey: string | null };
type Person = { userId: string; nodeId: string; nodeName: string; depth: number };

/**
 * Fallback approver roles when an organization has no approval_settings row — the same value as the column default
 * (migration 20261225100000). The organization changes it with PUT /approvals/settings (M13).
 */
/** Self-approval FORBIDDEN → the requester is never an approver of their own request (any route, fallback). */
export function excludedApprovers(
  def: Pick<ApprovalRuleDefinition, 'selfApproval'>,
  requesterUserId: string,
): string[] {
  return def.selfApproval === 'FORBIDDEN' ? [requesterUserId] : [];
}

/** USERS route: the named people in their configured order, duplicates and excluded people removed. */
export function namedApprovers(userIds: readonly string[], exclude: readonly string[]): string[] {
  return userIds.filter((id, i) => !exclude.includes(id) && userIds.indexOf(id) === i);
}

/** Core objects about a subject person whose hierarchy routes start from that person (see routeNode). */
const SUBJECT_ROUTED = new Set(['plan', 'plan_change']);

export const DEFAULT_FALLBACK_ROLE_KEYS: readonly string[] = ['ORG_ADMIN'];
const granting = Prisma.join(GRANTING_ROLE_STATUSES.map((s) => Prisma.sql`${s}::"RoleStatus"`));

/**
 * Approver resolution (PHASE6_CONTRACT §5, §11.6). An approver is an ACTIVE person holding `approval.request.act`
 * through a granting role whose data scope (per permission, CR-006) covers the record: its owner, or its node for
 * entities linked to a tree. Hierarchy routes walk the requester's primary node up the closure table (back
 * traversal) and stop at the nearest level where at least one such person sits. With selfApproval FORBIDDEN the
 * requester is never an approver. Nobody found → the holders of the organization's fallback roles (FALLBACK;
 * approval_settings, default ORG_ADMIN). Delegations (active today in the
 * organization's timezone, entity covered) add the delegate next to the approver, under the same checks.
 */
@Injectable()
export class ApprovalRoutingService {
  constructor(private readonly scope: ScopeService) {}

  /** Primary node of a user in a tree today (null = not placed). */
  async primaryNode(tx: Tx, userId: string, treeKey: string): Promise<{ id: string; name: string } | null> {
    const [row] = await tx.$queryRaw<{ id: string; name: string }[]>`
      SELECT n.id, n.name FROM node_user_assignments a JOIN hierarchy_nodes n ON n.id = a.node_id
       WHERE a.user_id = ${userId}::uuid AND a.tree_key = ${treeKey} AND a.is_primary AND n.deleted_at IS NULL
         AND ${validOn('a')}
       ORDER BY a.effective_from DESC LIMIT 1`;
    return row ?? null;
  }

  /**
   * Node where hierarchy routes start (simulator B1). Objects about a subject person (plan, plan change) start from
   * the subject's (plan owner's) node: an administrator or another manager submitting an employee's plan routes to the
   * employee's managers, never "above the submitter". Exception (BUILD_GUIDE P.2 step 3): a submitter who sits above
   * the owner in the same tree and is not at its top counts the levels from their own node (Sales Manager submits an
   * executive's week → the Area Manager approves). Everything else starts from the submitter.
   */
  async routeNode(
    tx: Tx,
    treeKey: string,
    entityKey: string,
    requesterUserId: string,
    ownerUserId: string | null,
  ): Promise<{ id: string; name: string } | null> {
    const mine = await this.primaryNode(tx, requesterUserId, treeKey);
    if (!SUBJECT_ROUTED.has(entityKey) || !ownerUserId || ownerUserId === requesterUserId) return mine;
    const owner = await this.primaryNode(tx, ownerUserId, treeKey);
    if (!owner) return mine;
    if (mine) {
      const [r] = await tx.$queryRaw<{ above: boolean; root: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM hierarchy_closure c
                        WHERE c.ancestor_id = ${mine.id}::uuid AND c.descendant_id = ${owner.id}::uuid) AS above,
               COALESCE((SELECT n.parent_id IS NULL FROM hierarchy_nodes n WHERE n.id = ${mine.id}::uuid), TRUE) AS root`;
      if (r?.above && !r.root) return mine;
    }
    return owner;
  }

  /** SQL: user `col` is ACTIVE and holds approval.request.act through a granting role. */
  private eligibleSql(col: Prisma.Sql): Prisma.Sql {
    return Prisma.sql`EXISTS (SELECT 1 FROM users uu JOIN user_roles ur ON ur.user_id = uu.id JOIN roles r ON r.id = ur.role_id
       WHERE uu.id = ${col} AND uu.status = 'ACTIVE' AND r.status IN (${granting}) AND r.deleted_at IS NULL
         AND ${PERM.approvalAct} = ANY(r.permission_keys))`;
  }

  /**
   * Can `userId` decide a request about `target` now: ACTIVE, holds approval.request.act, and the broadest scope of
   * the roles holding it covers the owner (or the node, for entities linked to a tree).
   */
  async canDecide(tx: Tx, userId: string, target: ScopeTarget): Promise<boolean> {
    return (await this.decidable(tx, [userId], target)).has(userId);
  }

  /**
   * Batch form of canDecide (M15): one query for the granting roles of all `userIds`; ORG scopes need nothing more,
   * the others one EXISTS each.
   */
  async decidable(tx: Tx, userIds: readonly string[], target: ScopeTarget): Promise<Set<string>> {
    const ids = [...new Set(userIds)];
    const ok = new Set<string>();
    if (!ids.length) return ok;
    const roles = await tx.$queryRaw<{ userId: string; scope: DataScope; depth: number | null }[]>`
      SELECT u.id AS "userId", r.data_scope AS scope, r.scope_max_depth AS depth
        FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
       WHERE u.id = ANY(${ids}::uuid[]) AND u.status = 'ACTIVE' AND r.status IN (${granting}) AND r.deleted_at IS NULL
         AND ${PERM.approvalAct} = ANY(r.permission_keys)`;
    const byUser = new Map<string, typeof roles>();
    for (const r of roles) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r]);
    for (const [userId, list] of byUser) {
      const g = broadestGrant(list.map((r) => grantOf(r.scope, r.depth)));
      if (!g) continue;
      const v = { scope: g.scope, actorId: userId, maxDepth: g.maxDepth };
      if (await this.scope.isVisible(tx, v, target.ownerUserId)) {
        ok.add(userId);
        continue;
      }
      if (!target.nodeId || !target.nodeTreeKey || g.scope === 'OWN') continue;
      const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT ${this.scope.nodeSql(v, target.nodeTreeKey, Prisma.sql`${target.nodeId}::uuid`)} AS ok`;
      if (row?.ok === true) ok.add(userId);
    }
    return ok;
  }

  /**
   * Batch for ONE person over many targets (list rows, no query per row): which targets their approval.request.act
   * grant covers — the same rule as canDecide (owner in scope, or the node for node targets). Two statements.
   */
  async decidableTargets(tx: Tx, userId: string, targets: readonly ScopeTarget[]): Promise<boolean[]> {
    if (!targets.length) return [];
    const roles = await tx.$queryRaw<{ scope: DataScope; depth: number | null }[]>`
      SELECT r.data_scope AS scope, r.scope_max_depth AS depth
        FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
       WHERE u.id = ${userId}::uuid AND u.status = 'ACTIVE' AND r.status IN (${granting}) AND r.deleted_at IS NULL
         AND ${PERM.approvalAct} = ANY(r.permission_keys)`;
    const g = broadestGrant(roles.map((r) => grantOf(r.scope, r.depth)));
    if (!g) return targets.map(() => false);
    if (g.scope === 'ORG') return targets.map(() => true);
    const v = { scope: g.scope, actorId: userId, maxDepth: g.maxDepth };
    const trees = [...new Set(targets.map((t) => t.nodeTreeKey).filter((x): x is string => !!x))];
    const nodeOk =
      g.scope === 'OWN' || !trees.length
        ? Prisma.sql`FALSE`
        : Prisma.join(
            trees.map((k) => Prisma.sql`(x.tree = ${k} AND ${this.scope.nodeSql(v, k, Prisma.sql`x.node`)})`),
            ' OR ',
          );
    const rows = await tx.$queryRaw<{ idx: bigint; ok: boolean | null }[]>`
      SELECT x.idx, (${this.scope.sql(v, Prisma.sql`x.owner`)} OR (x.node IS NOT NULL AND (${nodeOk}))) AS ok
        FROM unnest(${targets.map((t) => t.ownerUserId)}::uuid[], ${targets.map((t) => t.nodeId ?? null)}::uuid[],
                    ${targets.map((t) => t.nodeTreeKey ?? null)}::text[]) WITH ORDINALITY AS x(owner, node, tree, idx)`;
    const out = targets.map(() => false);
    for (const r of rows) out[Number(r.idx) - 1] = r.ok === true;
    return out;
  }

  private async filterDecide<T extends { userId: string }>(tx: Tx, people: T[], target: ScopeTarget): Promise<T[]> {
    const ok = await this.decidable(
      tx,
      people.map((p) => p.userId),
      target,
    );
    return people.filter((p) => ok.has(p.userId));
  }

  /** Fallback approver role keys of the organization (approval_settings; tenant data, M13). */
  async fallbackRoleKeys(tx: Tx): Promise<readonly string[]> {
    const s = await tx.approvalSetting.findFirst({ select: { fallbackRoleKeys: true } });
    return s?.fallbackRoleKeys.length ? s.fallbackRoleKeys : DEFAULT_FALLBACK_ROLE_KEYS;
  }

  /** Eligible people on the ancestors of `nodeId` (depth ≥ minDepth), nearest first; optional role filter. */
  private async ancestorsPeople(
    tx: Tx,
    treeKey: string,
    nodeId: string,
    minDepth: number,
    exclude: string[],
    roleKey?: string,
  ): Promise<Person[]> {
    const role = roleKey
      ? Prisma.sql`AND EXISTS (SELECT 1 FROM user_roles ur2 JOIN roles r2 ON r2.id = ur2.role_id
                     WHERE ur2.user_id = a.user_id AND r2.key = ${roleKey} AND r2.status IN (${granting}) AND r2.deleted_at IS NULL)`
      : Prisma.empty;
    const ex = exclude.length
      ? Prisma.sql`AND a.user_id NOT IN (${Prisma.join(exclude.map((e) => Prisma.sql`${e}::uuid`))})`
      : Prisma.empty;
    return tx.$queryRaw<Person[]>`
      SELECT DISTINCT a.user_id AS "userId", c.ancestor_id AS "nodeId", n.name AS "nodeName", c.depth
        FROM hierarchy_closure c
        JOIN hierarchy_nodes n ON n.id = c.ancestor_id AND n.deleted_at IS NULL
        JOIN node_user_assignments a ON a.node_id = c.ancestor_id AND a.tree_key = ${treeKey} AND ${validOn('a')}
       WHERE c.descendant_id = ${nodeId}::uuid AND c.tree_key = ${treeKey} AND c.depth >= ${minDepth}
         AND ${this.eligibleSql(Prisma.raw('a.user_id'))} ${role} ${ex}
       ORDER BY c.depth, a.user_id`;
  }

  /** Back traversal: the nearest depth with at least one person who may decide (one row per person). */
  private async nearest(tx: Tx, people: Person[], target: ScopeTarget): Promise<Person[]> {
    const depths = [...new Set(people.map((p) => p.depth))];
    for (const d of depths) {
      const seen = new Set<string>();
      const level = people.filter((p) => p.depth === d && !seen.has(p.userId) && (seen.add(p.userId), true));
      const ok = await this.filterDecide(tx, level, target);
      if (ok.length) return ok;
    }
    return [];
  }

  /** Holders of the organization's fallback roles (approval_settings) who may decide (FALLBACK). */
  async orgAdmins(tx: Tx, exclude: string[], target: ScopeTarget): Promise<Resolved[]> {
    const ex = exclude.length
      ? Prisma.sql`AND u.id NOT IN (${Prisma.join(exclude.map((e) => Prisma.sql`${e}::uuid`))})`
      : Prisma.empty;
    const keys = [...(await this.fallbackRoleKeys(tx))];
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT u.id FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id
       WHERE r.key = ANY(${keys}::text[]) AND r.status IN (${granting}) AND r.deleted_at IS NULL AND u.status = 'ACTIVE' ${ex}
       ORDER BY u.id`;
    const ok = await this.filterDecide(
      tx,
      rows.map((r) => ({ userId: r.id })),
      target,
    );
    return ok.map((r) => ({
      userId: r.userId,
      nodeId: null,
      via: 'FALLBACK',
      reason: { code: 'FALLBACK_ORG_ADMIN', params: {} },
    }));
  }

  /**
   * Approvers of one step. `requesterNode` = the requester's primary node in the rule's tree (null = not placed:
   * hierarchy routes fall back to the Org Admins). `extraLevels` starts the walk higher (escalation).
   */
  async resolveStep(
    tx: Tx,
    def: Pick<ApprovalRuleDefinition, 'treeKey' | 'selfApproval'>,
    step: Step,
    requesterUserId: string,
    requesterNode: { id: string; name: string } | null,
    target: ScopeTarget,
    extraLevels = 0,
  ): Promise<Resolved[]> {
    const exclude = excludedApprovers(def, requesterUserId);
    let out: Resolved[] = [];
    const r = step.route;
    if (r.type === 'LEVELS_UP' && requesterNode) {
      const levels = r.levels + extraLevels;
      const people = await this.nearest(
        tx,
        await this.ancestorsPeople(tx, def.treeKey, requesterNode.id, levels, exclude),
        target,
      );
      out = people.map((p) => ({
        userId: p.userId,
        nodeId: p.nodeId,
        via: 'ROUTE',
        reason: { code: 'LEVELS_UP', params: { levels, depth: p.depth, nodeId: p.nodeId, nodeName: p.nodeName } },
      }));
    } else if (r.type === 'ROLE_AT_ANCESTOR' && requesterNode) {
      const people = await this.nearest(
        tx,
        await this.ancestorsPeople(tx, def.treeKey, requesterNode.id, 1 + extraLevels, exclude, r.roleKey),
        target,
      );
      out = people.map((p) => ({
        userId: p.userId,
        nodeId: p.nodeId,
        via: 'ROUTE',
        reason: {
          code: 'ROLE_AT_ANCESTOR',
          params: { roleKey: r.roleKey, depth: p.depth, nodeId: p.nodeId, nodeName: p.nodeName },
        },
      }));
    } else if (r.type === 'USERS') {
      const named = namedApprovers(r.userIds, exclude);
      out = (
        await this.filterDecide(
          tx,
          named.map((userId) => ({ userId })),
          target,
        )
      ).map((p) => ({
        userId: p.userId,
        nodeId: null,
        via: 'ROUTE',
        reason: { code: 'USERS', params: {} },
      }));
    }
    if (!out.length) out = await this.orgAdmins(tx, exclude, target);
    return out;
  }

  /** Approvers one level above `nodeIds` (SLA escalation NEXT_LEVEL); empty = nobody above. */
  async nextLevel(tx: Tx, treeKey: string, nodeIds: string[], exclude: string[], target: ScopeTarget) {
    const out = new Map<string, Resolved>();
    for (const nodeId of nodeIds) {
      for (const p of await this.nearest(tx, await this.ancestorsPeople(tx, treeKey, nodeId, 1, exclude), target)) {
        out.set(p.userId, {
          userId: p.userId,
          nodeId: p.nodeId,
          via: 'ESCALATED',
          reason: { code: 'ESCALATED', params: { to: 'NEXT_LEVEL', nodeId: p.nodeId, nodeName: p.nodeName } },
        });
      }
    }
    return [...out.values()];
  }

  /** Active delegations (today, entity covered) of these approvers → delegate rows (delegates who may decide). */
  async delegatesOf(
    tx: Tx,
    approverIds: string[],
    entityKey: string,
    exclude: string[],
    target: ScopeTarget,
  ): Promise<Resolved[]> {
    if (!approverIds.length) return [];
    const rows = await tx.$queryRaw<{ id: string; fromUserId: string; toUserId: string }[]>`
      SELECT d.id, d.from_user_id AS "fromUserId", d.to_user_id AS "toUserId" FROM approval_delegations d
       WHERE d.from_user_id IN (${Prisma.join(approverIds.map((a) => Prisma.sql`${a}::uuid`))})
         AND d.revoked_at IS NULL AND d.starts_on <= hierarchy_today() AND d.ends_on >= hierarchy_today()
         AND (cardinality(d.entity_keys) = 0 OR ${entityKey} = ANY(d.entity_keys))
       ORDER BY d.created_at`;
    const out: Resolved[] = [];
    const ok = await this.decidable(
      tx,
      rows.map((r) => r.toUserId),
      target,
    );
    for (const r of rows) {
      if (exclude.includes(r.toUserId) || approverIds.includes(r.toUserId)) continue;
      if (out.some((o) => o.userId === r.toUserId && o.delegatedFromUserId === r.fromUserId)) continue;
      if (!ok.has(r.toUserId)) continue;
      out.push({
        userId: r.toUserId,
        nodeId: null,
        via: 'DELEGATED',
        delegatedFromUserId: r.fromUserId,
        delegationId: r.id,
        reason: { code: 'DELEGATED', params: { fromUserId: r.fromUserId } },
      });
    }
    return out;
  }

  /** Is the approver still placed (today) on the node they were routed through? */
  async stillOnNode(tx: Tx, userId: string, nodeId: string): Promise<boolean> {
    const [on] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM node_user_assignments x JOIN hierarchy_nodes n ON n.id = x.node_id AND n.deleted_at IS NULL
        WHERE x.user_id = ${userId}::uuid AND x.node_id = ${nodeId}::uuid AND ${validOn('x')}) AS ok`;
    return on?.ok === true;
  }
}
