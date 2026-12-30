import { AppError } from '../../common/errors/app-error.js';
import type { AppConfig } from '../../config/config.schema.js';
import { CsvWriter } from './csv-writer.js';
import { PdfWriter } from './pdf-writer.js';
import type { ByteSink } from './spool.js';
import type { EndSummary, ExportCell, TableMeta } from './table.js';
import { XlsxWriter } from './xlsx-writer.js';

export const EXPORT_FORMATS = ['CSV', 'XLSX', 'PDF'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Writes one table to a sink, batch by batch; keeps nothing but the batch it is given. */
export interface TableWriter {
  begin(): Promise<void>;
  rows(rows: readonly (readonly ExportCell[])[]): Promise<void>;
  /** `lines`: what only the whole file can say, and its totals (XLSX information sheet, end of a PDF; not in a CSV) */
  end(summary: EndSummary): Promise<void>;
}
export type ExportWriter = {
  mime: string;
  extension: string;
  /** Fewer rows than the platform limit, when the format needs it (PDF) */
  maxRows?: (config: AppConfig) => number;
  create(sink: ByteSink, meta: TableMeta): TableWriter;
};

/** One entry per format that can be made: adding one here is all the frame needs. */
export const EXPORT_WRITERS: Partial<Record<ExportFormat, ExportWriter>> = {
  CSV: { mime: 'text/csv', extension: 'csv', create: (sink, meta) => new CsvWriter(sink, meta) },
  XLSX: {
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    extension: 'xlsx',
    create: (sink, meta) => new XlsxWriter(sink, meta),
  },
  PDF: {
    mime: 'application/pdf',
    extension: 'pdf',
    maxRows: (config) => config.EXPORT_PDF_MAX_ROWS,
    create: (sink, meta) => new PdfWriter(sink, meta),
  },
};

export const maxRowsOf = (w: ExportWriter, config: AppConfig): number =>
  Math.min(config.EXPORT_JOB_MAX_ROWS, w.maxRows?.(config) ?? Infinity);

/** The writer of a format, or 400 VALIDATION_FAILED `format: NOT_AVAILABLE` with the formats that can be made. */
export function writerOf(format: ExportFormat): ExportWriter {
  const w = EXPORT_WRITERS[format];
  if (!w)
    throw new AppError('VALIDATION_FAILED', `The format ${format} is not available yet`, [
      { path: 'format', code: 'NOT_AVAILABLE', params: { format, available: Object.keys(EXPORT_WRITERS) } },
    ]);
  return w;
}
