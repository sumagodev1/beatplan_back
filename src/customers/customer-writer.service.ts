import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import { todayIn, type IsoDay } from '../common/dates.js';
import { AppError, invalid, type FieldIssue } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import { CustomFieldsService } from '../entities/custom-fields.service.js';
import { Prisma, type Customer, type CustomerContact, type Visit } from '../generated/prisma/client.js';
import { TERRITORY_TREE, validOn } from '../hierarchy/hierarchy-sql.js';
import { applyLogic } from '../form-engine/index.js';
import { exprContext } from '../forms-runtime/form-runtime.service.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { visitInCategory, visitTransition, visitWorkflows } from '../visits/visit-states.js';
import { PERM } from '../rbac/permission-keys.js';
import { CODE_COUNTERS, nextSequenceCode } from '../org-setup/code-sequence.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import { PolicyService } from '../policy/policy.service.js';
import type { Tx } from '../prisma/prisma.service.js';
import { ScopeService, seesAll, type Visible } from '../rbac/scope.service.js';
import { circleBBox } from '../geo/geo.js';
import {
  duplicateRules,
  maxContacts,
  findDuplicates,
  normalizeCode,
  normalizePhone,
  normalizeTaxId,
  type DuplicateCandidate,
  type DuplicateIndex,
  type DuplicateRules,
  type PublicCandidate,
} from './duplicates.js';

/** An out-of-scope candidate as shown to the caller: only what matched (security H1). */
export const redacted = (c: Pick<DuplicateCandidate, 'matchedOn'>): PublicCandidate => ({
  id: null,
  name: null,
  code: null,
  distanceM: null,
  score: null,
  matchedOn: c.matchedOn,
  outOfScope: true,
});

export const CUSTOMER_COUNTER = CODE_COUNTERS.customer;
export const VERIFICATION_WORKFLOW = 'customer_verification';
export type WriteSource = 'WEB' | 'MOBILE' | 'IMPORT' | 'SYSTEM';

/** Master list of each coded customer field (PHASE7_CONTRACT §0: all codes are master data). */
export const CUSTOMER_LISTS = {
  type: 'customer_type',
  category: 'customer_category',
  customerClass: 'customer_class',
  priority: 'priority',
  visitFrequency: 'visit_frequency',
  status: 'customer_status',
} as const;
type ListField = keyof typeof CUSTOMER_LISTS;

/** Fields of a customer write (contract names; `pincode` already folded into `pinCode`). */
export type CustomerFields = {
  code?: string | null;
  name?: string;
  type?: string | null;
  category?: string | null;
  customerClass?: string | null;
  priority?: string | null;
  visitFrequency?: string | null;
  visitEveryDays?: number | null;
  parentCustomerId?: string | null;
  territoryNodeId?: string | null;
  assignedUserId?: string | null;
  status?: string;
  phone?: string | null;
  email?: string | null;
  taxId?: string | null;
  address?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  district?: string | null;
  state?: string | null;
  pinCode?: string | null;
  lat?: number | null;
  lng?: number | null;
  locationAccuracyM?: number | null;
  locationCapturedAt?: string | null;
  customData?: Record<string, unknown>;
};
export type ContactInput = {
  id?: string;
  name: string;
  designation?: string | null;
  phone?: string | null;
  email?: string | null;
  isPrimary?: boolean;
};
export type OverrideInput = { reason: string; remark?: string | null; candidateIds?: string[] } | null | undefined;

type ListValue = { active: boolean; metadata: Record<string, unknown>; labels: Record<string, string>; sort: number };

/**
 * Per-pass lookups (an import pass, a bulk call, a sync page): master values, rules, workflow. Built by `context()`;
 * an import also attaches an in-memory duplicate index so 50k rows never run 50k candidate queries.
 */
export type WriterContext = {
  tenantId: string;
  actorId: string;
  source: WriteSource;
  /** Data scope for node / employee checks (null = no scope check: system writes) */
  visible: Visible | null;
  /**
   * Customers the actor may SEE (review H1 / L1): duplicate candidates outside it are redacted and a parent customer
   * must be inside it. Null = no redaction (system writes).
   */
  see: Visible | null;
  today: IsoDay;
  /** the organization's timezone (day-only dates → the start of that day there) */
  timezone: string;
  lists: Map<string, Map<string, ListValue>>;
  rules: DuplicateRules;
  /** policy customer.maxContacts */
  maxContacts: number;
  verificationRequired: boolean;
  verification: { version: number; definition: WorkflowDefinition } | null;
  index?: DuplicateIndex;
  /** Skip per-row audit + outbox (imports audit the job; history rows are still written) */
  quiet?: boolean;
  nodeOk: Map<string, boolean>;
  userOk: Map<string, boolean>;
  /** What status changes did to other work in this context (P7-S2): deactivation closes open planned visits */
  effects?: CustomerStatusEffects;
};
export type CustomerStatusEffects = { visitsCancelled: number; visitsKept: number; beatsUpdated: number };
/** Other modules told about a customer becoming active / inactive (beats: the phone's beat record changes). */
export type CustomerStatusListener = (tx: Tx, customerIds: string[], active: boolean) => Promise<number>;

/**
 * The workflow action the system uses to close a deactivated customer's open visits (P7-S2): the transition with this
 * action key out of the visit's state, into a CANCELLED-category state. Action keys are the workflow's technical keys
 * (like state categories); a workflow without it keeps the visits open (counted as `visitsKept`).
 */
export const SYSTEM_CANCEL_ACTION = 'cancel';

const TRACKED: (keyof Customer)[] = [
  'code',
  'name',
  'type',
  'category',
  'customerClass',
  'priority',
  'visitFrequency',
  'visitEveryDays',
  'parentCustomerId',
  'territoryNodeId',
  'assignedUserId',
  'status',
  'verificationStatus',
  'phone',
  'email',
  'taxId',
  'address',
  'addressLine2',
  'city',
  'district',
  'state',
  'pinCode',
  'lat',
  'lng',
  'locationAccuracyM',
  'locationCapturedAt',
  'customData',
];
const json = (v: unknown) => JSON.stringify(v instanceof Date ? v.toISOString() : (v ?? null));
const plain = (v: unknown) => (v instanceof Date ? v.toISOString() : (v ?? null));

/** Field-level differences (customer_history.changes). */
export function diffCustomer(before: Partial<Customer> | null, after: Partial<Customer>) {
  const out: { field: string; from: unknown; to: unknown }[] = [];
  for (const f of TRACKED) {
    if (!(f in after)) continue;
    const a = before ? before[f] : null;
    const b = after[f];
    if (json(a) !== json(b)) out.push({ field: f, from: plain(a), to: plain(b) });
  }
  return out;
}

/**
 * The ONE write path of customers (PHASE7_CONTRACT §4): web, mobile sync push and imports all go through it, so the
 * same master checks, scope checks, duplicate detection, verification start, assignment history, field history, audit
 * and outbox apply everywhere. Runs inside the caller's tenant transaction.
 */
