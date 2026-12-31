import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserLifecycleHooks } from '../../common/lifecycle/user-lifecycle.js';
import { FilesMaintenanceJob } from '../../jobs/field-jobs.js';
import type { Tx } from '../../prisma/prisma.service.js';

/** People who left: deactivated or exited (LOCKED and SUSPENDED come back) */
const LEFT = ['INACTIVE', 'EXITED'] as const;
/** §5.4: private views of a person who left are deleted after 30 days */
export const PRIVATE_VIEWS_KEPT_DAYS = 30;

/**
 * §5.4 "When the owner leaves, shared views stay and get the owner Organization; private views are deleted after 30
 * days." The first happens in the transaction of the deactivation; the second is a retention step of the nightly
 * files maintenance (soft delete), counted from the last change of the person (never earlier than 30 days after
 * leaving, P11-B150).
 */
@Injectable()
export class ViewsLifecycle implements OnModuleInit {
  constructor(
    private readonly people: UserLifecycleHooks,
    private readonly maintenance: FilesMaintenanceJob,
  ) {}

  onModuleInit(): void {
    this.people.on(async (tx, e) => {
      if (e.change === 'DEACTIVATED') for (const userId of e.userIds) await handOver(tx, e.tenantId, userId);
    });
    this.maintenance.addStep({
      key: 'saved_views',
      order: 30,
      retention: true,
      run: async (tx, tenantId, _d, _h, now) => ({ savedViewsDeleted: await dropPrivateViews(tx, tenantId, now) }),
    });
  }
}

/** Shared views of a person who leaves go to the organization; a name taken there gets "(2)", "(3)", … */
export async function handOver(tx: Tx, tenantId: string, userId: string): Promise<number> {
  const views = await tx.savedReportView.findMany({
    where: { tenantId, ownerUserId: userId, visibility: 'SHARED', deletedAt: null },
    select: { id: true, name: true },
  });
  for (const v of views) {
    const taken = await tx.savedReportView.findMany({
      where: {
        tenantId,
        ownerUserId: null,
        deletedAt: null,
        name: { startsWith: v.name.slice(0, 110), mode: 'insensitive' },
      },
      select: { name: true },
    });
    const names = new Set(taken.map((x) => x.name.toLowerCase()));
    let name = v.name;
    for (let n = 2; names.has(name.toLowerCase()); n++) name = `${v.name.slice(0, 110)} (${n})`;
    await tx.savedReportView.update({
      where: { id: v.id },
      data: { ownerUserId: null, name, version: { increment: 1 }, updatedAt: new Date() },
    });
  }
  return views.length;
}

/** Private views of people who left more than 30 days ago (soft delete) */
export async function dropPrivateViews(tx: Tx, tenantId: string, now: Date): Promise<number> {
  const before = new Date(now.getTime() - PRIVATE_VIEWS_KEPT_DAYS * 86_400_000);
  const left = await tx.user.findMany({
    where: { tenantId, status: { in: [...LEFT] }, updatedAt: { lt: before } },
    select: { id: true },
  });
  if (!left.length) return 0;
  const r = await tx.savedReportView.updateMany({
    where: {
      tenantId,
      ownerUserId: { in: left.map((u) => u.id) },
      visibility: 'PRIVATE',
      deletedAt: null,
      isSystem: false,
    },
    data: { deletedAt: now },
  });
  return r.count;
}
