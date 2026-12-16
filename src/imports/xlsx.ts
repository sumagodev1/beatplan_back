import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

/**
 * Minimal OOXML spreadsheet reader / writer (DECISIONS_LOG 2026-12-16 "XLSX parsing"): fflate (pure JS zip) plus a
 * small reader of the FIRST worksheet — shared strings, inline strings, numbers, booleans, formulas' cached values.
 * No styles: dates typed in Excel arrive as serial numbers and the import columns accept them (excelSerialToDay).
 * Limits protect the API: the uncompressed size of the parts read and the number of rows / columns.
 */
export class XlsxError extends Error {
  constructor(
    readonly code: 'XLSX_INVALID' | 'XLSX_TOO_LARGE' | 'XLSX_TOO_MANY_ROWS' | 'XLSX_TOO_MANY_COLUMNS',
    message: string,
  ) {
    super(message);
    this.name = 'XlsxError';
  }
}

const ENTITY: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
export function xmlDecode(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(Number(e.slice(1)));
    return ENTITY[e] ?? '';
  });
}
const xmlEncode = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // XML 1.0 forbids most control characters
    // eslint-disable-next-line no-control-regex -- stripping the control characters is the point
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

/** Text of every <t> inside a fragment (rich text runs are concatenated; phonetic runs are skipped). */
function textOf(fragment: string): string {
  const noPhonetic = fragment.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  for (const m of noPhonetic.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>|<t(?:\s[^>]*)?\/>/g))
    out += xmlDecode(m[1] ?? '');
  return out;
}

/** Column index (0-based) of a cell reference like "AB12". */
export function columnIndex(ref: string): number {
  let n = 0;
  for (const ch of ref) {
    const c = ch.charCodeAt(0);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}
export function columnName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function sheetPath(files: Record<string, Uint8Array>): string | null {
  const wb = files['xl/workbook.xml'];
  const rels = files['xl/_rels/workbook.xml.rels'];
  if (wb && rels) {
    const first = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(strFromU8(wb));
    if (first) {
      const rel = new RegExp(`<Relationship\\b[^>]*\\bId="${first[1]}"[^>]*>`).exec(strFromU8(rels));
      const target = rel && /\bTarget="([^"]+)"/.exec(rel[0]);
      if (target) {
        const t = target[1]!.replace(/^\//, '');
        const p = t.startsWith('xl/') ? t : `xl/${t}`;
        if (files[p]) return p;
      }
    }
  }
  const sheets = Object.keys(files)
    .filter((k) => /^xl\/worksheets\/[^/]+\.xml$/.test(k))
    .sort();
  return sheets[0] ?? null;
}

/** Rows of the first worksheet as strings (missing cells = ''), trailing empty rows dropped. */
export function readXlsx(
  buf: Uint8Array,
  opts: { maxRows?: number; maxCols?: number; maxBytes?: number } = {},
): string[][] {
  const maxRows = opts.maxRows ?? 100_000;
  const maxCols = opts.maxCols ?? 200;
  const maxBytes = opts.maxBytes ?? 200 * 1024 * 1024;
  let files: Record<string, Uint8Array>;
  let total = 0;
  try {
    files = unzipSync(buf, {
      filter: (f) => {
        const keep =
          f.name === 'xl/workbook.xml' ||
          f.name === 'xl/_rels/workbook.xml.rels' ||
          f.name === 'xl/sharedStrings.xml' ||
          /^xl\/worksheets\/[^/]+\.xml$/.test(f.name);
        if (keep) {
          total += f.originalSize;
          if (total > maxBytes) throw new XlsxError('XLSX_TOO_LARGE', 'The workbook is too large');
        }
        return keep;
      },
    });
  } catch (e) {
    if (e instanceof XlsxError) throw e;
    throw new XlsxError('XLSX_INVALID', 'The file is not a valid .xlsx workbook');
  }
  const path = sheetPath(files);
  if (!path) throw new XlsxError('XLSX_INVALID', 'The workbook has no worksheet');
  const shared: string[] = [];
  const ss = files['xl/sharedStrings.xml'];
  if (ss) for (const m of strFromU8(ss).matchAll(/<si>([\s\S]*?)<\/si>|<si\/>/g)) shared.push(textOf(m[1] ?? ''));

  const xml = strFromU8(files[path]!);
  const rows: string[][] = [];
  const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let rowNo = 0;
  for (const rm of xml.matchAll(rowRe)) {
    const r = /\br="(\d+)"/.exec(rm[1]!);
    rowNo = r ? Number(r[1]) : rowNo + 1;
    if (rowNo > maxRows + 1) throw new XlsxError('XLSX_TOO_MANY_ROWS', `More than ${maxRows} rows`);
    const cells: string[] = [];
    let col = -1;
    for (const cm of (rm[2] ?? '').matchAll(cellRe)) {
      const attrs = cm[1]!;
      const ref = /\br="([A-Z]+)\d*"/.exec(attrs);
      col = ref ? columnIndex(ref[1]!) : col + 1;
      if (col >= maxCols) throw new XlsxError('XLSX_TOO_MANY_COLUMNS', `More than ${maxCols} columns`);
      const type = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? 'n';
      const body = cm[2] ?? '';
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value = '';
      if (type === 's') value = v !== undefined ? (shared[Number(v)] ?? '') : '';
      else if (type === 'inlineStr') value = textOf(/<is>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? '');
      else if (type === 'b') value = v === '1' ? 'TRUE' : v === '0' ? 'FALSE' : '';
      else if (type === 'e') value = '';
      else value = v !== undefined ? xmlDecode(v) : '';
      while (cells.length < col) cells.push('');
      cells[col] = value;
    }
    while (rows.length < rowNo - 1) rows.push([]);
    rows.push(cells);
  }
  while (rows.length && rows[rows.length - 1]!.every((c) => c.trim() === '')) rows.pop();
  return rows;
}

/** A one-sheet workbook of strings (import templates, error reports). Every cell is an inline string. */
export function writeXlsx(header: string[], rows: string[][], sheetName = 'Sheet1'): Uint8Array {
  const cell = (r: number, c: number, v: string) =>
    `<c r="${columnName(c)}${r}" t="inlineStr"><is><t xml:space="preserve">${xmlEncode(v)}</t></is></c>`;
  const line = (r: number, values: string[]) => `<row r="${r}">${values.map((v, c) => cell(r, c, v)).join('')}</row>`;
  const sheet =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' +
    line(1, header) +
    rows.map((r, i) => line(i + 2, r)).join('') +
    '</sheetData></worksheet>';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
        '</Relationships>',
    ),
    'xl/workbook.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        `<sheets><sheet name="${xmlEncode(sheetName.slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '</Relationships>',
    ),
    'xl/styles.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
        '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
        '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
        '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
        '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
        '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
        '</styleSheet>',
    ),
    'xl/worksheets/sheet1.xml': strToU8(sheet),
  };
  return zipSync(files, { level: 6 });
}

/** Excel serial day (1900 date system, Lotus leap-year bug included) → YYYY-MM-DD; null when not a plausible date. */
export function excelSerialToDay(v: string): string | null {
  if (!/^\d{4,5}(\.\d+)?$/.test(v)) return null;
  const n = Math.floor(Number(v));
  if (n < 20000 || n > 80000) return null;
  const d = new Date(Date.UTC(1899, 11, 30) + n * 86_400_000);
  return d.toISOString().slice(0, 10);
}
