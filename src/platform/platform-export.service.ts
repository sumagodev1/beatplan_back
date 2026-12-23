import { Inject, Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { todayIn } from '../common/dates.js';
import { type CsvCell, sendCsv, toCsv } from '../common/export/csv.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PlatformAuditService } from './platform-audit.service.js';

/**
 * CSV exports of the Super Admin console (close-out E8): UTF-8 with BOM, at most EXPORT_MAX_ROWS rows (the caller
 * checks before loading), and every export is platform-audited as `platform.export` (what, filters, row count).
 */
@Injectable()
export class PlatformExportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get maxRows(): number {
    return this.config.EXPORT_MAX_ROWS;
  }

  async send(
    res: Response,
    e: { actorId: string; export: string; filters: Record<string, unknown>; headers: string[]; rows: CsvCell[][] },
  ): Promise<void> {
    const filters = Object.fromEntries(Object.entries(e.filters).filter(([, v]) => v !== undefined));
    await this.prisma.client.$transaction((tx) =>
      this.audit.record(tx, {
        actorPlatformUserId: e.actorId,
        action: 'platform.export',
        entity: 'export',
        entityId: e.export,
        tenantId: typeof filters.tenantId === 'string' ? filters.tenantId : null,
        metadata: { export: e.export, rows: e.rows.length, filters },
      }),
    );
    // platform exports: the platform's day (JOBS_TIMEZONE, as the platform reports), not the UTC date
    const day = todayIn(this.config.JOBS_TIMEZONE);
    sendCsv(res, `${e.export}-${day}.csv`, toCsv(e.headers, e.rows));
  }
}
