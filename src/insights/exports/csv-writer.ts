import { csvCell, csvLine } from '../../common/export/csv.js';
import type { ByteSink } from './spool.js';
import {
  decimalOf,
  type ExportCell,
  type ExportColumn,
  instantOf,
  isNumeric,
  localParts,
  type TableMeta,
} from './table.js';
import type { TableWriter } from './writers.js';

/** CSV (§6.3): UTF-8 with BOM, CRLF, plain numbers, ISO dates. The first line is the header, nothing stands above it. */
export class CsvWriter implements TableWriter {
  private readonly local: ReturnType<typeof localParts>;

  constructor(
    private readonly sink: ByteSink,
    private readonly meta: TableMeta,
  ) {
    this.local = localParts(meta.timeZone);
  }

  begin(): Promise<void> {
    return this.sink.write(`\uFEFF${csvLine(this.meta.columns.map((c) => c.label))}\r\n`);
  }

  async rows(rows: readonly (readonly ExportCell[])[]): Promise<void> {
    let out = '';
    for (const r of rows) out += `${this.meta.columns.map((c, i) => this.cell(c, r[i])).join(',')}\r\n`;
    await this.sink.write(out);
  }

  end(): Promise<void> {
    return Promise.resolve();
  }

  private cell(c: ExportColumn, v: ExportCell): string {
    if (v === null || v === undefined || v === '') return '';
    if (isNumeric(c.type)) {
      // a real number stays one (-1 is no formula); what is none goes through the text rule
      const d = decimalOf(v);
      if (d !== null) return d;
    }
    if (c.type === 'DATETIME') {
      const at = instantOf(v);
      if (at) {
        const p = this.local(at);
        return `${p.day} ${p.time}`;
      }
    }
    return csvCell(v instanceof Date ? v.toISOString() : String(v));
  }
}
