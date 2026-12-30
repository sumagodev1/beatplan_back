import { Inject, Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { paged } from '../../common/http/envelope.js';
import { APP_CONFIG } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.schema.js';
import {
  type EXPORT_LISTS,
  type ExportCreateRequest,
  type ExportListQuery,
  type ExportReportRequest,
  type ExportViewRequest,
} from '../../contracts/insights.js';
import type { ExportQueryRequest } from '../../contracts/builder.js';
import { FilesService } from '../../files/files.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { ORG_SETTINGS_DEFAULTS } from '../../org-setup/org-defaults.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { DATA_EXPORT, ExportAccessService } from './export-access.js';
import { EXPORT_PURPOSE, exportQuota, WAITING_PER_PERSON } from './export-job.js';
import { type ExportJobView, ExportQueue } from './export-queue.service.js';
import { ExportSources } from './source.js';
import { EXPORT_FORMATS, EXPORT_WRITERS, maxRowsOf } from './writers.js';

type List = (typeof EXPORT_LISTS)[number];
/** Lists a screen can export → their registered source. */
export const LIST_SOURCES: Record<List, string> = { CUSTOMERS: 'list.customers' };
/** Every standard report is one source; the code is part of what is stored (RPT-08 and later come by themselves). */
export const REPORT_SOURCE = 'report';
/** Saved views and queries of the builder: one source (B8); a view of a standard report is read as that report */
export const BUILDER_SOURCE = 'builder';
const FILE_DAYS = 7;

/** The routes of the exports (PHASE11_CONTRACT §13.B7b) on top of the queue. */
@Injectable()
export class ExportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: ExportQueue,
    private readonly sources: ExportSources,
    private readonly access: ExportAccessService,
    private readonly entitlements: EntitlementService,
    private readonly files: FilesService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async create(auth: AuthContext, input: z.output<typeof ExportCreateRequest>) {
    const locale = input.locale ?? (await this.language(auth));
    const source = input.filters as Prisma.InputJsonObject;
    return answer(
      await this.queue.request(auth, {
        kind: LIST_SOURCES[input.source.list],
        source: { ...input.source, filters: source },
        format: input.format,
        locale,
      }),
    );
  }

  /** A report as a file: the request of its run, the period fixed to days by the source. */
  async report(auth: AuthContext, input: z.output<typeof ExportReportRequest>) {
    const { format, locale, ...asked } = input;
    return answer(
      await this.queue.request(auth, {
        kind: REPORT_SOURCE,
        source: asked,
        format,
        locale: locale ?? (await this.language(auth)),
      }),
    );
  }

  /** A saved view or a query of the builder as a file (§6.1): the source checks the view and the query. */
  async builder(auth: AuthContext, input: z.output<typeof ExportViewRequest> | z.output<typeof ExportQueryRequest>) {
    const { format, locale, ...asked } = input;
    return answer(
      await this.queue.request(auth, {
        kind: BUILDER_SOURCE,
        source: asked,
        format,
        locale: locale ?? (await this.language(auth)),
      }),
    );
  }

  async list(auth: AuthContext, q: z.output<typeof ExportListQuery>) {
    const r = await this.queue.list(auth, q.page, q.pageSize);
    return paged(r.items.map(answer), q.page, q.pageSize, r.total);
  }

  async get(auth: AuthContext, id: string) {
    return answer(await this.queue.get(auth, id));
  }

  async cancel(auth: AuthContext, id: string) {
    return answer(await this.queue.cancel(auth, id));
  }

  async repeat(auth: AuthContext, id: string) {
    return answer(await this.queue.repeat(auth, id));
  }

  download(auth: AuthContext, id: string) {
    return this.queue.download(auth, id);
  }

  async options(auth: AuthContext) {
    const keepDays = (await this.files.purpose(EXPORT_PURPOSE))?.retentionDays ?? FILE_DAYS;
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId } });
      const plan = await this.entitlements.snapshot(tenant);
      const lists: List[] = [];
      const narrower: List[] = [];
      for (const [list, key] of Object.entries(LIST_SOURCES) as [List, string][]) {
        const s = this.sources.get(key);
        const definition = { filters: {} };
        const c = s && (await this.access.check(tx, auth.userId, auth.tenantId, s, definition));
        if (!s || !c?.allowed) continue;
        lists.push(list);
        if (await this.access.as(c.viewer, async () => s.narrower(tx, c.viewer, definition))) narrower.push(list);
      }
      return {
        available: plan.entitlements.features[DATA_EXPORT] === true,
        lists,
        // only when it applies (§6.1): the dialog says that the file can hold fewer records than the screen
        ...(narrower.length ? { narrower } : {}),
        formats: EXPORT_FORMATS.flatMap((format) => {
          const w = EXPORT_WRITERS[format];
          return w ? [{ format, maxRows: maxRowsOf(w, this.config) }] : [];
        }),
        syncMaxRows: this.config.EXPORT_MAX_ROWS,
        maxWaiting: WAITING_PER_PERSON,
        keepDays,
        monthlyRows: await exportQuota(tx, this.entitlements, auth.tenantId),
      };
    });
  }

  /** The person's language, else the organization's. */
  private language(auth: AuthContext): Promise<string> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const u = await tx.user.findUnique({ where: { id: auth.userId }, select: { language: true } });
      const s = await tx.orgSettings.findUnique({
        where: { tenantId: auth.tenantId },
        select: { defaultLanguage: true },
      });
      return u?.language ?? s?.defaultLanguage ?? ORG_SETTINGS_DEFAULTS.defaultLanguage;
    });
  }
}

/**
 * The stored request holds the source and its filters together; the answer shows them apart, without the source key.
 * Of a report only its code is the source; columns, order and search are part of the stored request, not of the answer.
 */
function answer({ kind: _kind, source, ...job }: ExportJobView) {
  const s = source as {
    filters?: Record<string, unknown>;
    list?: List;
    source?: { report: string } | { view: string } | { query: { dataset: string } };
  };
  const ref = s.source ?? { list: s.list! };
  return { ...job, source: ref, filters: s.filters ?? {} };
}
