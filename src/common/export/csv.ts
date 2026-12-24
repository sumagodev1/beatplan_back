import type { Response } from 'express';
import { AppError } from '../errors/app-error.js';

export type CsvCell = string | number | boolean | null | undefined;

/**
 * Cells that a spreadsheet would run as a formula are prefixed with a quote (CSV injection, OWASP): also after leading
 * spaces, which some programs drop, and with the full-width signs of Asian keyboards.
 */
const FORMULA_START = /^(?:[\t\r]|\s*[=+\-@＝＋－＠])/;

/** One CSV cell (shared by every export, review M2 / SEC9-M2): formula-start strings quoted with `'`, RFC 4180 escaping. */
export function csvCell(v: CsvCell): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = FORMULA_START.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** RFC 4180 CSV, CRLF line ends, UTF-8 with BOM (so Excel opens Hindi / Marathi text correctly). */
export function toCsv(headers: string[], rows: CsvCell[][]): string {
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** One CSV line of cells. */
export const csvLine = (cells: readonly CsvCell[]): string => cells.map(csvCell).join(',');

/** 400 VALIDATION_FAILED details.reason TOO_MANY_ROWS when an export would exceed the row cap (close-out E8). */
export function assertExportSize(total: number, max: number): void {
  if (total > max) {
    throw new AppError('VALIDATION_FAILED', `The export has ${total} rows; narrow the filters to at most ${max}`, {
      reason: 'TOO_MANY_ROWS',
      total,
      max,
    });
  }
}

export function sendCsv(res: Response, filename: string, body: string): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(body);
}
