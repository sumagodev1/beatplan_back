import { CsvError, parseCsv } from '../common/export/csv-parse.js';
import { readXlsx, XlsxError } from './xlsx.js';

/**
 * Pure upload parser (no Nest / Prisma imports) so it can run in the parse worker (common/parse-worker) off the
 * request thread (security review 2026-12-16, H2). Errors carry the FieldIssue code the API reports under `file`.
 */
export type ParsedUpload = { format: 'CSV' | 'XLSX'; header: string[]; rows: string[][] };

export class UploadParseError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'UploadParseError';
  }
}

/** Detects the format (zip signature = XLSX) and returns the header + data rows as strings. */
export function parseUpload(buf: Uint8Array, fileName: string, maxRows: number): ParsedUpload {
  const isZip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  try {
    if (isZip || /\.xlsx$/i.test(fileName)) {
      if (!isZip) throw new UploadParseError('XLSX_INVALID', 'The file is not a valid .xlsx workbook');
      const all = readXlsx(buf, { maxRows });
      if (!all.length) throw new UploadParseError('FILE_EMPTY', 'The file is empty');
      return { format: 'XLSX', header: all[0]!.map((h) => h.trim()), rows: all.slice(1) };
    }
    const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    const t = parseCsv(text, { maxRows });
    return { format: 'CSV', header: t.header.map((h) => h.trim()), rows: t.rows };
  } catch (e) {
    if (e instanceof CsvError) throw new UploadParseError(e.code === 'CSV_EMPTY' ? 'FILE_EMPTY' : e.code, e.message);
    if (e instanceof XlsxError) throw new UploadParseError(e.code, e.message);
    throw e;
  }
}
