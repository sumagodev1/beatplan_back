import { Injectable } from '@nestjs/common';
import type { ReportDataset, ReportDef } from './report-types.js';

/** Datasets of the standard reports, registered by their modules when the server starts (B6a to B6c, industry packs). */
@Injectable()
export class ReportDatasets {
  private readonly all = new Map<string, ReportDataset>();

  register(d: ReportDataset): void {
    if (this.all.has(d.key)) throw new Error(`Report dataset ${d.key} is registered twice`);
    this.all.set(d.key, d);
  }

  get(key: string): ReportDataset | undefined {
    return this.all.get(key);
  }

  /** Does the dataset deliver what the definition promises? A definition is data, so this is checked when it is used. */
  complete(def: ReportDef): boolean {
    const d = this.all.get(def.dataset);
    if (!d) return false;
    const has = new Set([...d.columns, ...(d.lateColumns ?? []), 'person', 'day']);
    return (
      def.columns.every((c) => c.kpi !== undefined || has.has(c.key)) &&
      def.filters.every((f) => d.filters.includes(f.key))
    );
  }
}