/** The customer_status master list has no live value with metadata.active = true (organization set-up). */
const statusConfigMissing = () =>
  new AppError('CONFLICT', 'Customer statuses are not set up: add an active value to the customer status list', {
    reason: 'CONFIG_MISSING',
    list: 'customer_status',
  });

@Injectable()
export class CustomerWriter implements OnModuleInit {
  private readonly statusListeners: CustomerStatusListener[] = [];

  /** Beats (module 6) and later plans (Phase 8) react when customers become inactive / active again. */
  onStatusChange(l: CustomerStatusListener) {
    this.statusListeners.push(l);
  }

  constructor(
    private readonly scope: ScopeService,
    private readonly orgSetup: OrgSetupService,
    private readonly policy: PolicyService,
    private readonly customFields: CustomFieldsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    @Optional() private readonly approvals?: ApprovalsService,
  ) {}

  onModuleInit(): void {
    // Phase 9 (§9): customer onboarding verification through the approval engine (rule customer_verification_manager,
    // inactive by default — POST /admin/customers/:id/verify stays the no-rule path)
    this.approvals?.registerCore('customer_verification', {
      decided: (tx, req, outcome, actor, comment) =>
        this.verificationDecided(tx, req.recordId, outcome, actor, comment),
    });
  }

  /** A direct verification decision closes a pending engine request of the customer (CANCELLED, cause DECIDED_DIRECTLY). */
  async closeVerificationRequests(tx: Tx, customerId: string, actor: string, comment: string | null) {
    await this.approvals?.cancelForRecords(
      tx,
      'customer_verification',
      [customerId],
      actor,
      'DECIDED_DIRECTLY',
      comment,
    );
  }

  /** Engine request for a new customer waiting for verification (null when no active rule matches). */
  private async requestVerification(tx: Tx, ctx: WriterContext, c: Customer): Promise<void> {
    if (!this.approvals || !ctx.verification || !c.verificationStatus) return;
    const t = this.verificationTransition(ctx, c.verificationStatus, 'APPROVE');
    if (!t) return;
    const creator = await tx.user.findUnique({ where: { id: ctx.actorId }, select: { name: true } });
    await this.approvals.requestCore(tx, {
      auth: { tenantId: ctx.tenantId, userId: ctx.actorId },
      entityKey: 'customer_verification',
      record: {
        id: c.id,
        version: c.version,
        title: c.name,
        stateKey: c.verificationStatus,
        data: { code: c.code, name: c.name, city: c.city, createdBy: creator?.name ?? null, subject: c.name },
        ownerUserId: c.assignedUserId ?? ctx.actorId,
        nodeId: null,
        entityVersion: c.version,
      },
      workflowKey: 'customer_verification',
      workflowVersion: ctx.verification.version,
      transition: { from: c.verificationStatus, to: t.to, action: 'request', labels: t.labels ?? {} },
      comment: null,
    });
  }

  /** Engine outcome: APPROVED → the DONE transition, REJECTED → the CANCELLED one; others leave it waiting. */
  private async verificationDecided(
    tx: Tx,
    id: string,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ) {
    if (outcome !== 'APPROVED' && outcome !== 'REJECTED') return;
    const c = await tx.customer.findUnique({ where: { id } });
    const wf = await loadPublishedWorkflow(tx, VERIFICATION_WORKFLOW);
    if (!c || !wf || !c.verificationStatus) return;
    const t = this.verificationTransition(
      { verification: wf } as WriterContext,
      c.verificationStatus,
      outcome === 'APPROVED' ? 'APPROVE' : 'REJECT',
    );
    if (!t) return;
    const now = new Date();
    const after = await tx.customer.update({
      where: { id },
      data: {
        verificationStatus: t.to,
        verifiedBy: actor,
        verifiedAt: now,
        version: { increment: 1 },
        updatedBy: actor,
        updatedAt: now,
      },
    });
    await tx.customerHistory.create({
      data: {
        tenantId: c.tenantId,
        customerId: id,
        version: after.version,
        action: outcome === 'APPROVED' ? 'VERIFIED' : 'REJECTED',
        changes: [{ field: 'verificationStatus', from: c.verificationStatus, to: t.to }] as Prisma.InputJsonValue,
        reason: comment,
        source: 'SYSTEM',
        actorUserId: actor,
      },
    });
  }

  async context(
    tx: Tx,
    a: {
      tenantId: string;
      actorId: string;
      source: WriteSource;
      visible: Visible | null;
      see?: Visible | null;
      quiet?: boolean;
    },
  ): Promise<WriterContext> {
    const t = await tx.tenant.findUniqueOrThrow({ where: { id: a.tenantId }, select: { timezone: true } });
    const { effective } = await this.policy.effectiveFor(tx, a.tenantId, a.actorId);
    const cp = ((effective as Record<string, unknown>).customer ?? {}) as Record<string, unknown>;
    const lists = new Map<string, Map<string, ListValue>>();
    const rows = await tx.$queryRaw<
      { list: string; code: string; active: boolean; metadata: unknown; labels: unknown; sort: number }[]
    >`
      SELECT l.key AS list, v.code, v.active, v.metadata, v.labels, v.sort_order AS sort
        FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.deleted_at IS NULL AND v.deleted_at IS NULL
         AND l.key IN (${Prisma.join([...Object.values(CUSTOMER_LISTS), 'duplicate_override_reason', 'verification_reason'])})`;
    for (const r of rows) {
      const m = lists.get(r.list) ?? new Map<string, ListValue>();
      m.set(r.code, {
        active: r.active,
        metadata: (r.metadata ?? {}) as Record<string, unknown>,
        labels: (r.labels ?? {}) as Record<string, string>,
        sort: r.sort,
      });
      lists.set(r.list, m);
    }
    return {
      ...a,
      see: a.see === undefined ? a.visible : a.see,
      today: todayIn(t.timezone),
      timezone: t.timezone,
      lists,
      rules: duplicateRules(cp),
      maxContacts: maxContacts(cp),
      verificationRequired: a.source === 'MOBILE' && cp.onboardingNeedsVerification === true,
      verification: await loadPublishedWorkflow(tx, VERIFICATION_WORKFLOW),
      nodeOk: new Map(),
      userOk: new Map(),
    };
  }

  // ───────────────────────────── master-data helpers ─────────────────────────────

  /** Codes of customer_status that count as active (metadata.active, data — never a hard-coded list). */
  activeStatuses(ctx: WriterContext): string[] {
    const m = ctx.lists.get(CUSTOMER_LISTS.status);
    const codes = m ? [...m].filter(([, v]) => v.metadata.active === true).map(([c]) => c) : [];
    // Review L10: no literal fallback — the statuses are data; a list without an active value is a set-up error
    if (!codes.length) throw statusConfigMissing();
    return codes;
  }

