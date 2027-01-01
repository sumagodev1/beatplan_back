import { randomUUID } from 'node:crypto';
import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { dateToDay, dayToDate, daysBetween } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  ExpenseExportRequest,
  ExpenseExportsQuery,
  ExpensePoliciesQuery,
  ExpensePolicyInput,
  ExpensePolicyPatch,
  ExpensePolicyVersionRequest,
} from '../contracts/expenses.js';
import { FilesService } from '../files/files.service.js';
import { csvCell } from '../common/export/csv.js';
import { Prisma, type ExpensePolicy } from '../generated/prisma/client.js';
import { loadPublishedWorkflow } from '../mobile/workflow.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { EXPENSES_MODULE } from './expenses.service.js';

type In<T extends z.ZodType> = z.output<T>;
const num = (d: Prisma.Decimal | null) => (d == null ? null : Number(d));
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const MAX_EXPORT_DAYS = 366;

/** PHASE9_CONTRACT §8 — expense policies (versioned) and exports (profiles are master data). */
@Injectable()
export class ExpenseAdminService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly files: FilesService,
  ) {}

  onModuleInit(): void {
    this.files.parents.exports.set('expenses', {
      module: EXPENSES_MODULE,
      permission: PERM.expClaimExport,
      covers: async (tx, v, jobId) => {
        const [r] = await tx.$queryRaw<{ open: boolean }[]>`
          SELECT NOT EXISTS (SELECT 1 FROM expense_claims c
                              WHERE c.id = ANY(e.claim_ids)
                                AND (${this.scope.sql(v, Prisma.sql`c.user_id`)}) IS NOT TRUE) AS open
            FROM expense_exports e WHERE e.export_job_id = ${jobId}::uuid`;
        return r?.open === true;
      },
    });
  }

  // ───────────────────────────── policies ─────────────────────────────

  private row(p: ExpensePolicy) {
    return {
      id: p.id,
      code: p.code,
      name: p.name,
      typeCode: p.typeCode,
      appliesTo: obj(p.appliesTo) as { roleIds?: string[]; gradeCodes?: string[] },
      period: p.period as 'PER_ITEM' | 'PER_DAY' | 'PER_MONTH',
      capAmount: num(p.capAmount),
      ratePerKm: num(p.ratePerKm),
      receiptRequiredAbove: num(p.receiptRequiredAbove),
      distanceTolerancePct: p.distanceTolerancePct,
      effectiveFrom: dateToDay(p.effectiveFrom),
      effectiveTo: p.effectiveTo ? dateToDay(p.effectiveTo) : null,
      active: p.active,
      version: p.version,
      updatedAt: p.updatedAt.toISOString(),
    };
  }

  private async checkRefs(
    tx: Tx,
    i: { typeCode?: string; appliesTo?: { roleIds?: string[]; gradeCodes?: string[] } },
  ): Promise<void> {
    if (i.typeCode) {
      const [t] = await tx.$queryRaw<{ code: string }[]>`
        SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
         WHERE l.key = 'expense_type' AND v.code = ${i.typeCode} AND v.active AND v.deleted_at IS NULL AND l.deleted_at IS NULL`;
      if (!t)
        throw invalid('Unknown expense type', [{ path: 'typeCode', code: 'OPTION', params: { list: 'expense_type' } }]);
    }
    const roles = i.appliesTo?.roleIds ?? [];
    if (roles.length && (await tx.role.count({ where: { id: { in: roles }, deletedAt: null } })) !== roles.length)
      throw invalid('Unknown role', [{ path: 'appliesTo.roleIds', code: 'NOT_FOUND' }]);
    const grades = i.appliesTo?.gradeCodes ?? [];
    if (grades.length) {
      const found = await tx.$queryRaw<{ code: string }[]>`
        SELECT v.code FROM master_values v JOIN master_lists l ON l.id = v.list_id
         WHERE l.key = 'grade' AND v.code = ANY(${grades}::text[]) AND v.deleted_at IS NULL AND l.deleted_at IS NULL`;
      if (found.length !== new Set(grades).size)
        throw invalid('Unknown grade', [{ path: 'appliesTo.gradeCodes', code: 'OPTION', params: { list: 'grade' } }]);
    }
  }

  private async version(tx: Tx, p: ExpensePolicy, action: string, actor: string, reason: string | null) {
    await tx.expensePolicyVersion.create({
      data: {
        tenantId: p.tenantId,
        policyId: p.id,
        version: p.version,
        snapshot: this.row(p),
        action,
        reason,
        actorUserId: actor,
      },
    });
  }

  async policies(auth: AuthContext, q: In<typeof ExpensePoliciesQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) =>
      (
        await tx.expensePolicy.findMany({
          where: {
            ...(q.typeCode ? { typeCode: q.typeCode } : {}),
            ...(q.active !== undefined ? { active: q.active } : {}),
          },
          orderBy: [{ typeCode: 'asc' }, { code: 'asc' }],
        })
      ).map((p) => this.row(p)),
    );
  }

  async createPolicy(auth: AuthContext, input: In<typeof ExpensePolicyInput>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (input.effectiveTo && input.effectiveTo < input.effectiveFrom)
        throw invalid('Invalid dates', [{ path: 'effectiveTo', code: 'RANGE' }]);
      await this.checkRefs(tx, input);
      if (await tx.expensePolicy.findFirst({ where: { code: input.code }, select: { id: true } }))
        throw invalid('Code already used', [{ path: 'code', code: 'DUPLICATE' }]);
      const p = await tx.expensePolicy.create({
        data: {
          tenantId: auth.tenantId,
          code: input.code,
          name: input.name,
          typeCode: input.typeCode,
          appliesTo: input.appliesTo,
          period: input.period,
          capAmount: input.capAmount ?? null,
          ratePerKm: input.ratePerKm ?? null,
          receiptRequiredAbove: input.receiptRequiredAbove ?? null,
          distanceTolerancePct: input.distanceTolerancePct,
          effectiveFrom: dayToDate(input.effectiveFrom),
          effectiveTo: input.effectiveTo ? dayToDate(input.effectiveTo) : null,
          createdBy: auth.userId,
        },
      });
      await this.version(tx, p, 'created', auth.userId, null);
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'expense_policy.created',
        entity: 'expense_policy',
        entityId: p.id,
        after: this.row(p),
      });
      return this.row(p);
    });
  }

  async updatePolicy(auth: AuthContext, id: string, input: In<typeof ExpensePolicyPatch>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await tx.expensePolicy.findUnique({ where: { id } });
      if (!p) throw new AppError('NOT_FOUND', 'Expense policy not found');
      if (p.version !== input.version)
        throw new AppError('CONFLICT', 'The policy changed', { reason: 'VERSION_CONFLICT', currentVersion: p.version });
      await this.checkRefs(tx, input);
      const from = input.effectiveFrom ?? dateToDay(p.effectiveFrom);
      const to =
        input.effectiveTo === undefined ? (p.effectiveTo ? dateToDay(p.effectiveTo) : null) : input.effectiveTo;
      if (to && to < from) throw invalid('Invalid dates', [{ path: 'effectiveTo', code: 'RANGE' }]);
      const saved = await tx.expensePolicy.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.typeCode !== undefined ? { typeCode: input.typeCode } : {}),
          ...(input.appliesTo !== undefined ? { appliesTo: input.appliesTo } : {}),
          ...(input.period !== undefined ? { period: input.period } : {}),
          ...(input.capAmount !== undefined ? { capAmount: input.capAmount } : {}),
          ...(input.ratePerKm !== undefined ? { ratePerKm: input.ratePerKm } : {}),
          ...(input.receiptRequiredAbove !== undefined ? { receiptRequiredAbove: input.receiptRequiredAbove } : {}),
          ...(input.distanceTolerancePct !== undefined ? { distanceTolerancePct: input.distanceTolerancePct } : {}),
          effectiveFrom: dayToDate(from),
          effectiveTo: to ? dayToDate(to) : null,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.version(tx, saved, 'updated', auth.userId, input.reason ?? null);
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'expense_policy.updated',
        entity: 'expense_policy',
        entityId: id,
        before: this.row(p),
        after: this.row(saved),
      });
      return this.row(saved);
    });
  }

  async deactivatePolicy(auth: AuthContext, id: string, input: In<typeof ExpensePolicyVersionRequest>) {
    return this.setActive(auth, id, input, false);
  }

  /** Web ask (§11.12): switch a deactivated policy back on (versioned + audited, like deactivate). */
  async activatePolicy(auth: AuthContext, id: string, input: In<typeof ExpensePolicyVersionRequest>) {
    return this.setActive(auth, id, input, true);
  }

  private async setActive(
    auth: AuthContext,
    id: string,
    input: In<typeof ExpensePolicyVersionRequest>,
    active: boolean,
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const p = await tx.expensePolicy.findUnique({ where: { id } });
      if (!p) throw new AppError('NOT_FOUND', 'Expense policy not found');
      if (p.version !== input.version)
        throw new AppError('CONFLICT', 'The policy changed', { reason: 'VERSION_CONFLICT', currentVersion: p.version });
      if (p.active === active) return this.row(p);
      const saved = await tx.expensePolicy.update({
        where: { id },
        data: { active, version: { increment: 1 }, updatedAt: new Date() },
      });
      const what = active ? 'activated' : 'deactivated';
      await this.version(tx, saved, what, auth.userId, input.reason ?? null);
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: `expense_policy.${what}`,
        entity: 'expense_policy',
        entityId: id,
        before: { active: p.active },
        after: { active },
      });
      return this.row(saved);
    });
  }

  // ───────────────────────────── exports ─────────────────────────────

  async exportClaims(auth: AuthContext, input: In<typeof ExpenseExportRequest>) {
    if (input.to < input.from || daysBetween(input.from, input.to) > MAX_EXPORT_DAYS)
      throw invalid('Invalid range', [{ path: 'to', code: 'RANGE', params: { maxDays: MAX_EXPORT_DAYS } }]);
    if (input.format !== 'CSV')
      throw invalid('Only CSV in this build', [
        { path: 'format', code: 'NOT_SUPPORTED', params: { supported: ['CSV'] } },
      ]);
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const [prof] = await tx.$queryRaw<{ metadata: unknown }[]>`
          SELECT v.metadata FROM master_values v JOIN master_lists l ON l.id = v.list_id
           WHERE l.key = 'expense_export_profile' AND v.code = ${input.profile} AND v.active
             AND v.deleted_at IS NULL AND l.deleted_at IS NULL`;
        if (!prof)
          throw invalid('Unknown export profile', [
            { path: 'profile', code: 'OPTION', params: { list: 'expense_export_profile' } },
          ]);
        const meta = obj(prof.metadata);
        const columns = (Array.isArray(meta.columns) ? meta.columns : []).filter(
          (c): c is string => typeof c === 'string',
        );
        const level = meta.level === 'ITEM' ? 'ITEM' : 'CLAIM';
        const wf = await loadPublishedWorkflow(tx, 'expense_claim');
        const status =
          input.status ??
          wf?.definition.states.find((s) => s.code === 'APPROVED')?.code ??
          wf?.definition.transitions.find((t) => t.action === 'approve')?.to ??
          'APPROVED';
        const v = this.scope.visible(auth, PERM.expClaimExport);
        const claims = await tx.$queryRaw<
          {
            id: string;
            number: string;
            period_from: Date;
            period_to: Date;
            total: number;
            approved: number | null;
            currency: string;
            code: string;
            name: string;
          }[]
        >`
          SELECT c.id::text, c.number, c.period_from, c.period_to, c.total_amount::float8 AS total,
                 c.approved_amount::float8 AS approved, c.currency, u.employee_code AS code, u.full_name AS name
            FROM expense_claims c JOIN users u ON u.id = c.user_id
           WHERE c.deleted_at IS NULL AND c.status = ${status}
             AND c.period_from <= ${input.to}::date AND c.period_to >= ${input.from}::date
             AND ${this.scope.sql(v, Prisma.sql`c.user_id`)}
             ${input.includeExported ? Prisma.empty : Prisma.sql`AND c.exported_at IS NULL`}
           ORDER BY u.employee_code, c.number
           ${input.markExported ? Prisma.sql`FOR UPDATE OF c SKIP LOCKED` : Prisma.empty}`;
        const items =
          level === 'ITEM' && claims.length
            ? await tx.expenseItem.findMany({
                where: { claimId: { in: claims.map((c) => c.id) } },
                orderBy: [{ date: 'asc' }, { sortOrder: 'asc' }],
              })
            : [];
        const esc = csvCell;
        const claimVal = (c: (typeof claims)[number], col: string): string | number | null | undefined =>
          ({
            employeeCode: c.code,
            employeeName: c.name,
            claimNumber: c.number,
            periodFrom: dateToDay(c.period_from),
            periodTo: dateToDay(c.period_to),
            totalAmount: c.total,
            approvedAmount: c.approved ?? c.total,
            currency: c.currency,
          })[col];
        const lines = [columns.join(',')];
        if (level === 'CLAIM')
          for (const c of claims) lines.push(columns.map((col) => esc(claimVal(c, col))).join(','));
        else
          for (const c of claims)
            for (const it of items.filter((i) => i.claimId === c.id))
              lines.push(
                columns
                  .map((col) =>
                    esc(
                      (
                        {
                          date: dateToDay(it.date),
                          typeCode: it.typeCode,
                          amount: Number(it.amount),
                          approvedAmount: it.approvedAmount == null ? Number(it.amount) : Number(it.approvedAmount),
                          distanceKm: num(it.distanceKm),
                          description: it.description,
                        } as Record<string, string | number | null>
                      )[col] ?? claimVal(c, col),
                    ),
                  )
                  .join(','),
              );
        const jobId = randomUUID();
        const fileName = `expenses_${input.profile.toLowerCase()}_${input.from}_${input.to}.csv`;
        const job = await tx.exportJob.create({
          data: {
            id: jobId,
            tenantId: auth.tenantId,
            kind: 'expenses',
            filters: { from: input.from, to: input.to, status, profile: input.profile },
            status: 'DONE',
            rowCount: lines.length - 1,
            fileName,
            createdBy: auth.userId,
            finishedAt: new Date(),
          },
        });
        const f = await this.files.storeSystemFile(tx, auth.tenantId, auth.userId, {
          purpose: 'EXPORT',
          parent: { type: 'export_job', id: jobId },
          fileName,
          mime: 'text/csv',
          body: Buffer.from(lines.join('\n'), 'utf8'),
        });
        const ids = claims.map((c) => c.id);
        const exp = await tx.expenseExport.create({
          data: {
            tenantId: auth.tenantId,
            exportJobId: jobId,
            claimIds: ids,
            profile: input.profile,
            format: input.format,
            markExported: input.markExported,
            createdBy: auth.userId,
          },
        });
        if (input.markExported && ids.length) {
          // review M1: claims are marked once (a re-export with includeExported keeps the first export time)
          const marked = await tx.$queryRaw<{ id: string }[]>`
            UPDATE expense_claims SET exported_at = now(), version = version + 1, updated_at = now()
             WHERE id = ANY(${ids}::uuid[]) AND exported_at IS NULL RETURNING id::text`;
          await tx.expenseClaimHistory.createMany({
            data: marked.map(({ id }) => ({
              tenantId: auth.tenantId,
              claimId: id,
              kind: 'EXPORTED',
              data: { exportId: exp.id, profile: input.profile },
              actorUserId: auth.userId,
              source: 'WEB',
            })),
          });
        }
        await this.outbox.enqueue(tx, {
          tenantId: auth.tenantId,
          aggregateType: 'expense_export',
          aggregateId: exp.id,
          eventType: 'expense.exported',
          payload: { exportId: exp.id, claimIds: ids, profile: input.profile },
        });
        await this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'expense.exported',
          entity: 'export_job',
          entityId: jobId,
          after: {
            from: input.from,
            to: input.to,
            status,
            profile: input.profile,
            claims: ids.length,
            rows: job.rowCount,
          },
        });
        return {
          id: exp.id,
          exportJobId: jobId,
          status: job.status,
          profile: exp.profile,
          format: exp.format,
          rowCount: job.rowCount,
          claimCount: ids.length,
          fileId: f.id,
          fileName,
          markExported: exp.markExported,
          createdBy: { id: auth.userId, name: null },
          createdAt: exp.createdAt.toISOString(),
        };
      },
      { timeoutMs: 120_000 },
    );
  }

  async exports(auth: AuthContext, q: In<typeof ExpenseExportsQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      // SEC9-L2: below ORG scope of exp.claim.export only my own exports
      const where = this.scope.grantOf(PERM.expClaimExport).scope === 'ORG' ? {} : { createdBy: auth.userId };
      const [rows, total] = await Promise.all([
        tx.expenseExport.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.expenseExport.count({ where }),
      ]);
      const jobs = new Map(
        (await tx.exportJob.findMany({ where: { id: { in: rows.map((r) => r.exportJobId) } } })).map((j) => [j.id, j]),
      );
      const fileRows = rows.length
        ? await tx.fileMetadata.findMany({
            where: { parentType: 'export_job', parentId: { in: rows.map((r) => r.exportJobId) }, deletedAt: null },
            select: { id: true, parentId: true },
          })
        : [];
      const users = new Map(
        (
          await tx.user.findMany({
            where: { id: { in: rows.map((r) => r.createdBy).filter((x): x is string => !!x) } },
            select: { id: true, name: true },
          })
        ).map((u) => [u.id, u.name]),
      );
      return paged(
        rows.map((r) => {
          const j = jobs.get(r.exportJobId);
          return {
            id: r.id,
            exportJobId: r.exportJobId,
            status: j?.status ?? 'DONE',
            profile: r.profile,
            format: r.format,
            rowCount: j?.rowCount ?? 0,
            claimCount: r.claimIds.length,
            fileId: fileRows.find((f) => f.parentId === r.exportJobId)?.id ?? null,
            fileName: j?.fileName ?? null,
            markExported: r.markExported,
            createdBy: r.createdBy ? { id: r.createdBy, name: users.get(r.createdBy) ?? null } : null,
            createdAt: r.createdAt.toISOString(),
          };
        }),
        q.page,
        q.pageSize,
        total,
      );
    });
  }
}
