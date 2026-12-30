import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import type { ColumnDef, Labels, ReportDataset, ReportDef, ReportRun } from './report-types.js';

/** `AND user in the few people of this run`; nothing when it is about many (`ReportRun.only`). */
export const among = (run: ReportRun, user: Prisma.Sql): Prisma.Sql =>
  run.only ? Prisma.sql`AND ${user} = ANY(${run.only}::uuid[])` : Prisma.empty;

/** The day lies in the period of the run. */
export const inDays = (run: ReportRun, day: Prisma.Sql): Prisma.Sql =>
  Prisma.sql`${day} BETWEEN ${run.days.from}::date AND ${run.days.to}::date`;

/** The choices of an own filter; null when it is not set. */
export const codesOf = (run: ReportRun, key: string): string[] | null => (run.own[key] as string[] | undefined) ?? null;

/** Codes of the organization with their texts, in the order to show them */
export type TextSource = (tx: Tx) => Promise<ReadonlyMap<string, Partial<Labels>>>;

/** Datasets of the standard reports, registered by their modules when the server starts (B6a to B6c, industry packs). */
@Injectable()
export class ReportDatasets {
  private readonly all = new Map<string, ReportDataset>();
  /** Texts that are neither a master list nor the states of a workflow, by the name a definition uses */
  readonly texts = new Map<string, TextSource>();

  register(d: ReportDataset): void {
    if (this.all.has(d.key)) throw new Error(`Report dataset ${d.key} is registered twice`);
    this.all.set(d.key, d);
  }

  registerTexts(name: string, source: TextSource): void {
    if (this.texts.has(name)) throw new Error(`Report texts ${name} are registered twice`);
    this.texts.set(name, source);
  }

  get(key: string): ReportDataset | undefined {
    return this.all.get(key);
  }

  /** Does the dataset deliver what the definition promises? A definition is data, so this is checked when it is used. */
  complete(def: ReportDef): boolean {
    return this.delivers(def, def.columns, def.dataset) && this.delivers(def, def.detail?.columns, def.detail?.dataset);
  }

  private delivers(def: ReportDef, columns: readonly ColumnDef[] = [], dataset: string | undefined): boolean {
    if (dataset === undefined) return true;
    const d = this.all.get(dataset);
    if (!d) return false;
    const has = new Set([
      ...d.columns,
      ...(d.lateColumns ?? []),
      ...(d.groups ? [] : d.subject === 'RECORD' ? ['day'] : ['person', 'day']),
    ]);
    return (
      columns.every((c) => c.kpi !== undefined || has.has(c.key)) &&
      def.filters.every((f) => d.filters.includes(f.key)) &&
      [...columns, ...def.filters].every((x) => !x.texts || this.texts.has(x.texts))
    );
  }
}
