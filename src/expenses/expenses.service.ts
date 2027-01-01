import { assertChangedDatesInRange } from '../common/date-range.js';
import { randomUUID } from 'node:crypto';
import { money } from '../notifications/notification-format.js';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { dateToDay, dayToDate, daysBetween, type IsoDay } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type { WorkflowDefinition } from '../contracts/bootstrap.js';
import {
  ExpenseClaimDraft,
  type ExpenseClaimTransition,
  type ExpenseClaimsQuery,
  type ExpenseClaimUpdate,
  type MobileExpenseClaimsQuery,
} from '../contracts/expenses.js';
import { CustomFieldsService } from '../entities/custom-fields.service.js';
import { FilesService } from '../files/files.service.js';
import { tenantToday } from '../forms-runtime/form-runtime.service.js';
import { Prisma, type ExpenseClaim, type ExpenseItem } from '../generated/prisma/client.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { nextSequenceCode } from '../org-setup/code-sequence.js';
import { PolicyService } from '../policy/policy.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { SyncHandlerRegistry } from '../sync/sync-handlers.js';
import { conflictWith, reject } from '../sync/sync-outcome.js';
import { PullProviders } from '../sync/visit-events.js';
import { hidePositions, PositionAccess } from '../rbac/position-access.js';
import { TrackingAdminService } from '../tracking/tracking-admin.service.js';
import { resolvePolicy, suggestedAmount, violationsOf, type PolicyLike, type Violation } from './expense-rules.js';
import { likeText } from '../common/like.js';

type In<T extends z.ZodType> = z.output<T>;
type Labels = Record<string, string>;
type Wf = { version: number; definition: WorkflowDefinition };
type Tr = WorkflowDefinition['transitions'][number];
type Actor = { tenantId: string; userId: string };
type Perms = { permissions: ReadonlySet<string> };
type DraftIn = In<typeof ExpenseClaimDraft>;
type Source = 'WEB' | 'MOBILE' | 'SYNC' | 'SYSTEM';

export const EXPENSES_MODULE = 'expenses';
export const RECEIPT_PURPOSE = 'EXPENSE_RECEIPT';
/** Claim number: counter `__claim__` per organization and year (configurable pattern: GAPS). */
const CLAIM_NUMBER = { enabled: true, pattern: '{PREFIX}-{YYYY}-{SEQ:5}', prefix: 'CLM', reset: 'YEARLY' as const };
const MAX_PERIOD_DAYS = 62;
/** Transition metadata (§11.12): per-item approved amounts allowed — omitted = the seeded `approve` only. */
export const allowsItemAdjustments = (t: { action: string; allowsItemAdjustments?: boolean }) =>
  t.allowsItemAdjustments ?? t.action === 'approve';

const OWNER_ACTIONS = new Set(['submit', 'withdraw']);
const PULL_DAYS = 90;

