/** Columns and cells of an export file (PHASE11_CONTRACT §6.3), independent of the format. */
export type ExportColumnType = 'TEXT' | 'NUMBER' | 'MONEY' | 'PERCENT' | 'DATE' | 'TIME' | 'DATETIME';
export type ExportColumn = {
  key: string;
  /** Label in the person's language with the organization's terms: data, protected like every text cell */
  label: string;
  type: ExportColumnType;
  /** NUMBER, MONEY, PERCENT: digits after the point (default 0, 2, 2) */
  decimals?: number;
};
/**
 * TEXT any value; NUMBER, MONEY, PERCENT (59.38 = 59.38 %) a number or a decimal string (exact numeric); DATE
 * `YYYY-MM-DD`; TIME `HH:MM`; DATETIME an instant (shown in the organization's time zone).
 */
export type ExportCell = string | number | boolean | Date | null | undefined;

export type TableMeta = {
  title: string;
  columns: readonly ExportColumn[];
  timeZone: string;
  /** Organization format, e.g. DD/MM/YYYY (formats that show dates to people) */
  dateFormat: string;
  /** Organization format, e.g. HH:mm */
  timeFormat: string;
  locale: string;
  /** Name of the organization and of the person who asked (formats that are printed) */
  organization: string;
  person: string;
  /** What the file was asked for (period, filters …): label and value */
  info: readonly { label: string; value: string }[];
  startedAt: Date;
};

export type EndSummary = {
  finishedAt: Date;
  rows: number;
  lines?: readonly { label: string; value: string }[];
};

const DECIMAL = /^-?\d{1,30}(?:\.\d{1,20})?$/;

/** A cell of a number column as a plain decimal; null when it is empty or no number (then it is written as text). */
export function decimalOf(v: ExportCell): string | null {
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return null;
    const s = String(v);
    return DECIMAL.test(s) ? s : v.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
  }
  return typeof v === 'string' && DECIMAL.test(v) ? v : null;
}

export const isNumeric = (t: ExportColumnType) => t === 'NUMBER' || t === 'MONEY' || t === 'PERCENT';
export const decimalsOf = (c: ExportColumn) => c.decimals ?? (c.type === 'NUMBER' ? 0 : 2);

/** Instant → `{ day: 'YYYY-MM-DD', time: 'HH:MM' }` in one time zone (one formatter per file: it is slow to build). */
export function localParts(timeZone: string): (at: Date) => { day: string; time: string } {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return (at) => {
    const p: Record<string, string> = {};
    for (const x of f.formatToParts(at)) p[x.type] = x.value;
    return { day: `${p.year!.padStart(4, '0')}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
  };
}

export const instantOf = (v: ExportCell): Date | null => {
  const d = v instanceof Date ? v : typeof v === 'string' && v ? new Date(v) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
};

/** Name of a downloaded file: no path or control characters, never a leading sign a program could read as something else. */
export function exportFileName(title: string, day: string, extension: string): string {
  const base = title
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.=+\-@＝＋－＠]+|[\s.]+$/g, '');
  return `${[...(base || 'export')].slice(0, 80).join('').trim()} ${day}.${extension}`;
}