  /** First live value (by sort) of customer_status whose metadata.active equals `active`. */
  defaultStatus(ctx: WriterContext, active: boolean): string | null {
    const m = ctx.lists.get(CUSTOMER_LISTS.status);
    if (!m) {
      if (active) throw statusConfigMissing();
      return null;
    }
    const v = [...m]
      .filter(([, x]) => x.active && (x.metadata.active === true) === active)
      .sort((a, b) => a[1].sort - b[1].sort)[0];
    return v ? v[0] : null;
  }

  /** The default active status (data); none configured = a set-up error, never a literal (review L10). */
  private requiredStatus(ctx: WriterContext): string {
    const s = this.defaultStatus(ctx, true);
    if (!s) throw statusConfigMissing();
    return s;
  }

  /** Whether a status code counts as active (customer_status metadata.active — data, no fallback). */
  isActiveStatus(ctx: WriterContext, code: string): boolean {
    return ctx.lists.get(CUSTOMER_LISTS.status)?.get(code)?.metadata.active === true;
  }

  /**
   * A2.1 default visit frequency of a customer class (P7-S1): customer_class metadata.visitFrequency when it is a live
   * visit_frequency code (data), else null.
   */
  classFrequency(ctx: WriterContext, customerClass: string | null | undefined): string | null {
    if (!customerClass) return null;
    const f = ctx.lists.get(CUSTOMER_LISTS.customerClass)?.get(customerClass)?.metadata.visitFrequency;
    return typeof f === 'string' && this.listOk(ctx, CUSTOMER_LISTS.visitFrequency, f) ? f : null;
  }

  statusLabels(ctx: WriterContext, code: string) {
    return ctx.lists.get(CUSTOMER_LISTS.status)?.get(code)?.labels ?? null;
  }

  verificationState(ctx: WriterContext, code: string | null) {
    if (!code) return { labels: null, category: null };
    const s = ctx.verification?.definition.states.find((x) => x.code === code);
    return { labels: (s?.labels as Record<string, string> | undefined) ?? null, category: s?.category ?? null };
  }

  private listOk(ctx: WriterContext, list: string, code: string) {
    const v = ctx.lists.get(list)?.get(code);
    return !!v && v.active;
  }

  // ───────────────────────────── validation ─────────────────────────────

  /**
   * Field issues of a create (before = null) or an update (only the changed fields are checked, so a value that was
   * valid when stored keeps working after its master value is retired).
   */
  async issues(tx: Tx, ctx: WriterContext, f: CustomerFields, before: Customer | null): Promise<FieldIssue[]> {
    const issues: FieldIssue[] = [];
    const changed = <K extends keyof CustomerFields>(k: K) =>
      f[k] !== undefined && (!before || json(before[k as keyof Customer]) !== json(f[k]));
    for (const [field, list] of Object.entries(CUSTOMER_LISTS) as [ListField, string][]) {
      const v = f[field];
      if (v === undefined || v === null || !changed(field)) continue;
      if (!this.listOk(ctx, list, v)) issues.push({ path: field, code: 'NOT_IN_LIST', params: { list } });
    }
    // visit frequency: a value flagged metadata.custom needs visitEveryDays
    const freq = f.visitFrequency !== undefined ? f.visitFrequency : (before?.visitFrequency ?? null);
    const every = f.visitEveryDays !== undefined ? f.visitEveryDays : (before?.visitEveryDays ?? null);
    const custom = freq ? ctx.lists.get(CUSTOMER_LISTS.visitFrequency)?.get(freq)?.metadata.custom === true : false;
    if (custom && (every === null || every === undefined) && (changed('visitFrequency') || changed('visitEveryDays')))
      issues.push({ path: 'visitEveryDays', code: 'REQUIRED' });

    const lat = f.lat !== undefined ? f.lat : (before?.lat ?? null);
    const lng = f.lng !== undefined ? f.lng : (before?.lng ?? null);
    if ((lat === null) !== (lng === null))
      issues.push({ path: lat === null ? 'lat' : 'lng', code: 'LOCATION_INCOMPLETE' });

    if (f.parentCustomerId && changed('parentCustomerId')) {
      const selfId = before?.id ?? null;
      const parent = f.parentCustomerId;
      if (parent === selfId) issues.push({ path: 'parentCustomerId', code: 'CYCLE' });
      else {
        // The parent must be a live customer the actor can see (security L1: no existence oracle), and the chain
        // above it must not come back to this customer — one recursive query (review L14), at most 50 levels.
        const see = ctx.see ?? ctx.visible;
        const [row] = await tx.$queryRaw<{ ok: boolean; cycle: boolean }[]>`
          WITH RECURSIVE up(id, parent, depth) AS (
            SELECT c.id, c.parent_customer_id, 1 FROM customers c WHERE c.id = ${parent}::uuid
            UNION ALL
            SELECT c.id, c.parent_customer_id, up.depth + 1 FROM customers c JOIN up ON c.id = up.parent
             WHERE up.depth < 50)
          SELECT EXISTS (SELECT 1 FROM customers c WHERE c.id = ${parent}::uuid AND c.deleted_at IS NULL
                           AND ${see ? this.scope.customerSql(see, 'c') : Prisma.sql`TRUE`}) AS ok,
                 ${selfId ? Prisma.sql`EXISTS (SELECT 1 FROM up WHERE up.parent = ${selfId}::uuid)` : Prisma.sql`FALSE`} AS cycle`;
        if (!row?.ok) issues.push({ path: 'parentCustomerId', code: 'NOT_FOUND' });
        else if (row.cycle) issues.push({ path: 'parentCustomerId', code: 'CYCLE' });
      }
    }
    if (f.territoryNodeId && changed('territoryNodeId') && !(await this.nodeOk(tx, ctx, f.territoryNodeId)))
      issues.push({ path: 'territoryNodeId', code: 'NOT_FOUND' });
    if (f.assignedUserId && changed('assignedUserId') && !(await this.userOk(tx, ctx, f.assignedUserId)))
      issues.push({ path: 'assignedUserId', code: 'NOT_FOUND' });
    return issues;
  }

  /** A live TERRITORY node inside the writer's scope. */
  async nodeOk(tx: Tx, ctx: WriterContext, id: string): Promise<boolean> {
    const hit = ctx.nodeOk.get(id);
    if (hit !== undefined) return hit;
    const n = await tx.hierarchyNode.findFirst({
      where: { id, treeKey: TERRITORY_TREE, deletedAt: null },
      select: { id: true },
    });
    const ok = !!n && (!ctx.visible || (await this.scope.isNodeVisible(tx, ctx.visible, TERRITORY_TREE, id)));
    ctx.nodeOk.set(id, ok);
    return ok;
  }