const num = (d: Prisma.Decimal | number | null | undefined) => (d == null ? null : Number(d));
const r2 = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const notFound = () => new AppError('NOT_FOUND', 'Expense claim not found');
const stale = (current: number) =>
  new AppError('CONFLICT', 'The claim changed. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });

/**
 * Expense claims (PHASE9_CONTRACT §8): drafts with items (phone online / offline, web read), policy caps per role and
 * grade, GPS distance suggestion, violations flagged (never silently rejected), workflow `expense_claim` (data),
 * approval engine (core entity `expense_claim`, action submit; per-item approved amounts in the inbox), mark paid.
 */
@Injectable()
export class ExpensesService implements OnModuleInit {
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
    private readonly policy: PolicyService,
    private readonly tracking: TrackingAdminService,
    @Optional() private readonly positions?: PositionAccess,
  ) {}

  onModuleInit(): void {
    this.approvals.registerCore('expense_claim', {
      decided: (tx, req, outcome, actor, comment) => this.engineDecided(tx, req.recordId, outcome, actor, comment),
      adjust: (tx, req, list, actor) => this.adjust(tx, req.recordId, list, actor),
    });
    this.files.parents.register({
      type: 'expense_item',
      module: EXPENSES_MODULE,
      visible: async (tx, auth, list) =>
        new Set(
          (
            await tx.$queryRaw<{ id: string }[]>`
              SELECT i.id::text FROM expense_items i JOIN expense_claims c ON c.id = i.claim_id
               WHERE i.id = ANY(${list}::uuid[]) AND c.deleted_at IS NULL
                 AND (c.user_id = ${auth.userId}::uuid OR ${this.scope.sql(
                   this.scope.visible(auth, [PERM.expClaimView, PERM.expClaimApprove], 'any'),
                   Prisma.sql`c.user_id`,
                 )})`
          ).map((r) => r.id),
        ),
      canAttach: async (tx, auth, id) =>
        !!(
          await tx.$queryRaw<{ id: string }[]>`
          SELECT i.id::text FROM expense_items i JOIN expense_claims c ON c.id = i.claim_id
           WHERE i.id = ${id}::uuid AND c.user_id = ${auth.userId}::uuid`
        )[0],
    });
    this.registry.register('expense_claim', {
      get: async (tx, id) => {
        const c = await tx.expenseClaim.findUnique({ where: { id } });
        return c ? { ...(await this.views(tx, [c], null))[0]!, deletedAt: iso(c.deletedAt) } : null;
      },
      apply: (tx, c) => this.applySync(tx, c),
    });
    this.pull.provide('expenses', async (tx, auth, pos, take) => {
      const after = pos
        ? Prisma.sql`AND (c.sync_xid > ${pos.x}::bigint OR (c.sync_xid = ${pos.x}::bigint AND c.id > ${pos.id}::uuid))`
        : Prisma.empty;
      const rows = await tx.$queryRaw<{ id: string; x: string; deleted: boolean }[]>`
        SELECT c.id::text, c.sync_xid::text AS x, (c.deleted_at IS NOT NULL) AS deleted
          FROM expense_claims c
         WHERE c.user_id = ${auth.userId}::uuid
           AND (c.period_to >= (now() - make_interval(days => ${PULL_DAYS}))::date OR c.paid_at IS NULL)
           AND c.sync_xid < pg_snapshot_xmin(pg_current_snapshot())::text::bigint ${after}
         ORDER BY c.sync_xid, c.id LIMIT ${take}`;
      const list = rows.length ? await tx.expenseClaim.findMany({ where: { id: { in: rows.map((r) => r.id) } } }) : [];
      const views = new Map((await this.views(tx, list, null)).map((v) => [v.id, v]));
      const ver = new Map(list.map((l) => [l.id, l.version]));
      return rows.map((r) => ({
        entity: 'expense_claim',
        id: r.id,
        version: ver.get(r.id) ?? 1,
        deleted: r.deleted,
        x: r.x,
        record: views.get(r.id) as unknown as Record<string, unknown>,
      }));
    });
  }

  // ───────────────────────────── shared ─────────────────────────────

  async wf(tx: Tx): Promise<Wf> {
    const wf = await loadPublishedWorkflow(tx, 'expense_claim');
    if (!wf)
      throw new AppError('CONFLICT', 'The expense claim workflow is not published', { reason: 'WORKFLOW_MISSING' });
    return wf;
  }

  async states(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const wf = await this.wf(tx);
      return wf.definition.states.map((s) => ({
        code: s.code,
        labels: s.labels,
        category: s.category,
        initial: !!s.initial,
        terminal: !!s.terminal,
        version: wf.version,
      }));
    });
  }

  private async types(tx: Tx) {
    const rows = await tx.$queryRaw<{ code: string; labels: unknown; metadata: unknown; active: boolean }[]>`
      SELECT v.code, v.labels, v.metadata, v.active FROM master_values v JOIN master_lists l ON l.id = v.list_id
       WHERE l.key = 'expense_type' AND l.deleted_at IS NULL AND v.deleted_at IS NULL ORDER BY v.sort_order, v.code`;
    return new Map(
      rows.map((r) => {
        const m = obj(r.metadata);
        return [
          r.code,
          {
            labels: obj(r.labels) as Labels,
            active: r.active,
            distanceBased: m.distanceBased === true,
            receiptRequired: m.receiptRequired === true,
          },
        ];
      }),
    );
  }

  async policies(tx: Tx): Promise<PolicyLike[]> {
    const rows = await tx.expensePolicy.findMany({ where: { active: true } });
    return rows.map((p) => ({
      id: p.id,
      code: p.code,
      typeCode: p.typeCode,
      appliesTo: obj(p.appliesTo),
      period: p.period as PolicyLike['period'],
      capAmount: num(p.capAmount),
      ratePerKm: num(p.ratePerKm),
      receiptRequiredAbove: num(p.receiptRequiredAbove),
      distanceTolerancePct: p.distanceTolerancePct,
      effectiveFrom: dateToDay(p.effectiveFrom),
      effectiveTo: p.effectiveTo ? dateToDay(p.effectiveTo) : null,
      active: p.active,
    }));
  }

  private async subject(tx: Tx, userId: string) {
    const [roles, profile] = await Promise.all([
      tx.userRole.findMany({ where: { userId }, select: { roleId: true } }),
      tx.employeeProfile.findFirst({ where: { userId }, select: { gradeCode: true } }),
    ]);
    return { roleIds: roles.map((r) => r.roleId), gradeCode: profile?.gradeCode ?? null };
  }

  private async currency(tx: Tx): Promise<string> {
    return (await tx.orgSettings.findFirst({ select: { currency: true } }))?.currency ?? 'INR';
  }

  private async submitWithinDays(tx: Tx, tenantId: string, userId: string): Promise<number> {
    const eff = (await this.policy.effectiveFor(tx, tenantId, userId)).effective as Record<
      string,
      Record<string, unknown>
    >;
    const n = eff.expense?.submitWithinDays;
    return typeof n === 'number' && n > 0 ? n : 30;
  }

  /** GPS distance of a day: stored summary, live computation (today / not summarised), or none. */
  private async distance(tx: Tx, tenantId: string, userId: string, day: IsoDay, today: IsoDay) {
    if (day > today) return { distanceKm: null, source: 'NONE' as const };
    const d = await this.tracking.distanceOf(tx, tenantId, userId, day);
    if (d.source === 'LIVE' && d.distanceKm <= 0) return { distanceKm: null, source: 'NONE' as const };
    return { distanceKm: r2(d.distanceKm), source: d.source };
  }

  // ───────────────────────────── phone helpers ─────────────────────────────

  async myPolicy(auth: AuthContext, date?: IsoDay) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const day = date ?? (await tenantToday(tx, auth.tenantId));
      const [types, list, s, currency, within] = await Promise.all([
        this.types(tx),
        this.policies(tx),
        this.subject(tx, auth.userId),
        this.currency(tx),
        this.submitWithinDays(tx, auth.tenantId, auth.userId),
      ]);
      return {
        date: day,
        currency,
        submitWithinDays: within,
        types: [...types.entries()]
          .filter(([, t]) => t.active)
          .map(([code, t]) => {
            const p = resolvePolicy(list, code, day, s);
            return {
              typeCode: code,
              labels: t.labels,
              distanceBased: t.distanceBased,
              receiptRequired: t.receiptRequired,
              policyId: p?.id ?? null,
              policyCode: p?.code ?? null,
              period: p?.period ?? null,
              capAmount: p?.capAmount ?? null,
              ratePerKm: p?.ratePerKm ?? null,
              receiptRequiredAbove: p?.receiptRequiredAbove ?? null,
              distanceTolerancePct: p?.distanceTolerancePct ?? null,
            };
          }),
      };
    });
  }

  async myDistance(auth: AuthContext, date?: IsoDay) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const today = await tenantToday(tx, auth.tenantId);
      const day = date ?? today;
      const [d, types, list, s] = await Promise.all([
        this.distance(tx, auth.tenantId, auth.userId, day, today),
        this.types(tx),
        this.policies(tx),
        this.subject(tx, auth.userId),
      ]);
      // the rate of the first distance-based type with a rate (seed order: TA_DA, FUEL)
      const rate =
        [...types.entries()]
          .filter(([, t]) => t.distanceBased && t.active)
          .map(([code]) => resolvePolicy(list, code, day, s)?.ratePerKm ?? null)
          .find((r) => r != null) ?? null;
      return { date: day, ...d, ratePerKm: rate, suggestedAmount: suggestedAmount(d.distanceKm, rate) };
    });
  }

  // ───────────────────────────── save draft ─────────────────────────────

  async create(auth: AuthContext, input: DraftIn) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (input.id) {
        const prior = await this.lock(tx, input.id);
        if (prior) {
          if (prior.userId !== auth.userId) throw notFound();
          return (await this.views(tx, [prior], { userId: auth.userId, permissions: new Set() }))[0]!;
        }
      }
      const c = await this.saveIn(tx, auth, null, input, 'MOBILE');
      return (await this.views(tx, [c], { userId: auth.userId, permissions: new Set([PERM.expClaimSubmit]) }))[0]!;
    });
  }

  async update(auth: AuthContext, id: string, input: In<typeof ExpenseClaimUpdate>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ownClaim(tx, auth.userId, id, true);
      if (c.version !== input.version) throw stale(c.version);
      const saved = await this.saveIn(tx, auth, c, { ...input, id }, 'MOBILE');
      return (await this.views(tx, [saved], { userId: auth.userId, permissions: new Set([PERM.expClaimSubmit]) }))[0]!;
    });
  }

  /**
   * Row lock of a claim for the rest of the transaction (review H4 / SEC9-M5): every write path (save, transition,
   * adjust, engine decision, sync) locks first and re-reads, so concurrent writers serialize and the version / status
   * checks see the committed state.
   */
  private async lock(tx: Tx, id: string): Promise<ExpenseClaim | null> {
    await tx.$queryRaw`SELECT id FROM expense_claims WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.expenseClaim.findUnique({ where: { id } });
  }

  /**
   * Conditional write of a claim (compare-and-set on version + status, defence in depth under the row lock): another
   * write in between → stale.
   */
  private async casUpdate(tx: Tx, c: ExpenseClaim, data: Prisma.ExpenseClaimUpdateManyMutationInput) {
    const n = await tx.expenseClaim.updateMany({ where: { id: c.id, version: c.version, status: c.status }, data });
    if (n.count !== 1) {
      const fresh = await tx.expenseClaim.findUnique({ where: { id: c.id }, select: { version: true } });
      throw stale(fresh?.version ?? c.version);
    }
    return tx.expenseClaim.findUniqueOrThrow({ where: { id: c.id } });
  }

  private async ownClaim(tx: Tx, userId: string, id: string, forUpdate = false) {
    const c = forUpdate ? await this.lock(tx, id) : await tx.expenseClaim.findFirst({ where: { id, deletedAt: null } });
    if (c?.deletedAt) throw notFound();
    if (!c || c.userId !== userId) throw notFound();
    return c;
  }

  private async saveIn(tx: Tx, actor: Actor, prior: ExpenseClaim | null, input: DraftIn, source: Source) {
    const wf = await this.wf(tx);
    const initial = wf.definition.states.find((s) => s.initial) ?? wf.definition.states[0]!;
    if (prior && prior.status !== initial.code)
      throw new AppError('CONFLICT', 'Only a draft can be edited', { reason: 'NOT_DRAFT', status: prior.status });
    // dates outside the year range: an old value of this draft may come back unchanged, a new / changed one is refused
    const priorItems = prior
      ? new Map(
          (await tx.expenseItem.findMany({ where: { claimId: prior.id }, select: { id: true, date: true } })).map(
            (it) => [it.id, it.date],
          ),
        )
      : new Map<string, Date>();
    assertChangedDatesInRange([
      { path: 'periodFrom', next: input.periodFrom, stored: prior?.periodFrom },
      { path: 'periodTo', next: input.periodTo, stored: prior?.periodTo },
      ...input.items.map((it, i) => ({
        path: `items.${i}.date`,
        next: it.date,
        stored: it.id ? priorItems.get(it.id) : undefined,
      })),
    ]);
    if (input.periodTo < input.periodFrom || daysBetween(input.periodFrom, input.periodTo) > MAX_PERIOD_DAYS - 1)
      throw invalid('Invalid claim period', [
        { path: 'periodTo', code: 'RANGE', params: { maxDays: MAX_PERIOD_DAYS } },
      ]);
    const types = await this.types(tx);
    for (const [i, it] of input.items.entries())
      if (!types.get(it.typeCode)?.active)
        throw invalid('Unknown expense type', [
          { path: `items.${i}.typeCode`, code: 'OPTION', params: { list: 'expense_type' } },
        ]);
    const ids = input.items.map((it) => it.id).filter((x): x is string => !!x);
    if (new Set(ids).size !== ids.length) throw invalid('Duplicate item id', [{ path: 'items', code: 'DUPLICATE' }]);
    const customers = [...new Set(input.items.map((i) => i.customerId).filter((x): x is string => !!x))];
    if (
      customers.length &&
      (await tx.customer.count({ where: { id: { in: customers }, deletedAt: null } })) !== customers.length
    )
      throw invalid('Customer not found', [{ path: 'items', code: 'CUSTOMER_NOT_FOUND' }]);
    const visits = [...new Set(input.items.map((i) => i.visitId).filter((x): x is string => !!x))];
    if (
      visits.length &&
      (await tx.visit.count({ where: { id: { in: visits }, userId: actor.userId } })) !== visits.length
    )
      throw invalid('Visit not found', [{ path: 'items', code: 'VISIT_NOT_FOUND' }]);
    const customData = await this.customFields.prepare(
      tx,
      actor.tenantId,
      'claim',
      input.customData,
      obj(prior?.customData),
    );
    let claim: ExpenseClaim;
    if (!prior) {
      const today = await tenantToday(tx, actor.tenantId);
      const number = await nextSequenceCode(
        tx,
        actor.tenantId,
        '__claim__',
        CLAIM_NUMBER,
        today,
        async (code) => !!(await tx.expenseClaim.findFirst({ where: { number: code }, select: { id: true } })),
      );
      claim = await tx.expenseClaim.create({
        data: {
          id: input.id ?? randomUUID(),
          tenantId: actor.tenantId,
          number: number!,
          userId: actor.userId,
          periodFrom: dayToDate(input.periodFrom),
          periodTo: dayToDate(input.periodTo),
          title: input.title ?? null,
          status: initial.code,
          workflowVersion: wf.version,
          currency: await this.currency(tx),
          customData: customData as Prisma.InputJsonValue,
        },
      });
      await this.history(tx, claim, { kind: 'CREATED', toState: claim.status, actorUserId: actor.userId, source });
    } else {
      claim = await tx.expenseClaim.update({
        where: { id: prior.id },
        data: {
          periodFrom: dayToDate(input.periodFrom),
          periodTo: dayToDate(input.periodTo),
          title: input.title ?? null,
          customData: customData as Prisma.InputJsonValue,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.history(tx, claim, { kind: 'SAVED', actorUserId: actor.userId, source });
    }
    // items: replaced, client ids kept (an id of another claim is refused)
    const existing = await tx.expenseItem.findMany({ where: { claimId: claim.id } });
    const mine = new Set(existing.map((e) => e.id));
    const foreign = ids.filter((id) => !mine.has(id));
    if (foreign.length && (await tx.expenseItem.count({ where: { id: { in: foreign } } })))
      throw invalid('Item belongs to another claim', [{ path: 'items', code: 'NOT_FOUND' }]);
    const keep = new Set(ids);
    const drop = existing.filter((e) => !keep.has(e.id)).map((e) => e.id);
    if (drop.length) {
      await tx.fileMetadata.updateMany({
        where: { parentType: 'expense_item', parentId: { in: drop } },
        data: { parentType: null, parentId: null, detachedAt: new Date() },
      });
      await tx.expenseItem.deleteMany({ where: { id: { in: drop } } });
    }
    for (const [i, it] of input.items.entries()) {
      const id = it.id ?? randomUUID();
      const data = {
        typeCode: it.typeCode,
        date: dayToDate(it.date),
        amount: it.amount,
        description: it.description ?? null,
        distanceKm: it.distanceKm ?? null,
        customerId: it.customerId ?? null,
        visitId: it.visitId ?? null,
        sortOrder: i,
        updatedAt: new Date(),
      };
      // an item's own fields have no form to check them by: nothing is taken from the request (no 400 either, so a
      // waiting claim never gets stuck); an item keeps what it has, a new one has none
      if (mine.has(id)) await tx.expenseItem.update({ where: { id }, data });
      else
        await tx.expenseItem.create({
          data: { ...data, customData: {}, id, tenantId: actor.tenantId, claimId: claim.id },
        });
      if (it.receiptFileIds) {
        await tx.fileMetadata.updateMany({
          where: { parentType: 'expense_item', parentId: id, id: { notIn: it.receiptFileIds } },
          data: { parentType: null, parentId: null, detachedAt: new Date() },
        });
        if (it.receiptFileIds.length)
          await this.files.reference(tx, actor.tenantId, actor.userId, it.receiptFileIds, RECEIPT_PURPOSE, {
            type: 'expense_item',
            id,
          });
      }
    }
    return this.recompute(tx, claim);
  }

  /** Distances, rates, violations and totals of a claim (every save, at submit). */
  private async recompute(tx: Tx, claim: ExpenseClaim): Promise<ExpenseClaim> {
    const items = await tx.expenseItem.findMany({ where: { claimId: claim.id }, orderBy: { sortOrder: 'asc' } });
    const today = await tenantToday(tx, claim.tenantId);
    const [types, list, s, within] = await Promise.all([
      this.types(tx),
      this.policies(tx),
      this.subject(tx, claim.userId),
      this.submitWithinDays(tx, claim.tenantId, claim.userId),
    ]);
    const policyOf = (t: string, d: IsoDay) => resolvePolicy(list, t, d, s);
    const typeOf = (t: string) => types.get(t) ?? { distanceBased: false, receiptRequired: false };
    // GPS distance per day of distance-based items
    const dist = new Map<IsoDay, number | null>();
    for (const it of items)
      if (typeOf(it.typeCode).distanceBased) {
        const d = dateToDay(it.date);
        if (!dist.has(d)) dist.set(d, (await this.distance(tx, claim.tenantId, claim.userId, d, today)).distanceKm);
      }
    // receipts and duplicates (same content hash on another expense item)
    const files = items.length
      ? await tx.fileMetadata.findMany({
          where: { parentType: 'expense_item', parentId: { in: items.map((i) => i.id) }, deletedAt: null },
          select: { parentId: true, sha256: true },
        })
      : [];
    const hashes = [...new Set(files.map((f) => f.sha256).filter((x): x is string => !!x))];
    const dupes = hashes.length
      ? await tx.fileMetadata.findMany({
          where: {
            sha256: { in: hashes },
            purpose: RECEIPT_PURPOSE,
            deletedAt: null,
            parentType: 'expense_item',
            parentId: { notIn: items.map((i) => i.id) },
          },
          select: { sha256: true },
        })
      : [];
    const dupHash = new Set(dupes.map((d) => d.sha256));
    // other live claims of the person (daily / monthly caps)
    const days = items.map((i) => dateToDay(i.date)).sort();
    const otherRows = days.length
      ? await tx.$queryRaw<{ type_code: string; day: string; amount: number }[]>`
          SELECT i.type_code, i.date::text AS day, sum(i.amount)::float8 AS amount
            FROM expense_items i JOIN expense_claims c ON c.id = i.claim_id
           WHERE c.user_id = ${claim.userId}::uuid AND c.id <> ${claim.id}::uuid AND c.deleted_at IS NULL
             AND c.status <> ALL(${await this.deadStates(tx)}::text[])
             AND i.date BETWEEN date_trunc('month', ${days[0]}::date)::date
                            AND (date_trunc('month', ${days.at(-1)}::date) + interval '1 month - 1 day')::date
           GROUP BY i.type_code, i.date`
      : [];
    const other = (t: string, period: 'PER_DAY' | 'PER_MONTH', key: string) =>
      otherRows
        .filter((r) => r.type_code === t && (period === 'PER_DAY' ? r.day === key : r.day.startsWith(key)))
        .reduce((a, r) => a + Number(r.amount), 0);
    const v = violationsOf(
      items.map((i) => ({
        id: i.id,
        typeCode: i.typeCode,
        date: dateToDay(i.date),
        amount: Number(i.amount),
        distanceKm: num(i.distanceKm),
        autoDistanceKm: dist.get(dateToDay(i.date)) ?? null,
        receipts: files.filter((f) => f.parentId === i.id).length,
        duplicateReceipt: files.some((f) => f.parentId === i.id && f.sha256 && dupHash.has(f.sha256)),
      })),
      {
        periodFrom: dateToDay(claim.periodFrom),
        periodTo: dateToDay(claim.periodTo),
        today,
        submitWithinDays: within,
        policyOf,
        typeOf,
        other,
      },
    );
    let count = 0;
    for (const i of items) {
      const list2: Violation[] = v.get(i.id) ?? [];
      count += list2.length;
      const td = typeOf(i.typeCode);
      await tx.expenseItem.update({
        where: { id: i.id },
        data: {
          violations: list2 as unknown as Prisma.InputJsonValue,
          autoDistanceKm: td.distanceBased ? (dist.get(dateToDay(i.date)) ?? null) : null,
          ratePerKm: td.distanceBased ? (policyOf(i.typeCode, dateToDay(i.date))?.ratePerKm ?? null) : null,
        },
      });
    }
    const total = r2(items.reduce((a, i) => a + Number(i.amount), 0));
    return tx.expenseClaim.update({
      where: { id: claim.id },
      data: { totalAmount: total, violationCount: count },
    });
  }

  private async deadStates(tx: Tx): Promise<string[]> {
    const wf = await loadPublishedWorkflow(tx, 'expense_claim');
    return wf?.definition.states.filter((s) => s.category === 'CANCELLED').map((s) => s.code) ?? [];
  }

  // ───────────────────────────── transitions ─────────────────────────────

  async transitionMobile(auth: AuthContext, id: string, input: In<typeof ExpenseClaimTransition>, perms: Perms) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ownClaim(tx, auth.userId, id, true);
      if (!OWNER_ACTIONS.has(input.action))
        throw new AppError('FORBIDDEN', 'Not allowed from the phone', { reason: 'NOT_ALLOWED' });
      const saved = await this.transitionIn(tx, auth, perms, c, input, 'MOBILE');
      return (await this.views(tx, [saved], { userId: auth.userId, permissions: perms.permissions }))[0]!;
    });
  }

  async transitionWeb(auth: AuthContext, perms: Perms, id: string, input: In<typeof ExpenseClaimTransition>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.visibleClaim(tx, auth, id, true);
      const saved = await this.transitionIn(tx, auth, perms, c, input, 'WEB');
      return this.detailOf(tx, saved, { userId: auth.userId, permissions: perms.permissions });
    });
  }

  private async transitionIn(
    tx: Tx,
    actor: Actor,
    perms: Perms,
    c: ExpenseClaim,
    input: In<typeof ExpenseClaimTransition>,
    source: Source,
  ): Promise<ExpenseClaim> {
    if (c.version !== input.version) throw stale(c.version);
    const wf = await this.wf(tx);
    const tr = wf.definition.transitions.find((t) => t.from === c.status && t.action === input.action);
    if (!tr)
      throw new AppError('INVALID_TRANSITION', `${c.status} → ${input.action} is not allowed`, {
        from: c.status,
        action: input.action,
      });
    const own = c.userId === actor.userId;
    const ownerAction = OWNER_ACTIONS.has(input.action);
    if (ownerAction && !own) throw new AppError('FORBIDDEN', 'Only the claimant can do this', { reason: 'NOT_OWNER' });
    if (!ownerAction && own)
      throw new AppError('FORBIDDEN', 'You cannot decide your own claim', { reason: 'SELF_APPROVAL_FORBIDDEN' });
    if (tr.permissions?.length && !tr.permissions.some((p) => perms.permissions.has(p)))
      throw new AppError('FORBIDDEN', 'You do not have access to this function', { permission: tr.permissions[0] });
    if (!ownerAction) {
      // deciders act only on claims of people in that permission's scope
      const key = input.action === 'mark_paid' ? PERM.expClaimExport : PERM.expClaimApprove;
      if (!(await this.scope.isVisible(tx, this.scope.visible(actor, key), c.userId))) throw notFound();
    }
    const pending = c.approvalRequestId
      ? await tx.approvalRequest.findFirst({
          where: { id: c.approvalRequestId, status: 'PENDING' },
          select: { id: true },
        })
      : null;
    if (pending && !ownerAction)
      throw new AppError('CONFLICT', 'This claim waits in the approvals inbox', { reason: 'APPROVAL_PENDING' });
    if (tr.reasonRequired && !input.comment?.trim())
      throw invalid('Add a comment', [{ path: 'comment', code: 'REQUIRED' }]);
    let claim = c;
    const now = new Date();
    const data: Prisma.ExpenseClaimUpdateInput = {
      status: tr.to,
      workflowVersion: wf.version,
      version: { increment: 1 },
      updatedAt: now,
    };
    if (input.action === 'submit') {
      if (!(await tx.expenseItem.count({ where: { claimId: c.id } })))
        throw invalid('Add at least one expense', [{ path: 'items', code: 'EMPTY' }]);
      claim = await this.recompute(tx, c);
      data.submittedAt = now;
      data.decidedAt = null;
      data.approvedAmount = null;
    }
    if (input.action === 'withdraw' && pending)
      await this.approvals.cancelCore(tx, pending.id, actor.userId, 'withdrawn');
    if (this.catOf(wf, tr.to) === 'CANCELLED' || input.action === 'approve') data.decidedAt = now;
    if (input.itemAdjustments?.length && !allowsItemAdjustments(tr))
      throw invalid('This action does not take item adjustments', [
        { path: 'itemAdjustments', code: 'NOT_ALLOWED', params: { action: input.action } },
      ]);
    if (allowsItemAdjustments(tr))
      data.approvedAmount = await this.applyAdjustments(tx, c.id, input.itemAdjustments ?? []);
    if (input.action === 'mark_paid') data.paidAt = now;
    const saved = await tx.expenseClaim.update({ where: { id: c.id }, data });
    await this.history(tx, saved, {
      kind: 'TRANSITION',
      action: input.action,
      fromState: c.status,
      toState: tr.to,
      comment: input.comment ?? null,
      data: input.itemAdjustments?.length ? { itemAdjustments: input.itemAdjustments } : {},
      actorUserId: actor.userId,
      source,
    });
    await this.audit.record(tx, {
      tenantId: c.tenantId,
      actorUserId: actor.userId,
      action: `expense_claim.${input.action}`,
      entity: 'expense_claim',
      entityId: c.id,
      before: { status: c.status, version: c.version },
      after: { status: saved.status, version: saved.version, totalAmount: Number(saved.totalAmount) },
    });
    if (input.action === 'submit') {
      const byType = await tx.$queryRaw<{ typeCode: string; amount: number }[]>`
        SELECT type_code AS "typeCode", sum(amount)::float8 AS amount FROM expense_items
         WHERE claim_id = ${c.id}::uuid GROUP BY type_code ORDER BY type_code`;
      const req = await this.approvals.requestCore(tx, {
        auth: { tenantId: c.tenantId, userId: actor.userId },
        entityKey: 'expense_claim',
        record: {
          id: c.id,
          version: saved.version,
          title: saved.number,
          stateKey: saved.status,
          data: {
            number: saved.number,
            totalAmount: Number(claim.totalAmount),
            violationCount: claim.violationCount,
            itemCount: await tx.expenseItem.count({ where: { claimId: c.id } }),
            byType,
            periodFrom: dateToDay(saved.periodFrom),
            periodTo: dateToDay(saved.periodTo),
            currency: saved.currency,
            subject: saved.title ?? saved.number,
            amount: Number(claim.totalAmount),
            period: `${dateToDay(saved.periodFrom)}..${dateToDay(saved.periodTo)}`,
          },
          ownerUserId: c.userId,
          nodeId: null,
          entityVersion: saved.version,
        },
        workflowKey: 'expense_claim',
        workflowVersion: wf.version,
        transition: { from: c.status, to: tr.to, action: 'submit', labels: tr.labels ?? {} },
        comment: input.comment ?? null,
      });
      if (req) return tx.expenseClaim.update({ where: { id: c.id }, data: { approvalRequestId: req.requestId } });
      // no rule: the claim waits for a manual decision (exp.claim.approve in scope)
      await this.notifyApprovers(tx, saved);
      return tx.expenseClaim.update({ where: { id: c.id }, data: { approvalRequestId: null } });
    }
    await this.notifyOwner(tx, saved, input.action, input.comment ?? null);
    return saved;
  }

  private catOf(wf: Wf, code: string) {
    return wf.definition.states.find((s) => s.code === code)?.category ?? null;
  }

  /** Per-item approved amounts (≤ amount; items not listed keep their amount) → claim approved amount. */
  private async applyAdjustments(
    tx: Tx,
    claimId: string,
    list: { itemId: string; approvedAmount: number; comment?: string | null }[],
  ): Promise<number> {
    const items = await tx.expenseItem.findMany({ where: { claimId } });
    const by = new Map(list.map((a) => [a.itemId, a]));
    // review UI M5: an approved amount above the claimed one only when policy expense.approveAboveClaimed allows it
    let above = false;
    if (list.length) {
      const claim = await tx.expenseClaim.findUniqueOrThrow({
        where: { id: claimId },
        select: { tenantId: true, userId: true },
      });
      const eff = (await this.policy.effectiveFor(tx, claim.tenantId, claim.userId)).effective as Record<
        string,
        Record<string, unknown>
      >;
      above = eff.expense?.approveAboveClaimed === true;
    }
    for (const [i, a] of list.entries()) {
      const it = items.find((x) => x.id === a.itemId);
      if (!it) throw invalid('Item not found', [{ path: `itemAdjustments.${i}.itemId`, code: 'NOT_FOUND' }]);
      if (a.approvedAmount < 0)
        throw invalid('Approved amount cannot be negative', [
          { path: `itemAdjustments.${i}.approvedAmount`, code: 'MIN', params: { min: 0 } },
        ]);
      if (!above && a.approvedAmount > Number(it.amount))
        throw invalid('Approved amount is more than the claimed amount', [
          { path: `itemAdjustments.${i}.approvedAmount`, code: 'MAX', params: { max: Number(it.amount) } },
        ]);
    }
    let total = 0;
    for (const it of items) {
      const a = by.get(it.id);
      const amount = a ? a.approvedAmount : Number(it.amount);
      total += amount;
      await tx.expenseItem.update({
        where: { id: it.id },
        data: { approvedAmount: amount, comment: a?.comment ?? it.comment },
      });
    }
    return r2(total);
  }

  /** Approval engine (inbox APPROVE with itemAdjustments): store the per-item amounts before the decision. */
  private async adjust(
    tx: Tx,
    claimId: string,
    list: { itemId: string; approvedAmount: number; comment?: string | null }[],
    actor: string,
  ): Promise<Record<string, unknown>> {
    const c = await this.lock(tx, claimId);
    if (!c) throw notFound();
    const approved = await this.applyAdjustments(tx, claimId, list);
    await this.casUpdate(tx, c, { approvedAmount: approved });
    await this.history(tx, c, {
      kind: 'ADJUSTED',
      data: { itemAdjustments: list, approvedAmount: approved },
      actorUserId: actor,
      source: 'WEB',
    });
    return { itemAdjustments: list, approvedAmount: approved };
  }

  private async engineDecided(
    tx: Tx,
    id: string,
    outcome: 'APPROVED' | 'REJECTED' | 'RETURNED' | 'CANCELLED',
    actor: string | null,
    comment: string | null,
  ): Promise<{ notice: string | null } | void> {
    if (outcome === 'CANCELLED') return;
    const c = await this.lock(tx, id);
    if (!c) return;
    const wf = await this.wf(tx);
    const action = outcome === 'APPROVED' ? 'approve' : outcome === 'REJECTED' ? 'reject' : 'return';
    const tr = wf.definition.transitions.find((t) => t.from === c.status && t.action === action);
    if (!tr) return;
    const now = new Date();
    const approvedAmount =
      outcome === 'APPROVED' ? (num(c.approvedAmount) ?? (await this.applyAdjustments(tx, c.id, []))) : null;
    const saved = await tx.expenseClaim.update({
      where: { id },
      data: {
        status: tr.to,
        approvedAmount,
        decidedAt: outcome === 'RETURNED' ? null : now,
        approvalRequestId: outcome === 'RETURNED' ? null : c.approvalRequestId,
        version: { increment: 1 },
        updatedAt: now,
      },
    });
    await this.history(tx, saved, {
      kind: 'TRANSITION',
      action,
      fromState: c.status,
      toState: tr.to,
      comment,
      actorUserId: actor,
      source: 'SYSTEM',
      data: { via: 'approval_engine' },
    });
    // simulator round 3: the claim's own notice is the claimant's one decision notice (approval.decided stays silent)
    return { notice: await this.notifyOwner(tx, saved, action, comment) };
  }

  private async notifyOwner(tx: Tx, c: ExpenseClaim, action: string, comment: string | null) {
    const template =
      action === 'return'
        ? 'expense.returned'
        : action === 'mark_paid'
          ? 'expense.paid'
          : ['approve', 'reject'].includes(action)
            ? 'expense.decided'
            : null;
    if (!template) return null;
    await this.outbox.enqueue(tx, {
      tenantId: c.tenantId,
      aggregateType: 'expense_claim',
      aggregateId: c.id,
      eventType: 'notification.requested',
      payload: {
        templateKey: template,
        recipients: [c.userId],
        data: {
          number: c.number,
          // simulator round 3: the claim's days with the decision and the reason
          period: { from: dateToDay(c.periodFrom), to: dateToDay(c.periodTo) },
          status: c.status,
          comment: comment ?? '',
          workflowKey: 'expense_claim',
        },
        link: { route: 'expenses', params: { id: c.id } },
      },
    });
    return template;
  }

  /** Without an approval rule: the reporting managers one level up hear about the claim. */
  private async notifyApprovers(tx: Tx, c: ExpenseClaim) {
    const me = await tx.user.findUnique({ where: { id: c.userId }, select: { reportsToUserId: true } });
    const rows = me?.reportsToUserId ? [{ id: me.reportsToUserId }] : [];
    if (!rows.length) return;
    const user = await tx.user.findUnique({ where: { id: c.userId }, select: { name: true } });
    await this.outbox.enqueue(tx, {
      tenantId: c.tenantId,
      aggregateType: 'expense_claim',
      aggregateId: c.id,
      eventType: 'notification.requested',
      payload: {
        templateKey: 'expense.submitted',
        recipients: rows.map((r) => r.id),
        data: { userName: user?.name ?? '', number: c.number, amount: money(c.currency, Number(c.totalAmount)) },
        link: { route: 'expenses', params: { id: c.id } },
      },
    });
  }

  private async history(
    tx: Tx,
    c: ExpenseClaim,
    h: {
      kind: string;
      action?: string | null;
      fromState?: string | null;
      toState?: string | null;
      comment?: string | null;
      data?: Record<string, unknown>;
      actorUserId: string | null;
      source: Source;
    },
  ) {
    await tx.expenseClaimHistory.create({
      data: {
        tenantId: c.tenantId,
        claimId: c.id,
        kind: h.kind,
        action: h.action ?? null,
        fromState: h.fromState ?? null,
        toState: h.toState ?? null,
        comment: h.comment ?? null,
        data: (h.data ?? {}) as Prisma.InputJsonValue,
        actorUserId: h.actorUserId,
        source: h.source === 'MOBILE' ? 'SYNC' : h.source,
      },
    });
  }

  // ───────────────────────────── sync ─────────────────────────────

  private async applySync(tx: Tx, c: Parameters<Parameters<SyncHandlerRegistry['register']>[1]['apply']>[1]) {
    const actor = { tenantId: c.actor.tenantId, userId: c.actor.userId };
    const perms = { permissions: c.actor.permissions ?? new Set<string>([PERM.expClaimSubmit]) };
    try {
      let saved: ExpenseClaim;
      if (c.op.op === 'CREATE') {
        const p = ExpenseClaimDraft.safeParse({ ...obj(c.op.payload), id: c.op.entityId });
        if (!p.success) {
          const i = p.error.issues[0];
          throw reject('VALIDATION_FAILED', `payload.${i?.path.join('.') ?? ''}: ${i?.message ?? 'invalid'}`);
        }
        if (await tx.expenseClaim.findUnique({ where: { id: c.op.entityId } }))
          throw reject('DUPLICATE', 'Record already exists');
        saved = await this.saveIn(tx, actor, null, p.data, 'SYNC');
      } else {
        const row = await this.lock(tx, c.op.entityId);
        if (!row || row.deletedAt || row.userId !== actor.userId) throw reject('NOT_FOUND', 'Record not found');
        if (c.op.baseVersion != null && c.op.baseVersion !== row.version)
          throw conflictWith(row.version, (await this.views(tx, [row], null))[0]);
        if (c.op.op === 'UPDATE') {
          const p = ExpenseClaimDraft.safeParse({ ...obj(c.op.payload), id: row.id });
          if (!p.success) {
            const i = p.error.issues[0];
            throw reject('VALIDATION_FAILED', `payload.${i?.path.join('.') ?? ''}: ${i?.message ?? 'invalid'}`);
          }
          saved = await this.saveIn(tx, actor, row, p.data, 'SYNC');
        } else if (c.op.op === 'ACTION' && OWNER_ACTIONS.has(c.op.action ?? '')) {
          saved = await this.transitionIn(
            tx,
            actor,
            perms,
            row,
            { action: c.op.action!, version: row.version, comment: (obj(c.op.payload).comment as string) ?? null },
            'SYNC',
          );
        } else throw reject('FORBIDDEN', `${c.op.op} ${c.op.action ?? ''} is not supported for expense claims`);
      }
      return {
        ...(await this.views(tx, [saved], { userId: actor.userId, permissions: perms.permissions }))[0]!,
        deletedAt: null,
      };
    } catch (e) {
      if (e instanceof AppError && e.code !== 'INTERNAL_ERROR') {
        const d = e.details;
        throw reject(e.code, e.message, Array.isArray(d) ? { issues: d as Record<string, unknown>[] } : obj(d));
      }
      throw e;
    }
  }

  // ───────────────────────────── reads ─────────────────────────────

  async mineList(auth: AuthContext, q: In<typeof MobileExpenseClaimsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const where: Prisma.ExpenseClaimWhereInput = {
        userId: auth.userId,
        deletedAt: null,
        ...(q.status ? { status: q.status } : {}),
      };
      const [rows, total] = await Promise.all([
        tx.expenseClaim.findMany({
          where,
          orderBy: [{ periodFrom: 'desc' }, { id: 'asc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.expenseClaim.count({ where }),
      ]);
      return paged(
        await this.views(tx, rows, { userId: auth.userId, permissions: new Set([PERM.expClaimSubmit]) }),
        q.page,
        q.pageSize,
        total,
      );
    });
  }

  async mineOne(auth: AuthContext, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.ownClaim(tx, auth.userId, id);
      return (await this.views(tx, [c], { userId: auth.userId, permissions: new Set([PERM.expClaimSubmit]) }))[0]!;
    });
  }

  private visibleSql(auth: AuthContext) {
    const v = this.scope.visible(auth, [PERM.expClaimView, PERM.expClaimApprove, PERM.expClaimExport], 'any');
    return Prisma.sql`(c.user_id = ${auth.userId}::uuid OR ${this.scope.sql(v, Prisma.sql`c.user_id`)})`;
  }

  private async visibleClaim(tx: Tx, auth: AuthContext, id: string, forUpdate = false) {
    const [r] = await tx.$queryRaw<{ id: string }[]>`
      SELECT c.id::text FROM expense_claims c WHERE c.id = ${id}::uuid AND c.deleted_at IS NULL AND ${this.visibleSql(auth)}`;
    if (!r) throw notFound();
    if (forUpdate) {
      const c = await this.lock(tx, id);
      if (!c || c.deletedAt) throw notFound();
      return c;
    }
    return tx.expenseClaim.findUniqueOrThrow({ where: { id } });
  }

  async list(auth: AuthContext, q: In<typeof ExpenseClaimsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const wf = await this.wf(tx);
      const draft = wf.definition.states.find((s) => s.initial)?.code ?? 'DRAFT';
      const conds: Prisma.Sql[] = [Prisma.sql`c.deleted_at IS NULL`, this.visibleSql(auth)];
      // other people's drafts are private to them
      conds.push(Prisma.sql`(c.user_id = ${auth.userId}::uuid OR c.status <> ${draft})`);
      if (q.mine) conds.push(Prisma.sql`c.user_id = ${auth.userId}::uuid`);
      if (q.status) conds.push(Prisma.sql`c.status = ${q.status}`);
      if (q.userId) conds.push(Prisma.sql`c.user_id = ${q.userId}::uuid`);
      if (q.nodeId) conds.push(Prisma.sql`c.user_id IN (${this.scope.subtree(q.nodeId)})`);
      if (q.from) conds.push(Prisma.sql`c.period_to >= ${q.from}::date`);
      if (q.to) conds.push(Prisma.sql`c.period_from <= ${q.to}::date`);
      if (q.exported !== undefined)
        conds.push(q.exported ? Prisma.sql`c.exported_at IS NOT NULL` : Prisma.sql`c.exported_at IS NULL`);
      if (q.violation)
        conds.push(
          q.violation === 'ANY'
            ? Prisma.sql`c.violation_count > 0`
            : Prisma.sql`EXISTS (SELECT 1 FROM expense_items i WHERE i.claim_id = c.id
                 AND i.violations @> ${JSON.stringify([{ code: q.violation }])}::jsonb)`,
        );
      if (q.q)
        conds.push(Prisma.sql`(c.number ILIKE ${`%${likeText(q.q)}%`} OR c.title ILIKE ${`%${likeText(q.q)}%`}
          OR EXISTS (SELECT 1 FROM users u WHERE u.id = c.user_id AND u.full_name ILIKE ${`%${likeText(q.q)}%`}))`);
      const where = Prisma.join(conds, ' AND ');
      const [{ n } = { n: 0 }] = await tx.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM expense_claims c WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT c.id::text FROM expense_claims c WHERE ${where}
         ORDER BY c.submitted_at DESC NULLS LAST, c.created_at DESC, c.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const rows = ids.length ? await tx.expenseClaim.findMany({ where: { id: { in: ids.map((r) => r.id) } } }) : [];
      const order = new Map(ids.map((r, i) => [r.id, i]));
      rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      const views = await this.rowsOf(tx, rows, wf);
      return paged(views, q.page, q.pageSize, n);
    });
  }

  async detail(auth: AuthContext, perms: Perms, id: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.visibleClaim(tx, auth, id);
      const wf = await this.wf(tx);
      if (c.userId !== auth.userId && c.status === (wf.definition.states.find((s) => s.initial)?.code ?? 'DRAFT'))
        throw notFound();
      return this.detailOf(tx, c, { userId: auth.userId, permissions: perms.permissions });
    });
  }

  private async detailOf(tx: Tx, c: ExpenseClaim, caller: { userId: string; permissions: ReadonlySet<string> }) {
    const [view] = await this.views(tx, [c], caller);
    const hist = await tx.expenseClaimHistory.findMany({
      where: { claimId: c.id },
      orderBy: [{ at: 'asc' }, { id: 'asc' }],
    });
    const actors = [...new Set(hist.map((h) => h.actorUserId).filter((x): x is string => !!x))];
    const names = new Map(
      (actors.length
        ? await tx.user.findMany({ where: { id: { in: actors } }, select: { id: true, name: true } })
        : []
      ).map((u) => [u.id, u.name]),
    );
    return {
      ...view!,
      history: hist.map((h) => ({
        id: h.id,
        kind: h.kind,
        action: h.action,
        fromState: h.fromState,
        toState: h.toState,
        comment: h.comment,
        data: obj(h.data),
        actorUserId: h.actorUserId,
        actorName: h.actorUserId ? (names.get(h.actorUserId) ?? null) : null,
        source: h.source,
        at: h.at.toISOString(),
      })),
    };
  }

  async rowsOf(tx: Tx, list: ExpenseClaim[], wf?: Wf) {
    if (!list.length) return [];
    const w = wf ?? (await this.wf(tx));
    const st = new Map(w.definition.states.map((s) => [s.code, s]));
    const users = new Map(
      (
        await tx.user.findMany({
          where: { id: { in: [...new Set(list.map((c) => c.userId))] } },
          select: { id: true, name: true },
        })
      ).map((u) => [u.id, u.name]),
    );
    const counts = new Map(
      (
        await tx.expenseItem.groupBy({
          by: ['claimId'],
          where: { claimId: { in: list.map((c) => c.id) } },
          _count: { _all: true },
        })
      ).map((g) => [g.claimId, g._count._all]),
    );
    // simulator round 3: the reason given with the claim's current state by someone else (reject / return / approve
    // comment) — the transition into the current status not made by the claimant; one query per page
    const decisions = new Map(
      (
        await tx.$queryRaw<{ claim_id: string; comment: string | null; name: string | null }[]>`
          SELECT DISTINCT ON (h.claim_id) h.claim_id::text, h.comment, u.full_name AS name
            FROM expense_claim_history h
            JOIN expense_claims c ON c.id = h.claim_id
            LEFT JOIN users u ON u.id = h.actor_user_id
           WHERE h.claim_id = ANY(${list.map((c) => c.id)}::uuid[]) AND h.kind = 'TRANSITION'
             AND h.to_state = c.status AND h.actor_user_id IS DISTINCT FROM c.user_id
           ORDER BY h.claim_id, h.at DESC, h.id DESC`
      ).map((r) => [r.claim_id, r]),
    );
    return list.map((c) => ({
      id: c.id,
      number: c.number,
      userId: c.userId,
      userName: users.get(c.userId) ?? null,
      decisionComment: decisions.get(c.id)?.comment ?? null,
      decidedByName: decisions.get(c.id)?.name ?? null,
      periodFrom: dateToDay(c.periodFrom),
      periodTo: dateToDay(c.periodTo),
      title: c.title,
      status: c.status,
      statusLabels: st.get(c.status)?.labels ?? {},
      statusCategory: st.get(c.status)?.category ?? null,
      currency: c.currency,
      totalAmount: Number(c.totalAmount),
      approvedAmount: num(c.approvedAmount),
      itemCount: counts.get(c.id) ?? 0,
      violationCount: c.violationCount,
      approvalRequestId: c.approvalRequestId,
      submittedAt: iso(c.submittedAt),
      decidedAt: iso(c.decidedAt),
      paidAt: iso(c.paidAt),
      exportedAt: iso(c.exportedAt),
      version: c.version,
      createdAt: c.createdAt.toISOString(),
      updatedAt: c.updatedAt.toISOString(),
    }));
  }

  /** Full claim (items, actions the caller may run). `caller` null = the claimant's view (sync records). */
  async views(tx: Tx, list: ExpenseClaim[], caller: { userId: string; permissions: ReadonlySet<string> } | null) {
    if (!list.length) return [];
    const wf = await this.wf(tx);
    const rows = await this.rowsOf(tx, list, wf);
    const items = await tx.expenseItem.findMany({
      where: { claimId: { in: list.map((c) => c.id) } },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    const files = items.length
      ? await tx.fileMetadata.findMany({
          where: { parentType: 'expense_item', parentId: { in: items.map((i) => i.id) }, deletedAt: null },
          select: { id: true, parentId: true },
          orderBy: { createdAt: 'asc' },
        })
      : [];
    const pending = new Set(
      (
        await tx.approvalRequest.findMany({
          where: {
            id: { in: list.map((c) => c.approvalRequestId).filter((x): x is string => !!x) },
            status: 'PENDING',
          },
          select: { id: true },
        })
      ).map((r) => r.id),
    );
    // §4.2d (P11-B179): places in the custom fields of a claim and its items are the claim's person's (no author per
    // value); whoever does not follow that person sees that there is a place, not which (an approver too)
    const others = caller ? list.filter((c) => c.userId !== caller.userId) : [];
    const pos =
      this.positions && caller && others.length
        ? await this.positions.viewFor(
            tx,
            list[0]!.tenantId,
            caller.userId,
            others.map((c) => c.userId),
          )
        : null;
    const exactOthers = new Set<string>();
    const out = list.map((c, i) => {
      const own = !caller || c.userId === caller.userId;
      const view = this.claimView(c, i, rows, items, files, caller, own, pending, wf);
      if (own || !pos) return view;
      // each document by itself: custom data of only a latitude and a longitude stays an object (clients read its fields)
      const head = hidePositions(view.customData);
      const lines = view.items.map((x) => hidePositions(x.customData));
      const cut = {
        hidden: head.hidden || lines.some((x) => x.hidden),
        value: { customData: head.value, items: lines.map((x) => x.value) },
      };
      if (!cut.hidden) return view;
      if (pos.exact(c.userId)) {
        exactOthers.add(c.userId);
        return view;
      }
      return {
        ...view,
        customData: cut.value.customData,
        items: view.items.map((x, j) => ({ ...x, customData: cut.value.items[j]! })),
        positionsHidden: true as const,
      };
    });
    // exact places of other people shown: the location access log, like form answers (P11-B179)
    if (caller && exactOthers.size && this.positions)
      await this.positions.logShown(
        tx,
        { tenantId: list[0]!.tenantId, userId: caller.userId } as AuthContext,
        'FORM_ANSWER',
        exactOthers,
      );
    return out;
  }

  private claimView(
    c: ExpenseClaim,
    i: number,
    rows: Awaited<ReturnType<ExpensesService['rowsOf']>>,
    items: ExpenseItem[],
    files: { id: string; parentId: string | null }[],
    caller: { userId: string; permissions: ReadonlySet<string> } | null,
    own: boolean,
    pending: ReadonlySet<string>,
    wf: Wf,
  ) {
    const perms = caller?.permissions ?? new Set([PERM.expClaimSubmit]);
    const waiting = !!c.approvalRequestId && pending.has(c.approvalRequestId);
    const actions = wf.definition.transitions
      .filter((t: Tr) => t.from === c.status)
      .filter((t) => (OWNER_ACTIONS.has(t.action) ? own : !own && !waiting))
      .filter((t) => !t.permissions?.length || t.permissions.some((p) => perms.has(p)))
      .map((t) => ({
        action: t.action,
        to: t.to,
        labels: t.labels ?? {},
        reasonRequired: !!t.reasonRequired,
        allowsItemAdjustments: allowsItemAdjustments(t),
      }));
    return {
      ...rows[i]!,
      items: items
        .filter((it) => it.claimId === c.id)
        .map((it) =>
          this.itemView(
            it,
            files.filter((f) => f.parentId === it.id).map((f) => f.id),
          ),
        ),
      actions,
      customData: obj(c.customData),
    };
  }

  private itemView(it: ExpenseItem, receiptFileIds: string[]) {
    return {
      id: it.id,
      typeCode: it.typeCode,
      date: dateToDay(it.date),
      amount: Number(it.amount),
      description: it.description,
      distanceKm: num(it.distanceKm),
      autoDistanceKm: num(it.autoDistanceKm),
      ratePerKm: num(it.ratePerKm),
      receiptFileIds,
      customerId: it.customerId,
      visitId: it.visitId,
      violations: (Array.isArray(it.violations) ? it.violations : []) as unknown as Violation[],
      approvedAmount: num(it.approvedAmount),
      comment: it.comment,
      customData: obj(it.customData),
    };
  }

  /** Day summary (phone home): draft amount of the person's open drafts covering the day. */
  async draftAmountOn(tx: Tx, userId: string, day: IsoDay): Promise<number | null> {
    const wf = await loadPublishedWorkflow(tx, 'expense_claim');
    const draft = wf?.definition.states.find((s) => s.initial)?.code;
    if (!draft) return null;
    const [r] = await tx.$queryRaw<{ amount: number | null }[]>`
      SELECT sum(i.amount)::float8 AS amount FROM expense_items i JOIN expense_claims c ON c.id = i.claim_id
       WHERE c.user_id = ${userId}::uuid AND c.status = ${draft} AND c.deleted_at IS NULL AND i.date = ${day}::date`;
    return r?.amount ?? 0;
  }
}
