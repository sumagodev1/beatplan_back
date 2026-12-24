import { Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import type { ByteSink } from './spool.js';
import {
  decimalOf,
  decimalsOf,
  type ExportCell,
  type ExportColumn,
  instantOf,
  isNumeric,
  localParts,
  type TableMeta,
} from './table.js';
import type { TableWriter } from './writers.js';

/** Rows of a worksheet in Excel, the header included. */
const SHEET_ROWS = 1_048_576;
/**
 * Uncompressed size of one worksheet part. The ZIP writer has no 64-bit sizes (limit 4 GB), so a wide table starts its
 * next sheet long before that.
 */
const SHEET_BYTES = 2 ** 31;
/** Longest text of a cell in Excel. */
const CELL_CHARS = 32_767;
const DEFLATE_LEVEL = 4;

const L = {
  en: { sheet: 'Information', title: 'Report', started: 'Started', finished: 'Finished', rows: 'Rows' },
  hi: { sheet: 'जानकारी', title: 'रिपोर्ट', started: 'शुरू', finished: 'पूरा', rows: 'पंक्तियाँ' },
  mr: { sheet: 'माहिती', title: 'अहवाल', started: 'सुरुवात', finished: 'पूर्ण', rows: 'ओळी' },
} as const;

/** Half of a surrogate pair (a text cut in the middle) is no character of XML. */
const wellFormed = (s: string) => s.replace(/\p{Surrogate}/gu, '\ufffd');

/**
 * Text of an XML node: escaped, without characters XML 1.0 does not have. `_x0041_` is how Excel writes a character by
 * its code, so a text that contains such a sequence gets its underscore escaped.
 */
export function xmlText(s: string): string {
  return (
    wellFormed(s)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
      .replace(/_(?=x[0-9A-Fa-f]{4}_)/g, '_x005F_')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/\r/g, '&#13;')
  );
}

/** Sheet names: at most 31 characters, none of `[ ] : * ? / \`, no quote at the ends, not empty, each one once. */
export function sheetName(title: string, taken: ReadonlySet<string>): string {
  const clean =
    title
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f[\]:*?/\\]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[\s'=+\-@＝＋－＠]+|[\s']+$/g, '') || 'Export';
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : ` (${n})`;
    // "History" is a name Excel keeps for itself
    const cut = `${wellFormed(clean.slice(0, 31 - suffix.length)).trimEnd()}${suffix}`;
    if (!taken.has(cut.toLowerCase()) && cut.toLowerCase() !== 'history') return cut;
  }
}

/** 0 → A, 26 → AA */
export function columnName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const DAY = 86_400_000;
/** Days since 1899-12-30; null before 1900-03-01, where Excel's calendar is a day off (written as text then). */
function serialDay(day: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const t = Date.parse(`${day}T00:00:00Z`);
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== day) return null;
  const n = Math.round((t - Date.UTC(1899, 11, 30)) / DAY);
  return n >= 61 ? n : null;
}
function serialTime(time: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  return m ? (Number(m[1]) * 60 + Number(m[2])) / 1440 : null;
}

/** Organization date format → Excel number format (DD/MM/YYYY → dd\/mm\/yyyy). */
const dateCode = (f: string) => f.toLowerCase().replace(/[^dmy]/g, (c) => `\\${c}`);

/**
 * XLSX (§6.3) as a stream: every batch is packed at once, only the packed bytes of the batch are in memory. Text is
 * always an inline string cell, so nothing in the data can become a formula; the writer never writes a formula, a link
 * or an external reference. The last sheet says what the file is and when it was made.
 */
export class XlsxWriter implements TableWriter {
  private readonly packed: Uint8Array[] = [];
  private failed: Error | null = null;
  private readonly zip = new Zip((err, data) => {
    if (err) this.failed ??= err;
    else this.packed.push(data);
  });
  private readonly names: string[] = [];
  private readonly taken = new Set<string>();
  private readonly cols: string[];
  private readonly local: ReturnType<typeof localParts>;
  /** number format → style index (0 plain, 1 header) */
  private readonly styles = new Map<string, number>();
  private readonly styleOf: number[];
  private readonly dateTimeStyle: number;
  private sheet: { file: ZipDeflate; row: number; bytes: number } | null = null;

