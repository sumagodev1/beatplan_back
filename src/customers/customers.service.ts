import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import { assignmentName } from '../notifications/notification-format.js';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import { RequestContext } from '../common/context/request-context.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { dateToDay, type IsoDay, startOfDayIn } from '../common/dates.js';
import { tenantToday } from '../forms-runtime/form-runtime.service.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { ClientRequests, uuidOfOperation } from '../common/idempotency/client-requests.js';
import type {
  CustomerCreateRequest,
  CustomerExportQuery,
  CustomerNoteCreateRequest,
  CustomerReassignRequest,
  CustomerRow as CustomerRowT,
  CustomersQuery,
  CustomerStatusRequest,
  CustomerUpdateRequest,
  CustomerVerifyRequest,
  DuplicateCheckRequest,
  DuplicateResolveRequest,
  DuplicatesQuery,
} from '../contracts/customers.js';
import { EntityRecordsService } from '../entities/entity-records.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { Prisma, type Customer, type CustomerContact } from '../generated/prisma/client.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import { customerActiveSql } from '../beats/beat-records.js';
import { runParse } from '../common/parse-worker/run-parse.js';
import { assertExportSize, toCsv } from '../common/export/csv.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { TransferService } from '../people/transfer.service.js';
import { customersTransferGroup } from './customers-transfer.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService, type Visible } from '../rbac/scope.service.js';
import {
  CustomerWriter,
  type ContactInput,
  type CustomerStatusListener,
  type CustomerFields,
  type WriteSource,
  type WriterContext,
} from './customer-writer.service.js';

type In<T extends z.ZodType> = z.output<T>;
type Impact = {
  futureVisits: number;
  cancellableVisits: number;
  keptVisits: number;
  planItems: number;
  beats: number;
  customers: number;
  affected: { kind: string; id: string; label: string }[];
};
/** Extra impact of customer changes contributed by other modules (beats: module 6; plans: Phase 8). */
export type CustomerImpactProvider = (tx: Tx, customerIds: string[], today: IsoDay) => Promise<Partial<Impact>>;
/** Beats of customers (module 6). */
export type CustomerBeatsProvider = (
  tx: Tx,
  customerIds: string[],
) => Promise<Map<string, { id: string; code: string; name: string; sequence: number }[]>>;

