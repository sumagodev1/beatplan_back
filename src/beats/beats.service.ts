import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, dayToDate, todayIn, type IsoDay } from '../common/dates.js';
import { reasonOf } from '../contracts/system-reason.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import {
  type BeatAssignRequest,
  type BeatChange,
  type BeatCreateRequest,
  type BeatCustomersRequest,
  type BeatsQuery,
  type BeatUnassignRequest,
  type BeatUpdateRequest,
} from '../contracts/beats.js';
import { CustomersService } from '../customers/customers.service.js';
import { Prisma, type Beat, type BeatAssignment, type DataScope } from '../generated/prisma/client.js';
import { customerActiveSql } from './beat-records.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { CODE_COUNTERS, nextSequenceCode } from '../org-setup/code-sequence.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import { TransferService } from '../people/transfer.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService, seesAll, type Visible } from '../rbac/scope.service.js';
import { beatsTransferGroup } from './beats-transfer.js';
import { weekdayCodes } from './weekdays.js';

type In<T extends z.ZodType> = z.output<T>;
type Change = In<typeof BeatChange>;
type Fields = {
  name?: string;
  code?: string;
  labels?: Record<string, string>;
  description?: string | null;
  territoryNodeId?: string | null;
  preferredDays?: number[];
  frequency?: string | null;
  priority?: string | null;
  active?: boolean;
};
export type BeatImpactValue = {
  futureVisits: number;
  planItems: number;
  beats: number;
  customers: number;
  customersAdded: number;
  customersRemoved: number;
  assigneesAffected: number;
  affected: { kind: string; id: string; label: string }[];
};
type Ctx = {
  tenantId: string;
  actorId: string;
  today: IsoDay;
  visible: Visible;
  /** customer.record.view scope (members outside it are redacted in the detail, security M6) */
  customers: Visible;
};

/** Beat code sequence counter (the pattern is the org setting `beatCode`, review M15). */
const BEAT_COUNTER = CODE_COUNTERS.beat;
const LISTS = { frequency: 'visit_frequency', priority: 'priority' } as const;