  /** An ACTIVE employee inside the writer's scope. */
  async userOk(tx: Tx, ctx: WriterContext, id: string): Promise<boolean> {
    const hit = ctx.userOk.get(id);
    if (hit !== undefined) return hit;
    const u = await tx.user.findFirst({ where: { id, status: 'ACTIVE' }, select: { id: true } });
    const ok = !!u && (!ctx.visible || (await this.scope.isVisible(tx, ctx.visible, id)));
    ctx.userOk.set(id, ok);
    return ok;
  }

  /** The employee's primary TERRITORY node today (default territory of the customers they add). */
  async primaryTerritory(tx: Tx, ctx: WriterContext, userId: string): Promise<string | null> {
    const [row] = await tx.$queryRaw<{ node_id: string }[]>`
      SELECT a.node_id::text AS node_id FROM node_user_assignments a
       WHERE a.user_id = ${userId}::uuid AND a.tree_key = ${TERRITORY_TREE} AND a.is_primary
         AND ${validOn('a', ctx.today)}
       ORDER BY a.effective_from DESC LIMIT 1`;
    return row?.node_id ?? null;
  }

  // ───────────────────────────── duplicates ─────────────────────────────

  /** Candidates among the ACTIVE customers (SQL prefilter on the exact keys + the radius' bounding box). */
  async candidates(
    tx: Tx,
    ctx: WriterContext,
    probe: {
      id?: string | null;
      name: string;
      phone?: string | null;
      taxId?: string | null;
      code?: string | null;
      lat?: number | null;
      lng?: number | null;
      locationAccuracyM?: number | null;
    },
  ): Promise<DuplicateCandidate[]> {
    const found = ctx.index ? ctx.index.find(probe, ctx.rules) : await this.scan(tx, ctx, probe);
    return probe.id ? this.withoutReviewed(tx, probe.id, found) : found;
  }

  /**
   * Review M2: pairs already decided are not raised again — a reviewer said NOT_DUPLICATE, or the customer was saved
   * with an override against that candidate (an OPEN review exists). Either direction of the pair.
   */
  private async withoutReviewed(tx: Tx, id: string, found: DuplicateCandidate[]): Promise<DuplicateCandidate[]> {
    if (!found.length) return found;
    const ids = found.map((c) => c.id);
    const pairs = await tx.$queryRaw<{ other: string }[]>`
      SELECT CASE WHEN d.customer_id = ${id}::uuid THEN d.candidate_id ELSE d.customer_id END::text AS other
        FROM duplicate_candidates d
       WHERE d.status IN ('NOT_DUPLICATE', 'OPEN')
         AND ((d.customer_id = ${id}::uuid AND d.candidate_id = ANY(${ids}::uuid[]))
           OR (d.candidate_id = ${id}::uuid AND d.customer_id = ANY(${ids}::uuid[])))`;
    if (!pairs.length) return found;
    const skip = new Set(pairs.map((p) => p.other));
    return found.filter((c) => !skip.has(c.id));
  }