  constructor(
    private readonly sink: ByteSink,
    private readonly meta: TableMeta,
    private readonly limits: { rows: number; bytes: number } = { rows: SHEET_ROWS, bytes: SHEET_BYTES },
  ) {
    this.cols = meta.columns.map((_, i) => columnName(i));
    this.local = localParts(meta.timeZone);
    this.styleOf = meta.columns.map((c) => this.style(this.format(c)));
    this.dateTimeStyle = this.style(`${dateCode(meta.dateFormat)}\\ hh:mm`);
  }

  private style(code: string | null): number {
    if (!code) return 0;
    if (!this.styles.has(code)) this.styles.set(code, this.styles.size + 2);
    return this.styles.get(code)!;
  }

  private format(c: ExportColumn): string | null {
    const digits = decimalsOf(c);
    const places = digits ? `.${'0'.repeat(digits)}` : '';
    switch (c.type) {
      case 'NUMBER':
        return digits ? `0${places}` : '0';
      case 'MONEY':
        return `#,##0${places}`;
      case 'PERCENT':
        return `0${places}"%"`;
      case 'DATE':
        return dateCode(this.meta.dateFormat);
      case 'TIME':
        return 'hh:mm';
      case 'DATETIME':
        return `${dateCode(this.meta.dateFormat)}\\ hh:mm`;
      default:
        return null;
    }
  }

  private async flush(): Promise<void> {
    if (this.failed) throw this.failed;
    for (const chunk of this.packed.splice(0)) await this.sink.write(chunk);
  }

  async begin(): Promise<void> {
    await this.openSheet();
  }

  private async openSheet(): Promise<void> {
    const name = sheetName(this.meta.title, this.taken);
    this.names.push(name);
    this.taken.add(name.toLowerCase());
    const file = new ZipDeflate(`xl/worksheets/sheet${this.names.length}.xml`, { level: DEFLATE_LEVEL });
    this.zip.add(file);
    this.sheet = { file, row: 1, bytes: 0 };
    const widths = this.meta.columns.map((c, i) => {
      const w = Math.min(48, Math.max(c.type === 'TEXT' ? 18 : 12, [...c.label].length + 3));
      return `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`;
    });
    this.push(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
        `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>` +
        `${widths.length ? `<cols>${widths.join('')}</cols>` : ''}<sheetData><row r="1">` +
        this.meta.columns.map((c, i) => this.text(`${this.cols[i]}1`, c.label, 1)).join('') +
        '</row>',
    );
    await this.flush();
  }

  private push(xml: string, last = false): void {
    const b = Buffer.from(xml, 'utf8');
    this.sheet!.bytes += b.length;
    this.sheet!.file.push(b, last);
  }

  private async closeSheet(): Promise<void> {
    const s = this.sheet!;
    const range = this.cols.length ? `<autoFilter ref="A1:${this.cols.at(-1)}${s.row}"/>` : '';
    this.push(`</sheetData>${range}</worksheet>`, true);
    this.sheet = null;
    await this.flush();
  }

  async rows(rows: readonly (readonly ExportCell[])[]): Promise<void> {
    let xml = '';
    for (const r of rows) {
      if (this.sheet!.row >= this.limits.rows || this.sheet!.bytes + xml.length >= this.limits.bytes) {
        if (xml) this.push(xml);
        xml = '';
        await this.closeSheet();
        await this.openSheet();
      }
      const n = ++this.sheet!.row;
      xml += `<row r="${n}">`;
      for (let i = 0; i < this.cols.length; i++) xml += this.cell(i, `${this.cols[i]}${n}`, r[i]);
      xml += '</row>';
    }
    if (xml) this.push(xml);
    await this.flush();
  }

  private text(ref: string, v: string, style = 0): string {
    const s = v.length > CELL_CHARS ? v.slice(0, CELL_CHARS) : v;
    return `<c r="${ref}"${style ? ` s="${style}"` : ''} t="inlineStr"><is><t xml:space="preserve">${xmlText(s)}</t></is></c>`;
  }

