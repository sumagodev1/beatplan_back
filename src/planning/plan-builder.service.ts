import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { addDays, dateToDay, daysBetween } from '../common/dates.js';
import { AppError, invalid } from '../common/errors/app-error.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import type {
  PlanCandidatesQuery,
  PlanCopyRequest,
  PlanRecurrenceCreateRequest,
  PlanRecurrencesQuery,
  PlanRecurrenceUpdateRequest,
  PlanTemplateApplyRequest,
  PlanTemplateCreateRequest,
  PlanTemplatesQuery,
  PlanTemplateUpdateRequest,
} from '../contracts/planning.js';
import { customerActiveSql, onUsersBeatSql } from '../beats/beat-records.js';
import { Prisma, type PlanRecurrence, type PlanTemplate } from '../generated/prisma/client.js';
import { isoWeekday } from '../org-setup/org-setup.service.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { type Candidate, placeCandidates, recurrenceDays, type Skip } from './generation-rules.js';
import { eachDay } from './period-math.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { masterIssues, masterValues } from './planning-masters.js';
import { type Authz, capacityOf, type PlanCtx, PlanStore, type PlanWithPeriod, versionConflict } from './plan-store.js';
import { LIVE_ITEM_STATES, PlansService } from './plans.service.js';

type In<T extends z.ZodType> = z.output<T>;
type TemplateItem = {
  weekday: number;
  customerId: string;
  sequence?: number | null;
  purposeCode?: string | null;
  priorityCode?: string | null;
  timeFrom?: string | null;
  timeTo?: string | null;
  expectedOutcome?: string | null;
};