  /**
   * Candidates as answered to the caller (security H1): the match stays organization-wide (duplicates are still
   * caught), but candidates outside `ctx.see` are redacted to `{ outOfScope: true, matchedOn }`.
   */
  async redact(
    tx: Tx,
    ctx: WriterContext,
    found: DuplicateCandidate[],
  ): Promise<{ candidates: PublicCandidate[]; hiddenMatches: number }> {
    let visible: Set<string> | null = null;
    if (ctx.see && !seesAll(ctx.see) && found.length) {
      const ids = found.map((c) => c.id).filter((i) => !i.startsWith('row:'));
      const rows = ids.length
        ? await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM customers c
            WHERE c.id = ANY(${ids}::uuid[]) AND ${this.scope.customerSql(ctx.see, 'c')}`
        : [];
      visible = new Set(rows.map((r) => r.id));
    }
    let hiddenMatches = 0;
    const candidates = found.map((c): PublicCandidate => {
      if (!visible || visible.has(c.id) || c.id.startsWith('row:')) return { ...c, outOfScope: false };
      hiddenMatches++;
      return redacted(c);
    });
    return { candidates, hiddenMatches };
  }

  private async scan(
    tx: Tx,
    ctx: WriterContext,
    probe: Parameters<CustomerWriter['candidates']>[2],
  ): Promise<DuplicateCandidate[]> {
    const phone = normalizePhone(probe.phone);
    const tax = normalizeTaxId(probe.taxId);
    const code = normalizeCode(probe.code);
    const ors: Prisma.Sql[] = [];
    if (phone) ors.push(Prisma.sql`c.phone_norm = ${phone}`);
    if (tax) ors.push(Prisma.sql`c.tax_id_norm = ${tax}`);
    if (code) ors.push(Prisma.sql`upper(btrim(c.code)) = ${code}`);
    if (ctx.rules.fuzzyName && typeof probe.lat === 'number' && typeof probe.lng === 'number') {
      const b = circleBBox(probe.lat, probe.lng, ctx.rules.radiusM * 1.01);
      ors.push(Prisma.sql`(c.lat BETWEEN ${b.minLat} AND ${b.maxLat} AND c.lng BETWEEN ${b.minLng} AND ${b.maxLng})`);
    }
    if (!ors.length) return [];
    const rows = await tx.$queryRaw<
      {
        id: string;
        name: string;
        code: string | null;
        phone: string | null;
        tax_id: string | null;
        lat: number | null;
        lng: number | null;
        acc: number | null;
      }[]
    >`
      SELECT c.id::text AS id, c.name, c.code, c.phone, c.tax_id, c.lat, c.lng, c.location_accuracy_m AS acc
        FROM customers c
       WHERE c.deleted_at IS NULL AND c.status IN (${Prisma.join(this.activeStatuses(ctx))})
         ${probe.id ? Prisma.sql`AND c.id <> ${probe.id}::uuid` : Prisma.empty}
         AND (${Prisma.join(ors, ' OR ')})
       LIMIT 1000`;
    return findDuplicates(
      probe,
      rows.map((r) => ({ ...r, taxId: r.tax_id, locationAccuracyM: r.acc })),
      ctx.rules,
    );
  }

  private async checkDuplicates(
    tx: Tx,
    ctx: WriterContext,
    probe: Parameters<CustomerWriter['candidates']>[2],
    override: OverrideInput,
  ): Promise<DuplicateCandidate[]> {
    const found = await this.candidates(tx, ctx, probe);
    if (!found.length) return [];
    if (!override) {
      // details: redacted candidates (H1) + hiddenMatches; the real ids stay server-side
      throw new AppError(
        'DUPLICATE_SUSPECTED',
        'Possible duplicate customers found',
        await this.redact(tx, ctx, found),
      );
    }
    if (!this.listOk(ctx, 'duplicate_override_reason', override.reason))
      throw invalid('Invalid duplicate override', [
        { path: 'duplicateOverride.reason', code: 'NOT_IN_LIST', params: { list: 'duplicate_override_reason' } },
      ]);
    return found;
  }

  private async recordCandidates(
    tx: Tx,
    ctx: WriterContext,
    customerId: string,
    found: DuplicateCandidate[],
    override: OverrideInput,
  ) {
    if (!found.length || !override) return;
    await tx.duplicateCandidate.createMany({
      data: found.map((c) => ({
        tenantId: ctx.tenantId,
        customerId,
        candidateId: c.id,
        score: c.score,
        distanceM: c.distanceM,
        matchedOn: c.matchedOn,
        overrideReason: override.reason,
        remark: override.remark ?? null,
        source: ctx.source,
        createdBy: ctx.actorId,
      })),
      skipDuplicates: true,
    });
  }

  // ───────────────────────────── contacts / assignments / history ─────────────────────────────

  contactIssues(ctx: WriterContext, contacts: ContactInput[] | undefined): FieldIssue[] {
    if (!contacts) return [];
    const out: FieldIssue[] = [];
    if (contacts.length > ctx.maxContacts)
      out.push({ path: 'contacts', code: 'TOO_MANY', params: { max: ctx.maxContacts } });
    if (contacts.filter((c) => c.isPrimary).length > 1) out.push({ path: 'contacts', code: 'MULTIPLE_PRIMARY' });
    return out;
  }

  /** Replaces the contact list (ids kept, missing ones soft-deleted); the first becomes primary when none is. */
  async setContacts(tx: Tx, ctx: WriterContext, customerId: string, contacts: ContactInput[]) {
    const existing = await tx.customerContact.findMany({ where: { customerId, deletedAt: null } });
    const byId = new Map(existing.map((c) => [c.id, c]));
    const anyPrimary = contacts.some((c) => c.isPrimary);
    const keep = new Set<string>();
    const now = new Date();
    for (const [i, c] of contacts.entries()) {
      const data = {
        name: c.name,
        designation: c.designation ?? null,
        phone: c.phone ?? null,
        email: c.email ?? null,
        isPrimary: anyPrimary ? !!c.isPrimary : i === 0,
        sortOrder: i,
        updatedAt: now,
      };
      if (c.id && byId.has(c.id)) {
        keep.add(c.id);
        await tx.customerContact.update({ where: { id: c.id }, data });
      } else {
        await tx.customerContact.create({ data: { ...data, tenantId: ctx.tenantId, customerId } });
      }
    }
    const gone = existing.filter((c) => !keep.has(c.id)).map((c) => c.id);
    if (gone.length)
      await tx.customerContact.updateMany({ where: { id: { in: gone } }, data: { deletedAt: now, updatedAt: now } });
  }

  /** Closes the open assignment row and opens a new one (who + which node, from now). */
  async moveAssignment(
    tx: Tx,
    ctx: WriterContext,
    customerId: string,
    to: { userId: string | null; territoryNodeId: string | null },
    reason: string | null,
    at = new Date(),
  ) {
    await tx.customerAssignment.updateMany({ where: { customerId, validTo: null }, data: { validTo: at } });
    if (!to.userId && !to.territoryNodeId) return;
    await tx.customerAssignment.create({
      data: {
        tenantId: ctx.tenantId,
        customerId,
        userId: to.userId,
        territoryNodeId: to.territoryNodeId,
        validFrom: at,
        reason,
        createdBy: ctx.actorId,
      },
    });
  }

  async history(
    tx: Tx,
    ctx: WriterContext,
    c: Customer,
    action: string,
    changes: { field: string; from: unknown; to: unknown }[],
    reason: string | null,
  ) {
    await tx.customerHistory.create({
      data: {
        tenantId: ctx.tenantId,
        customerId: c.id,
        version: c.version,
        action,
        changes: changes as Prisma.InputJsonValue,
        reason,
        source: ctx.source,
        actorUserId: ctx.actorId,
      },
    });
  }

  private async trail(
    tx: Tx,
    ctx: WriterContext,
    action: string,
    before: Customer | null,
    after: Customer,
    reason: string | null,
    eventType: string,
  ) {
    if (ctx.quiet) return;
    await this.audit.record(tx, {
      tenantId: ctx.tenantId,
      actorUserId: ctx.actorId,
      action,
      entity: 'customer',
      entityId: after.id,
      before,
      after,
      reason: reason ?? undefined,
    });
    await this.outbox.enqueue(tx, {
      tenantId: ctx.tenantId,
      aggregateType: 'customer',
      aggregateId: after.id,
      eventType,
      payload: { customerId: after.id, version: after.version, source: ctx.source },
    });
  }

  // ───────────────────────────── create / update ─────────────────────────────

  /**
   * Create. Throws VALIDATION_FAILED (field issues), DUPLICATE (code taken) or DUPLICATE_SUSPECTED (candidates, unless
   * `override`). Returns the stored row.
   */
  async create(
    tx: Tx,
    ctx: WriterContext,
    input: CustomerFields & { name: string },
    opts: { id?: string; contacts?: ContactInput[]; override?: OverrideInput; reason?: string | null } = {},
  ): Promise<Customer> {
    const f: CustomerFields & { name: string } = { ...input };
    if (f.status === undefined) f.status = this.requiredStatus(ctx);
    if (f.visitFrequency == null && f.customerClass) {
      const d = this.classFrequency(ctx, f.customerClass);
      if (d) f.visitFrequency = d;
    }
    if (f.assignedUserId && f.territoryNodeId === undefined)
      f.territoryNodeId = await this.primaryTerritory(tx, ctx, f.assignedUserId);
    const issues = [...(await this.issues(tx, ctx, f, null)), ...this.contactIssues(ctx, opts.contacts)];
    if (f.customData !== undefined) {
      try {
        f.customData = await this.customFields.prepare(tx, ctx.tenantId, 'customer', f.customData, {});
      } catch (e) {
        if (e instanceof AppError && e.code === 'VALIDATION_FAILED' && Array.isArray(e.details))
          issues.push(...(e.details as FieldIssue[]));
        else throw e;
      }
    }
    if (issues.length) throw invalid('Invalid customer', issues);
    if (f.code) await this.assertCodeFree(tx, f.code, null);
    const found = await this.checkDuplicates(tx, ctx, { ...f, id: opts.id ?? null }, opts.override);
    const code =
      f.code ??
      (await nextSequenceCode(
        tx,
        ctx.tenantId,
        CUSTOMER_COUNTER,
        (await this.orgSetup.settingsOf(tx, ctx.tenantId)).customerCode,
        ctx.today,
        async (c) => Boolean(await tx.customer.findFirst({ where: { code: c }, select: { id: true } })),
      ));
    const custom = ctx.lists.get(CUSTOMER_LISTS.visitFrequency)?.get(f.visitFrequency ?? '')?.metadata.custom === true;
    const now = new Date();
    const verification = ctx.verificationRequired ? this.initialVerification(ctx) : null;
    // The unique index on (tenant, upper(btrim(code))) closes the check-then-insert race (review M4): a concurrent
    // create of the same code (any case) answers DUPLICATE, inside a savepoint so the caller's transaction survives.
    await tx.$executeRawUnsafe('SAVEPOINT cust_create');
    const c = await tx.customer
      .create({
        data: {
          id: opts.id ?? randomUUID(),
          tenantId: ctx.tenantId,
          ...(this.columns({
            ...f,
            code,
            visitEveryDays: custom ? (f.visitEveryDays ?? null) : null,
          }) as Omit<Prisma.CustomerUncheckedCreateInput, 'id' | 'tenantId'>),
          name: f.name,
          status: f.status,
          verificationStatus: verification,
          source: ctx.source,
          version: 1,
          createdBy: ctx.actorId,
          updatedBy: ctx.actorId,
          createdAt: now,
          updatedAt: now,
        },
      })
      .catch(async (e: unknown) => {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT cust_create');
        if (isUniqueViolation(e)) throw new AppError('DUPLICATE', 'Customer code already exists', { field: 'code' });
        throw e;
      });
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT cust_create');
    if (opts.contacts?.length) await this.setContacts(tx, ctx, c.id, opts.contacts);
    if (c.assignedUserId || c.territoryNodeId)
      await this.moveAssignment(
        tx,
        ctx,
        c.id,
        { userId: c.assignedUserId, territoryNodeId: c.territoryNodeId },
        opts.reason ?? null,
        now,
      );
    await this.recordCandidates(tx, ctx, c.id, found, opts.override);
    await this.history(tx, ctx, c, 'CREATED', diffCustomer(null, c), opts.reason ?? null);
    if (verification) await this.requestVerification(tx, ctx, c);
    await this.trail(tx, ctx, 'customer.created', null, c, opts.reason ?? null, 'customer.created');
    ctx.index?.add({
      id: c.id,
      name: c.name,
      code: c.code,
      phone: c.phone,
      taxId: c.taxId,
      lat: c.lat,
      lng: c.lng,
      locationAccuracyM: c.locationAccuracyM,
    });
    return c;
  }

  /**
   * Update at `expectedVersion` (null when the row moved on — the caller answers CONFLICT). Only changed fields are
   * validated; identity fields re-run the duplicate check.
   */
  async update(
    tx: Tx,
    ctx: WriterContext,
    before: Customer,
    expectedVersion: number,
    input: CustomerFields,
    opts: { contacts?: ContactInput[]; override?: OverrideInput; reason?: string | null; action?: string } = {},
  ): Promise<Customer | null> {
    const f: CustomerFields = { ...input };
    const issues = [...(await this.issues(tx, ctx, f, before)), ...this.contactIssues(ctx, opts.contacts)];
    if (f.customData !== undefined) {
      try {
        f.customData = await this.customFields.prepare(
          tx,
          ctx.tenantId,
          'customer',
          f.customData,
          (before.customData ?? {}) as Record<string, unknown>,
        );
      } catch (e) {
        if (e instanceof AppError && e.code === 'VALIDATION_FAILED' && Array.isArray(e.details))
          issues.push(...(e.details as FieldIssue[]));
        else throw e;
      }
    }
    if (issues.length) throw invalid('Invalid customer', issues);
    if (f.code && normalizeCode(f.code) !== normalizeCode(before.code))
      await this.assertCodeFree(tx, f.code, before.id);
    const merged = { ...before, ...Object.fromEntries(Object.entries(f).filter(([, v]) => v !== undefined)) };
    const identity = (['name', 'phone', 'taxId', 'code', 'lat', 'lng'] as const).some(
      (k) => f[k] !== undefined && json(f[k]) !== json(before[k]),
    );
    const found = identity
      ? await this.checkDuplicates(
          tx,
          ctx,
          {
            id: before.id,
            name: merged.name,
            phone: merged.phone,
            taxId: merged.taxId,
            code: merged.code,
            lat: merged.lat,
            lng: merged.lng,
            locationAccuracyM: merged.locationAccuracyM,
          },
          opts.override,
        )
      : [];
    const freq = merged.visitFrequency ?? '';
    const custom = ctx.lists.get(CUSTOMER_LISTS.visitFrequency)?.get(freq)?.metadata.custom === true;
    const data = this.columns(f);
    if (f.visitFrequency !== undefined && !custom) data.visitEveryDays = null;
    if (f.status !== undefined) data.status = f.status;
    const n = await tx.customer.updateMany({
      where: { id: before.id, version: expectedVersion, deletedAt: null },
      data: { ...data, version: { increment: 1 }, updatedBy: ctx.actorId, updatedAt: new Date() },
    });
    if (n.count !== 1) return null;
    const after = await tx.customer.findUniqueOrThrow({ where: { id: before.id } });
    if (opts.contacts) await this.setContacts(tx, ctx, after.id, opts.contacts);
    if (before.assignedUserId !== after.assignedUserId || before.territoryNodeId !== after.territoryNodeId)
      await this.moveAssignment(
        tx,
        ctx,
        after.id,
        { userId: after.assignedUserId, territoryNodeId: after.territoryNodeId },
        opts.reason ?? null,
      );
    await this.recordCandidates(tx, ctx, after.id, found, opts.override);
    if (before.status !== after.status) {
      const was = this.isActiveStatus(ctx, before.status);
      const now = this.isActiveStatus(ctx, after.status);
      if (was !== now) await this.statusChanged(tx, ctx, after, now, opts.reason ?? null);
    }
    const changes = diffCustomer(before, after);
    const action = opts.action ?? 'UPDATED';
    await this.history(tx, ctx, after, action, changes, opts.reason ?? null);
    await this.trail(
      tx,
      ctx,
      `customer.${action.toLowerCase()}`,
      before,
      after,
      opts.reason ?? null,
      'customer.updated',
    );
    return after;
  }

  /**
   * Bulk create of rows the caller already validated (imports: master codes, node / employee scope, unique codes and
   * duplicates checked against the pass' index) — one INSERT per table instead of one round trip per row. Same
   * columns, assignment, history and duplicate-review rows as create().
   */
  async createBatch(
    tx: Tx,
    ctx: WriterContext,
    items: {
      id: string;
      fields: CustomerFields & { name: string; code: string };
      override?: OverrideInput;
      found?: DuplicateCandidate[];
    }[],
    reason: string | null,
  ): Promise<void> {
    if (!items.length) return;
    const now = new Date();
    const status = this.requiredStatus(ctx);
    // Review M17: same default as create() — an assignee without a territory gives the assignee's primary territory
    const needTerritory = [
      ...new Set(
        items
          .filter((it) => it.fields.assignedUserId && it.fields.territoryNodeId === undefined)
          .map((it) => it.fields.assignedUserId!),
      ),
    ];
    const primary = new Map(
      needTerritory.length
        ? (
            await tx.$queryRaw<{ user_id: string; node_id: string }[]>`
              SELECT DISTINCT ON (a.user_id) a.user_id::text AS user_id, a.node_id::text AS node_id
                FROM node_user_assignments a
               WHERE a.user_id = ANY(${needTerritory}::uuid[]) AND a.tree_key = ${TERRITORY_TREE} AND a.is_primary
                 AND ${validOn('a', ctx.today)}
               ORDER BY a.user_id, a.effective_from DESC`
          ).map((r) => [r.user_id, r.node_id])
        : [],
    );
    items = items.map((it) =>
      it.fields.assignedUserId && it.fields.territoryNodeId === undefined
        ? { ...it, fields: { ...it.fields, territoryNodeId: primary.get(it.fields.assignedUserId) ?? null } }
        : it,
    );
    // P7-S1: no frequency given → the class's default (import rows)
    items = items.map((it) => {
      if (it.fields.visitFrequency != null || !it.fields.customerClass) return it;
      const d = this.classFrequency(ctx, it.fields.customerClass);
      return d ? { ...it, fields: { ...it.fields, visitFrequency: d } } : it;
    });
    const rows = items.map((it) => {
      const custom =
        ctx.lists.get(CUSTOMER_LISTS.visitFrequency)?.get(it.fields.visitFrequency ?? '')?.metadata.custom === true;
      return {
        id: it.id,
        tenantId: ctx.tenantId,
        ...this.columns({ ...it.fields, visitEveryDays: custom ? (it.fields.visitEveryDays ?? null) : null }),
        status: it.fields.status ?? status,
        verificationStatus: null,
        source: ctx.source,
        version: 1,
        createdBy: ctx.actorId,
        updatedBy: ctx.actorId,
        createdAt: now,
        updatedAt: now,
      } as Prisma.CustomerCreateManyInput;
    });
    await tx.customer.createMany({ data: rows });
    const assigned = rows.filter((r) => r.assignedUserId || r.territoryNodeId);
    if (assigned.length)
      await tx.customerAssignment.createMany({
        data: assigned.map((r) => ({
          tenantId: ctx.tenantId,
          customerId: r.id,
          userId: r.assignedUserId ?? null,
          territoryNodeId: r.territoryNodeId ?? null,
          validFrom: now,
          reason,
          createdBy: ctx.actorId,
        })),
      });
    await tx.customerHistory.createMany({
      data: rows.map((r) => ({
        tenantId: ctx.tenantId,
        customerId: r.id,
        version: 1,
        action: 'CREATED',
        changes: diffCustomer(null, r as unknown as Partial<Customer>) as Prisma.InputJsonValue,
        reason,
        source: ctx.source,
        actorUserId: ctx.actorId,
        createdAt: now,
      })),
    });
    const reviews = items.flatMap((it) =>
      it.override && it.found?.length
        ? it.found.map((c) => ({
            tenantId: ctx.tenantId,
            customerId: it.id,
            candidateId: c.id,
            score: c.score,
            distanceM: c.distanceM,
            matchedOn: c.matchedOn,
            overrideReason: it.override!.reason,
            remark: it.override!.remark ?? null,
            source: ctx.source,
            createdBy: ctx.actorId,
          }))
        : [],
    );
    if (reviews.length) await tx.duplicateCandidate.createMany({ data: reviews, skipDuplicates: true });
    for (const r of rows)
      ctx.index?.add({
        id: r.id,
        name: r.name,
        code: r.code ?? null,
        phone: r.phone ?? null,
        taxId: r.taxId ?? null,
        lat: r.lat ?? null,
        lng: r.lng ?? null,
        locationAccuracyM: r.locationAccuracyM ?? null,
      });
  }

  /** Soft delete (mobile DELETE op). */
  async softDelete(tx: Tx, ctx: WriterContext, before: Customer, expectedVersion: number): Promise<Customer | null> {
    const n = await tx.customer.updateMany({
      where: { id: before.id, version: expectedVersion, deletedAt: null },
      data: { deletedAt: new Date(), version: { increment: 1 }, updatedBy: ctx.actorId, updatedAt: new Date() },
    });
    if (n.count !== 1) return null;
    const after = await tx.customer.findUniqueOrThrow({ where: { id: before.id } });
    await this.moveAssignment(tx, ctx, after.id, { userId: null, territoryNodeId: null }, 'Deleted');
    await this.history(tx, ctx, after, 'DELETED', [], null);
    await this.trail(tx, ctx, 'customer.deleted', before, after, null, 'customer.deleted');
    return after;
  }

  // ───────────────────────────── active / inactive (P7-S2) ─────────────────────────────

  /**
   * A customer became inactive (or active again). Inactive: its OPEN-category visits planned from today on are closed
   * through the visit workflow's cancel transition ({@link SYSTEM_CANCEL_ACTION}) with a system reason (in-progress
   * visits finish normally) — only those the actor may cancel ({@link cancelPlan}, security SEC2-M2); pending approval
   * requests of the cancelled visits are cancelled through the approvals service. Listeners (beats) drop it from future
   * work. History is never touched.
   */
  private async statusChanged(tx: Tx, ctx: WriterContext, c: Customer, active: boolean, reason: string | null) {
    const effects = (ctx.effects ??= { visitsCancelled: 0, visitsKept: 0, beatsUpdated: 0 });
    for (const l of this.statusListeners) effects.beatsUpdated += await l(tx, [c.id], active);
    if (active) return;
    const plan = await this.cancelPlan(tx, [c.id], ctx.today, ctx.visible ? { userId: ctx.actorId } : null);
    effects.visitsKept += plan.kept.length;
    if (!plan.cancel.length) return;
    const now = new Date();
    const note = `Customer deactivated${reason ? `: ${reason}` : ''}`;
    const cancelled: string[] = [];
    for (const v of plan.cancel) {
      const n = await tx.visit.updateMany({
        where: { id: v.id, version: v.version, deletedAt: null },
        data: {
          status: v.to,
          workflowVersion: v.workflowVersion,
          version: { increment: 1 },
          updatedBy: ctx.actorId,
          updatedAt: now,
        },
      });
      if (n.count !== 1) {
        effects.visitsKept += 1;
        continue;
      }
      effects.visitsCancelled += 1;
      cancelled.push(v.id);
      await this.audit.record(tx, {
        tenantId: ctx.tenantId,
        actorUserId: ctx.actorId,
        action: `visit.${SYSTEM_CANCEL_ACTION}`,
        entity: 'visit',
        entityId: v.id,
        before: { status: v.status, version: v.version },
        after: { status: v.to, version: v.version + 1 },
        reason: note,
        metadata: { system: true, cause: 'CUSTOMER_DEACTIVATED', customerId: c.id },
      });
      await this.outbox.enqueue(tx, {
        tenantId: ctx.tenantId,
        aggregateType: 'visit',
        aggregateId: v.id,
        eventType: `visit.${SYSTEM_CANCEL_ACTION}`,
        payload: { visitId: v.id, customerId: c.id, version: v.version + 1, cause: 'CUSTOMER_DEACTIVATED' },
      });
    }
    // A pending request on a cancelled visit (e.g. a reschedule request) has nothing left to decide.
    if (cancelled.length && this.approvals)
      await this.approvals.cancelForRecords(tx, 'visit', cancelled, ctx.actorId, 'RECORD_CANCELLED', note);
  }

  /**
   * Open planned visits of the customers from `today` on, split into those the deactivating actor may cancel through
   * the visit workflow (with the target state) and those kept. Security SEC2-M2: a visit is cancelled only when the
   * workflow has a `cancel` transition out of its state into a CANCELLED-category state, the transition's
   * `permissions` are held by the actor (any-of; none = anyone), its `guard` passes with `actor` = the deactivating
   * user, it needs no GPS evidence (a system action has none), and the visit's owner is inside the actor's
   * `visit.record.view` / `customer.record.deactivate` user scope. `actor` null = a system write (no actor checks).
   * Also used by the deactivation impact preview.
   */
  async cancelPlan(tx: Tx, customerIds: string[], today: IsoDay, actor: { userId: string } | null) {
    const cancel: { id: string; version: number; status: string; to: string; workflowVersion: number }[] = [];
    const kept: string[] = [];
    if (!customerIds.length) return { cancel, kept };
    // open, and cancelled, as the version of the workflow says that each visit runs in
    const open = await tx.$queryRaw<{ id: string }[]>`
      SELECT v.id::text FROM visits v
       WHERE v.customer_id = ANY(${customerIds}::uuid[]) AND v.deleted_at IS NULL AND v.planned_date >= ${today}::date
         AND ${visitInCategory(Prisma.sql`v`, 'OPEN')}`;
    if (!open.length) return { cancel, kept };
    const visits = await tx.visit.findMany({
      where: { id: { in: open.map((v) => v.id) } },
      orderBy: [{ plannedDate: 'asc' }, { id: 'asc' }],
    });
    const { all, newest } = await visitWorkflows(tx);
    const scopes = RequestContext.get()?.scopes;
    const owned = actor
      ? new Set(
          (
            await tx.$queryRaw<{ id: string }[]>`
              SELECT v.id::text AS id FROM visits v
               WHERE v.id = ANY(${visits.map((v) => v.id)}::uuid[])
                 AND ${this.scope.sql(this.scope.visible(actor, [PERM.visitView, PERM.customerDeactivate], 'any'), Prisma.sql`v.user_id`)}`
          ).map((x) => x.id),
        )
      : null;
    for (const v of visits) {
      const found =
        newest &&
        visitTransition({ own: all.get(v.workflowVersion) ?? newest, newest }, v.status, SYSTEM_CANCEL_ACTION);
      const ends = found?.definition.states.find((x) => x.code === found.transition.to)?.category === 'CANCELLED';
      const t = ends ? found.transition : null;
      const ok =
        !!t &&
        !t.evidence?.gps &&
        (!actor ||
          ((!t.permissions?.length || t.permissions.some((k) => !!scopes?.has(k))) &&
            owned!.has(v.id) &&
            this.guardPasses(t.guard, v, actor.userId, today)));
      if (ok)
        cancel.push({ id: v.id, version: v.version, status: v.status, to: t.to, workflowVersion: found!.version });
      else kept.push(v.id);
    }
    return { cancel, kept };
  }

  /** The cancel transition's guard (JSONLogic, data) with the deactivating user as `actor` — as the sync ACTION path. */
  private guardPasses(guard: unknown, v: Visit, actorId: string, today: IsoDay): boolean {
    if (guard === undefined || guard === null) return true;
    const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    // The visit as the phone sees it (sync visitRow without the owner id / deletedAt)
    const record = {
      id: v.id,
      customerId: v.customerId,
      plannedDate: day(v.plannedDate),
      sequence: v.sequence,
      status: v.status,
      outcome: v.outcome,
      notes: v.notes,
      missedReason: v.missedReason,
      checkInAt: iso(v.checkInAt),
      checkInLat: v.checkInLat,
      checkInLng: v.checkInLng,
      completedAt: iso(v.completedAt),
      checkOutAt: iso(v.checkOutAt),
      checkOutLat: v.checkOutLat,
      checkOutLng: v.checkOutLng,
      version: v.version,
    };
    try {
      const r = applyLogic(
        guard,
        {
          record,
          state: v.status,
          actor: { id: actorId },
          today,
          $ctx: exprContext({ userId: actorId, state: v.status, entityKey: 'visit', recordId: v.id }),
        },
        { today },
      );
      return !!r && !(Array.isArray(r) && r.length === 0);
    } catch {
      return false;
    }
  }

  // ───────────────────────────── verification ─────────────────────────────

  initialVerification(ctx: WriterContext): string | null {
    const states = ctx.verification?.definition.states ?? [];
    return (states.find((s) => s.initial) ?? states[0])?.code ?? null;
  }

  /**
   * Decision on a customer's verification: the transition out of the current state whose target category is DONE
   * (approve) or CANCELLED (reject) — read from the published customer_verification workflow (data).
   */
  verificationTransition(ctx: WriterContext, current: string | null, decision: 'APPROVE' | 'REJECT') {
    const def = ctx.verification?.definition;
    if (!def || !current) return null;
    const want = decision === 'APPROVE' ? 'DONE' : 'CANCELLED';
    const cat = new Map(def.states.map((s) => [s.code, s.category]));
    return def.transitions.find((t) => t.from === current && cat.get(t.to) === want) ?? null;
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private async assertCodeFree(tx: Tx, code: string, selfId: string | null) {
    const [hit] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM customers WHERE upper(btrim(code)) = ${normalizeCode(code)}
        ${selfId ? Prisma.sql`AND id <> ${selfId}::uuid` : Prisma.empty} LIMIT 1`;
    if (hit) throw new AppError('DUPLICATE', 'Customer code already exists', { field: 'code' });
  }

  /** Contract fields → columns (+ normalized keys). Only defined fields are returned. */
  columns(f: CustomerFields): Prisma.CustomerUncheckedUpdateInput & Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const copy = [
      'code',
      'name',
      'type',
      'category',
      'customerClass',
      'priority',
      'visitFrequency',
      'visitEveryDays',
      'parentCustomerId',
      'territoryNodeId',
      'assignedUserId',
      'phone',
      'email',
      'taxId',
      'address',
      'addressLine2',
      'city',
      'district',
      'state',
      'pinCode',
      'lat',
      'lng',
      'locationAccuracyM',
    ] as const;
    for (const k of copy) if (f[k] !== undefined) out[k] = f[k];
    if (f.locationCapturedAt !== undefined)
      out.locationCapturedAt = f.locationCapturedAt ? new Date(f.locationCapturedAt) : null;
    if (f.customData !== undefined) out.customData = f.customData;
    if (f.phone !== undefined) out.phoneNorm = normalizePhone(f.phone);
    if (f.taxId !== undefined) out.taxIdNorm = normalizeTaxId(f.taxId);
    return out;
  }
}

export type { CustomerContact };