  private cell(i: number, ref: string, v: ExportCell): string {
    if (v === null || v === undefined || v === '') return '';
    const c = this.meta.columns[i]!;
    let n: string | number | null = null;
    if (isNumeric(c.type)) n = decimalOf(v);
    else if (c.type === 'DATE') n = serialDay(String(v));
    else if (c.type === 'TIME') n = serialTime(String(v));
    else if (c.type === 'DATETIME') {
      const at = instantOf(v);
      if (at) {
        const p = this.local(at);
        const day = serialDay(p.day);
        if (day === null) return this.text(ref, `${p.day} ${p.time}`);
        n = day + serialTime(p.time)!;
      }
    }
    // what does not fit its column (an old date, a word in a number column) is shown as the text it is
    if (n === null) return this.text(ref, v instanceof Date ? v.toISOString() : String(v));
    return `<c r="${ref}" s="${this.styleOf[i]}"><v>${n}</v></c>`;
  }

  async end(o: { finishedAt: Date; rows: number }): Promise<void> {
    await this.closeSheet();
    this.info(o);
    const sheets = this.names.map((name, i) => ({ name, id: i + 1 }));
    const main = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
    const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
    const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
    this.part(
      'xl/workbook.xml',
      `${head}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets>` +
        sheets.map((s) => `<sheet name="${xmlText(s.name)}" sheetId="${s.id}" r:id="rId${s.id}"/>`).join('') +
        '</sheets></workbook>',
    );
    this.part(
      'xl/_rels/workbook.xml.rels',
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        sheets
          .map((s) => `<Relationship Id="rId${s.id}" Type="${rel}/worksheet" Target="worksheets/sheet${s.id}.xml"/>`)
          .join('') +
        `<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    );
    this.part('xl/styles.xml', head + this.stylesXml());
    this.part(
      '_rels/.rels',
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    );
    this.part(
      '[Content_Types].xml',
      `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${main}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${main}.styles+xml"/>` +
        sheets
          .map((s) => `<Override PartName="/xl/worksheets/sheet${s.id}.xml" ContentType="${main}.worksheet+xml"/>`)
          .join('') +
        '</Types>',
    );
    this.zip.end();
    await this.flush();
  }

  /** Last sheet: name of the report, what it was asked for, start and end time, rows. */
  private info(o: { finishedAt: Date; rows: number }): void {
    const t = L[this.meta.locale as keyof typeof L] ?? L.en;
    const name = sheetName(t.sheet, this.taken);
    this.names.push(name);
    const at = (d: Date) => {
      const p = this.local(d);
      return { v: serialDay(p.day)! + serialTime(p.time)!, s: this.dateTimeStyle };
    };
    const lines: [string, string | { v: number; s: number }][] = [
      [t.title, this.meta.title],
      ...this.meta.info.map((x): [string, string] => [x.label, x.value]),
      [t.started, at(this.meta.startedAt)],
      [t.finished, at(o.finishedAt)],
      [t.rows, { v: o.rows, s: 0 }],
    ];
    const rows = lines.map(
      ([label, value], i) =>
        `<row r="${i + 1}">${this.text(`A${i + 1}`, label, 1)}${
          typeof value === 'string'
            ? this.text(`B${i + 1}`, value)
            : `<c r="B${i + 1}" s="${value.s}"><v>${value.v}</v></c>`
        }</row>`,
    );
    this.part(
      `xl/worksheets/sheet${this.names.length}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols><col min="1" max="1" width="24" customWidth="1"/><col min="2" max="2" width="48" customWidth="1"/></cols><sheetData>${rows.join('')}</sheetData></worksheet>`,
    );
  }

  private stylesXml(): string {
    const formats = [...this.styles.keys()];
    return (
      `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      (formats.length
        ? `<numFmts count="${formats.length}">${formats.map((f, i) => `<numFmt numFmtId="${164 + i}" formatCode="${xmlText(f)}"/>`).join('')}</numFmts>`
        : '') +
      `<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>` +
      `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
      `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
      `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
      `<cellXfs count="${formats.length + 2}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>` +
      formats
        .map((_, i) => `<xf numFmtId="${164 + i}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`)
        .join('') +
      `</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`
    );
  }

  private part(name: string, xml: string): void {
    const f = new ZipPassThrough(name);
    this.zip.add(f);
    f.push(Buffer.from(xml, 'utf8'), true);
  }
}