const notFound = () => new AppError('NOT_FOUND', 'Beat not found');
const conflict = (current: number) =>
  new AppError('CONFLICT', 'The beat was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });
const day = (d: Date | null) => (d ? dateToDay(d) : null);
const labelsOf = (j: unknown): Record<string, string> =>
  j && typeof j === 'object'
    ? Object.fromEntries(Object.entries(j).filter((e): e is [string, string] => typeof e[1] === 'string'))
    : {};
const zeroImpact = (): BeatImpactValue => ({
  futureVisits: 0,
  planItems: 0,
  beats: 1,
  customers: 0,
  customersAdded: 0,
  customersRemoved: 0,
  assigneesAffected: 0,
  affected: [],
});

/** Request body → stored fields (`frequencyCode` / `priorityCode` aliases folded in). */
function fieldsOf(b: Record<string, unknown>): Fields {
  const out: Fields = {};
  for (const k of ['name', 'code', 'labels', 'description', 'territoryNodeId', 'preferredDays', 'active'] as const)
    if (b[k] !== undefined) (out as Record<string, unknown>)[k] = b[k];
  const freq = b.frequencyCode !== undefined ? b.frequencyCode : b.frequency;
  if (freq !== undefined) out.frequency = freq as string | null;
  const prio = b.priorityCode !== undefined ? b.priorityCode : b.priority;
  if (prio !== undefined) out.priority = prio as string | null;
  if (out.preferredDays) out.preferredDays = [...new Set(out.preferredDays)].sort((a, c) => a - c);
  return out;
}

/** Beats (PHASE7_CONTRACT §5 / §11.6): admin reads and writes, impact previews, history, transfer + customer hooks. */
@Injectable()
export class BeatsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly customers: CustomersService,
    private readonly transfer: TransferService,
    private readonly orgSetup: OrgSetupService,
  ) {}

  onModuleInit(): void {
    // Customer detail lists its beats; customer deactivation counts the beats it drops out of.
    this.customers.registerBeats(async (tx, ids) => {
      const rows = await tx.$queryRaw<
        { customer_id: string; id: string; code: string; name: string; sequence: number }[]
      >`SELECT bc.customer_id::text, b.id::text, b.code, b.name, bc.sequence
          FROM beat_customers bc JOIN beats b ON b.id = bc.beat_id
         WHERE bc.customer_id = ANY(${ids}::uuid[]) AND b.deleted_at IS NULL
         ORDER BY b.name`;
      const out = new Map<string, { id: string; code: string; name: string; sequence: number }[]>();
      for (const r of rows) {
        const item = { id: r.id, code: r.code, name: r.name, sequence: r.sequence };
        const l = out.get(r.customer_id);
        if (l) l.push(item);
        else out.set(r.customer_id, [item]);
      }
      return out;
    });
    this.customers.registerImpact(async (tx, ids) => {
      const rows = await tx.$queryRaw<{ id: string; code: string; name: string }[]>`
        SELECT DISTINCT b.id::text, b.code, b.name FROM beat_customers bc JOIN beats b ON b.id = bc.beat_id
         WHERE bc.customer_id = ANY(${ids}::uuid[]) AND b.deleted_at IS NULL AND b.active`;
      return {
        beats: rows.length,
        affected: rows.map((b) => ({ kind: 'beat', id: b.id, label: `${b.code} ${b.name}` })),
      };
    });
    // P7-S2: an inactive customer is left out of the phone's beat record (beat-records.ts); the beats listing it move
    // their updatedAt so the next beats pull carries the new record (like team-membership changes, decision L13)
    this.customers.registerStatusListener(
      async (tx, ids) =>
        tx.$executeRaw`
        UPDATE beats SET updated_at = now()
         WHERE deleted_at IS NULL AND id IN (SELECT bc.beat_id FROM beat_customers bc WHERE bc.customer_id = ANY(${ids}::uuid[]))`,
    );
    this.transfer.register(beatsTransferGroup);
  }

  // ───────────────────────────── context / scope ─────────────────────────────

  private async ctx(tx: Tx, auth: AuthContext, perm: string): Promise<Ctx> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
    return {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      today: todayIn(t.timezone),
      visible: this.scope.visible(auth, perm),
      customers: this.scope.visible(auth, PERM.customerView),
    };
  }

  /**
   * SQL predicate "beat `b` is visible": ORG = all; otherwise created by the actor, or an employee of a current / future
   * assignment (direct or through a team member) is visible; TERRITORY_SUBTREE also by the beat's territory node.
   */
  private beatSql(c: Ctx, alias = 'b'): Prisma.Sql {
    if (seesAll(c.visible)) return Prisma.sql`TRUE`;
    return this.scope.perGrant(c.visible, (v, scope) => this.beatGrantSql(c, v, scope, Prisma.raw(alias)));
  }

  /** The same rule for another place that counts beats (dashboard, PHASE11_CONTRACT §3.3), for the scope of its keys. */
  visibleSql(visible: Visible, today: string, alias = 'b'): Prisma.Sql {
    const c = { visible, actorId: visible.actorId, today } as Ctx;
    return this.beatSql(c, alias);
  }

  private beatGrantSql(c: Ctx, v: Visible, scope: DataScope, b: Prisma.Sql): Prisma.Sql {
    const byAssignee = Prisma.sql`EXISTS (SELECT 1 FROM beat_assignments ba
        WHERE ba.beat_id = ${b}.id AND (ba.effective_to IS NULL OR ba.effective_to >= ${c.today}::date)
          AND (${this.scope.sql(v, Prisma.sql`ba.user_id`)}
               OR EXISTS (SELECT 1 FROM team_memberships tm WHERE tm.team_id = ba.team_id
                           AND (tm.effective_to IS NULL OR tm.effective_to >= ${c.today}::date)
                           AND ${this.scope.sql(v, Prisma.sql`tm.user_id`)})))`;
    const byNode =
      scope === 'TERRITORY_SUBTREE'
        ? Prisma.sql` OR ${this.scope.nodeSql(v, TERRITORY_TREE, Prisma.sql`${b}.territory_node_id`)}`
        : Prisma.empty;
    return Prisma.sql`(${b}.created_by = ${c.actorId}::uuid OR ${byAssignee}${byNode})`;
  }

  private async load(tx: Tx, c: Ctx, id: string, lock = false): Promise<Beat> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT b.id::text FROM beats b WHERE b.id = ${id}::uuid AND b.deleted_at IS NULL AND ${this.beatSql(c)}
      ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!rows.length) throw notFound();
    return tx.beat.findUniqueOrThrow({ where: { id } });
  }

  // ───────────────────────────── reads ─────────────────────────────

  async list(auth: AuthContext, q: In<typeof BeatsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ctx(tx, auth, PERM.beatView);
      const search = q.q ?? q.search;
      const assignee = q.assigneeId ?? q.assignedUserId;
      const conds: Prisma.Sql[] = [Prisma.sql`b.deleted_at IS NULL`, this.beatSql(c)];
      if (search) {
        const like = `%${search.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
        conds.push(Prisma.sql`(b.name ILIKE ${like} OR b.code ILIKE ${like})`);
      }
      if (q.active) conds.push(Prisma.sql`b.active = ${q.active === 'true'}`);
      if (q.territoryNodeId)
        conds.push(Prisma.sql`b.territory_node_id IN (SELECT descendant_id FROM hierarchy_closure
                                WHERE ancestor_id = ${q.territoryNodeId}::uuid)`);
      if (assignee)
        conds.push(Prisma.sql`EXISTS (SELECT 1 FROM beat_assignments ba WHERE ba.beat_id = b.id
            AND (ba.user_id = ${assignee}::uuid OR ba.team_id = ${assignee}::uuid)
            AND (ba.effective_to IS NULL OR ba.effective_to >= ${c.today}::date))`);
      if (q.customerId)
        conds.push(
          Prisma.sql`EXISTS (SELECT 1 FROM beat_customers bc WHERE bc.beat_id = b.id AND bc.customer_id = ${q.customerId}::uuid)`,
        );
      const where = Prisma.join(conds, ' AND ');
      const [count] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM beats b WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT b.id::text FROM beats b WHERE ${where} ORDER BY b.name, b.id
        LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const beats = ids.length ? await tx.beat.findMany({ where: { id: { in: ids.map((r) => r.id) } } }) : [];
      const byId = new Map(beats.map((b) => [b.id, b]));
      const ordered = ids.map((r) => byId.get(r.id)!).filter(Boolean);
      return { items: await this.rows(tx, c, ordered), total: Number(count?.n ?? 0) };
    });
  }

  async detail(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ctx(tx, auth, PERM.beatView);
      return this.detailOf(tx, c, await this.load(tx, c, id));
    });
  }

  private async names(tx: Tx, users: string[], teams: string[], nodes: string[]) {
    const [u, t, n] = await Promise.all([
      users.length
        ? tx.user.findMany({ where: { id: { in: users } }, select: { id: true, name: true } })
        : Promise.resolve([]),
      teams.length
        ? tx.team.findMany({ where: { id: { in: teams } }, select: { id: true, name: true } })
        : Promise.resolve([]),
      nodes.length
        ? tx.hierarchyNode.findMany({ where: { id: { in: nodes } }, select: { id: true, name: true } })
        : Promise.resolve([]),
    ]);
    return {
      user: new Map(u.map((x) => [x.id, x.name])),
      team: new Map(t.map((x) => [x.id, x.name])),
      node: new Map(n.map((x) => [x.id, x.name])),
    };
  }

  private assignee(a: BeatAssignment, names: Awaited<ReturnType<BeatsService['names']>>) {
    const targetId = (a.kind === 'TEAM' ? a.teamId : a.userId)!;
    return {
      id: a.id,
      kind: a.kind as 'USER' | 'TEAM',
      targetId,
      name: (a.kind === 'TEAM' ? names.team.get(targetId) : names.user.get(targetId)) ?? null,
      effectiveFrom: day(a.effectiveFrom)!,
      effectiveTo: day(a.effectiveTo),
      reason: reasonOf(a.reason).text,
      ...reasonOf(a.reason).system,
    };
  }

  private async rows(tx: Tx, c: Ctx, beats: Beat[]) {
    if (!beats.length) return [];
    const ids = beats.map((b) => b.id);
    const [counts, assigns] = await Promise.all([
      // live customers only (review L12)
      tx.$queryRaw<{ beat_id: string; n: number }[]>`
        SELECT bc.beat_id::text, count(*)::int AS n FROM beat_customers bc
          JOIN customers cu ON cu.id = bc.customer_id AND cu.deleted_at IS NULL
         WHERE bc.beat_id = ANY(${ids}::uuid[]) GROUP BY bc.beat_id`,
      tx.beatAssignment.findMany({
        where: { beatId: { in: ids }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(c.today) } }] },
        orderBy: { effectiveFrom: 'asc' },
      }),
    ]);
    const names = await this.names(
      tx,
      assigns.map((a) => a.userId).filter((x): x is string => !!x),
      assigns.map((a) => a.teamId).filter((x): x is string => !!x),
      beats.map((b) => b.territoryNodeId).filter((x): x is string => !!x),
    );
    const count = new Map(counts.map((r) => [r.beat_id, r.n]));
    return beats.map((b) => ({
      id: b.id,
      code: b.code,
      name: b.name,
      labels: labelsOf(b.labels),
      description: b.description,
      territoryNodeId: b.territoryNodeId,
      territoryName: b.territoryNodeId ? (names.node.get(b.territoryNodeId) ?? null) : null,
      preferredDays: weekdayCodes(b.preferredDays),
      frequencyCode: b.frequency,
      frequency: b.frequency,
      priorityCode: b.priority,
      priority: b.priority,
      active: b.active,
      customerCount: count.get(b.id) ?? 0,
      assignees: assigns.filter((a) => a.beatId === b.id).map((a) => this.assignee(a, names)),
      version: b.version,
      createdAt: b.createdAt.toISOString(),
      updatedAt: b.updatedAt.toISOString(),
    }));
  }

  private async detailOf(tx: Tx, c: Ctx, b: Beat) {
    const [row] = await this.rows(tx, c, [b]);
    const [members, all, hist] = await Promise.all([
      tx.$queryRaw<
        {
          customer_id: string;
          sequence: number;
          code: string | null;
          name: string;
          status: string;
          lat: number | null;
          lng: number | null;
          assigned_user_id: string | null;
          visible: boolean;
          active: boolean;
        }[]
      >`SELECT bc.customer_id::text, bc.sequence, cu.code, cu.name, cu.status, cu.lat, cu.lng,
               cu.assigned_user_id::text, ${this.scope.customerSql(c.customers, 'cu')} AS visible,
               ${customerActiveSql(Prisma.sql`cu`)} AS active
          FROM beat_customers bc JOIN customers cu ON cu.id = bc.customer_id AND cu.deleted_at IS NULL
         WHERE bc.beat_id = ${b.id}::uuid ORDER BY bc.sequence`,
      tx.beatAssignment.findMany({
        where: { beatId: b.id },
        orderBy: [{ effectiveFrom: 'desc' }, { createdAt: 'desc' }],
      }),
      tx.beatHistory.findMany({ where: { beatId: b.id }, orderBy: { createdAt: 'desc' }, take: 200 }),
    ]);
    const names = await this.names(
      tx,
      [...all.map((a) => a.userId), ...hist.map((h) => h.actorUserId)].filter((x): x is string => !!x),
      all.map((a) => a.teamId).filter((x): x is string => !!x),
      [],
    );
    return {
      ...row!,
      customers: members.map((m) =>
        m.visible
          ? {
              customerId: m.customer_id,
              sequence: m.sequence,
              code: m.code,
              name: m.name,
              status: m.status,
              lat: m.lat,
              lng: m.lng,
              assignedUserId: m.assigned_user_id,
              active: m.active,
              outOfScope: false,
            }
          : {
              customerId: m.customer_id,
              sequence: m.sequence,
              code: null,
              name: null,
              status: null,
              lat: null,
              lng: null,
              assignedUserId: null,
              active: null,
              outOfScope: true,
            },
      ),
      hiddenCustomers: members.filter((m) => !m.visible).length,
      assignmentHistory: all.map((a) => this.assignee(a, names)),
      history: hist.map((h) => ({
        id: h.id,
        at: h.createdAt.toISOString(),
        version: h.version,
        action: h.action,
        changes: (h.changes ?? {}) as Record<string, unknown>,
        reason: reasonOf(h.reason).text,
        ...reasonOf(h.reason).system,
        actorUserId: h.actorUserId,
        actorName: h.actorUserId ? (names.user.get(h.actorUserId) ?? null) : null,
      })),
    };
  }

  async history(auth: AuthContext, id: string) {
    return (await this.detail(auth, id)).history;
  }

  // ───────────────────────────── validation ─────────────────────────────

  private async issues(tx: Tx, c: Ctx, f: Fields, before: Beat | null): Promise<FieldIssue[]> {
    const issues: FieldIssue[] = [];
    for (const [field, list] of Object.entries(LISTS) as [keyof typeof LISTS, string][]) {
      const v = f[field];
      if (v == null || (before && before[field] === v)) continue;
      const [hit] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT EXISTS (SELECT 1 FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
          WHERE ml.key = ${list} AND ml.deleted_at IS NULL AND mv.deleted_at IS NULL AND mv.active
            AND mv.code = ${v}) AS ok`;
      if (!hit?.ok)
        issues.push({
          path: field === 'frequency' ? 'frequencyCode' : 'priorityCode',
          code: 'NOT_IN_LIST',
          params: { list },
        });
    }
    if (f.territoryNodeId && f.territoryNodeId !== before?.territoryNodeId) {
      const n = await tx.hierarchyNode.findFirst({
        where: { id: f.territoryNodeId, treeKey: TERRITORY_TREE, deletedAt: null },
        select: { id: true },
      });
      if (!n || !(await this.scope.isNodeVisible(tx, c.visible, TERRITORY_TREE, n.id)))
        issues.push({ path: 'territoryNodeId', code: 'NOT_FOUND' });
    }
    return issues;
  }

  /** Every id a live customer the caller can see; no repeats. */
  private async customerIssues(tx: Tx, c: Ctx, ids: string[]): Promise<FieldIssue[]> {
    if (new Set(ids).size !== ids.length) return [{ path: 'customerIds', code: 'DUPLICATE' }];
    if (!ids.length) return [];
    const ok = await tx.$queryRaw<{ id: string }[]>`
      SELECT c.id::text FROM customers c
       WHERE c.id = ANY(${ids}::uuid[]) AND c.deleted_at IS NULL AND ${this.scope.customerSql(c.visible, 'c')}`;
    const okSet = new Set(ok.map((r) => r.id));
    return ids
      .map((id, i) => (okSet.has(id) ? null : { path: `customerIds.${i}`, code: 'NOT_FOUND' }))
      .filter((x): x is FieldIssue => !!x);
  }

  private async assertCodeFree(tx: Tx, code: string, selfId?: string) {
    const [hit] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM beats WHERE upper(btrim(code)) = upper(btrim(${code})) AND deleted_at IS NULL
        ${selfId ? Prisma.sql`AND id <> ${selfId}::uuid` : Prisma.empty} LIMIT 1`;
    if (hit) throw new AppError('DUPLICATE', 'This beat code is already used', { field: 'code' });
  }

  // ───────────────────────────── impact ─────────────────────────────

  /** Employees covering the beat on / after `from` (direct + current team members). */
  /**
   * Employees covering the beat from `from` (live rows; cancelled sentinels never count). `only` = through that one
   * assignment; `except` = through any OTHER assignment (review L11: who stays covered after an unassign).
   */
  private async coverUsers(
    tx: Tx,
    beatId: string,
    from: IsoDay,
    only?: BeatAssignment,
    except?: BeatAssignment,
  ): Promise<string[]> {
    const pick = only
      ? Prisma.sql`AND ba.id = ${only.id}::uuid`
      : except
        ? Prisma.sql`AND ba.id <> ${except.id}::uuid`
        : Prisma.empty;
    const rows = await tx.$queryRaw<{ user_id: string }[]>`
      SELECT DISTINCT u.user_id::text FROM (
        SELECT ba.user_id FROM beat_assignments ba
         WHERE ba.beat_id = ${beatId}::uuid AND ba.kind = 'USER'
           AND (ba.effective_to IS NULL OR ba.effective_to >= ${from}::date)
           AND ba.effective_to IS DISTINCT FROM ba.effective_from - 1 ${pick}
        UNION
        SELECT tm.user_id FROM beat_assignments ba JOIN team_memberships tm ON tm.team_id = ba.team_id
         WHERE ba.beat_id = ${beatId}::uuid AND ba.kind = 'TEAM'
           AND (ba.effective_to IS NULL OR ba.effective_to >= ${from}::date)
           AND (tm.effective_to IS NULL OR tm.effective_to >= ${from}::date)
           AND ba.effective_to IS DISTINCT FROM ba.effective_from - 1 ${pick}
      ) u WHERE u.user_id IS NOT NULL`;
    return rows.map((r) => r.user_id);
  }

  /** Open visits planned from `from` for these customers by these employees (visit workflow OPEN / IN_PROGRESS). */
  private async openVisits(tx: Tx, customerIds: string[], userIds: string[], from: IsoDay): Promise<number> {
    if (!customerIds.length || !userIds.length) return 0;
    const wf = await loadPublishedWorkflow(tx, 'visit');
    const open = (wf?.definition.states ?? [])
      .filter((s) => s.category === 'OPEN' || s.category === 'IN_PROGRESS')
      .map((s) => s.code);
    if (!open.length) return 0;
    const [r] = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM visits v
       WHERE v.customer_id = ANY(${customerIds}::uuid[]) AND v.user_id = ANY(${userIds}::uuid[])
         AND v.deleted_at IS NULL AND v.planned_date >= ${from}::date AND v.status IN (${Prisma.join(open)})`;
    return Number(r?.n ?? 0);
  }

  private async members(tx: Tx, beatId: string): Promise<string[]> {
    return (
      await tx.beatCustomer.findMany({ where: { beatId }, orderBy: { sequence: 'asc' }, select: { customerId: true } })
    ).map((r) => r.customerId);
  }

  /** Impact of one change (nothing written). */
  private async impactOf(tx: Tx, c: Ctx, b: Beat, change: Change): Promise<BeatImpactValue> {
    const out = zeroImpact();
    const current = await this.members(tx, b.id);
    out.customers = current.length;
    switch (change.op) {
      case 'UPDATE':
      case 'DEACTIVATE': {
        const deactivating = change.op === 'DEACTIVATE' || (change.patch.active === false && b.active);
        if (!deactivating) return out;
        const users = await this.coverUsers(tx, b.id, c.today);
        out.assigneesAffected = users.length;
        out.futureVisits = await this.openVisits(tx, current, users, c.today);
        return out;
      }
      case 'SEQUENCE': {
        const next = new Set(change.customerIds);
        const cur = new Set(current);
        const removed = current.filter((id) => !next.has(id));
        out.customersAdded = change.customerIds.filter((id) => !cur.has(id)).length;
        out.customersRemoved = removed.length;
        out.customers = change.customerIds.length;
        const users = await this.coverUsers(tx, b.id, c.today);
        out.assigneesAffected = removed.length ? users.length : 0;
        out.futureVisits = await this.openVisits(tx, removed, users, c.today);
        // review L11: labels are names (code + name), redacted for customers outside the caller's scope
        const shown = removed.slice(0, 50);
        const named = shown.length
          ? await tx.$queryRaw<{ id: string; code: string | null; name: string }[]>`
              SELECT cu.id::text, cu.code, cu.name FROM customers cu
               WHERE cu.id = ANY(${shown}::uuid[]) AND ${this.scope.customerSql(c.customers, 'cu')}`
          : [];
        const label = new Map(named.map((r) => [r.id, r.code ? `${r.code} ${r.name}` : r.name]));
        out.affected = shown.map((id) => ({ kind: 'customer', id, label: label.get(id) ?? '—' }));
        return out;
      }
      case 'ASSIGN':
        out.assigneesAffected = 1;
        return out;
      case 'UNASSIGN': {
        const a = await tx.beatAssignment.findFirst({ where: { id: change.assignmentId, beatId: b.id } });
        if (!a) throw new AppError('NOT_FOUND', 'Assignment not found');
        const end = change.effectiveTo ?? c.today;
        // review L11: only employees who lose the beat (not covered by another assignment) count, and their visits
        const losing = await this.coverUsers(tx, b.id, addDays(end, 1), a);
        const staying = new Set(await this.coverUsers(tx, b.id, addDays(end, 1), undefined, a));
        const users = losing.filter((u) => !staying.has(u));
        out.assigneesAffected = users.length;
        out.futureVisits = await this.openVisits(tx, current, users, addDays(end, 1));
        return out;
      }
    }
  }

  async impact(auth: AuthContext, id: string, change: Change) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const perm = change.op === 'ASSIGN' || change.op === 'UNASSIGN' ? PERM.beatAssign : PERM.beatManage;
      const c = await this.ctx(tx, auth, perm);
      return this.impactOf(tx, c, await this.load(tx, c, id), change);
    });
  }

  /** Non-zero impact without confirmImpact → 409 IMPACT_CONFIRMATION_REQUIRED (details.impact). */
  private async confirm(tx: Tx, c: Ctx, b: Beat, change: Change, confirmed: boolean | undefined) {
    if (confirmed) return;
    const impact = await this.impactOf(tx, c, b, change);
    if (impact.futureVisits > 0 || impact.planItems > 0)
      throw new AppError(
        'IMPACT_CONFIRMATION_REQUIRED',
        'This change affects planned visits. Review the impact and confirm.',
        { impact },
      );
  }

  // ───────────────────────────── writes ─────────────────────────────

  private async trail(
    tx: Tx,
    c: Ctx,
    b: Beat,
    action: string,
    changes: Record<string, unknown>,
    reason: string | null,
    before: unknown = null,
  ) {
    await tx.beatHistory.create({
      data: {
        tenantId: c.tenantId,
        beatId: b.id,
        version: b.version,
        action,
        changes: changes as Prisma.InputJsonValue,
        reason,
        actorUserId: c.actorId,
      },
    });
    await this.audit.record(tx, {
      tenantId: c.tenantId,
      actorUserId: c.actorId,
      action: `beat.${action.toLowerCase()}`,
      entity: 'beat',
      entityId: b.id,
      before,
      after: b,
      reason: reason ?? undefined,
    });
    await this.outbox.enqueue(tx, {
      tenantId: c.tenantId,
      aggregateType: 'beat',
      aggregateId: b.id,
      eventType: `beat.${action.toLowerCase()}`,
      payload: { beatId: b.id, version: b.version },
    });
  }

  /** Bumps the version (optimistic: null when it moved on). */
  private async bump(tx: Tx, c: Ctx, b: Beat, data: Prisma.BeatUpdateManyMutationInput = {}): Promise<Beat | null> {
    const n = await tx.beat.updateMany({
      where: { id: b.id, version: b.version },
      data: { ...data, version: { increment: 1 }, updatedBy: c.actorId, updatedAt: new Date() },
    });
    return n.count === 1 ? tx.beat.findUniqueOrThrow({ where: { id: b.id } }) : null;
  }

  private async setMembers(tx: Tx, c: Ctx, beatId: string, ids: string[]) {
    await tx.beatCustomer.deleteMany({ where: { beatId } });
    if (ids.length)
      await tx.beatCustomer.createMany({
        data: ids.map((customerId, i) => ({
          tenantId: c.tenantId,
          beatId,
          customerId,
          sequence: i + 1,
          addedBy: c.actorId,
        })),
      });
  }

  async create(auth: AuthContext, body: In<typeof BeatCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ctx(tx, auth, PERM.beatManage);
      const f = fieldsOf(body);
      const ids = body.customerIds ?? [];
      const issues = [...(await this.issues(tx, c, f, null)), ...(await this.customerIssues(tx, c, ids))];
      if (issues.length) throw invalid('Some beat fields are not valid', issues);
      let code = body.code?.trim() || null;
      if (code) await this.assertCodeFree(tx, code);
      else {
        const pattern = (await this.orgSetup.settingsOf(tx, c.tenantId)).beatCode;
        code = await nextSequenceCode(tx, c.tenantId, BEAT_COUNTER, pattern, c.today, async (x) => {
          const [hit] = await tx.$queryRaw<{ id: string }[]>`
            SELECT id::text FROM beats WHERE upper(btrim(code)) = upper(${x}) AND deleted_at IS NULL LIMIT 1`;
          return !!hit;
        });
        // automatic codes switched off → the code is required
        if (!code) throw invalid('Some beat fields are not valid', [{ path: 'code', code: 'REQUIRED' }]);
      }
      const b = await tx.beat.create({
        data: {
          tenantId: c.tenantId,
          code,
          name: f.name!,
          labels: f.labels ?? {},
          description: f.description ?? null,
          territoryNodeId: f.territoryNodeId ?? null,
          preferredDays: f.preferredDays ?? [],
          frequency: f.frequency ?? null,
          priority: f.priority ?? null,
          active: f.active ?? true,
          createdBy: c.actorId,
          updatedBy: c.actorId,
        },
      });
      await this.setMembers(tx, c, b.id, ids);
      await this.trail(tx, c, b, 'CREATED', { fields: f, customerIds: ids }, body.reason ?? null);
      return this.detailOf(tx, c, b);
    });
  }

  async update(auth: AuthContext, id: string, body: In<typeof BeatUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ctx(tx, auth, PERM.beatManage);
      const before = await this.load(tx, c, id, true);
      if (before.version !== body.version) throw conflict(before.version);
      const f = fieldsOf(body);
      const issues = await this.issues(tx, c, f, before);
      if (issues.length) throw invalid('Some beat fields are not valid', issues);
      if (f.code && f.code.toUpperCase() !== before.code.toUpperCase()) await this.assertCodeFree(tx, f.code, id);
      await this.confirm(tx, c, before, { op: 'UPDATE', patch: body }, body.confirmImpact);
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const [k, v] of Object.entries(f)) {
        const old = (before as Record<string, unknown>)[k];
        if (JSON.stringify(old ?? null) !== JSON.stringify(v ?? null))
          changes[k] = { from: old ?? null, to: v ?? null };
      }
      if (!Object.keys(changes).length) return this.detailOf(tx, c, before);
      const after = await this.bump(tx, c, before, {
        ...(f as Prisma.BeatUpdateManyMutationInput),
        ...(f.labels ? { labels: f.labels as Prisma.InputJsonValue } : {}),
      });
      if (!after) throw conflict(before.version + 1);
      const action =
        changes.active && f.active === false ? 'DEACTIVATED' : changes.active && f.active ? 'ACTIVATED' : 'UPDATED';
      await this.trail(tx, c, after, action, changes, body.reason, before);
      return this.detailOf(tx, c, after);
    });
  }

  async setCustomers(auth: AuthContext, id: string, body: In<typeof BeatCustomersRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ctx(tx, auth, PERM.beatManage);
      const before = await this.load(tx, c, id, true);
      if (before.version !== body.version) throw conflict(before.version);
      const current = await this.members(tx, id);
      // Customers already on the beat may stay even when they left the caller's scope; new ones must be visible.
      const cur = new Set(current);
      const issues = await this.customerIssues(
        tx,
        c,
        body.customerIds.filter((x) => !cur.has(x)),
      );
      if (new Set(body.customerIds).size !== body.customerIds.length)
        issues.push({ path: 'customerIds', code: 'DUPLICATE' });
      if (issues.length) throw invalid('Some customers cannot be added', issues);
      await this.confirm(tx, c, before, { op: 'SEQUENCE', customerIds: body.customerIds }, body.confirmImpact);
      if (JSON.stringify(current) === JSON.stringify(body.customerIds)) return this.detailOf(tx, c, before);
      const after = await this.bump(tx, c, before);
      if (!after) throw conflict(before.version + 1);
      await this.setMembers(tx, c, id, body.customerIds);
      const next = new Set(body.customerIds);
      await this.trail(
        tx,
        c,
        after,
        'CUSTOMERS_CHANGED',
        {
          added: body.customerIds.filter((x) => !cur.has(x)),
          removed: current.filter((x) => !next.has(x)),
          order: body.customerIds,
        },
        body.reason,
      );
      return this.detailOf(tx, c, after);
    });
  }

  async assign(auth: AuthContext, id: string, body: In<typeof BeatAssignRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ctx(tx, auth, PERM.beatAssign);
      const before = await this.load(tx, c, id, true);
      if (before.version !== body.version) throw conflict(before.version);
      const issues: FieldIssue[] = [];
      if (body.effectiveFrom < c.today) issues.push({ path: 'effectiveFrom', code: 'IN_PAST' });
      if (body.effectiveTo && body.effectiveTo < body.effectiveFrom)
        issues.push({ path: 'effectiveTo', code: 'BEFORE_START' });
      if (body.kind === 'USER') {
        const u = await tx.user.findFirst({ where: { id: body.targetId, status: 'ACTIVE' }, select: { id: true } });
        if (!u || !(await this.scope.isVisible(tx, c.visible, u.id)))
          issues.push({ path: 'targetId', code: 'NOT_FOUND' });
      } else {
        const t = await tx.team.findFirst({ where: { id: body.targetId, deletedAt: null, active: true } });
        // Security L3: a team is a valid target only when it is in the caller's scope — its lead or one of its
        // current members is a visible employee (an ORG grant sees every team)
        const inScope =
          !!t &&
          (seesAll(c.visible) ||
            (
              await tx.$queryRaw<{ ok: boolean }[]>`
                SELECT EXISTS (
                  SELECT 1 FROM teams tt WHERE tt.id = ${t.id}::uuid AND tt.lead_user_id IS NOT NULL
                     AND ${this.scope.sql(c.visible, Prisma.sql`tt.lead_user_id`)}
                  UNION ALL
                  SELECT 1 FROM team_memberships tm WHERE tm.team_id = ${t.id}::uuid
                     AND (tm.effective_to IS NULL OR tm.effective_to >= ${c.today}::date)
                     AND ${this.scope.sql(c.visible, Prisma.sql`tm.user_id`)}) AS ok`
            )[0]?.ok === true);
        if (!inScope) issues.push({ path: 'targetId', code: 'NOT_FOUND' });
      }
      if (issues.length) throw invalid('The assignment is not valid', issues);
      const col = body.kind === 'USER' ? Prisma.sql`user_id` : Prisma.sql`team_id`;
      const end = body.effectiveTo ?? '9999-12-31';
      const [overlap] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM beat_assignments
         WHERE beat_id = ${id}::uuid AND ${col} = ${body.targetId}::uuid AND effective_to IS DISTINCT FROM effective_from - 1
           AND effective_from <= ${end}::date AND coalesce(effective_to, '9999-12-31'::date) >= ${body.effectiveFrom}::date
         LIMIT 1`;
      if (overlap)
        throw new AppError('CONFLICT', 'This beat is already assigned to them in that period', {
          reason: 'OVERLAP',
          assignmentId: overlap.id,
        });
      await this.confirm(tx, c, before, { op: 'ASSIGN', ...body }, body.confirmImpact);
      const after = await this.bump(tx, c, before);
      if (!after) throw conflict(before.version + 1);
      const a = await tx.beatAssignment.create({
        data: {
          tenantId: c.tenantId,
          beatId: id,
          kind: body.kind,
          userId: body.kind === 'USER' ? body.targetId : null,
          teamId: body.kind === 'TEAM' ? body.targetId : null,
          effectiveFrom: dayToDate(body.effectiveFrom),
          effectiveTo: body.effectiveTo ? dayToDate(body.effectiveTo) : null,
          reason: body.reason,
          createdBy: c.actorId,
        },
      });
      await this.trail(
        tx,
        c,
        after,
        'ASSIGNED',
        {
          assignmentId: a.id,
          kind: a.kind,
          targetId: body.targetId,
          effectiveFrom: body.effectiveFrom,
          effectiveTo: body.effectiveTo ?? null,
        },
        body.reason,
      );
      // I.8 ASSIGNMENT_NEW (P9-B2): the person gets the beat
      if (a.userId && a.userId !== c.actorId)
        await this.outbox.enqueue(tx, {
          tenantId: c.tenantId,
          aggregateType: 'beat',
          aggregateId: id,
          eventType: 'notification.requested',
          payload: {
            templateKey: 'assignment.new',
            recipients: [a.userId],
            data: { kind: 'BEAT', name: after.name, count: 1, from: body.effectiveFrom },
          },
        });
      return this.detailOf(tx, c, after);
    });
  }

  async unassign(auth: AuthContext, id: string, assignmentId: string, body: In<typeof BeatUnassignRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ctx(tx, auth, PERM.beatAssign);
      const before = await this.load(tx, c, id, true);
      if (before.version !== body.version) throw conflict(before.version);
      const a = await tx.beatAssignment.findFirst({ where: { id: assignmentId, beatId: id } });
      if (!a) throw new AppError('NOT_FOUND', 'Assignment not found');
      const from = dateToDay(a.effectiveFrom);
      const curEnd = day(a.effectiveTo);
      // Ended = its end is in the past, or it was cancelled before it started (end = start − 1, TE7-1)
      if (curEnd !== null && (curEnd < c.today || curEnd < from))
        throw new AppError('CONFLICT', 'This assignment has already ended', { reason: 'ENDED' });
      const wanted = body.effectiveTo ?? c.today;
      if (wanted < addDays(c.today, -1))
        throw invalid('The end date is in the past', [{ path: 'effectiveTo', code: 'IN_PAST' }]);
      // Review M7: unassigning never extends an assignment beyond its current end (that would be a new assignment,
      // with its overlap check)
      if (curEnd !== null && wanted > curEnd)
        throw invalid('The assignment already ends earlier', [
          { path: 'effectiveTo', code: 'AFTER_CURRENT_END', params: { currentEnd: curEnd } },
        ]);
      // An assignment that has not started yet is cancelled (ends the day before it starts).
      const end = wanted < from ? addDays(from, -1) : wanted;
      await this.confirm(tx, c, before, { op: 'UNASSIGN', assignmentId, effectiveTo: end }, body.confirmImpact);
      const after = await this.bump(tx, c, before);
      if (!after) throw conflict(before.version + 1);
      await tx.beatAssignment.update({
        where: { id: a.id },
        data: { effectiveTo: dayToDate(end), endedBy: c.actorId, endedAt: new Date() },
      });
      await this.trail(
        tx,
        c,
        after,
        'UNASSIGNED',
        { assignmentId: a.id, kind: a.kind, targetId: a.userId ?? a.teamId, effectiveTo: end, cancelled: end < from },
        body.reason,
      );
      return this.detailOf(tx, c, after);
    });
  }
}
