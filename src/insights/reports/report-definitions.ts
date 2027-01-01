import { Injectable } from '@nestjs/common';
import type { ReportDefinition as Row } from '../../generated/prisma/client.js';
import { logger } from '../../common/logging/logger.js';
import { renamedTitle, type Terms, termsOf } from '../../masters/term-text.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PermissionCatalogueService } from '../../rbac/catalogue.service.js';
import { REPORT_TERM_LABELS } from '../term-labels.js';
import { ReportDatasets, type TextSource } from './report-datasets.js';
import type { ChartDef, ColumnDef, DetailDef, FilterDef, Labels, Preset, ReportDef } from './report-types.js';

export type LoadedReport = {
  /** As the platform delivers it */
  def: ReportDef;
  /** What the organization made of it */
  hidden: boolean;
  defaultColumns: string[];
  defaultPeriod: Preset;
  changed: boolean;
  version: number;
  /** Its rows are nodes of this tree (a breakdown by child nodes, RPT-16 / RPT-17): an opening must open nodes of it (§4.1) */
  nodeTree: string | null;
};

/** The catalogue of reports with the settings of the organization, and all texts in one language. */
@Injectable()
export class ReportDefinitions {
  /** Reports already named in the log of this server */
  private readonly named = new Set<string>();

  constructor(
    private readonly datasets: ReportDatasets,
    private readonly permissions: PermissionCatalogueService,
  ) {}

  /** Reports of the platform that can be shown at all; an unavailable one does not exist for anybody (§4.3). */
  async load(tx: Tx, code?: string): Promise<LoadedReport[]> {
    const rows = await tx.reportDefinition.findMany({
      where: { available: true, ...(code === undefined ? {} : { code }) },
      orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }],
    });
    const settings = new Map(
      (await tx.reportSetting.findMany({ where: code === undefined ? {} : { code } })).map((s) => [s.code, s]),
    );
    const { byKey } = await this.permissions.load();
    return rows.flatMap((r) => {
      const def = this.read(r, (key) => byKey.get(key)?.moduleKey ?? null);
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
          nodeTree: this.datasets.nodeTree(def.dataset),
        },
      ];
    });
  }

  /** The texts of these reports in one language: labels, the organization's own words, its lists and codes. */
  texts(tx: Tx, language: string, defs: readonly ReportDef[]): Promise<ReportTexts> {
    return ReportTexts.load(tx, language, defs, this.datasets.texts);
  }

  private read(r: Row, moduleOf: (key: string) => string | null): ReportDef | null {
    if (!r.dataset || !r.defaultSort) return null;
    return {
      code: r.code,
      labels: r.labels as Labels,
      descriptions: r.descriptions as Partial<Labels>,
      term: r.term,
      group: { key: r.groupKey, labels: r.groupLabels as Labels },
      module: r.module,
      viewModules: [...new Set(r.viewKeys.flatMap((k) => moduleOf(k) ?? []))],
      viewKeys: r.viewKeys,
      exportKeys: r.exportKeys,
      dataset: r.dataset,
      columns: (r.columns as ColumnDef[]).map(({ byDataView, ...c }) =>
        byDataView && r.openWithDataView ? { ...c, byDataView } : c,
      ),
      defaultColumns: r.defaultColumns,
      defaultSort: r.defaultSort as ReportDef['defaultSort'],
      filters: r.filters as FilterDef[],
      pickers: r.pickers as ReportDef['pickers'],
      tiles: r.tiles,
      chart: r.chart as ChartDef | null,
      detail: r.detail as DetailDef | null,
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
    private readonly workflows: ReadonlyMap<string, ReadonlyMap<string, string>>,
    private readonly others: ReadonlyMap<string, ReadonlyMap<string, string>>,
    private readonly words: Terms | null,
  ) {}

  static async load(
    tx: Tx,
    language: string,
    defs: readonly ReportDef[],
    sources: ReadonlyMap<string, TextSource>,
  ): Promise<ReportTexts> {
    const fields = defs.flatMap((d) => [...d.columns, ...(d.detail?.columns ?? []), ...d.filters]);
    const terms = [...new Set([...defs.map((d) => d.term), ...fields.map((c) => c.term)])].filter(
      (k): k is string => !!k,
    );
    // only a word the organization chose itself: the platform's own word is the label of the definition
    const own = terms.length
      ? await tx.tenantTerminology.findMany({
          where: { key: { in: terms }, deletedAt: null },
          select: { key: true, labels: true },
        })
      : [];
    const keys = [...new Set(fields.flatMap((c) => c.list ?? []))];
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
    const others = new Map<string, ReadonlyMap<string, string>>();
    for (const name of new Set(fields.flatMap((c) => c.texts ?? []))) {
      const found = [...((await sources.get(name)?.(tx)) ?? [])];
      others.set(name, new Map(found.map(([code, l]) => [code, ReportTexts.pick(l, language) || code])));
    }
    return new ReportTexts(
      language,
      new Map(own.map((t) => [t.key, t.labels as Partial<Labels>])),
      lists,
      await ReportTexts.states(tx, language, [...new Set(fields.flatMap((c) => c.workflow ?? []))]),
      others,
      defs.some((d) => REPORT_TERM_LABELS.has(d.code)) ? await termsOf(tx) : null,
    );
  }

  /**
   * States of these workflows with their texts, in the order of the published version. A record keeps the version it
   * began with: a code that only an older version knows has the text of the newest one that knows it (§4.2a).
   */
  private static async states(tx: Tx, language: string, keys: string[]) {
    const out = new Map<string, Map<string, string>>();
    if (!keys.length) return out;
    const rows = await tx.$queryRaw<{ key: string; code: string; labels: Partial<Labels> | null }[]>`
      SELECT wd.key, s.state ->> 'code' AS code, s.state -> 'labels' AS labels
        FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') WITH ORDINALITY AS s(state, n)
       WHERE wd.key = ANY(${keys}::text[]) ORDER BY wd.key, wd.is_published DESC, wd.version DESC, s.n`;
    for (const r of rows) {
      const m = out.get(r.key) ?? new Map<string, string>();
      if (!m.has(r.code)) m.set(r.code, ReportTexts.pick(r.labels, language) || r.code);
      out.set(r.key, m);
    }
    return out;
  }

  private static pick(l: Partial<Labels> | null | undefined, language: string): string {
    return (l && ((l as Record<string, string | undefined>)[language] || l.en)) || '';
  }

  /** The name of a report, everywhere it is shown: with the organization's words inside (P11-K73). */
  title(def: Pick<ReportDef, 'code' | 'labels' | 'term'>): string {
    const texts = REPORT_TERM_LABELS.get(def.code);
    const renamed = this.words && texts ? renamedTitle(texts, this.language, this.words) : null;
    return renamed ?? this.text(def.labels, def.term);
  }

  text(l: Partial<Labels>, term?: string | null): string {
    const own = term ? this.own.get(term) : undefined;
    return ReportTexts.pick(own, this.language) || ReportTexts.pick(l, this.language);
  }

  /** Codes → texts of a column or filter: the data of the organization and the texts of the definition. */
  values(c: Pick<ColumnDef, 'list' | 'workflow' | 'texts' | 'values'>): ReadonlyMap<string, string> {
    const own = c.texts
      ? this.others.get(c.texts)
      : c.workflow
        ? this.workflows.get(c.workflow)
        : c.list
          ? this.lists.get(c.list)
          : undefined;
    // codes that only the report itself knows ("no outcome") stand after those of the organization
    return new Map([...(own ?? []), ...(c.values ?? []).map((v) => [v.code, this.text(v.labels)] as const)]);
  }
}
