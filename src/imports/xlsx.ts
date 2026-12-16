import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { attrOf, scanXml, XmlScanError, xmlDecode } from '../common/parse-worker/xml-scan.js';

/**
 * Minimal OOXML spreadsheet reader / writer (DECISIONS_LOG 2026-12-16 "XLSX parsing"): fflate (pure JS zip) plus a
 * small reader of the FIRST worksheet — shared strings, inline strings, numbers, booleans, formulas' cached values.
 * No styles: dates typed in Excel arrive as serial numbers and the import columns accept them (excelSerialToDay).
 * Limits protect the API: the uncompressed size of the parts read and the number of rows / columns. The XML is read
 * with a linear tokenizer (common/parse-worker/xml-scan.ts); unbalanced or mismatched tags → XLSX_INVALID.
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

export { xmlDecode };

const xmlEncode = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // XML 1.0 forbids most control characters
    // eslint-disable-next-line no-control-regex -- stripping the control characters is the point
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');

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

const invalid = () => new XlsxError('XLSX_INVALID', 'The file is not a valid .xlsx workbook');

/** Runs the linear scanner; malformed XML (unbalanced / mismatched tags, DTDs) → XLSX_INVALID. */
function scan(xml: string, h: Parameters<typeof scanXml>[1]): void {
  try {
    scanXml(xml, h);
  } catch (e) {
    if (e instanceof XmlScanError) throw invalid();
    throw e;
  }
}

/** Worksheet part of the FIRST sheet: workbook.xml's first <sheet r:id> resolved through the relationships part. */
function sheetPath(files: Record<string, Uint8Array>): string | null {
  const wb = files['xl/workbook.xml'];
  const rels = files['xl/_rels/workbook.xml.rels'];
  if (wb && rels) {
    let rid: string | null = null;
    scan(strFromU8(wb), {
      open(name, attrs) {
        if (rid === null && name === 'sheet') rid = attrOf(attrs, 'r:id') ?? '';
      },
    });
    let target: string | null = null;
    if (rid)
      scan(strFromU8(rels), {
        open(name, attrs) {
          // plain string comparison: the id is data, never a pattern (review L4)
          if (target === null && name === 'Relationship' && attrOf(attrs, 'Id') === rid)
            target = attrOf(attrs, 'Target');
        },
      });
    if (target) {
      const t = (target as string).replace(/^\//, '');
      const p = t.startsWith('xl/') ? t : `xl/${t}`;
      if (files[p]) return p;
    }
  }
  const sheets = Object.keys(files)
    .filter((k) => /^xl\/worksheets\/[^/]+\.xml$/.test(k))
    .sort();
  return sheets[0] ?? null;
}

/** Shared strings: the text of every <t> of each <si> (rich-text runs concatenated, phonetic <rPh> runs skipped). */
function sharedStrings(xml: string): string[] {
  const out: string[] = [];
  let cur: string[] | null = null;
  let inT = false;
  let rph = 0;
  scan(xml, {
    open(name, _a, self) {
      if (name === 'si') {
        if (cur) throw invalid();
        if (self) out.push('');
        else cur = [];
      } else if (name === 'rPh' && !self) rph++;
      else if (name === 't' && !self && cur && !rph) inT = true;
    },
    close(name) {
      if (name === 'si' && cur) {
        out.push(cur.join(''));
        cur = null;
      } else if (name === 'rPh') rph = Math.max(0, rph - 1);
      else if (name === 't') inT = false;
    },
    text(raw, cdata) {
      if (inT && cur) cur.push(cdata ? raw : xmlDecode(raw));
    },
  });
  return out;
}

/** Rows of the first worksheet as strings (missing cells = ''), trailing empty rows dropped. */
export function readXlsx(
  buf: Uint8Array,
  opts: { maxRows?: number; maxCols?: number; maxBytes?: number } = {},
): string[][] {
  const maxRows = opts.maxRows ?? 100_000;
  const maxCols = opts.maxCols ?? 200;
  // Uncompressed parts read: proportional to the row cap (≈ 2 KB per row + 1 MB of overhead), never above 64 MB.
  const maxBytes = opts.maxBytes ?? Math.min(64 * 1024 * 1024, 2048 * (maxRows + 1) + 1024 * 1024);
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
    throw invalid();
  }
  const path = sheetPath(files);
  if (!path) throw new XlsxError('XLSX_INVALID', 'The workbook has no worksheet');
  const ss = files['xl/sharedStrings.xml'];
  const shared = ss ? sharedStrings(strFromU8(ss)) : [];

  const rows: string[][] = [];
  let rowNo = 0;
  let cells: string[] | null = null;
  let col = -1;
  // current cell
  let inCell = false;
  let type = 'n';
  let v: string[] | null = null; // <v> text
  let inV = false;
  let isText: string[] | null = null; // <is><t> text
  let inIs = false;
  let inT = false;
  let rph = 0;
  const endCell = () => {
    const vs = v?.join('');
    let value = '';
    if (type === 's') value = vs !== undefined ? (shared[Number(vs)] ?? '') : '';
    else if (type === 'inlineStr') value = isText?.join('') ?? '';
    else if (type === 'b') value = vs === '1' ? 'TRUE' : vs === '0' ? 'FALSE' : '';
    else if (type === 'e') value = '';
    else value = vs ?? '';
    while (cells!.length < col) cells!.push('');
    cells![col] = value;
    inCell = false;
  };
  const endRow = () => {
    while (rows.length < rowNo - 1) rows.push([]);
    rows.push(cells!);
    cells = null;
  };
  scan(strFromU8(files[path]!), {
    open(name, attrs, self) {
      if (name === 'row') {
        if (cells) throw invalid();
        const r = attrOf(attrs, 'r');
        rowNo = r && /^\d{1,7}$/.test(r) ? Number(r) : rowNo + 1;
        if (rowNo <= rows.length) throw invalid(); // rows must ascend
        if (rowNo > maxRows + 1) throw new XlsxError('XLSX_TOO_MANY_ROWS', `More than ${maxRows} rows`);
        cells = [];
        col = -1;
        if (self) endRow();
      } else if (name === 'c') {
        if (!cells || inCell) throw invalid();
        const ref = attrOf(attrs, 'r');
        const letters = ref ? /^([A-Z]{1,3})\d*$/.exec(ref)?.[1] : undefined;
        col = letters ? columnIndex(letters) : col + 1;
        if (col >= maxCols) throw new XlsxError('XLSX_TOO_MANY_COLUMNS', `More than ${maxCols} columns`);
        type = attrOf(attrs, 't') ?? 'n';
        v = null;
        isText = null;
        inCell = true;
        if (self) endCell();
      } else if (inCell && !self) {
        if (name === 'v') {
          inV = true;
          v = [];
        } else if (name === 'is') {
          inIs = true;
          isText = [];
        } else if (name === 'rPh') rph++;
        else if (name === 't' && inIs && !rph) inT = true;
      }
    },
    close(name) {
      if (name === 'row' && cells) endRow();
      else if (name === 'c' && inCell) endCell();
      else if (name === 'v') inV = false;
      else if (name === 'is') inIs = false;
      else if (name === 'rPh') rph = Math.max(0, rph - 1);
      else if (name === 't') inT = false;
    },
    text(raw, cdata) {
      if (!inCell) return;
      const t = cdata ? raw : xmlDecode(raw);
      if (inV) v!.push(t);
      else if (inT) isText!.push(t);
    },
  });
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
