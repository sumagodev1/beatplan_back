import { Injectable } from '@nestjs/common';
import type { ReportDefinition as Row } from '../../generated/prisma/client.js';
import { logger } from '../../common/logging/logger.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { ReportDatasets } from './report-datasets.js';
import type { ChartDef, ColumnDef, FilterDef, Labels, Preset, ReportDef } from './report-types.js';

export type LoadedReport = {
  /** As the platform delivers it */
  def: ReportDef;
  /** What the organization made of it */
  hidden: boolean;
  defaultColumns: string[];
  defaultPeriod: Preset;
  changed: boolean;
  version: number;
};

/** The catalogue of reports with the settings of the organization, and all texts in one language. */
@Injectable()
export class ReportDefinitions {
  /** Reports already named in the log of this server */
  private readonly named = new Set<string>();

  constructor(private readonly datasets: ReportDatasets) {}

  /** Reports of the platform that can be shown at all; an unavailable one does not exist for anybody (§4.3). */
  async load(tx: Tx, code?: string): Promise<LoadedReport[]> {
    const rows = await tx.reportDefinition.findMany({
      where: { available: true, ...(code === undefined ? {} : { code }) },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    });
    const settings = new Map(
      (await tx.reportSetting.findMany({ where: code === undefined ? {} : { code } })).map((s) => [s.code, s]),
    );
    return rows.flatMap((r) => {
      const def = this.read(r);
      if (!def || !this.datasets.complete(def)) {
        if (!this.named.has(r.code)) {
          this.named.add(r.code);
          logger.warn(
            { report: r.code, dataset: r.dataset },
            'report left out: its definition does not fit its dataset',
          );
        }
        return [];
      }
      const s = settings.get(r.code);
      // a column that a later release took away is not kept in a setting
      const columns = ((s?.defaultColumns as string[] | null) ?? []).filter((k) =>
        def.columns.some((c) => c.key === k),
      );
      return [
        {
          def,
          hidden: s?.hidden ?? false,
          defaultColumns: columns.length ? columns : def.defaultColumns,
          defaultPeriod: (s?.defaultPeriod as Preset | null | undefined) ?? def.defaultPeriod,
          changed: !!s && (s.hidden || columns.length > 0 || s.defaultPeriod !== null),
          version: s?.version ?? 0,
        },
      ];
    });
  }

  private read(r: Row): ReportDef | null {
    if (!r.dataset || !r.defaultSort) return null;
    return {
      code: r.code,
      labels: r.labels as Labels,
      descriptions: r.descriptions as Partial<Labels>,
      term: r.term,
      group: { key: r.groupKey, labels: r.groupLabels as Labels },
      module: r.module,
      viewKeys: r.viewKeys,
      dataset: r.dataset,
      columns: r.columns as ColumnDef[],
      defaultColumns: r.defaultColumns,
      defaultSort: r.defaultSort as ReportDef['defaultSort'],
      filters: r.filters as FilterDef[],
      pickers: r.pickers as ReportDef['pickers'],
      tiles: r.tiles,
      chart: r.chart as ChartDef | null,
      defaultPeriod: r.defaultPeriod as Preset,
      maxDays: r.maxDays,
      fileMaxDays: r.fileMaxDays ?? r.maxDays,
      settings: r.settings as Record<string, unknown>,
      openWithDataView: r.openWithDataView,
    };
  }
}

/** Texts of reports in one language: the organization's own words first, then those of the platform (§4.1). */
export class ReportTexts {
  private constructor(
    readonly language: string,
    private readonly own: ReadonlyMap<string, Partial<Labels>>,
    private readonly lists: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ) {}

  static async load(tx: Tx, language: string, defs: readonly ReportDef[]): Promise<ReportTexts> {
    const terms = [
      ...new Set(defs.flatMap((d) => [d.term, ...d.columns.map((c) => c.term), ...d.filters.map((f) => f.term)])),
    ].filter((k): k is string => !!k);
    // only a word the organization chose itself: the platform's own word is the label of the definition
    const own = terms.length
      ? await tx.tenantTerminology.findMany({
          where: { key: { in: terms }, deletedAt: null },
          select: { key: true, labels: true },
        })
      : [];
    const keys = [...new Set(defs.flatMap((d) => [...d.columns, ...d.filters].flatMap((c) => c.list ?? [])))];
    const values = keys.length
      ? await tx.$queryRaw<{ list: string; code: string; labels: Partial<Labels> }[]>`
          SELECT l.key AS list, v.code, v.labels FROM master_values v JOIN master_lists l ON l.id = v.list_id
           WHERE l.key = ANY(${keys}::text[]) AND l.deleted_at IS NULL AND v.deleted_at IS NULL
           ORDER BY v.sort_order, v.code`
      : [];
    const lists = new Map<string, Map<string, string>>();
    for (const v of values) {
      const m = lists.get(v.list) ?? new Map<string, string>();
      m.set(v.code, ReportTexts.pick(v.labels, language) || v.code);
      lists.set(v.list, m);
    }
    return new ReportTexts(language, new Map(own.map((t) => [t.key, t.labels as Partial<Labels>])), lists);
  }

  private static pick(l: Partial<Labels> | null | undefined, language: string): string {
    return (l && ((l as Record<string, string | undefined>)[language] || l.en)) || '';
  }

  text(l: Partial<Labels>, term?: string | null): string {
    const own = term ? this.own.get(term) : undefined;
    return ReportTexts.pick(own, this.language) || ReportTexts.pick(l, this.language);
  }

  /** Codes → texts of a column or filter: the master data of the organization, else the texts of the definition. */
  values(c: Pick<ColumnDef, 'list' | 'values'>): ReadonlyMap<string, string> {
    if (c.list) return this.lists.get(c.list) ?? new Map<string, string>();
    return new Map((c.values ?? []).map((v) => [v.code, this.text(v.labels)]));
  }
}
