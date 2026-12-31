import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import {
  type ColumnDef,
  type Labels,
  metersMisuse,
  type ReportDataset,
  type ReportDef,
  type ReportRun,
} from './report-types.js';

/** `AND user in the few people of this run`; nothing when it is about many (`ReportRun.only`). */
export const among = (run: ReportRun, user: Prisma.Sql): Prisma.Sql =>
  run.only ? Prisma.sql`AND ${user} = ANY(${run.only}::uuid[])` : Prisma.empty;

/** Few rows: of these people or of one customer. A big table is then looked up per row, not joined by its id as a whole. */
export const isFew = (run: ReportRun): boolean => !!run.only || run.customerId !== null;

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
    // the frame checks nobody for these rows: without a rule they would be open to everybody with the report
    const of: ReportDataset | undefined = d.groups?.of;
    for (const x of [d, of]) {
      const key = x?.key; // for the types nothing is left of `x` below
      if (x?.subject === 'RECORD' && typeof x.open !== 'function')
        throw new Error(`Report dataset ${key} does not say who may see its records`);
    }
    // the checks here and of a definition look at the dataset and the rows behind it, not deeper
    if (of?.groups) throw new Error(`Report dataset ${d.key} groups the groups of ${of.key}`);
    this.all.set(d.key, d);
  }

  registerTexts(name: string, source: TextSource): void {
    if (this.texts.has(name)) throw new Error(`Report texts ${name} are registered twice`);
    this.texts.set(name, source);
  }

  get(key: string): ReportDataset | undefined {
    return this.all.get(key);
  }

  /** The tree whose nodes are the rows of a dataset (a breakdown by child nodes); null for any other */
  nodeTree(key: string): string | null {
    const b = this.all.get(key)?.breakdown;
    return b?.by === 'CHILD_NODES' ? b.tree : null;
  }

  /** Does the dataset deliver what the definition promises? A definition is data, so this is checked when it is used. */
  complete(def: ReportDef): boolean {
    return (
      this.delivers(def, def.columns, def.dataset) &&
      this.delivers(def, def.detail?.columns, def.detail?.dataset) &&
      // §4.2d: distances as the viewer may see them are never added up
      metersMisuse(def).length === 0
    );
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
    const rows = d.groups?.of ?? d;
    if (rows.subject === 'RECORD' && !this.recordsOnly(def, columns, rows.applies ?? [])) return false;
    return (
      columns.every((c) => c.kpi !== undefined || has.has(c.key)) &&
      def.filters.every((f) => d.filters.includes(f.key)) &&
      [...columns, ...def.filters].every((x) => !x.texts || this.texts.has(x.texts))
    );
  }
  /**
   * Records belong to no person, so nothing may depend on one: no location data, no column with keys of its own, no
   * person, and no common filter that the dataset does not apply itself (it would be accepted and ignored). One set of
   * keys opens them: a file of records is checked key by key (§6.6).
   */
  private recordsOnly(def: ReportDef, columns: readonly ColumnDef[], applies: readonly string[]): boolean {
    return (
      !def.viewKeys.includes(PERM.gpsTimelineView) &&
      !def.openWithDataView &&
      columns.every((c) => !c.requires?.length && c.kpi === undefined && c.type !== 'PERSON') &&
      def.pickers.every((k) => k !== 'CUSTOMER' && applies.includes(k))
    );
  }
}
