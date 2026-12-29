import { Inject, Injectable } from '@nestjs/common';
import type { Response } from 'express';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { todayIn } from '../common/dates.js';
import { assertExportSize, type CsvCell, sendCsv, toCsv } from '../common/export/csv.js';
import type { ExportCell } from '../insights/exports/table.js';
import { type ExportFormat, maxRowsOf, writerOf } from '../insights/exports/writers.js';
import {
  CODED_FILTERS,
  FILTER_LABELS,
  type ReportFile,
  type ReportLang,
  valueLabel,
} from '../saas/platform-report-files.js';
import { ORG_SETTINGS_DEFAULTS } from '../org-setup/org-defaults.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { PlatformAuditService } from './platform-audit.service.js';

const BATCH = 500;
const PLATFORM_NAME = 'Sumago Beatplan';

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
    await this.record({ ...e, rows: e.rows.length });
    // platform exports: the platform's day (JOBS_TIMEZONE, as the platform reports), not the UTC date
    const day = todayIn(this.config.JOBS_TIMEZONE);
    sendCsv(res, `${e.export}-${day}.csv`, toCsv(e.headers, e.rows));
  }

  /**
   * A report as CSV, XLSX or PDF, with the writers of the background exports (PHASE11_CONTRACT §4.4, §6.3). Made in the
   * request: the caller has checked the number of rows, and a file of that size fits into memory.
   */
  async sendReport<Row extends object>(
    res: Response,
    e: {
      actorId: string;
      export: string;
      filters: Record<string, unknown>;
      format: ExportFormat;
      lang: ReportLang;
      file: ReportFile<Row>;
      rows: readonly Row[];
    },
  ): Promise<void> {
    const writer = writerOf(e.format);
    assertExportSize(e.rows.length, maxRowsOf(writer, this.config));
    const person = await this.prisma.client.platformUser.findUnique({
      where: { id: e.actorId },
      select: { fullName: true },
    });
    const title = e.file.title[e.lang];
    const startedAt = new Date();
    const chunks: Uint8Array[] = [];
    const table = writer.create(
      {
        write: (c) => {
          chunks.push(typeof c === 'string' ? Buffer.from(c, 'utf8') : Buffer.from(c));
          return Promise.resolve();
        },
      },
      {
        title,
        columns: e.file.columns.map((c) => ({
          key: c.key,
          label: c.label[e.lang],
          type: c.type,
          ...(c.decimals === undefined ? {} : { decimals: c.decimals }),
        })),
        timeZone: this.config.JOBS_TIMEZONE,
        dateFormat: ORG_SETTINGS_DEFAULTS.dateFormat,
        timeFormat: ORG_SETTINGS_DEFAULTS.timeFormat,
        locale: e.lang,
        organization: PLATFORM_NAME,
        person: person?.fullName ?? '',
        info: Object.entries(e.filters)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => ({
            label: FILTER_LABELS[k]?.[e.lang] ?? k,
            value: String(CODED_FILTERS.has(k) ? valueLabel(v, e.lang) : v),
          })),
        startedAt,
      },
    );
    await table.begin();
    for (let i = 0; i < e.rows.length; i += BATCH)
      await table.rows(
        e.rows.slice(i, i + BATCH).map((r) =>
          e.file.columns.map((c) => {
            const v = r[c.key as keyof Row];
            return (c.coded ? valueLabel(v, e.lang) : v) as ExportCell;
          }),
        ),
      );
    await table.end({ finishedAt: new Date(), rows: e.rows.length });
    await this.record({ ...e, rows: e.rows.length, format: e.format });
    const day = todayIn(this.config.JOBS_TIMEZONE);
    res.status(200);
    res.setHeader('Content-Type', writer.mime);
    res.setHeader('Content-Disposition', `attachment; filename="${e.export}-${day}.${writer.extension}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.concat(chunks));
  }

  private async record(e: {
    actorId: string;
    export: string;
    filters: Record<string, unknown>;
    rows: number;
    format?: string;
  }): Promise<void> {
    const filters = Object.fromEntries(Object.entries(e.filters).filter(([, v]) => v !== undefined));
    await this.prisma.client.$transaction((tx) =>
      this.audit.record(tx, {
        actorPlatformUserId: e.actorId,
        action: 'platform.export',
        entity: 'export',
        entityId: e.export,
        tenantId: typeof filters.tenantId === 'string' ? filters.tenantId : null,
        metadata: { export: e.export, rows: e.rows, filters, ...(e.format ? { format: e.format } : {}) },
      }),
    );
  }
}
