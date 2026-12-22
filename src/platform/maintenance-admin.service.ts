import { Optional } from '@nestjs/common';
import { PlatformNotifier } from '../notifications/platform-notifier.js';
import { Injectable } from '@nestjs/common';
import { AppVersionService } from '../app-config/app-version.service.js';
import { isWindowActive } from '../app-config/maintenance.js';
import { LanguageLabels } from '../contracts/common.js';
import type { MaintenanceEnableRequest } from '../contracts/platform.js';
import { AppError } from '../common/errors/app-error.js';
import type { MaintenanceWindow, Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PlatformAuditService } from './platform-audit.service.js';

type PTx = Prisma.TransactionClient;

export function windowRow(w: MaintenanceWindow, now = new Date()) {
  const message = LanguageLabels.safeParse(w.message);
  return {
    id: w.id,
    scope: w.scope,
    tenantId: w.tenantId,
    platforms: w.platforms as ('android' | 'ios' | 'web')[],
    message: message.success ? message.data : {},
    startsAt: w.startsAt.toISOString(),
    endsAt: w.endsAt?.toISOString() ?? null,
    allowLogin: w.allowLogin,
    active: isWindowActive(w, now),
    disabledAt: w.disabledAt?.toISOString() ?? null,
    createdAt: w.createdAt.toISOString(),
  };
}

/** Global or tenant-scoped maintenance windows (S04-137..141). Every change is audited and bumps configurationVersion. */
@Injectable()
export class MaintenanceAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
    private readonly versions: AppVersionService,
    @Optional() private readonly notifier?: PlatformNotifier,
  ) {}

  async list() {
    const rows = await this.prisma.client.maintenanceWindow.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
    const now = new Date();
    return rows.map((w) => windowRow(w, now));
  }

  /** Configuration changed → every platform's configurationVersion moves so apps re-fetch app-config. */
  private bumpConfiguration(tx: PTx) {
    return tx.appVersion.updateMany({ data: { configurationVersion: { increment: 1 } } });
  }

  async enable(input: MaintenanceEnableRequest, actorId: string) {
    if (input.tenantId) {
      const tenant = await this.prisma.client.tenant.findUnique({ where: { id: input.tenantId } });
      if (!tenant) throw new AppError('NOT_FOUND', 'Organization not found');
    }
    const result = await this.prisma.client.$transaction(async (tx) => {
      const w = await tx.maintenanceWindow.create({
        data: {
          scope: input.scope,
          tenantId: input.scope === 'TENANT' ? (input.tenantId ?? null) : null,
          platforms: [...new Set(input.platforms)],
          message: input.message,
          startsAt: new Date(input.startsAt),
          endsAt: input.endsAt ? new Date(input.endsAt) : null,
          allowLogin: input.allowLogin,
          createdBy: actorId,
        },
      });
      await this.bumpConfiguration(tx);
      const out = windowRow(w);
      await this.audit.record(tx, {
        action: 'platform.maintenance.enabled',
        entity: 'maintenance_window',
        entityId: w.id,
        tenantId: w.tenantId,
        after: out,
        reason: input.reason,
      });
      return out;
    });
    this.versions.clearCache();
    await this.notifier?.fanOut(
      'platform.maintenance',
      { message: input.message },
      result.tenantId ?? null,
      `maintenance:${result.id}`,
    );
    return result;
  }

  async disable(id: string, actorId: string, reason: string) {
    const result = await this.prisma.client.$transaction(async (tx) => {
      const w = await tx.maintenanceWindow.findUnique({ where: { id } });
      if (!w) throw new AppError('NOT_FOUND', 'Maintenance window not found');
      if (w.disabledAt) return windowRow(w);
      const updated = await tx.maintenanceWindow.update({
        where: { id },
        data: { disabledAt: new Date(), disabledBy: actorId },
      });
      await this.bumpConfiguration(tx);
      const out = windowRow(updated);
      await this.audit.record(tx, {
        action: 'platform.maintenance.disabled',
        entity: 'maintenance_window',
        entityId: id,
        tenantId: w.tenantId,
        before: windowRow(w),
        after: out,
        reason,
      });
      return out;
    });
    this.versions.clearCache();
    return result;
  }
}
