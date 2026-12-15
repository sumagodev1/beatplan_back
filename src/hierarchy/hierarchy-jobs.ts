import { Injectable } from '@nestjs/common';
import { addDays, todayIn } from '../common/dates.js';
import { logger } from '../common/logging/logger.js';
import { Prisma } from '../generated/prisma/client.js';
import type { JobContext, ScheduledJob } from '../jobs/scheduled-job.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { bumpAnchorsAbove, bumpUsers, closureCheck, closureRebuildTree, recomputeReportsTo } from './hierarchy-sql.js';

/**
 * Nightly hierarchy maintenance (in-process scheduler until Redis / BullMQ — GAPS). Per organization:
 *  - dated assignments that start today / ended yesterday take effect: derived reports_to recomputed, sync cursors of
 *    the people concerned and of everyone above their nodes re-bound (scope_version);
 *  - closure integrity check per tree; a broken closure is rebuilt in SQL (the "closure rebuild job", PHASE5 §2) and
 *    audited (actor null = system).
 */
@Injectable()
export class HierarchyMaintenanceJob implements ScheduledJob {
  readonly key = 'hierarchy.maintenance';
  readonly description = 'Dated hierarchy assignments take effect; closure integrity check and rebuild';
  readonly runAt = '00:10';

  constructor(private readonly prisma: PrismaService) {}

  async run(ctx: JobContext) {
    const tenants = await this.prisma.client.tenant.findMany({
      where: { status: { not: 'ARCHIVED' }, ...(ctx.tenantId ? { id: ctx.tenantId } : {}) },
      select: { id: true, timezone: true },
    });
    let failed = 0;
    let rebuilt = 0;
    let reportsToChanged = 0;
    for (const t of tenants) {
      try {
        await this.prisma.withTenant(
          t.id,
          async (tx) => {
            const today = ctx.asOfFixed ? ctx.asOf : todayIn(t.timezone);
            const yesterday = addDays(today, -1);
            const changed = Prisma.sql`SELECT a.user_id FROM node_user_assignments a
              WHERE a.effective_from = ${today}::date OR a.effective_to = ${yesterday}::date`;
            await bumpUsers(tx, changed);
            for (const tree of await tx.hierarchyTree.findMany({ select: { key: true } })) {
              await bumpAnchorsAbove(
                tx,
                tree.key,
                Prisma.sql`SELECT a.node_id FROM node_user_assignments a WHERE a.tree_key = ${tree.key}
                  AND (a.effective_from = ${today}::date OR a.effective_to = ${yesterday}::date)`,
              );
              const c = await closureCheck(tx, tree.key);
              if (c.missingRows + c.extraRows + c.wrongDepth > 0) {
                await closureRebuildTree(tx, t.id, tree.key);
                await tx.auditLog.create({
                  data: {
                    tenantId: t.id,
                    action: 'hierarchy.closure.rebuilt',
                    entity: 'hierarchy_tree',
                    entityId: tree.key,
                    reason: 'Nightly integrity check found a broken closure',
                    before: c,
                  },
                });
                rebuilt++;
              }
            }
            reportsToChanged += await recomputeReportsTo(tx);
          },
          { timeoutMs: 300_000 },
        );
      } catch (err) {
        failed++;
        logger.error({ err, tenantId: t.id }, 'hierarchy maintenance failed for organization');
      }
    }
    return { organizations: tenants.length, attempted: tenants.length, failed, rebuilt, reportsToChanged };
  }
}
