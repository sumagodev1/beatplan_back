import { Injectable } from '@nestjs/common';
import { logger } from '../common/logging/logger.js';
import type { JobContext, ScheduledJob } from '../jobs/scheduled-job.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ApprovalsService } from './approvals.service.js';

/**
 * Approvals maintenance (PHASE6_CONTRACT §5, in-process scheduler until BullMQ — GAPS), every 15 minutes, per
 * organization under its advisory lock, in short per-request transactions (RLS; hierarchy_today() = the
 * organization's local day): consumes
 * `hierarchy.nodes_removed`, re-routes approvers who were deactivated / exited / transferred or lost the permission or
 * scope, adds delegates whose period started, sends due reminders and escalates steps past their SLA. Idempotent: a
 * repeated or missed run never sends a reminder twice or escalates twice in one SLA period.
 */
@Injectable()
export class ApprovalsMaintenanceJob implements ScheduledJob {
  readonly key = 'approvals.maintenance';
  readonly description = 'Approval reminders, SLA escalation, re-routing (people changes, removed nodes), delegations';
  readonly runAt = '00:00';
  readonly repeatEveryMinutes = 15;

  constructor(
    private readonly prisma: PrismaService,
    private readonly approvals: ApprovalsService,
  ) {}

  async run(ctx: JobContext) {
    const tenants = await this.prisma.client.tenant.findMany({
      where: { status: { not: 'ARCHIVED' }, ...(ctx.tenantId ? { id: ctx.tenantId } : {}) },
      select: { id: true },
    });
    const totals = {
      failed: 0,
      skipped: 0,
      reminders: 0,
      escalated: 0,
      rerouted: 0,
      nodeEvents: 0,
      delegatesAdded: 0,
      cancelled: 0,
    };
    let attempted = 0;
    for (const t of tenants) {
      attempted++;
      try {
        // One pass per organization at a time (H7): the advisory lock is held by this (otherwise idle) transaction
        // while the work runs in short transactions of its own; a second runner skips the organization.
        await this.prisma.withTenant(
          t.id,
          async (lockTx) => {
            const [got] = await lockTx.$queryRaw<{ ok: boolean }[]>`
              SELECT pg_try_advisory_xact_lock(hashtext(${`approvals.maintenance:${t.id}`})) AS ok`;
            if (!got?.ok) {
              totals.skipped++;
              return;
            }
            const r = await this.approvals.maintainTenant(t.id);
            totals.reminders += r.reminders;
            totals.escalated += r.escalated;
            totals.rerouted += r.rerouted;
            totals.nodeEvents += r.nodeEvents;
            totals.delegatesAdded += r.delegatesAdded;
            totals.cancelled += r.cancelled;
          },
          { timeoutMs: 600_000 },
        );
      } catch (err) {
        totals.failed++;
        logger.error({ err, tenantId: t.id }, 'approvals maintenance failed for organization');
      }
    }
    return { organizations: tenants.length, attempted, ...totals };
  }
}