const conflict = (current: number) =>
  new AppError('CONFLICT', 'The customer was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });
/** Rows of one customer export (above → 400 TOO_MANY_ROWS: narrow the filters). */
export const EXPORT_MAX = 100_000;
const notFound = () => new AppError('NOT_FOUND', 'Customer not found');
const iso = (d: Date | null) => (d ? d.toISOString() : null);

type Names = { territory: Map<string, string>; users: Map<string, string> };

/** Request body → writer fields (`pincode` folded into `pinCode`; contacts / override / reason split off). */
export function fieldsOf(body: Record<string, unknown>): {
  fields: CustomerFields;
  contacts?: ContactInput[];
  override?: { reason: string; remark?: string | null; candidateIds?: string[] } | null;
} {
  const {
    contacts,
    duplicateOverride,
    reason: _r,
    version: _v,
    operationId: _o,
    pincode,
    pinCode,
    ...rest
  } = body as Record<string, unknown> & { contacts?: ContactInput[] };
  const fields = rest as CustomerFields;
  const pin = pinCode !== undefined ? pinCode : pincode;
  if (pin !== undefined) fields.pinCode = pin as string | null;
  return {
    fields,
    contacts,
    override: duplicateOverride as { reason: string; remark?: string | null } | null | undefined,
  };
}

/** Customers (PHASE7_CONTRACT §4 / §11.5): admin reads and writes through the shared CustomerWriter. */
@Injectable()
export class CustomersService implements OnModuleInit {
  private readonly impactProviders: CustomerImpactProvider[] = [];
  private beatsProvider: CustomerBeatsProvider | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly writer: CustomerWriter,
    private readonly audit: AuditService,
    private readonly transfer: TransferService,
    private readonly records: EntityRecordsService,
    private readonly clientRequests: ClientRequests,
  ) {}

  onModuleInit(): void {
    this.transfer.register(customersTransferGroup);
  }

  registerImpact(p: CustomerImpactProvider) {
    this.impactProviders.push(p);
  }
  registerBeats(p: CustomerBeatsProvider) {
    this.beatsProvider = p;
  }
  /** Told when customers become inactive / active again (P7-S2); returns how many of its records changed. */
  registerStatusListener(l: CustomerStatusListener) {
    this.writer.onStatusChange(l);
  }

  private ctx(tx: Tx, auth: AuthContext, perm: string, source: WriteSource = 'WEB', visible?: Visible) {
    return this.writer.context(tx, {
      tenantId: auth.tenantId,
      actorId: auth.userId,
      source,
      visible: visible ?? this.scope.visible(auth, perm),
      // What the caller may see by name (duplicate candidates, parent customer): customer.record.view scope
      see: this.scope.visible(auth, PERM.customerView),
    });
  }

  /** The customer, live and inside the scope of `perm` (404 otherwise). */
  private async load(tx: Tx, auth: AuthContext, id: string, perm: string, lock = false): Promise<Customer> {
    if (lock) await tx.$queryRaw`SELECT id FROM customers WHERE id = ${id}::uuid FOR UPDATE`;
    const c = await tx.customer.findFirst({ where: { id, deletedAt: null } });
    if (!c || !(await this.scope.isCustomerVisible(tx, this.scope.visible(auth, perm), id))) throw notFound();
    return c;
  }

  // ───────────────────────────── views ─────────────────────────────

  private async names(tx: Tx, rows: Customer[]): Promise<Names> {
    const nodeIds = [...new Set(rows.map((r) => r.territoryNodeId).filter((x): x is string => !!x))];
    const userIds = [...new Set(rows.map((r) => r.assignedUserId).filter((x): x is string => !!x))];
    const [nodes, users] = await Promise.all([
      nodeIds.length
        ? tx.hierarchyNode.findMany({ where: { id: { in: nodeIds } }, select: { id: true, name: true } })
        : [],
      userIds.length ? tx.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [],
    ]);
    return { territory: new Map(nodes.map((n) => [n.id, n.name])), users: new Map(users.map((u) => [u.id, u.name])) };
  }

  row(ctx: WriterContext, c: Customer, names: Names): CustomerRowT {
    const v = this.writer.verificationState(ctx, c.verificationStatus);
    return {
      id: c.id,
      code: c.code,
      name: c.name,
      type: c.type,
      category: c.category,
      customerClass: c.customerClass,
      priority: c.priority,
      visitFrequency: c.visitFrequency,
      visitEveryDays: c.visitEveryDays,
      parentCustomerId: c.parentCustomerId,
      territoryNodeId: c.territoryNodeId,
      territoryName: c.territoryNodeId ? (names.territory.get(c.territoryNodeId) ?? null) : null,
      assignedUserId: c.assignedUserId,
      assignedUserName: c.assignedUserId ? (names.users.get(c.assignedUserId) ?? null) : null,
      status: c.status,
      statusLabels: this.writer.statusLabels(ctx, c.status),
      active: this.writer.isActiveStatus(ctx, c.status),
      verificationStatus: c.verificationStatus,
      verificationLabels: v.labels,
      verificationCategory: v.category,
      phone: c.phone,
      email: c.email,
      taxId: c.taxId,
      address: c.address,
      addressLine2: c.addressLine2,
      city: c.city,
      district: c.district,
      state: c.state,
      pinCode: c.pinCode,
      pincode: c.pinCode,
      lat: c.lat,
      lng: c.lng,
      locationAccuracyM: c.locationAccuracyM,
      locationCapturedAt: iso(c.locationCapturedAt),
      source: c.source,
      version: c.version,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    };
  }

  contactView(c: CustomerContact) {
    return {
      id: c.id,
      name: c.name,
      designation: c.designation,
      phone: c.phone,
      email: c.email,
      isPrimary: c.isPrimary,
    };
  }

  private async detailOf(tx: Tx, ctx: WriterContext, c: Customer) {
    const [names, contacts, parent, open, beats] = await Promise.all([
      this.names(tx, [c]),
      tx.customerContact.findMany({ where: { customerId: c.id, deletedAt: null }, orderBy: { sortOrder: 'asc' } }),
      // Security L1: the parent's name only when the parent itself is visible to the caller
      c.parentCustomerId
        ? tx.$queryRaw<{ name: string }[]>`SELECT c.name FROM customers c WHERE c.id = ${c.parentCustomerId}::uuid
            AND ${ctx.see ? this.scope.customerSql(ctx.see, 'c') : Prisma.sql`TRUE`}`.then((r) => r[0] ?? null)
        : Promise.resolve(null),
      tx.duplicateCandidate.count({
        where: { status: 'OPEN', OR: [{ customerId: c.id }, { candidateId: c.id }] },
      }),
      this.beatsProvider ? this.beatsProvider(tx, [c.id]) : Promise.resolve(new Map<string, never[]>()),
    ]);
    return {
      ...this.row(ctx, c, names),
      parentName: parent?.name ?? null,
      contacts: contacts.map((x) => this.contactView(x)),
      customData: (c.customData ?? {}) as Record<string, unknown>,
      beats: beats.get(c.id) ?? [],
      openDuplicates: open,
    };
  }

  // ───────────────────────────── list ─────────────────────────────

  private where(v: Visible, q: Omit<In<typeof CustomersQuery>, 'page' | 'pageSize' | 'sort'>): Prisma.Sql {
    const parts: Prisma.Sql[] = [Prisma.sql`c.deleted_at IS NULL`, this.scope.customerSql(v, 'c')];
    const search = q.search ?? q.q;
    if (search) {
      const like = `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
      parts.push(
        Prisma.sql`(c.name ILIKE ${like} OR c.code ILIKE ${like} OR c.phone ILIKE ${like} OR c.city ILIKE ${like})`,
      );
    }
    if (q.status) parts.push(Prisma.sql`c.status = ${q.status}`);
    if (q.active)
      parts.push(
        q.active === 'true' ? customerActiveSql(Prisma.sql`c`) : Prisma.sql`NOT ${customerActiveSql(Prisma.sql`c`)}`,
      );
    if (q.verificationStatus)
      parts.push(
        q.verificationStatus === 'NONE'
          ? Prisma.sql`c.verification_status IS NULL`
          : Prisma.sql`c.verification_status = ${q.verificationStatus}`,
      );
    if (q.verificationCategory)
      parts.push(Prisma.sql`c.verification_status IN (
        SELECT st ->> 'code' FROM workflow_definitions d, jsonb_array_elements(d.definition -> 'states') st
         WHERE d.key = 'customer_verification' AND d.is_published AND st ->> 'category' = ${q.verificationCategory}
           AND d.version = (SELECT max(x.version) FROM workflow_definitions x
                             WHERE x.key = 'customer_verification' AND x.is_published))`);
    if (q.type) parts.push(Prisma.sql`c.customer_type = ${q.type}`);
    if (q.category) parts.push(Prisma.sql`c.category = ${q.category}`);
    if (q.customerClass) parts.push(Prisma.sql`c.customer_class = ${q.customerClass}`);
    if (q.priority) parts.push(Prisma.sql`c.priority = ${q.priority}`);
    if (q.assignedUserId) parts.push(Prisma.sql`c.assigned_user_id = ${q.assignedUserId}::uuid`);
    if (q.unassigned === 'true') parts.push(Prisma.sql`c.assigned_user_id IS NULL`);
    if (q.territoryNodeId)
      parts.push(Prisma.sql`c.territory_node_id IN (SELECT h.descendant_id FROM hierarchy_closure h
        WHERE h.ancestor_id = ${q.territoryNodeId}::uuid)`);
    if (q.beatId)
      parts.push(Prisma.sql`c.id IN (SELECT b.customer_id FROM beat_customers b WHERE b.beat_id = ${q.beatId}::uuid)`);
    return Prisma.join(parts, ' AND ');
  }

  /**
   * States of the published customer_verification workflow (code, labels, category, order) — the web verification
   * filter is data, never a hard-coded list (§11.8). Empty when no workflow is published.
   */
  async verificationStates(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const wf = await loadPublishedWorkflow(tx, 'customer_verification');
      return (wf?.definition.states ?? []).map((s, i) => ({
        code: s.code,
        labels: s.labels ?? {},
        category: s.category,
        sort: i + 1,
      }));
    });
  }

  async list(auth: AuthContext, q: In<typeof CustomersQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.customerView);
      const where = this.where(v, q);
      const order =
        q.sort === 'code'
          ? Prisma.sql`c.code ASC NULLS LAST, c.id`
          : q.sort === 'updatedAt'
            ? Prisma.sql`c.updated_at DESC, c.id`
            : Prisma.sql`lower(c.name) ASC, c.id`;
      const [ids, [count]] = await Promise.all([
        tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM customers c WHERE ${where} ORDER BY ${order}
          LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`,
        tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM customers c WHERE ${where}`,
      ]);
      const rows = ids.length ? await tx.customer.findMany({ where: { id: { in: ids.map((i) => i.id) } } }) : [];
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ordered = ids.map((i) => byId.get(i.id)!).filter(Boolean);
      const ctx = await this.ctx(tx, auth, PERM.customerView);
      const names = await this.names(tx, ordered);
      return { items: ordered.map((c) => this.row(ctx, c, names)), total: Number(count?.n ?? 0) };
    });
  }

  async detail(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.load(tx, auth, id, PERM.customerView);
      return this.detailOf(tx, await this.ctx(tx, auth, PERM.customerView), c);
    });
  }

  // ───────────────────────────── writes ─────────────────────────────

  async create(auth: AuthContext, body: In<typeof CustomerCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const ctx = await this.ctx(tx, auth, PERM.customerCreate);
      const { fields, contacts, override } = fieldsOf(body);
      const { operationId, duplicateOverride: _d, ...content } = body;
      const sent = operationId
        ? {
            tenantId: auth.tenantId,
            userId: auth.userId,
            kind: 'CUSTOMER_CREATE' as const,
            clientId: uuidOfOperation(operationId),
            content: [content],
          }
        : null;
      const id = randomUUID();
      if (sent && !(await this.clientRequests.claim(tx, { ...sent, recordId: id }))) {
        const { recordId } = (await this.clientRequests.earlier(tx, sent))!;
        return this.detailOf(tx, ctx, await this.load(tx, auth, recordId, PERM.customerCreate));
      }
      const c = await this.writer.create(tx, ctx, fields as CustomerFields & { name: string }, {
        id,
        contacts,
        override,
        reason: body.reason ?? null,
      });
      return this.detailOf(tx, ctx, c);
    });
  }

  async update(auth: AuthContext, id: string, body: In<typeof CustomerUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const before = await this.load(tx, auth, id, PERM.customerEdit, true);
      if (before.version !== body.version) throw conflict(before.version);
      const ctx = await this.ctx(tx, auth, PERM.customerEdit);
      const { fields, contacts, override } = fieldsOf(body);
      const after = await this.writer.update(tx, ctx, before, body.version, fields, {
        contacts,
        override,
        reason: body.reason,
      });
      if (!after) throw conflict(before.version + 1);
      return this.detailOf(tx, ctx, after);
    });
  }

  // ───────────────────────────── impact ─────────────────────────────

  /** `actor`: whose deactivation is previewed (the visits they may cancel, SEC2-M2); null = no deactivation. */
  async impactOf(tx: Tx, ids: string[], today: IsoDay, actor: { userId: string } | null): Promise<Impact> {
    const wf = await loadPublishedWorkflow(tx, 'visit');
    const open = (wf?.definition.states ?? [])
      .filter((s) => s.category === 'OPEN' || s.category === 'IN_PROGRESS')
      .map((s) => s.code);
    const [visits] = open.length
      ? await tx.$queryRaw<{ n: bigint }[]>`
          SELECT count(*) AS n FROM visits v
           WHERE v.customer_id = ANY(${ids}::uuid[]) AND v.deleted_at IS NULL
             AND v.planned_date >= ${today}::date AND v.status IN (${Prisma.join(open)})`
      : [{ n: 0n }];
    const plan = await this.writer.cancelPlan(tx, ids, today, actor);
    const out: Impact = {
      futureVisits: Number(visits?.n ?? 0),
      cancellableVisits: plan.cancel.length,
      keptVisits: plan.kept.length,
      planItems: 0,
      beats: 0,
      customers: ids.length,
      affected: [],
    };
    for (const p of this.impactProviders) {
      const x = await p(tx, ids, today);
      out.planItems += x.planItems ?? 0;
      out.beats += x.beats ?? 0;
      out.affected.push(...(x.affected ?? []));
    }
    return out;
  }

  /** Deactivate / activate (impact preview with `preview`). Deactivated customers keep their history. */
  async setActive(
    auth: AuthContext,
    id: string,
    active: boolean,
    body: In<typeof CustomerStatusRequest> | null,
    preview: boolean,
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const before = await this.load(tx, auth, id, PERM.customerDeactivate, !preview);
      const ctx = await this.ctx(tx, auth, PERM.customerDeactivate);
      if (preview) return this.impactOf(tx, [id], ctx.today, { userId: auth.userId });
      if (!body) throw invalid('Missing body', [{ path: 'version', code: 'REQUIRED' }]);
      if (before.version !== body.version) throw conflict(before.version);
      const status = body.status ?? this.writer.defaultStatus(ctx, active);
      const isActive = (code: string) => ctx.lists.get('customer_status')?.get(code)?.metadata.active === true;
      if (!status || isActive(status) !== active)
        throw invalid('Invalid status', [{ path: 'status', code: 'NOT_IN_LIST', params: { list: 'customer_status' } }]);
      const after = await this.writer.update(
        tx,
        ctx,
        before,
        body.version,
        { status },
        { reason: body.reason, action: active ? 'ACTIVATED' : 'DEACTIVATED' },
      );
      if (!after) throw conflict(before.version + 1);
      return {
        ...(await this.detailOf(tx, ctx, after)),
        effects: ctx.effects ?? { visitsCancelled: 0, visitsKept: 0, beatsUpdated: 0 },
      };
    });
  }

  // ───────────────────────────── notes (P7-S5) ─────────────────────────────

  private async noteViews(
    tx: Tx,
    rows: { id: string; customerId: string; text: string; authorUserId: string; createdAt: Date }[],
  ) {
    const users = new Map(
      (
        await tx.user.findMany({
          where: { id: { in: [...new Set(rows.map((r) => r.authorUserId))] } },
          select: { id: true, name: true },
        })
      ).map((u) => [u.id, u.name]),
    );
    return rows.map((r) => ({
      id: r.id,
      customerId: r.customerId,
      text: r.text,
      author: { id: r.authorUserId, name: users.get(r.authorUserId) ?? '' },
      createdAt: r.createdAt.toISOString(),
    }));
  }

  /** Notes of a customer the caller can see (customer.record.view scope), newest first. */
  async notes(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.load(tx, auth, id, PERM.customerView);
      const rows = await tx.customerNote.findMany({
        where: { customerId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 500,
      });
      return this.noteViews(tx, rows);
    });
  }

  /**
   * Adds a note (append-only): the customer must be visible (view scope) AND inside the scope of the permission used —
   * customer.note.create, else customer.record.edit. Audited.
   */
  async addNote(auth: AuthContext, id: string, body: In<typeof CustomerNoteCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.load(tx, auth, id, PERM.customerView);
      const held = RequestContext.get()?.scopes;
      const perm = held?.has(PERM.customerNoteCreate) ? PERM.customerNoteCreate : PERM.customerEdit;
      if (!(await this.scope.isCustomerVisible(tx, this.scope.visible(auth, perm), id)))
        throw new AppError('FORBIDDEN', 'This customer is outside your data scope', {
          permission: perm,
          reason: 'OUT_OF_SCOPE',
        });
      const note = await tx.customerNote.create({
        data: { tenantId: auth.tenantId, customerId: id, authorUserId: auth.userId, text: body.text },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'customer.note_added',
        entity: 'customer',
        entityId: id,
        after: { noteId: note.id, length: body.text.length },
      });
      return (await this.noteViews(tx, [note]))[0]!;
    });
  }

  // ───────────────────────────── verification ─────────────────────────────

  async verify(auth: AuthContext, id: string, body: In<typeof CustomerVerifyRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const before = await this.load(tx, auth, id, PERM.customerVerify, true);
      if (body.version !== undefined && body.version !== before.version) throw conflict(before.version);
      const ctx = await this.ctx(tx, auth, PERM.customerVerify);
      const t = this.writer.verificationTransition(ctx, before.verificationStatus, body.decision);
      if (!t)
        throw new AppError('INVALID_TRANSITION', 'The customer is not waiting for verification', {
          from: before.verificationStatus,
        });
      if (body.decision === 'REJECT' && t.reasonRequired && !body.reasonCode)
        throw invalid('A reason is required', [{ path: 'reasonCode', code: 'REQUIRED' }]);
      if (body.reasonCode && !ctx.lists.get('verification_reason')?.get(body.reasonCode)?.active)
        throw invalid('Invalid reason', [
          { path: 'reasonCode', code: 'NOT_IN_LIST', params: { list: 'verification_reason' } },
        ]);
      const now = new Date();
      const n = await tx.customer.updateMany({
        where: { id, version: before.version },
        data: {
          verificationStatus: t.to,
          verifiedBy: auth.userId,
          verifiedAt: now,
          verificationReason: body.reasonCode ?? null,
          version: { increment: 1 },
          updatedBy: auth.userId,
          updatedAt: now,
        },
      });
      if (n.count !== 1) throw conflict(before.version + 1);
      const after = await tx.customer.findUniqueOrThrow({ where: { id } });
      const reason = [body.reasonCode, body.comment].filter(Boolean).join(' — ') || null;
      const action = body.decision === 'APPROVE' ? 'VERIFIED' : 'REJECTED';
      await this.writer.closeVerificationRequests(tx, id, auth.userId, reason);
      await this.writer.history(
        tx,
        ctx,
        after,
        action,
        [{ field: 'verificationStatus', from: before.verificationStatus, to: after.verificationStatus }],
        reason,
      );
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: `customer.${action.toLowerCase()}`,
        entity: 'customer',
        entityId: id,
        before: { verificationStatus: before.verificationStatus },
        after: { verificationStatus: after.verificationStatus, reasonCode: body.reasonCode ?? null },
        reason: reason ?? undefined,
      });
      return this.detailOf(tx, ctx, after);
    });
  }

  // ───────────────────────────── history / 360 ─────────────────────────────

  async history(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.load(tx, auth, id, PERM.customerView);
      const rows = await tx.customerHistory.findMany({
        where: { customerId: id },
        orderBy: [{ createdAt: 'desc' }, { version: 'desc' }],
        take: 500,
      });
      const actors = await tx.user.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.actorUserId).filter((x): x is string => !!x))] } },
        select: { id: true, name: true },
      });
      const name = new Map(actors.map((a) => [a.id, a.name]));
      return rows.map((r) => ({
        id: r.id,
        at: r.createdAt.toISOString(),
        version: r.version,
        action: r.action,
        changes: r.changes as { field: string; from: unknown; to: unknown }[],
        reason: r.reason,
        source: r.source,
        actorUserId: r.actorUserId,
        actorName: r.actorUserId ? (name.get(r.actorUserId) ?? null) : null,
      }));
    });
  }

  async view360(auth: AuthContext, authz: EffectiveAuthz, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.load(tx, auth, id, PERM.customerView);
      const ctx = await this.ctx(tx, auth, PERM.customerView);
      const customer = await this.detailOf(tx, ctx, c);
      const today = new Date(`${ctx.today}T00:00:00.000Z`);
      const [recent, upcoming, total, assignments, history, rels] = await Promise.all([
        tx.visit.findMany({
          where: { customerId: id, deletedAt: null, plannedDate: { lt: today } },
          orderBy: [{ plannedDate: 'desc' }, { sequence: 'asc' }],
          take: 10,
        }),
        tx.visit.findMany({
          where: { customerId: id, deletedAt: null, plannedDate: { gte: today } },
          orderBy: [{ plannedDate: 'asc' }, { sequence: 'asc' }],
          take: 10,
        }),
        tx.visit.count({ where: { customerId: id, deletedAt: null } }),
        tx.customerAssignment.findMany({ where: { customerId: id }, orderBy: { validFrom: 'desc' }, take: 50 }),
        tx.customerHistory.findMany({ where: { customerId: id }, orderBy: { createdAt: 'desc' }, take: 50 }),
        tx.entityRelation.findMany({ where: { toId: id, target: 'customer', deletedAt: null }, take: 200 }),
      ]);
      const noteRows = await tx.customerNote.findMany({
        where: { customerId: id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 20,
      });
      const notes = await this.noteViews(tx, noteRows);
      const userIds = new Set<string>();
      [...recent, ...upcoming].forEach((v) => userIds.add(v.userId));
      assignments.forEach((a) => a.userId && userIds.add(a.userId));
      history.forEach((h) => h.actorUserId && userIds.add(h.actorUserId));
      const [users, nodes, records] = await Promise.all([
        tx.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, name: true } }),
        tx.hierarchyNode.findMany({
          where: { id: { in: assignments.map((a) => a.territoryNodeId).filter((x): x is string => !!x) } },
          select: { id: true, name: true },
        }),
        rels.length
          ? tx.entityRecord.findMany({
              where: { id: { in: rels.map((r) => r.fromRecordId) }, deletedAt: null },
              select: { id: true, entityKey: true, title: true, stateKey: true, updatedAt: true },
            })
          : Promise.resolve([]),
      ]);
      // Security L6: linked records need entity.<key>.view AND the record inside that permission's scope
      const seen = new Set<string>();
      for (const key of new Set(records.map((r) => r.entityKey)))
        for (const x of await this.records.visibleTargets(
          tx,
          auth,
          authz,
          key,
          records.filter((r) => r.entityKey === key).map((r) => r.id),
        ))
          seen.add(x);
      const uname = new Map(users.map((u) => [u.id, u.name]));
      const nname = new Map(nodes.map((n) => [n.id, n.name]));
      const lite = (v: (typeof recent)[number]) => ({
        id: v.id,
        date: v.plannedDate.toISOString().slice(0, 10),
        status: v.status,
        employeeId: v.userId,
        employeeName: uname.get(v.userId) ?? null,
        outcome: v.outcome,
      });
      const timeline = [
        ...history.map((h) => ({
          id: `h:${h.id}`,
          at: h.createdAt.toISOString(),
          kind: 'HISTORY' as const,
          title: h.action,
          actorName: h.actorUserId ? (uname.get(h.actorUserId) ?? null) : null,
          detail: h.reason,
        })),
        ...[...recent, ...upcoming].map((v) => ({
          id: `v:${v.id}`,
          // a visit not started yet: the start of its day in the organization's timezone (the date as UTC midnight put
          // today's plan above what just happened between 00:00 and 05:30 IST)
          at: (v.completedAt ?? v.checkInAt ?? startOfDayIn(dateToDay(v.plannedDate), ctx.timezone)).toISOString(),
          kind: 'VISIT' as const,
          title: v.status,
          actorName: uname.get(v.userId) ?? null,
          detail: v.outcome ?? v.notes,
        })),
        ...notes.map((n) => ({
          id: `n:${n.id}`,
          at: n.createdAt,
          kind: 'NOTE' as const,
          title: 'NOTE',
          actorName: n.author.name,
          detail: n.text,
        })),
      ]
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, 50);
      return {
        customer,
        visits: { recent: recent.map(lite), upcoming: upcoming.map(lite), total },
        // Linked records the caller may see (entity.<key>.view)
        records: records
          .filter((r) => seen.has(r.id))
          .map((r) => ({ entityKey: r.entityKey, id: r.id, title: r.title, state: r.stateKey })),
        assignments: assignments.map((a) => ({
          id: a.id,
          userId: a.userId,
          userName: a.userId ? (uname.get(a.userId) ?? null) : null,
          territoryNodeId: a.territoryNodeId,
          territoryName: a.territoryNodeId ? (nname.get(a.territoryNodeId) ?? null) : null,
          validFrom: a.validFrom.toISOString(),
          validTo: iso(a.validTo),
          reason: a.reason,
        })),
        notes,
        timeline,
        tasks: await this.tasksOf(tx, auth, authz, id),
        modules: { orders: false, collections: false },
      };
    });
  }

  /**
   * Phase 10 (PHASE10_CONTRACT §7.2): the customer's history for the phone, newest first, keyset (at, kind, refId):
   * my visits and the visits I see (visit.record.view scope, SEC10-L7), tasks I see, notes, coordination issues I see,
   * verification decisions. Visits of others / tasks / issues appear only with their permission (which already implies
   * the module). Orders / collections come with Phase 13.
   */
  async timeline(
    auth: AuthContext,
    authz: EffectiveAuthz,
    id: string,
    q: { cursor?: string; limit: number },
  ): Promise<{ items: CustomerTimelineRow[]; nextCursor: string | null }> {
    const after = q.cursor ? decodeTimelineCursor(q.cursor) : null;
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.load(tx, auth, id, PERM.customerView);
      const { timezone: tz } = await tx.tenant.findUniqueOrThrow({
        where: { id: auth.tenantId },
        select: { timezone: true },
      });
      const held = (keys: string[]) => keys.some((k) => authz.permissions.has(k));
      // security audit L7: visits like tasks / issues — the caller's own visits, plus (with visit.record.view, which
      // implies the visits module) the visits of people in that permission's data scope
      const visitScope = held([PERM.visitView])
        ? Prisma.sql`OR ${this.scope.sql(this.scope.visible(auth, PERM.visitView), Prisma.sql`v.user_id`)}`
        : Prisma.empty;
      const parts: Prisma.Sql[] = [
        // a visit not started yet sorts at the start of its day in the organization's timezone (date::timestamptz
        // took the session's timezone)
        Prisma.sql`SELECT 'VISIT' AS kind, COALESCE(v.completed_at, v.check_in_at, v.planned_date::timestamp AT TIME ZONE ${tz}) AS at,
                COALESCE(v.purpose_code, v.status) AS title, v.status AS status_code, v.user_id AS actor_id, v.id AS ref_id,
                (v.completed_at IS NULL AND v.check_in_at IS NULL) AS date_only, v.planned_date AS day
           FROM visits v WHERE v.customer_id = ${id}::uuid AND v.deleted_at IS NULL
            AND (v.user_id = ${auth.userId}::uuid ${visitScope})`,
        Prisma.sql`SELECT 'NOTE', n.created_at, left(n.text, 200), NULL, n.author_user_id, n.id, FALSE, NULL::date
           FROM customer_notes n WHERE n.customer_id = ${id}::uuid`,
        Prisma.sql`SELECT 'VERIFICATION', h.created_at, h.action, h.action, h.actor_user_id, h.id, FALSE, NULL::date
           FROM customer_history h WHERE h.customer_id = ${id}::uuid AND h.action IN ('VERIFIED', 'REJECTED')`,
      ];
      if (held([PERM.taskView, PERM.taskCreate, PERM.taskClose, PERM.taskExecute])) {
        const v = this.scope.visible(auth, PERM.taskView);
        parts.push(Prisma.sql`SELECT 'TASK', COALESCE(t.closed_at, t.created_at), t.title, t.status, t.assignee_user_id, t.id, FALSE, NULL::date
           FROM tasks t WHERE t.customer_id = ${id}::uuid AND t.deleted_at IS NULL
            AND (t.assignee_user_id = ${auth.userId}::uuid OR t.assigned_by_user_id = ${auth.userId}::uuid
                 OR ${this.scope.sql(v, Prisma.sql`t.assignee_user_id`)})`);
      }
      if (held([PERM.issueView, PERM.issueCreate, PERM.issueRespond])) {
        const v = this.scope.visible(auth, [PERM.issueView, PERM.issueCreate, PERM.issueRespond], 'any');
        parts.push(Prisma.sql`SELECT 'ISSUE', i.created_at, i.title, i.status, i.raised_by_user_id, i.id, FALSE, NULL::date
           FROM issues i WHERE i.customer_id = ${id}::uuid
            AND (i.raised_by_user_id = ${auth.userId}::uuid OR i.owner_user_id = ${auth.userId}::uuid
                 OR ${this.scope.sql(v, Prisma.sql`i.raised_by_user_id`)} OR ${this.scope.sql(v, Prisma.sql`i.owner_user_id`)})`);
      }
      const rows = await tx.$queryRaw<
        {
          kind: string;
          at: Date;
          title: string;
          status_code: string | null;
          actor_id: string | null;
          ref_id: string;
          date_only: boolean;
          day: Date | null;
        }[]
      >`SELECT x.kind, x.at, x.title, x.status_code, x.actor_id::text AS actor_id, x.ref_id::text AS ref_id, x.date_only,
               x.day
          FROM (${Prisma.join(parts, ' UNION ALL ')}) x
         ${after ? Prisma.sql`WHERE (x.at, x.kind, x.ref_id) < (${after.at}::timestamptz, ${after.kind}, ${after.id}::uuid)` : Prisma.empty}
         ORDER BY x.at DESC, x.kind DESC, x.ref_id DESC LIMIT ${q.limit + 1}`;
      const page = rows.slice(0, q.limit);
      const actors = [...new Set(page.map((r) => r.actor_id).filter((x): x is string => !!x))];
      const users = actors.length
        ? await tx.user.findMany({ where: { id: { in: actors } }, select: { id: true, name: true } })
        : [];
      const name = new Map(users.map((u) => [u.id, u.name]));
      const last = page.at(-1);
      return {
        items: page.map((r) => ({
          kind: r.kind as CustomerTimelineRow['kind'],
          at: r.at.toISOString(),
          // simulator part 2: a planned visit not started yet has a day, not a time
          dateOnly: r.date_only && !!r.day,
          date: r.date_only && r.day ? r.day.toISOString().slice(0, 10) : null,
          title: r.title,
          statusCode: r.status_code,
          actorName: r.actor_id ? (name.get(r.actor_id) ?? null) : null,
          refId: r.ref_id,
        })),
        nextCursor:
          rows.length > q.limit && last
            ? Buffer.from(JSON.stringify([last.at.toISOString(), last.kind, last.ref_id])).toString('base64url')
            : null,
      };
    });
  }

  private async tasksOf(tx: Tx, auth: AuthContext, authz: EffectiveAuthz, customerId: string) {
    const keys = [PERM.taskView, PERM.taskCreate, PERM.taskClose, PERM.taskExecute];
    if (!keys.some((k) => authz.permissions.has(k))) return [];
    const v = this.scope.visible(auth, PERM.taskView);
    const rows = await tx.$queryRaw<
      {
        id: string;
        title: string;
        status: string;
        category_code: string;
        due_at: Date;
        overdue: boolean;
        assignee_user_id: string;
        name: string | null;
      }[]
    >`SELECT t.id::text, t.title, t.status, t.category_code, t.due_at, (t.overdue_at IS NOT NULL) AS overdue,
             t.assignee_user_id::text, u.full_name AS name
        FROM tasks t LEFT JOIN users u ON u.id = t.assignee_user_id
       WHERE t.customer_id = ${customerId}::uuid AND t.deleted_at IS NULL
         AND (t.assignee_user_id = ${auth.userId}::uuid OR t.assigned_by_user_id = ${auth.userId}::uuid
              OR ${this.scope.sql(v, Prisma.sql`t.assignee_user_id`)})
       ORDER BY t.due_at DESC, t.id LIMIT 20`;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      categoryCode: r.category_code,
      dueAt: r.due_at.toISOString(),
      overdue: r.overdue,
      assigneeId: r.assignee_user_id,
      assigneeName: r.name,
    }));
  }

  // ───────────────────────────── duplicates ─────────────────────────────

  /** Same match as create / edit; candidates outside the caller's view scope are redacted (security H1). */
  async checkDuplicates(auth: AuthContext, body: In<typeof DuplicateCheckRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const ctx = await this.ctx(tx, auth, PERM.customerView);
      // An `id` names the customer being edited: it must be one the caller can see (no probing by id)
      if (body.id && !(await this.scope.isCustomerVisible(tx, ctx.see!, body.id))) throw notFound();
      const found = await this.writer.candidates(tx, ctx, body);
      return { ...(await this.writer.redact(tx, ctx, found)), rules: ctx.rules };
    });
  }

  async duplicates(auth: AuthContext, q: In<typeof DuplicatesQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.customerDuplicateReview);
      const where = Prisma.join(
        [
          q.status === 'ALL' ? Prisma.sql`TRUE` : Prisma.sql`d.status = ${q.status}`,
          q.customerId
            ? Prisma.sql`(d.customer_id = ${q.customerId}::uuid OR d.candidate_id = ${q.customerId}::uuid)`
            : Prisma.sql`TRUE`,
          Prisma.sql`EXISTS (SELECT 1 FROM customers c WHERE c.id = d.customer_id AND ${this.scope.customerSql(v, 'c')})`,
        ],
        ' AND ',
      );
      const [ids, [count]] = await Promise.all([
        tx.$queryRaw<{ id: string }[]>`SELECT d.id::text AS id FROM duplicate_candidates d WHERE ${where}
          ORDER BY d.created_at DESC, d.id LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`,
        tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM duplicate_candidates d WHERE ${where}`,
      ]);
      const rows = ids.length
        ? await tx.duplicateCandidate.findMany({ where: { id: { in: ids.map((i) => i.id) } } })
        : [];
      const order = new Map(ids.map((i, n) => [i.id, n]));
      rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      return { items: await this.reviewViews(tx, v, rows), total: Number(count?.n ?? 0) };
    });
  }

  /** Review rows; the candidate side is redacted when it is outside the reviewer's scope (security L5). */
  private async reviewViews(tx: Tx, v: Visible, rows: Awaited<ReturnType<Tx['duplicateCandidate']['findMany']>>) {
    const cids = [...new Set(rows.flatMap((r) => [r.customerId, r.candidateId]))];
    const uids = [...new Set(rows.map((r) => r.createdBy).filter((x): x is string => !!x))];
    const [cs, us] = await Promise.all([
      cids.length
        ? tx.$queryRaw<{ id: string; name: string; code: string | null }[]>`
            SELECT c.id::text AS id, c.name, c.code FROM customers c
             WHERE c.id = ANY(${cids}::uuid[]) AND ${this.scope.customerSql(v, 'c')}`
        : Promise.resolve([]),
      tx.user.findMany({ where: { id: { in: uids } }, select: { id: true, name: true } }),
    ]);
    const c = new Map(cs.map((x) => [x.id, x]));
    const u = new Map(us.map((x) => [x.id, x.name]));
    return rows.map((r) => ({
      id: r.id,
      customerId: r.customerId,
      customerName: c.get(r.customerId)?.name ?? '',
      customerCode: c.get(r.customerId)?.code ?? null,
      candidateId: c.has(r.candidateId) ? r.candidateId : null,
      candidateName: c.get(r.candidateId)?.name ?? null,
      candidateCode: c.get(r.candidateId)?.code ?? null,
      candidateOutOfScope: !c.has(r.candidateId),
      matchedOn: r.matchedOn,
      score: r.score,
      distanceM: r.distanceM,
      overrideReasonCode: r.overrideReason,
      remark: r.remark,
      source: r.source,
      status: r.status,
      resolution: r.resolution,
      deactivatedId: r.deactivatedId,
      resolutionReason: r.resolutionReason,
      createdAt: r.createdAt.toISOString(),
      createdByName: r.createdBy ? (u.get(r.createdBy) ?? null) : null,
      resolvedAt: iso(r.resolvedAt),
    }));
  }

  /** NOT_DUPLICATE keeps both; DEACTIVATE deactivates one of the pair (default: the newer one). Merge is out of scope. */
  async resolveDuplicate(auth: AuthContext, id: string, body: In<typeof DuplicateResolveRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM duplicate_candidates WHERE id = ${id}::uuid FOR UPDATE`;
      const d = await tx.duplicateCandidate.findFirst({ where: { id } });
      if (!d) throw new AppError('NOT_FOUND', 'Duplicate review not found');
      const v = this.scope.visible(auth, PERM.customerDuplicateReview);
      if (!(await this.scope.isCustomerVisible(tx, v, d.customerId)))
        throw new AppError('NOT_FOUND', 'Duplicate review not found');
      if (d.status !== 'OPEN')
        throw new AppError('CONFLICT', 'Already resolved', { reason: 'ALREADY_RESOLVED', status: d.status });
      let deactivated: string | null = null;
      if (body.resolution === 'DEACTIVATE') {
        const target = body.deactivateCustomerId ?? d.customerId;
        if (target !== d.customerId && target !== d.candidateId)
          throw invalid('Not part of the pair', [{ path: 'deactivateCustomerId', code: 'NOT_IN_PAIR' }]);
        if (!(await this.scope.isCustomerVisible(tx, this.scope.visible(auth, PERM.customerDeactivate), target)))
          throw new AppError('NOT_FOUND', 'Customer not found');
        const before = await tx.customer.findFirst({ where: { id: target, deletedAt: null } });
        if (!before) throw notFound();
        const ctx = await this.ctx(tx, auth, PERM.customerDeactivate);
        const status = this.writer.defaultStatus(ctx, false);
        if (!status) throw invalid('No inactive customer status', [{ path: 'status', code: 'NOT_IN_LIST' }]);
        if (before.status !== status) {
          const after = await this.writer.update(
            tx,
            ctx,
            before,
            before.version,
            { status },
            { reason: body.reason, action: 'DEACTIVATED' },
          );
          if (!after) throw conflict(before.version + 1);
        }
        deactivated = target;
      }
      const row = await tx.duplicateCandidate.update({
        where: { id },
        data: {
          status: body.resolution === 'NOT_DUPLICATE' ? 'NOT_DUPLICATE' : 'RESOLVED',
          resolution: body.resolution,
          deactivatedId: deactivated,
          resolutionReason: body.reason,
          resolvedBy: auth.userId,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'customer.duplicate_resolved',
        entity: 'duplicate_candidate',
        entityId: id,
        before: { status: d.status },
        after: { status: row.status, resolution: row.resolution, deactivatedId: deactivated },
        reason: body.reason,
      });
      return (await this.reviewViews(tx, v, [row]))[0]!;
    });
  }

  // ───────────────────────────── bulk reassignment ─────────────────────────────

  async reassign(auth: AuthContext, body: In<typeof CustomerReassignRequest>, preview: boolean) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const v = this.scope.visible(auth, PERM.customerReassign);
      const ids = [...new Set(body.customerIds)];
      if (!preview && !body.reason) throw invalid('A reason is required', [{ path: 'reason', code: 'REQUIRED' }]);
      if (!preview) await tx.$queryRaw`SELECT id FROM customers WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
      const visible = await tx.$queryRaw<{ id: string }[]>`
        SELECT c.id::text AS id FROM customers c
         WHERE c.id = ANY(${ids}::uuid[]) AND c.deleted_at IS NULL AND ${this.scope.customerSql(v, 'c')}`;
      if (visible.length !== ids.length) {
        const ok = new Set(visible.map((r) => r.id));
        throw new AppError('NOT_FOUND', 'Some customers were not found', {
          missing: ids.filter((i) => !ok.has(i)).slice(0, 50),
        });
      }
      const ctx = await this.ctx(tx, auth, PERM.customerReassign);
      const issues = await this.writer.issues(
        tx,
        ctx,
        {
          ...(body.assignedUserId !== undefined ? { assignedUserId: body.assignedUserId } : {}),
          ...(body.territoryNodeId !== undefined ? { territoryNodeId: body.territoryNodeId } : {}),
        },
        null,
      );
      if (body.assignedUserId === undefined && body.territoryNodeId === undefined)
        issues.push({ path: 'assignedUserId', code: 'REQUIRED' });
      if (issues.length) throw invalid('Invalid reassignment', issues);
      const rows = await tx.customer.findMany({ where: { id: { in: ids } } });
      const changing = rows.filter(
        (c) =>
          (body.assignedUserId !== undefined && c.assignedUserId !== body.assignedUserId) ||
          (body.territoryNodeId !== undefined && c.territoryNodeId !== body.territoryNodeId),
      );
      if (preview) {
        const impact = await this.impactOf(
          tx,
          changing.map((c) => c.id),
          ctx.today,
          { userId: auth.userId },
        );
        return { ...impact, changing: changing.length, unchanged: rows.length - changing.length };
      }
      // Review M14: set-based (one UPDATE, one assignment close + open, one history insert) — the rows are locked
      // above, so the versions read are current; the fields were validated once (writer.issues).
      if (changing.length) {
        const setUser = body.assignedUserId !== undefined;
        const setNode = body.territoryNodeId !== undefined;
        const moved = await tx.$queryRaw<
          { id: string; version: number; user_id: string | null; node_id: string | null }[]
        >`
          UPDATE customers SET
                 assigned_user_id = ${setUser ? Prisma.sql`${body.assignedUserId ?? null}::uuid` : Prisma.sql`assigned_user_id`},
                 territory_node_id = ${setNode ? Prisma.sql`${body.territoryNodeId ?? null}::uuid` : Prisma.sql`territory_node_id`},
                 version = version + 1, updated_by = ${auth.userId}::uuid, updated_at = now()
           WHERE id = ANY(${changing.map((c) => c.id)}::uuid[]) AND deleted_at IS NULL
           RETURNING id::text, version, assigned_user_id::text AS user_id, territory_node_id::text AS node_id`;
        if (moved.length !== changing.length) throw conflict(0);
        const ids = moved.map((m) => m.id);
        await tx.$executeRaw`UPDATE customer_assignments SET valid_to = now()
                              WHERE customer_id = ANY(${ids}::uuid[]) AND valid_to IS NULL`;
        await tx.$executeRaw`
          INSERT INTO customer_assignments (id, tenant_id, customer_id, user_id, territory_node_id, valid_from, reason, created_by)
          SELECT gen_random_uuid(), ${auth.tenantId}::uuid, m.id, m.u, m.n, now(), ${body.reason ?? null}, ${auth.userId}::uuid
            FROM unnest(${ids}::uuid[], ${moved.map((m) => m.user_id)}::uuid[], ${moved.map((m) => m.node_id)}::uuid[])
                 AS m(id, u, n)
           WHERE m.u IS NOT NULL OR m.n IS NOT NULL`;
        const before = new Map(changing.map((c) => [c.id, c]));
        const changes = moved.map((m) => {
          const b = before.get(m.id)!;
          const out: { field: string; from: unknown; to: unknown }[] = [];
          if (b.assignedUserId !== m.user_id)
            out.push({ field: 'assignedUserId', from: b.assignedUserId, to: m.user_id });
          if (b.territoryNodeId !== m.node_id)
            out.push({ field: 'territoryNodeId', from: b.territoryNodeId, to: m.node_id });
          return JSON.stringify(out);
        });
        await tx.$executeRaw`
          INSERT INTO customer_history (id, tenant_id, customer_id, version, action, changes, reason, source, actor_user_id)
          SELECT gen_random_uuid(), ${auth.tenantId}::uuid, m.id, m.v, 'REASSIGNED', m.ch::jsonb, ${body.reason ?? null},
                 'WEB', ${auth.userId}::uuid
            FROM unnest(${ids}::uuid[], ${moved.map((m) => m.version)}::int[], ${changes}::text[]) AS m(id, v, ch)`;
      }
      // I.8 ASSIGNMENT_NEW (P9-B2): the new owner hears about the customers moved to them (one notification per call)
      if (body.assignedUserId && body.assignedUserId !== auth.userId && changing.length)
        await tx.$executeRaw`
          INSERT INTO outbox_events (id, tenant_id, aggregate_type, aggregate_id, event_type, payload)
          VALUES (gen_random_uuid(), ${auth.tenantId}::uuid, 'customer', ${body.assignedUserId}, 'notification.requested',
                  jsonb_build_object('templateKey', 'assignment.new',
                                     'recipients', jsonb_build_array(${body.assignedUserId}::text),
                                     'data', jsonb_build_object('kind', 'CUSTOMER', 'count', ${changing.length}::int,
                                                                'name', ${assignmentName(changing.map((x) => x.name ?? ''))}::text)))`;
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'customer.bulk_reassigned',
        entity: 'customer',
        entityId: null,
        after: {
          customerIds: changing.map((c) => c.id),
          assignedUserId: body.assignedUserId,
          territoryNodeId: body.territoryNodeId,
        },
        reason: body.reason ?? undefined,
      });
      return { updated: changing.length, skipped: rows.length - changing.length };
    });
  }

  // ───────────────────────────── export ─────────────────────────────

  async export(auth: AuthContext, q: In<typeof CustomerExportQuery>) {
    const out = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      // Security M4: an export shows only what the caller may both VIEW and EXPORT (intersection of the scopes)
      const v = this.scope.visible(auth, [PERM.customerView, PERM.customerExport], 'all');
      const where = this.where(v, q);
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM customers c WHERE ${where}
        ORDER BY c.code NULLS LAST, c.id LIMIT ${EXPORT_MAX + 1}`;
      assertExportSize(rows.length, EXPORT_MAX);
      const full: Customer[] = [];
      for (let i = 0; i < rows.length; i += 5000) {
        full.push(
          ...(await tx.customer.findMany({
            where: { id: { in: rows.slice(i, i + 5000).map((r) => r.id) } },
            orderBy: [{ code: 'asc' }, { id: 'asc' }],
          })),
        );
      }
      const names = await this.names(tx, full);
      const header = [
        'customer_code',
        'name',
        'type',
        'category',
        'class',
        'priority',
        'visit_frequency',
        'visit_every_days',
        'status',
        'verification_status',
        'phone',
        'email',
        'tax_id',
        'address',
        'address_line2',
        'city',
        'district',
        'state',
        'pin_code',
        'lat',
        'lng',
        'territory_code',
        'territory',
        'assigned_employee',
      ];
      const nodeCodes = new Map(
        (
          await tx.hierarchyNode.findMany({
            where: { id: { in: [...names.territory.keys()] }, treeKey: TERRITORY_TREE },
            select: { id: true, code: true },
          })
        ).map((n) => [n.id, n.code]),
      );
      const users = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: [...names.users.keys()] } },
            select: { id: true, employeeCode: true, name: true },
          })
        ).map((u) => [u.id, u.employeeCode ?? u.name]),
      );
      const data = full.map((c) => [
        c.code ?? '',
        c.name,
        c.type ?? '',
        c.category ?? '',
        c.customerClass ?? '',
        c.priority ?? '',
        c.visitFrequency ?? '',
        c.visitEveryDays?.toString() ?? '',
        c.status,
        c.verificationStatus ?? '',
        c.phone ?? '',
        c.email ?? '',
        c.taxId ?? '',
        c.address ?? '',
        c.addressLine2 ?? '',
        c.city ?? '',
        c.district ?? '',
        c.state ?? '',
        c.pinCode ?? '',
        c.lat?.toString() ?? '',
        c.lng?.toString() ?? '',
        c.territoryNodeId ? (nodeCodes.get(c.territoryNodeId) ?? '') : '',
        c.territoryNodeId ? (names.territory.get(c.territoryNodeId) ?? '') : '',
        c.assignedUserId ? (users.get(c.assignedUserId) ?? '') : '',
      ]);
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'customer.exported',
        entity: 'customer',
        entityId: null,
        metadata: { rows: data.length, format: q.format, filters: { ...q, format: undefined } },
      });
      return { header, data, stamp: await tenantToday(tx, auth.tenantId) };
    });
    // the file is named after the organization's day (the UTC date is a day behind 00:00-05:30 IST)
    const stamp = out.stamp;
    // Security M9: the workbook is zipped in a worker thread, never on the event loop (CSV is linear and cheap)
    if (q.format === 'xlsx')
      return {
        filename: `customers-${stamp}.xlsx`,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        body: await runParse(
          { op: 'xlsxWrite', header: out.header, rows: out.data, sheetName: 'Customers' },
          { timeoutMs: 60_000 },
        ),
      };
    return {
      filename: `customers-${stamp}.csv`,
      contentType: 'text/csv; charset=utf-8',
      body: toCsv(out.header, out.data),
    };
  }
}

type CustomerTimelineRow = {
  kind: 'VISIT' | 'TASK' | 'NOTE' | 'ISSUE' | 'VERIFICATION';
  at: string;
  title: string;
  statusCode: string | null;
  actorName: string | null;
  refId: string;
};

/** Phase 10 timeline cursor [at ISO, kind, refId] (base64url JSON); anything else → 400 cursor INVALID. */
export function decodeTimelineCursor(c: string): { at: string; kind: string; id: string } {
  try {
    const [at, kind, id] = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown[];
    if (
      typeof at !== 'string' ||
      Number.isNaN(Date.parse(at)) ||
      typeof kind !== 'string' ||
      !/^[A-Z]{1,20}$/.test(kind) ||
      typeof id !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(id)
    )
      throw new Error('bad');
    return { at, kind, id };
  } catch {
    throw invalid('Invalid cursor', [{ path: 'cursor', code: 'INVALID' }]);
  }
}