/** Ray casting: is (x, y) inside the polygon [[x, y], …]? */
export function inPolygon(x: number, y: number, poly: readonly (readonly [number, number])[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

const templateNotFound = () => new AppError('NOT_FOUND', 'Plan template not found');
const recurrenceNotFound = () => new AppError('NOT_FOUND', 'Recurrence not found');

/**
 * Plan builder support (PHASE8_CONTRACT §2 / §11.2): customer candidates (filters, bbox, lasso, due), copy from another
 * weekly plan, templates (save / apply by weekday), recurrences (used by weekly generation). Additions that would
 * break the planning rules are skipped with a reason, never silently dropped.
 */
@Injectable()
export class PlanBuilderService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly store: PlanStore,
    private readonly plans: PlansService,
    private readonly generation: PlanGenerationService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
  ) {}

  // ───────────────────────────── candidates ─────────────────────────────

  async candidates(auth: AuthContext, planId: string, q: In<typeof PlanCandidatesQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.planEdit, PERM.planCreate, PERM.planView]);
      const plan = await this.store.load(tx, c, planId);
      const from = dateToDay(plan.period.startDate);
      const to = dateToDay(plan.period.endDate);
      const day = q.date ?? from;
      const owner = plan.ownerUserId;
      const custVisible = this.store.scope.visible(auth, [PERM.customerView, PERM.planEdit, PERM.planCreate], 'any');
      const conds: Prisma.Sql[] = [Prisma.sql`c.deleted_at IS NULL`, customerActiveSql(Prisma.sql`c`)];
      const ownerBeat = owner
        ? Prisma.sql`EXISTS (SELECT 1 FROM generate_series(${from}::date, ${to}::date, interval '1 day') g(d)
             WHERE ${onUsersBeatSql(Prisma.sql`c.id`, owner, Prisma.sql`g.d::date`)})`
        : Prisma.sql`FALSE`;
      conds.push(
        Prisma.sql`(${this.store.scope.customerSql(custVisible, 'c')}
          ${owner ? Prisma.sql`OR c.assigned_user_id = ${owner}::uuid OR ${ownerBeat}` : Prisma.empty})`,
      );
      if (q.q) {
        const like = `%${q.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
        conds.push(Prisma.sql`(c.name ILIKE ${like} OR c.code ILIKE ${like})`);
      }
      if (q.beatId)
        conds.push(
          Prisma.sql`c.id IN (SELECT bc.customer_id FROM beat_customers bc WHERE bc.beat_id = ${q.beatId}::uuid)`,
        );
      if (q.territoryNodeId)
        conds.push(Prisma.sql`c.territory_node_id IN (SELECT h.descendant_id FROM hierarchy_closure h
          WHERE h.ancestor_id = ${q.territoryNodeId}::uuid)`);
      if (q.category) conds.push(Prisma.sql`c.category = ${q.category}`);
      if (q.customerClass) conds.push(Prisma.sql`c.customer_class = ${q.customerClass}`);
      let poly: [number, number][] | null = null;
      let box: number[] | null = q.bbox ? q.bbox.split(',').map(Number) : null;
      if (q.polygon) {
        poly = q.polygon.split(';').map((p) => p.split(',').map(Number) as [number, number]);
        const xs = poly.map((p) => p[0]);
        const ys = poly.map((p) => p[1]);
        box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
      }
      if (box) conds.push(Prisma.sql`c.lng BETWEEN ${box[0]} AND ${box[2]} AND c.lat BETWEEN ${box[1]} AND ${box[3]}`);
      const rows = await tx.$queryRaw<
        {
          id: string;
          code: string | null;
          name: string;
          lat: number | null;
          lng: number | null;
          category: string | null;
          customer_class: string | null;
          territory_node_id: string | null;
          every_days: number | null;
          visit_frequency: string | null;
          beat_ids: string[] | null;
          last_visit: Date | null;
          planned: Date[] | null;
        }[]
      >`
        SELECT c.id::text, c.code, c.name, c.lat, c.lng, c.category, c.customer_class, c.territory_node_id::text,
               c.visit_every_days AS every_days, c.visit_frequency,
               (SELECT array_agg(DISTINCT bc.beat_id::text) FROM beat_customers bc JOIN beats b ON b.id = bc.beat_id
                 WHERE bc.customer_id = c.id AND b.deleted_at IS NULL AND b.active) AS beat_ids,
               (SELECT max(v.planned_date) FROM visits v WHERE v.customer_id = c.id AND v.deleted_at IS NULL
                   AND v.completed_at IS NOT NULL) AS last_visit,
               (SELECT array_agg(DISTINCT i.date ORDER BY i.date) FROM plan_items i
                 WHERE i.plan_id = ${plan.id}::uuid AND i.customer_id = c.id AND i.deleted_at IS NULL
                   AND i.state = ANY(${LIVE_ITEM_STATES}::text[]) AND i.date IS NOT NULL) AS planned
          FROM customers c WHERE ${Prisma.join(conds, ' AND ')}
         ORDER BY c.name, c.id
         LIMIT 5000`;
      const freq = await masterValues(tx, 'visit_frequency');
      const classes = await masterValues(tx, 'customer_class');
      const everyOf = (code: string | null | undefined): number | null => {
        const n = code ? Number(freq.get(code)?.metadata.everyNDays) : NaN;
        return Number.isFinite(n) && n > 0 ? n : null;
      };
      let out = rows.map((r) => {
        const classFreq = r.customer_class
          ? (classes.get(r.customer_class)?.metadata.visitFrequency as string | undefined)
          : undefined;
        const every =
          (r.every_days && r.every_days > 0 ? r.every_days : null) ?? everyOf(r.visit_frequency) ?? everyOf(classFreq);
        const last = r.last_visit ? dateToDay(r.last_visit) : null;
        const next = last && every ? addDays(last, every) : null;
        return {
          customerId: r.id,
          code: r.code,
          name: r.name,
          lat: r.lat,
          lng: r.lng,
          category: r.category,
          customerClass: r.customer_class,
          territoryNodeId: r.territory_node_id,
          beatIds: r.beat_ids ?? [],
          everyNDays: every,
          lastVisitDate: last,
          nextDueDate: next,
          due: !next || next <= day,
          plannedDates: (r.planned ?? []).map((d) => dateToDay(d)),
        };
      });
      if (poly) out = out.filter((r) => r.lat != null && r.lng != null && inPolygon(r.lng, r.lat, poly));
      if (q.dueOnly === 'true') out = out.filter((r) => r.due);
      const total = out.length;
      return { items: out.slice((q.page - 1) * q.pageSize, q.page * q.pageSize), total };
    });
  }

  // ───────────────────────────── bulk add (copy / template) ─────────────────────────────

  /**
   * Adds visit candidates to an editable weekly / daily plan: outside the period, inactive, unreachable, non-working
   * day, duplicate and over-capacity rows are skipped with a reason. Returns the plan detail.
   */
  private async bulkAdd(
    auth: AuthContext,
    authz: Authz,
    planId: string,
    version: number,
    action: string,
    reason: string | null,
    build: (tx: Tx, c: PlanCtx, plan: PlanWithPeriod) => Promise<Candidate[]>,
    extra: Record<string, unknown>,
  ) {
    return this.prisma.withTenant(
      auth.tenantId,
      async (tx) => {
        const c = await this.store.ctx(tx, auth, PERM.planEdit);
        const plan = await this.store.load(tx, c, planId, true);
        if (plan.version !== version) throw versionConflict(plan.version);
        if (plan.kind === 'MONTH')
          throw invalid('Monthly plans take commitments, not visits', [{ path: 'planId', code: 'NOT_ALLOWED' }]);
        await this.plans.assertEditable(tx, c, plan);
        const from = dateToDay(plan.period.startDate);
        const to = dateToDay(plan.period.endDate);
        const start = from < c.today ? c.today : from;
        const skipped: Skip[] = [];
        const raw = await build(tx, c, plan);
        const inPeriod = raw.filter((x) => {
          const ok = x.date >= start && x.date <= to;
          if (!ok) skipped.push({ customerId: x.customerId, date: x.date, reason: 'OUTSIDE_PERIOD' });
          return ok;
        });
        const usable = await this.usable(tx, c, plan.ownerUserId, inPeriod, skipped);
        const cal = plan.ownerUserId
          ? await this.generation.calendarOf(tx, c.tenantId, plan.ownerUserId, start, to)
          : { working: new Set(eachDay(start, to)) };
        const pol = await this.store.policyOf(tx, c.tenantId, plan.ownerUserId);
        const existing = await tx.planItem.findMany({
          where: { planId: plan.id, deletedAt: null, itemType: 'VISIT', state: { in: LIVE_ITEM_STATES } },
          select: { customerId: true, date: true },
        });
        const placed = placeCandidates(usable, {
          workingDays: cal.working,
          maxPerDay: capacityOf(pol),
          allowDuplicates: !!pol.allowDuplicateVisits,
          existing: existing
            .filter((e) => e.customerId && e.date)
            .map((e) => ({ customerId: e.customerId!, date: dateToDay(e.date!) })),
        });
        skipped.push(...placed.skipped);
        await this.plans.addItemsIn(
          tx,
          c,
          plan,
          placed.placed.map((p) => ({
            itemType: 'VISIT' as const,
            customerId: p.customerId,
            beatId: p.beatId,
            date: p.date,
            sequence: null,
            purposeCode: p.purpose ?? null,
            priorityCode: p.priority ?? null,
            timeFrom: p.timeFrom ?? null,
            timeTo: p.timeTo ?? null,
            originItemId: p.originItemId ?? null,
          })),
          p0(placed.placed)?.source ?? 'MANUAL',
          { skipCheck: true },
        );
        const saved = await this.store.bump(tx, plan, version, { updatedBy: c.actorId });
        await this.store.trail(tx, c.actorId, saved, action, reason, null, {
          ...extra,
          added: placed.placed.length,
          skipped: skipped.length,
        });
        return {
          added: placed.placed.length,
          skipped,
          plan: await this.plans.detailOf(tx, c, authz, { ...saved, period: plan.period }),
        };
      },
      { timeoutMs: 60_000 },
    );
  }

  /** Active customers the owner can reach (actor's customer scope, assigned to the owner, or on the owner's beat). */
  private async usable(
    tx: Tx,
    c: PlanCtx,
    owner: string | null,
    list: Candidate[],
    skipped: Skip[],
  ): Promise<Candidate[]> {
    const custVisible = this.store.scope.visible(c.auth, [PERM.customerView, PERM.planEdit, PERM.planCreate], 'any');
    const out: Candidate[] = [];
    const cache = new Map<string, { active: boolean; reach: boolean } | null>();
    for (const x of list) {
      const k = `${x.customerId}|${x.date}`;
      if (!cache.has(k)) {
        const [row] = await tx.$queryRaw<{ active: boolean; reach: boolean }[]>`
          SELECT ${customerActiveSql(Prisma.sql`c`)} AS active,
                 (${this.store.scope.customerSql(custVisible, 'c')}
                  ${owner ? Prisma.sql`OR c.assigned_user_id = ${owner}::uuid OR ${onUsersBeatSql(Prisma.sql`c.id`, owner, x.date)}` : Prisma.empty}) AS reach
            FROM customers c WHERE c.id = ${x.customerId}::uuid AND c.deleted_at IS NULL`;
        cache.set(k, row ?? null);
      }
      const row = cache.get(k);
      if (!row || !row.reach) skipped.push({ customerId: x.customerId, date: x.date, reason: 'NOT_REACHABLE' });
      else if (!row.active) skipped.push({ customerId: x.customerId, date: x.date, reason: 'INACTIVE' });
      else out.push(x);
    }
    return out;
  }

  /** Copies the visit items of another weekly plan, same weekday (other week and / or employee). */
  async copy(auth: AuthContext, authz: Authz, planId: string, input: In<typeof PlanCopyRequest>) {
    return this.bulkAdd(
      auth,
      authz,
      planId,
      input.version,
      'COPIED',
      input.reason ?? null,
      async (tx, c, plan) => {
        if (input.sourcePlanId === plan.id)
          throw invalid('A plan cannot be copied into itself', [{ path: 'sourcePlanId', code: 'SAME_PLAN' }]);
        const src = await this.store.load(tx, c, input.sourcePlanId);
        if (src.kind !== plan.kind)
          throw invalid('Copy from a plan of the same kind', [{ path: 'sourcePlanId', code: 'KIND_MISMATCH' }]);
        const shift = daysBetween(dateToDay(src.period.startDate), dateToDay(plan.period.startDate));
        const items = await tx.planItem.findMany({
          where: { planId: src.id, deletedAt: null, itemType: 'VISIT', state: { notIn: ['CANCELLED'] } },
          orderBy: [{ date: 'asc' }, { sequence: 'asc' }],
        });
        return items
          .filter((i) => i.customerId && i.date)
          .map((i, n) => ({
            customerId: i.customerId!,
            date: addDays(dateToDay(i.date!), shift),
            rank: 1,
            sequence: i.sequence ?? n,
            source: 'COPY',
            beatId: i.beatId,
            purpose: i.purpose,
            priority: i.priority,
            timeFrom: i.timeFrom,
            timeTo: i.timeTo,
          }));
      },
      { sourcePlanId: input.sourcePlanId },
    );
  }

  async applyTemplate(auth: AuthContext, authz: Authz, planId: string, input: In<typeof PlanTemplateApplyRequest>) {
    return this.bulkAdd(
      auth,
      authz,
      planId,
      input.version,
      'TEMPLATE_APPLIED',
      null,
      async (tx, c, plan) => {
        const t = await this.loadTemplate(tx, c, input.templateId);
        const days = eachDay(dateToDay(plan.period.startDate), dateToDay(plan.period.endDate));
        return (t.items as TemplateItem[]).flatMap((it) =>
          days
            .filter((d) => isoWeekday(d) === it.weekday)
            .map((d) => ({
              customerId: it.customerId,
              date: d,
              rank: 1,
              sequence: it.sequence ?? 999,
              source: 'TEMPLATE',
              beatId: null,
              purpose: it.purposeCode ?? null,
              priority: it.priorityCode ?? null,
              timeFrom: it.timeFrom ?? null,
              timeTo: it.timeTo ?? null,
            })),
        );
      },
      { templateId: input.templateId },
    );
  }

  // ───────────────────────────── templates ─────────────────────────────

  private templateSql(c: PlanCtx, alias = 't'): Prisma.Sql {
    const a = Prisma.raw(alias);
    return Prisma.sql`(${a}.created_by = ${c.actorId}::uuid
      OR (${a}.owner_user_id IS NOT NULL AND ${this.store.scope.sql(c.visible, Prisma.sql`${a}.owner_user_id`)})
      OR (${a}.owner_user_id IS NULL AND ${a}.created_by IS NOT NULL
          AND ${this.store.scope.sql(c.visible, Prisma.sql`${a}.created_by`)}))`;
  }

  private async loadTemplate(tx: Tx, c: PlanCtx, id: string, lock = false): Promise<PlanTemplate> {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT t.id::text FROM plan_templates t WHERE t.id = ${id}::uuid AND t.deleted_at IS NULL
         AND ${this.templateSql(c)} ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    if (!row) throw templateNotFound();
    return tx.planTemplate.findUniqueOrThrow({ where: { id } });
  }

  private templateView(t: PlanTemplate) {
    const items = (Array.isArray(t.items) ? t.items : []) as TemplateItem[];
    return {
      id: t.id,
      name: t.name,
      labels: (t.labels ?? {}) as Record<string, string>,
      kind: t.kind,
      ownerUserId: t.ownerUserId,
      items,
      itemCount: items.length,
      createdBy: t.createdBy,
      version: t.version,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
    };
  }

  async listTemplates(auth: AuthContext, q: In<typeof PlanTemplatesQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.planTemplateManage, PERM.planEdit, PERM.planCreate]);
      const conds = [Prisma.sql`t.deleted_at IS NULL`, this.templateSql(c)];
      if (q.ownerUserId) conds.push(Prisma.sql`t.owner_user_id = ${q.ownerUserId}::uuid`);
      if (q.q) conds.push(Prisma.sql`t.name ILIKE ${`%${q.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`}`);
      const where = Prisma.join(conds, ' AND ');
      const [n] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM plan_templates t WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT t.id::text FROM plan_templates t WHERE ${where} ORDER BY t.name, t.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const rows = await tx.planTemplate.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
      const by = new Map(rows.map((r) => [r.id, r]));
      return { items: ids.map((r) => this.templateView(by.get(r.id)!)), total: Number(n?.n ?? 0) };
    });
  }

  private async checkTemplateItems(tx: Tx, c: PlanCtx, items: TemplateItem[]): Promise<void> {
    const issues = await masterIssues(
      tx,
      items.flatMap((i, n) => [
        { list: 'visit_purpose', code: i.purposeCode, path: `items.${n}.purposeCode` },
        { list: 'priority', code: i.priorityCode, path: `items.${n}.priorityCode` },
      ]),
    );
    // SEC8-M3 / L3: template customers must be in my customer scope (no owner yet; applying re-checks the owner)
    issues.push(
      ...(
        await this.plans.reachIssues(
          tx,
          c,
          null,
          items.map((i, n) => ({ input: { customerId: i.customerId }, path: `items.${n}`, date: c.today })),
        )
      )
        .filter((i) => i.code === 'NOT_FOUND')
        .map((i) => ({ ...i, params: i.params ?? {} })),
    );
    if (issues.length) throw invalid('Some template items are invalid', issues);
  }

  async createTemplate(auth: AuthContext, input: In<typeof PlanTemplateCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planTemplateManage);
      if (!input.items && !input.fromPlanId)
        throw invalid('Give items or a plan to copy', [{ path: 'items', code: 'REQUIRED' }]);
      if (input.ownerUserId) await this.store.scope.assertVisible(tx, c.visible, input.ownerUserId, 'Employee');
      let items: TemplateItem[] = input.items ?? [];
      let owner = input.ownerUserId ?? null;
      if (input.fromPlanId) {
        const p = await this.store.load(tx, c, input.fromPlanId);
        owner = owner ?? p.ownerUserId;
        const rows = await tx.planItem.findMany({
          where: { planId: p.id, deletedAt: null, itemType: 'VISIT', state: { notIn: ['CANCELLED'] } },
          orderBy: [{ date: 'asc' }, { sequence: 'asc' }],
        });
        items = rows
          .filter((i) => i.customerId && i.date)
          .map((i) => ({
            weekday: isoWeekday(dateToDay(i.date!)),
            customerId: i.customerId!,
            sequence: i.sequence,
            purposeCode: i.purpose,
            priorityCode: i.priority,
            timeFrom: i.timeFrom,
            timeTo: i.timeTo,
            expectedOutcome: i.expectedOutcome,
          }));
      }
      await this.checkTemplateItems(tx, c, items);
      const t = await tx.planTemplate.create({
        data: {
          tenantId: c.tenantId,
          name: input.name,
          labels: (input.labels ?? {}) as never,
          ownerUserId: owner,
          items: items as never,
          createdBy: c.actorId,
        },
      });
      await this.audit.record(tx, {
        tenantId: c.tenantId,
        actorUserId: c.actorId,
        action: 'plan_template.create',
        entity: 'plan_template',
        entityId: t.id,
        after: { name: t.name, items: items.length },
      });
      await this.outbox.enqueue(tx, {
        tenantId: c.tenantId,
        aggregateType: 'plan_template',
        aggregateId: t.id,
        eventType: 'plan_template.created',
        payload: { id: t.id },
      });
      return this.templateView(t);
    });
  }

  async updateTemplate(auth: AuthContext, id: string, input: In<typeof PlanTemplateUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planTemplateManage);
      const t = await this.loadTemplate(tx, c, id, true);
      if (t.version !== input.version) throw versionConflict(t.version, 'template');
      if (input.items) await this.checkTemplateItems(tx, c, input.items);
      const saved = await tx.planTemplate.update({
        where: { id },
        data: {
          ...(input.name ? { name: input.name } : {}),
          ...(input.labels ? { labels: input.labels as never } : {}),
          ...(input.items ? { items: input.items as never } : {}),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.audit.record(tx, {
        tenantId: c.tenantId,
        actorUserId: c.actorId,
        action: 'plan_template.update',
        entity: 'plan_template',
        entityId: id,
        before: { name: t.name, version: t.version },
        after: { name: saved.name, version: saved.version },
      });
      return this.templateView(saved);
    });
  }

  async deleteTemplate(auth: AuthContext, id: string, version: number) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planTemplateManage);
      const t = await this.loadTemplate(tx, c, id, true);
      if (t.version !== version) throw versionConflict(t.version, 'template');
      await tx.planTemplate.update({ where: { id }, data: { deletedAt: new Date(), version: { increment: 1 } } });
      await this.audit.record(tx, {
        tenantId: c.tenantId,
        actorUserId: c.actorId,
        action: 'plan_template.delete',
        entity: 'plan_template',
        entityId: id,
        before: { name: t.name },
      });
      return { id, deleted: true };
    });
  }

  // ───────────────────────────── recurrences ─────────────────────────────

  private async recurrenceView(tx: Tx, rows: PlanRecurrence[]) {
    const users = await tx.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.ownerUserId))] } },
      select: { id: true, name: true },
    });
    const custs = await tx.customer.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.customerId))] } },
      select: { id: true, name: true },
    });
    const un = new Map(users.map((u) => [u.id, u.name]));
    const cn = new Map(custs.map((u) => [u.id, u.name]));
    return rows.map((r) => ({
      id: r.id,
      ownerUserId: r.ownerUserId,
      ownerName: un.get(r.ownerUserId) ?? null,
      customerId: r.customerId,
      customerName: cn.get(r.customerId) ?? null,
      pattern: r.pattern as 'WEEKLY',
      weekday: r.weekday,
      intervalWeeks: r.intervalWeeks,
      dayOfMonth: r.dayOfMonth,
      startDate: dateToDay(r.startDate),
      endDate: r.endDate ? dateToDay(r.endDate) : null,
      purposeCode: r.purpose,
      priorityCode: r.priority,
      timeFrom: r.timeFrom,
      timeTo: r.timeTo,
      active: r.active,
      version: r.version,
    }));
  }

  private recurrenceIssues(r: {
    pattern: string;
    weekday?: number | null;
    intervalWeeks?: number | null;
    dayOfMonth?: number | null;
    startDate: string;
    endDate?: string | null;
  }) {
    const issues: { path: string; code: string; params?: Record<string, unknown> }[] = [];
    if (r.pattern !== 'MONTHLY_DAY' && !r.weekday) issues.push({ path: 'weekday', code: 'REQUIRED' });
    if (r.pattern === 'EVERY_N_WEEKS' && !r.intervalWeeks) issues.push({ path: 'intervalWeeks', code: 'REQUIRED' });
    if (r.pattern === 'MONTHLY_DAY' && !r.dayOfMonth) issues.push({ path: 'dayOfMonth', code: 'REQUIRED' });
    if (r.endDate && r.endDate < r.startDate) issues.push({ path: 'endDate', code: 'BEFORE_START' });
    // a pattern that never falls inside a year is a mistake
    if (
      !issues.length &&
      !recurrenceDays(
        {
          pattern: r.pattern as 'WEEKLY',
          weekday: r.weekday ?? null,
          intervalWeeks: r.intervalWeeks ?? null,
          dayOfMonth: r.dayOfMonth ?? null,
          startDate: r.startDate,
          endDate: r.endDate ?? null,
        },
        r.startDate,
        r.endDate && r.endDate < addDays(r.startDate, 366) ? r.endDate : addDays(r.startDate, 366),
      ).length
    )
      issues.push({ path: 'pattern', code: 'NEVER_FALLS' });
    return issues;
  }

  async listRecurrences(auth: AuthContext, q: In<typeof PlanRecurrencesQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, [PERM.planTemplateManage, PERM.planEdit, PERM.planView]);
      const conds = [Prisma.sql`r.deleted_at IS NULL`, this.store.scope.sql(c.visible, Prisma.sql`r.owner_user_id`)];
      if (q.ownerUserId) conds.push(Prisma.sql`r.owner_user_id = ${q.ownerUserId}::uuid`);
      if (q.customerId) conds.push(Prisma.sql`r.customer_id = ${q.customerId}::uuid`);
      if (q.active) conds.push(Prisma.sql`r.active = ${q.active === 'true'}`);
      const where = Prisma.join(conds, ' AND ');
      const [n] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM plan_recurrences r WHERE ${where}`;
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT r.id::text FROM plan_recurrences r WHERE ${where} ORDER BY r.start_date, r.id
         LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`;
      const rows = await tx.planRecurrence.findMany({ where: { id: { in: ids.map((r) => r.id) } } });
      const by = new Map(rows.map((r) => [r.id, r]));
      return {
        items: await this.recurrenceView(
          tx,
          ids.map((r) => by.get(r.id)!),
        ),
        total: Number(n?.n ?? 0),
      };
    });
  }

  async createRecurrence(auth: AuthContext, input: In<typeof PlanRecurrenceCreateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planTemplateManage);
      await this.store.scope.assertVisible(tx, c.visible, input.ownerUserId, 'Employee');
      const issues = this.recurrenceIssues(input);
      issues.push(
        ...(await masterIssues(tx, [
          { list: 'visit_purpose', code: input.purposeCode, path: 'purposeCode' },
          { list: 'priority', code: input.priorityCode, path: 'priorityCode' },
        ])),
      );
      // SEC8-M3: the customer must be in my customer scope or assigned to the owner (beats change over time; the
      // generation re-checks every day it places)
      issues.push(
        ...(
          await this.plans.reachIssues(
            tx,
            c,
            input.ownerUserId,
            [{ input: { customerId: input.customerId }, path: '', date: input.startDate }],
            { beats: false },
          )
        ).map((i) => ({ ...i, path: 'customerId' })),
      );
      if (issues.length) throw invalid('The recurrence is invalid', issues);
      const r = await tx.planRecurrence.create({
        data: {
          tenantId: c.tenantId,
          ownerUserId: input.ownerUserId,
          customerId: input.customerId,
          pattern: input.pattern,
          weekday: input.weekday ?? null,
          intervalWeeks: input.intervalWeeks ?? null,
          dayOfMonth: input.dayOfMonth ?? null,
          startDate: new Date(`${input.startDate}T00:00:00Z`),
          endDate: input.endDate ? new Date(`${input.endDate}T00:00:00Z`) : null,
          purpose: input.purposeCode ?? null,
          priority: input.priorityCode ?? null,
          timeFrom: input.timeFrom ?? null,
          timeTo: input.timeTo ?? null,
          createdBy: c.actorId,
        },
      });
      await this.audit.record(tx, {
        tenantId: c.tenantId,
        actorUserId: c.actorId,
        action: 'plan_recurrence.create',
        entity: 'plan_recurrence',
        entityId: r.id,
        after: { ownerUserId: r.ownerUserId, customerId: r.customerId, pattern: r.pattern },
      });
      return (await this.recurrenceView(tx, [r]))[0]!;
    });
  }

  private async loadRecurrence(tx: Tx, c: PlanCtx, id: string): Promise<PlanRecurrence> {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT r.id::text FROM plan_recurrences r WHERE r.id = ${id}::uuid AND r.deleted_at IS NULL
         AND ${this.store.scope.sql(c.visible, Prisma.sql`r.owner_user_id`)} FOR UPDATE`;
    if (!row) throw recurrenceNotFound();
    return tx.planRecurrence.findUniqueOrThrow({ where: { id } });
  }

  async updateRecurrence(auth: AuthContext, id: string, input: In<typeof PlanRecurrenceUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planTemplateManage);
      const r = await this.loadRecurrence(tx, c, id);
      if (r.version !== input.version) throw versionConflict(r.version, 'recurrence');
      const merged = {
        pattern: input.pattern ?? r.pattern,
        weekday: input.weekday !== undefined ? input.weekday : r.weekday,
        intervalWeeks: input.intervalWeeks !== undefined ? input.intervalWeeks : r.intervalWeeks,
        dayOfMonth: input.dayOfMonth !== undefined ? input.dayOfMonth : r.dayOfMonth,
        startDate: input.startDate ?? dateToDay(r.startDate),
        endDate: input.endDate !== undefined ? input.endDate : r.endDate ? dateToDay(r.endDate) : null,
      };
      const issues = this.recurrenceIssues(merged);
      issues.push(
        ...(await masterIssues(tx, [
          { list: 'visit_purpose', code: input.purposeCode, path: 'purposeCode' },
          { list: 'priority', code: input.priorityCode, path: 'priorityCode' },
        ])),
      );
      // SEC8-M3: re-checked on every update (the customer must still be reachable)
      issues.push(
        ...(
          await this.plans.reachIssues(
            tx,
            c,
            r.ownerUserId,
            [{ input: { customerId: r.customerId }, path: '', date: merged.startDate }],
            { beats: false },
          )
        ).map((i) => ({ ...i, path: 'customerId' })),
      );
      if (issues.length) throw invalid('The recurrence is invalid', issues);
      const saved = await tx.planRecurrence.update({
        where: { id },
        data: {
          pattern: merged.pattern,
          weekday: merged.weekday,
          intervalWeeks: merged.intervalWeeks,
          dayOfMonth: merged.dayOfMonth,
          startDate: new Date(`${merged.startDate}T00:00:00Z`),
          endDate: merged.endDate ? new Date(`${merged.endDate}T00:00:00Z`) : null,
          ...(input.purposeCode !== undefined ? { purpose: input.purposeCode } : {}),
          ...(input.priorityCode !== undefined ? { priority: input.priorityCode } : {}),
          ...(input.timeFrom !== undefined ? { timeFrom: input.timeFrom } : {}),
          ...(input.timeTo !== undefined ? { timeTo: input.timeTo } : {}),
          ...(input.active !== undefined ? { active: input.active } : {}),
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.audit.record(tx, {
        tenantId: c.tenantId,
        actorUserId: c.actorId,
        action: 'plan_recurrence.update',
        entity: 'plan_recurrence',
        entityId: id,
        before: { pattern: r.pattern, active: r.active, version: r.version },
        after: { pattern: saved.pattern, active: saved.active, version: saved.version },
      });
      return (await this.recurrenceView(tx, [saved]))[0]!;
    });
  }

  async deleteRecurrence(auth: AuthContext, id: string, version: number) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const c = await this.store.ctx(tx, auth, PERM.planTemplateManage);
      const r = await this.loadRecurrence(tx, c, id);
      if (r.version !== version) throw versionConflict(r.version, 'recurrence');
      await tx.planRecurrence.update({ where: { id }, data: { deletedAt: new Date(), version: { increment: 1 } } });
      await this.audit.record(tx, {
        tenantId: c.tenantId,
        actorUserId: c.actorId,
        action: 'plan_recurrence.delete',
        entity: 'plan_recurrence',
        entityId: id,
        before: { ownerUserId: r.ownerUserId, customerId: r.customerId, pattern: r.pattern },
      });
      return { id, deleted: true };
    });
  }
}

const p0 = <T>(a: T[]): T | undefined => a[0];
