import { Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import { addDays, dateToDay, dayToDate, todayIn } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { TemplateBundle } from '../contracts/tenants.js';
import { Prisma } from '../generated/prisma/client.js';
import type { JobContext, ScheduledJob } from '../jobs/scheduled-job.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { provisionTrees } from './hierarchy-provision.js';
import {
  bumpAnchorsAbove,
  bumpUsers,
  closureCheck,
  closureRebuildTree,
  lockHierarchy,
  recomputeReportsTo,
} from './hierarchy-sql.js';

/** Nodes per transaction when the closure history of nodes is rebuilt (each block well under a second). */
const HISTORY_REPAIR_BLOCK = 500;
/** Longest catch-up window of one run (a tree untouched for longer is processed from this many days back). */
const MAX_CATCH_UP_DAYS = 366;
/** Restructure previews are single-use and valid 15 min; used / expired ones are purged after a day (audit L6). */
const PREVIEW_RETENTION_MS = 24 * 3600 * 1000;

/**
 * Hierarchy maintenance (in-process scheduler until Redis / BullMQ — GAPS), HOURLY so every organization is handled
 * soon after ITS local midnight (code review M2). Per organization, under the organization-wide hierarchy lock that
 * every structural write takes (code review H2 / M4):
 *  - organizations without trees (onboarded by older code) get them from their template (M5f);
 *  - EXITED people's open / future placements end (decision 2026-12-15, L11);
 *  - per tree, the dated assignment changes of every day since the tree's `processed_through` marker up to the
 *    organization's today take effect (catch-up after missed runs, L5): sync cursors of the people concerned and of
 *    everyone above their nodes are re-bound (scope_version);
 *  - closure integrity check per tree; a broken closure is rebuilt, the tree version bumped with a history row, the
 *    tree's people re-bound and the repair audited (actor null = system); orphans are audited and logged (L6);
 *  - derived reports_to recomputed (always for the organization's REAL today: it is current data, a manual asOf only
 *    selects the catch-up window end);
 *  - stale restructure previews purged.
 */
@Injectable()
export class HierarchyMaintenanceJob implements ScheduledJob {
  readonly key = 'hierarchy.maintenance';
  readonly description = 'Dated hierarchy assignments take effect; closure integrity check and rebuild';
  readonly runAt = '00:00';
  readonly repeatEveryMinutes = 60;

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async run(ctx: JobContext) {
    const tenants = await this.prisma.client.tenant.findMany({
      where: { status: { not: 'ARCHIVED' }, ...(ctx.tenantId ? { id: ctx.tenantId } : {}) },
      select: { id: true, timezone: true, templateKey: true, maxHierarchyLevels: true },
    });
    const totals = {
      failed: 0,
      rebuilt: 0,
      reportsToChanged: 0,
      daysProcessed: 0,
      provisioned: 0,
      exitedClosed: 0,
      historyRepairedNodes: 0,
    };
    // statistics of the hierarchy tables refreshed when they drifted, in a statement of its own (not in a transaction
    // that also writes: ANALYZE keeps its lock to the end of its transaction)
    await this.prisma.client.$queryRaw`SELECT hierarchy_closure_analyze()`;
    for (const t of tenants) {
      try {
        const bundle = await this.templateOf(t.templateKey);
        await this.prisma.withTenant(t.id, (tx) => this.runTenant(tx, t, bundle, ctx, totals), { timeoutMs: 300_000 });
        totals.historyRepairedNodes += await this.closureHistoryCheck(t.id);
      } catch (err) {
        totals.failed++;
        logger.error({ err, tenantId: t.id }, 'hierarchy maintenance failed for organization');
      }
    }
    return { organizations: tenants.length, attempted: tenants.length, ...totals };
  }

  /**
   * Closure history = live closure today, per tree whose fill is done (PHASE11_CONTRACT §13.B2): a server of the
   * version before B2 that ran during or after the fill moved nodes without writing closure history. The open rows
   * are compared with the live closure in a read-only transaction; the history of the nodes that differ is rebuilt
   * from the structure history (which that version did write), in blocks of their own under the hierarchy lock.
   * Returns the number of nodes rebuilt.
   */
  private async closureHistoryCheck(tenantId: string): Promise<number> {
    const off = await this.prisma.withTenant(
      tenantId,
      (tx) =>
        tx.$queryRaw<{ tree_key: string; id: string }[]>`
        WITH done AS (
          SELECT t.key FROM hierarchy_trees t
           WHERE NOT EXISTS (SELECT 1 FROM hierarchy_closure_history_fill f
                              WHERE f.tree_key = t.key AND f.done_at IS NULL)
        ), live AS (
          SELECT c.tree_key, c.ancestor_id, c.descendant_id, c.depth FROM hierarchy_closure c
           WHERE c.tree_key IN (SELECT key FROM done)
        ), open AS (
          SELECT o.tree_key, o.ancestor_id, o.descendant_id, o.depth FROM hierarchy_closure_history o
           WHERE o.valid_to IS NULL AND o.tree_key IN (SELECT key FROM done)
        )
        SELECT DISTINCT tree_key, descendant_id::text AS id
          FROM ((SELECT * FROM live EXCEPT SELECT * FROM open) UNION ALL (SELECT * FROM open EXCEPT SELECT * FROM live)) d`,
    );
    if (!off.length) return 0;
    logger.warn({ tenantId, nodes: off.length }, 'closure history differs from the live closure: rebuilt');
    const byTree = new Map<string, string[]>();
    for (const r of off) byTree.set(r.tree_key, [...(byTree.get(r.tree_key) ?? []), r.id]);
    for (const [treeKey, ids] of byTree)
      for (let i = 0; i < ids.length; i += HISTORY_REPAIR_BLOCK) {
        const block = ids.slice(i, i + HISTORY_REPAIR_BLOCK);
        await this.prisma.withTenant(tenantId, async (tx) => {
          await lockHierarchy(tx, tenantId);
          await tx.$queryRaw`SELECT hierarchy_closure_history_rebuild(${treeKey}, NULL, ${block}::uuid[])`;
        });
      }
    return off.length;
  }

  private async templateOf(key: string | null): Promise<TemplateBundle | null> {
    if (!key) return null;
    const row = await this.prisma.client.tenantTemplate.findUnique({ where: { key } });
    const parsed = row ? TemplateBundle.safeParse(row.bundle) : null;
    return parsed?.success ? parsed.data : null;
  }

  private async runTenant(
    tx: Tx,
    t: { id: string; timezone: string; maxHierarchyLevels: number | null },
    bundle: TemplateBundle | null,
    ctx: JobContext,
    totals: Record<'rebuilt' | 'reportsToChanged' | 'daysProcessed' | 'provisioned' | 'exitedClosed', number>,
  ) {
    await lockHierarchy(tx, t.id);
    const realToday = todayIn(t.timezone);
    const today = ctx.asOfFixed && ctx.asOf < realToday ? ctx.asOf : realToday;

    // Organizations onboarded between the Phase 5 migration and the deploy have no trees (code review M5f).
    if (!(await tx.hierarchyTree.count())) {
      const quotas = await tx.tenantHierarchyQuota.findMany();
      totals.provisioned += await provisionTrees(tx, t.id, {
        maxLevels: t.maxHierarchyLevels ?? 50,
        templateLevels: bundle?.hierarchyLevels ?? [],
        quotas,
        trees: bundle?.hierarchyTrees ?? [],
        levelFallbackLabels: bundle?.hierarchyLevelFallbackLabels ?? {},
      });
    }

    // People who left keep no current / future placement.
    const exited = await tx.$queryRaw<{ id: string; user_id: string; node_id: string; tree_key: string }[]>`
      UPDATE node_user_assignments a
         SET effective_to = GREATEST(a.effective_from - 1, ${realToday}::date - 1), end_reason = 'Person exited',
             version = a.version + 1, updated_at = now()
        FROM users u
       WHERE u.id = a.user_id AND u.status = 'EXITED'
         AND (a.effective_to IS NULL OR a.effective_to >= ${realToday}::date)
      RETURNING a.id::text, a.user_id::text, a.node_id::text, a.tree_key`;
    totals.exitedClosed += exited.length;

    for (const tree of await tx.hierarchyTree.findMany({ select: { key: true, processedThrough: true } })) {
      const last = tree.processedThrough ? dateToDay(tree.processedThrough) : addDays(today, -1);
      const start = last < addDays(today, -MAX_CATCH_UP_DAYS) ? addDays(today, -MAX_CATCH_UP_DAYS) : last;
      if (start < today) {
        // Days (start, today]: rows starting on one of them, or ending the day before one of them.
        const changed = Prisma.sql`SELECT a.user_id FROM node_user_assignments a WHERE a.tree_key = ${tree.key}
          AND ((a.effective_from > ${start}::date AND a.effective_from <= ${today}::date)
            OR (a.effective_to >= ${start}::date AND a.effective_to < ${today}::date))`;
        await bumpUsers(tx, changed);
        await bumpAnchorsAbove(
          tx,
          tree.key,
          Prisma.sql`SELECT a.node_id FROM node_user_assignments a WHERE a.tree_key = ${tree.key}
            AND ((a.effective_from > ${start}::date AND a.effective_from <= ${today}::date)
              OR (a.effective_to >= ${start}::date AND a.effective_to < ${today}::date))`,
        );
        totals.daysProcessed += Math.round((Date.parse(today) - Date.parse(start)) / 86_400_000);
      }
      const treeExited = exited.filter((e) => e.tree_key === tree.key);
      if (treeExited.length) {
        await bumpAnchorsAbove(tx, tree.key, Prisma.sql`SELECT unnest(${treeExited.map((e) => e.node_id)}::uuid[])`);
        await this.treeVersion(tx, t.id, tree.key, 'assignment.exited_closed', 'Placements of people who left ended', {
          assignments: treeExited.length,
        });
      }
      const c = await closureCheck(tx, tree.key);
      if (c.missingRows + c.extraRows + c.wrongDepth > 0) {
        await closureRebuildTree(tx, t.id, tree.key);
        await bumpUsers(
          tx,
          Prisma.sql`SELECT DISTINCT a.user_id FROM node_user_assignments a WHERE a.tree_key = ${tree.key}`,
        );
        const version = await this.treeVersion(tx, t.id, tree.key, 'closure.rebuilt', 'Nightly closure rebuild', {
          ...c,
        });
        await this.audit.record(tx, {
          tenantId: t.id,
          actorUserId: null,
          action: 'hierarchy.closure.rebuilt',
          entity: 'hierarchy_tree',
          entityId: tree.key,
          before: c,
          reason: 'Nightly integrity check found a broken closure',
          metadata: { treeKey: tree.key, treeVersion: version, sensitive: true },
        });
        totals.rebuilt++;
      }
      if (c.orphans > 0) {
        logger.warn({ tenantId: t.id, treeKey: tree.key, orphans: c.orphans }, 'hierarchy orphans found');
        await this.audit.record(tx, {
          tenantId: t.id,
          actorUserId: null,
          action: 'hierarchy.integrity.orphans',
          entity: 'hierarchy_tree',
          entityId: tree.key,
          after: c,
          reason: 'Nightly integrity check found orphan nodes (repair in the tree builder)',
          metadata: { treeKey: tree.key },
        });
      }
      if (!tree.processedThrough || dateToDay(tree.processedThrough) < today) {
        await tx.hierarchyTree.update({
          where: { tenantId_key: { tenantId: t.id, key: tree.key } },
          data: { processedThrough: dayToDate(today) },
        });
      }
    }
    totals.reportsToChanged += await recomputeReportsTo(tx);
    await tx.restructurePreview.deleteMany({
      where: {
        OR: [{ usedAt: { not: null } }, { expiresAt: { lt: new Date() } }],
        createdAt: { lt: new Date(Date.now() - PREVIEW_RETENTION_MS) },
      },
    });
  }

  /** System change of a tree: version + history row (actor null). Returns the new version. */
  private async treeVersion(
    tx: Tx,
    tenantId: string,
    treeKey: string,
    action: string,
    summary: string,
    params: Record<string, unknown>,
  ): Promise<number> {
    const tree = await tx.hierarchyTree.update({
      where: { tenantId_key: { tenantId, key: treeKey } },
      data: { version: { increment: 1 } },
    });
    await tx.hierarchyVersion.create({
      data: { tenantId, treeKey, version: tree.version, action, summary, params: params as Prisma.InputJsonValue },
    });
    await tx.tenant.update({
      where: { id: tenantId },
      data: { authzVersion: { increment: 1 }, configVersion: { increment: 1 } },
    });
    return tree.version;
  }
}
