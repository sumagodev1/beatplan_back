import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../common/audit/audit.service.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import type { ReportSettings, ReportSettingsRequest } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { FiguresService } from '../kpi/figures.service.js';
import { type LoadedReport, ReportDefinitions, type ReportTexts } from './report-definitions.js';

type View = z.output<typeof ReportSettings>;
type Input = z.output<typeof ReportSettingsRequest>;

/** What an organization makes of the reports of the platform (§4.1): hidden or not, default columns and period. */
@Injectable()
export class ReportSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly definitions: ReportDefinitions,
    private readonly figures: FiguresService,
    private readonly audit: AuditService,
  ) {}

  async list(auth: AuthContext): Promise<View[]> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const all = await this.definitions.load(tx);
      const t = await this.definitions.texts(
        tx,
        await this.figures.languageOf(tx, auth),
        all.map((r) => r.def),
      );
      return all.map((r) => view(r, t));
    });
  }

  async update(auth: AuthContext, code: string, input: Input): Promise<View> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const [before] = await this.definitions.load(tx, code);
      if (!before) throw new AppError('NOT_FOUND', 'Report not found');
      const wrong = (input.defaultColumns ?? []).flatMap((k, i) =>
        before.def.columns.some((c) => c.key === k)
          ? []
          : [{ path: `defaultColumns.${i}`, code: 'NOT_IN_LIST', params: { list: 'columns' } }],
      );
      if (wrong.length) throw invalid('Unknown column', wrong);
      await this.save(tx, auth, code, input);
      const [after] = await this.definitions.load(tx, code);
      const of = (r: LoadedReport) => ({
        hidden: r.hidden,
        defaultColumns: r.defaultColumns,
        defaultPeriod: r.defaultPeriod,
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'report.settings_updated',
        entity: 'report',
        entityId: code,
        before: of(before),
        after: of(after!),
      });
      return view(after!, await this.definitions.texts(tx, await this.figures.languageOf(tx, auth), [after!.def]));
    });
  }

  private async save(tx: Tx, auth: AuthContext, code: string, input: Input): Promise<void> {
    const data = {
      ...(input.hidden === undefined ? {} : { hidden: input.hidden }),
      ...(input.defaultColumns === undefined ? {} : { defaultColumns: input.defaultColumns ?? Prisma.DbNull }),
      ...(input.defaultPeriod === undefined ? {} : { defaultPeriod: input.defaultPeriod }),
      updatedBy: auth.userId,
    };
    const { count } = input.version
      ? await tx.reportSetting.updateMany({
          where: { code, version: input.version },
          data: { ...data, version: { increment: 1 }, updatedAt: new Date() },
        })
      : // the first change of this report: whoever is second at the same moment finds the row and is refused
        await tx.reportSetting.createMany({ data: [{ tenantId: auth.tenantId, code, ...data }], skipDuplicates: true });
    if (count) return;
    const now = await tx.reportSetting.findFirst({ where: { code }, select: { version: true } });
    throw new AppError('CONFLICT', 'Somebody else changed this report in the meantime', {
      currentVersion: now?.version ?? 0,
    });
  }
}

const view = (r: LoadedReport, t: ReportTexts): View => ({
  code: r.def.code,
  title: t.text(r.def.labels, r.def.term),
  hidden: r.hidden,
  columns: r.def.columns.map((c) => ({ key: c.key, label: t.text(c.labels, c.term) })),
  defaultColumns: r.defaultColumns,
  defaultPeriod: r.defaultPeriod,
  changed: r.changed,
  version: r.version,
});
