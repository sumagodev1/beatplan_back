import { inYearRange, yearRange } from '../common/date-range.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import type { IsoDay } from '../common/dates.js';
import type { ImportKind } from '../contracts/org-setup.js';
import type { Tx } from '../prisma/prisma.service.js';
import type { Visible } from '../rbac/scope.service.js';
import { excelSerialToDay } from './xlsx.js';

/** One error of a row (error report line): column = the template column key (null = the whole row). */
export type RowError = { column: string | null; code: string; message: string };
export type RawRow = { rowNo: number; data: Record<string, string> };
export type ValidatedRow = { rowNo: number; errors: RowError[]; rowKey: string | null };
export type AppliedRow = {
  rowNo: number;
  status: 'CREATED' | 'UPDATED' | 'UNCHANGED' | 'FAILED';
  entityId?: string | null;
  errors?: RowError[];
};

export type ImportColumnDef = {
  key: string;
  required: boolean;
  labels: { en: string; hi: string; mr: string };
  format: string | null;
  example: string;
};

/**
 * Context of one chunk (its own tenant transaction). `actor` is the uploader (audit, created_by); `visible` is the
 * uploader's data scope for the kind's permission, captured at upload (the runner has no request context).
 */
export type ImportCtx = {
  tx: Tx;
  tenantId: string;
  actor: AuthContext;
  visible: Visible;
  today: IsoDay;
  jobId: string;
  options: Record<string, unknown>;
};

/**
 * One import kind of the shared framework (PHASE7_CONTRACT §2): a versioned template, validation and an idempotent
 * apply keyed by `keyColumn` (re-import updates, never duplicates). `prepare` runs once per pass and returns state
 * shared by the pass's chunks (lookups, in-file duplicate keys).
 */
export interface ImportHandler<S = unknown> {
  readonly kind: ImportKind;
  readonly version: number;
  readonly permission: string;
  readonly keyColumn: string;
  readonly maxRows: number;
  readonly columns: ImportColumnDef[];
  prepare(ctx: ImportCtx): Promise<S>;
  /**
   * Optional slow per-row work done OUTSIDE any transaction, once per job (review M10: geocoding). Returns patches
   * merged into the rows' data — keys start with `_` (never template columns; hidden from the rows API) — which the
   * runner persists with the chunk, so later passes and resumed runs reuse them.
   */
  enrich?(state: S, rows: RawRow[]): Promise<Map<number, Record<string, string>>>;
  validate(ctx: ImportCtx, state: S, rows: RawRow[]): Promise<ValidatedRow[]>;
  apply(ctx: ImportCtx, state: S, rows: RawRow[]): Promise<AppliedRow[]>;
}

export const IMPORT_HANDLERS = Symbol('IMPORT_HANDLERS');

// ───────────────────────────── cell helpers shared by handlers ─────────────────────────────

export const cell = (row: RawRow, key: string) => (row.data[key] ?? '').trim();
export const err = (column: string | null, code: string, message: string): RowError => ({ column, code, message });

/**
 * YYYY-MM-DD, DD/MM/YYYY, DD-MM-YYYY or an Excel serial day → YYYY-MM-DD; null when not a real date or its year is outside
 * the configured range (DATE_MIN_YEAR / DATE_MAX_YEAR).
 */
export function parseDay(v: string): string | null {
  const s = v.trim();
  let y: number, m: number, d: number;
  let r: RegExpExecArray | null;
  if ((r = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else if ((r = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s)))
    [d, m, y] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else {
    // an Excel serial day goes through the same configured range (review of B0 #4)
    const serial = excelSerialToDay(s);
    return serial && inYearRange(serial) ? serial : null;
  }
  const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const dt = new Date(`${iso}T00:00:00.000Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === iso && inYearRange(iso) ? iso : null;
}

/** The row error of a date cell `parseDay` refused: not a date, or a year outside the configured range. */
export function dayCellError(column: string, v: string): RowError {
  const s = v.trim();
  const year = /^(\d{4})-/.exec(s)?.[1] ?? /[/.-](\d{4})$/.exec(s)?.[1] ?? excelSerialToDay(s)?.slice(0, 4);
  if (year && !inYearRange(`${year}-01-01`)) {
    const r = yearRange();
    return err(column, 'DATE_OUT_OF_RANGE', `Use a year from ${r.minYear} to ${r.maxYear}`);
  }
  return err(column, 'INVALID_DATE', 'Use YYYY-MM-DD or DD/MM/YYYY');
}

/** yes / no / true / false / 1 / 0 / y / n (any case); '' → fallback; anything else → null (invalid). */
export function parseBool(v: string, fallback: boolean): boolean | null {
  const s = v.trim().toLowerCase();
  if (!s) return fallback;
  if (['yes', 'y', 'true', '1', 'हाँ', 'होय'].includes(s)) return true;
  if (['no', 'n', 'false', '0', 'नहीं', 'नाही'].includes(s)) return false;
  return null;
}
