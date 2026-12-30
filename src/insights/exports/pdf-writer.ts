import { readFile } from 'node:fs/promises';
import type PDFDocument from 'pdfkit';
import type { GlyphRun, PdfFont, PdfRef } from 'pdfkit';
import { formatClock, formatDay } from '../../notifications/notification-format.js';
import { pageText, runsOf, type Script, wrap } from './pdf-text.js';
import type { ByteSink } from './spool.js';
import {
  decimalOf,
  decimalsOf,
  type ExportCell,
  type ExportColumn,
  instantOf,
  isNumeric,
  localParts,
  type EndSummary,
  type TableMeta,
} from './table.js';
import type { TableWriter } from './writers.js';

const L = {
  en: {
    page: (n: number) => `Page ${n} of `,
    person: 'Made by',
    started: 'Started',
    finished: 'Finished',
    rows: 'Rows',
    none: 'No rows',
    missing: 'Some characters cannot be shown in a PDF. The Excel and CSV files have them.',
  },
  hi: {
    page: (n: number) => `पृष्ठ ${n} / `,
    person: 'बनाने वाले',
    started: 'शुरू',
    finished: 'पूरा',
    rows: 'पंक्तियाँ',
    none: 'कोई पंक्ति नहीं',
    missing: 'कुछ अक्षर PDF में नहीं दिखाए जा सकते। वे Excel और CSV फ़ाइल में हैं।',
  },
  mr: {
    page: (n: number) => `पृष्ठ ${n} / `,
    person: 'तयार करणारे',
    started: 'सुरुवात',
    finished: 'पूर्ण',
    rows: 'ओळी',
    none: 'एकही ओळ नाही',
    missing: 'काही अक्षरे PDF मध्ये दाखवता येत नाहीत. ती Excel आणि CSV फाइलमध्ये आहेत.',
  },
} as const;

/** Landscape pages in points: A4, A3, A2. A table that needs more gets a wider page of its own. */
const PAGES: readonly [number, number][] = [
  [841.89, 595.28],
  [1190.55, 841.89],
  [1683.78, 1190.55],
];
const MARGIN = 28;
const FOOTER = 20;
const SIZE = 7.5;
/** Height of a line: room for the signs above and below Devanagari letters. */
const LINE = 1.45;
const PAD = 3;
/** Lines of one cell; the rest is cut with "…" (CSV and XLSX have the whole text). */
const CELL_LINES = 12;
const SAMPLE = 200;
const WIDEST = 170;
/** Other work of the server gets its turn after this long. */
const SLICE_MS = 12;
/** Measured words, and words set in a font, kept in memory. */
const WORDS = 20_000;
const SET_WORDS = 5_000;
/** Rounding never breaks a line that fits. */
const EPSILON = 0.001;

type Style = 'plain' | 'bold';
const FONT_FILES: Record<Style, Record<Script, string>> = {
  plain: { latin: 'NotoSans-Regular.ttf', deva: 'NotoSansDevanagari-Regular.ttf' },
  bold: { latin: 'NotoSans-Bold.ttf', deva: 'NotoSansDevanagari-Bold.ttf' },
};
// the same place seen from src/ and from dist/
const FONT_DIR = new URL('../../../assets/fonts/', import.meta.url);
let fonts: Promise<[string, Buffer][]> | null = null;
const loadFonts = () =>
  (fonts ??= Promise.all(
    Object.entries(FONT_FILES).flatMap(([style, files]) =>
      Object.entries(files).map(async ([script, file]): Promise<[string, Buffer]> => [
        `${style}-${script}`,
        await readFile(new URL(file, FONT_DIR)),
      ]),
    ),
  ).catch((e: unknown) => {
    fonts = null;
    throw e;
  }));

/** Signs that stand by themselves: never joined to what is beside them. */
const PIECES = /[0-9\u0966-\u096f.,:/%+\- ]|[^0-9\u0966-\u096f.,:/%+\- ]+/gu;

/**
 * Setting a word (which letters are joined, where the vowel signs go) is nearly all the work of a page. Words come
 * again, and what does not (numbers, dates, codes) is put together from single signs, so both are set once.
 */
function keepWords(font: PdfFont): void {
  const known = new Map<string, GlyphRun>();
  const one = (text: string): GlyphRun => {
    let run = known.get(text);
    if (!run) {
      if (known.size >= SET_WORDS) known.clear();
      run = font.layoutRun(text);
      known.set(text, run);
    }
    return run;
  };
  font.layoutCached = (text) => {
    const pieces = text.match(PIECES) ?? [];
    if (pieces.length < 2) return one(text);
    const out: GlyphRun = { glyphs: [], positions: [], advanceWidth: 0 };
    for (const p of pieces) {
      const run = one(p);
      out.glyphs.push(...run.glyphs);
      out.positions.push(...run.positions);
      out.advanceWidth += run.advanceWidth;
    }
    return out;
  };
}

/**
 * PDF (§6.3), page by page: a page is written as soon as it is full, so only the current one is in memory. The number
 * of pages is known at the end only; every footer points to one small drawing that is written last. The writer makes no
 * links, no scripts and no attachments; text of the data is only ever drawn.
 */
export class PdfWriter implements TableWriter {
  private readonly made: Uint8Array[] = [];
  private failed: Error | null = null;
  private doc: PDFDocument;
  private closed: Promise<void>;
  private total: PdfRef;
  private readonly t: (typeof L)[keyof typeof L];
  private readonly local: ReturnType<typeof localParts>;
  private readonly numbers = new Map<number, Intl.NumberFormat>();
  private readonly words = new Map<string, number>();
  private widths: number[] | null = null;
  private size: [number, number] = PAGES[0]!;
  private pages = 0;
  private y = 0;
  private missing = false;
  private turn = performance.now();

  constructor(
    private readonly sink: ByteSink,
    private readonly meta: TableMeta,
  ) {
    this.t = L[meta.locale as keyof typeof L] ?? L.en;
    this.local = localParts(meta.timeZone);
  }

  async begin(): Promise<void> {
    const [{ default: Pdf }, files] = await Promise.all([import('pdfkit'), loadFonts()]);
    this.doc = new Pdf({
      autoFirstPage: false,
      font: null,
      // its cache has no limit: see keepWords
      fontLayoutCache: false,
      lang: this.meta.locale,
      info: { Title: pageText(this.meta.title), CreationDate: this.meta.startedAt },
    });
    for (const [name, file] of files) {
      this.doc.registerFont(name, file);
      keepWords(this.doc.font(name)._font);
    }
    this.doc.on('data', (b: Uint8Array) => this.made.push(b));
    this.closed = new Promise((ok) => {
      this.doc.on('end', ok);
      this.doc.on('error', (e: Error) => {
        this.failed ??= e;
        ok();
      });
    });
    this.total = this.doc.ref({ Type: 'XObject', Subtype: 'Form', BBox: [0, -4, 60, 12] });
  }

  async rows(rows: readonly (readonly ExportCell[])[]): Promise<void> {
    this.turn = performance.now();
    const first = this.widths ? [] : rows.slice(0, SAMPLE).map((r) => this.texts(r));
    if (!this.widths) this.start(first);
    for (const [i, r] of rows.entries()) {
      this.row(first[i] ?? this.texts(r));
      if (performance.now() - this.turn > SLICE_MS) await this.flush();
    }
    await this.flush();
  }

  async end(o: EndSummary): Promise<void> {
    if (!this.widths) this.start([]);
    const at = (d: Date) => this.instant(d);
    const lines = [
      o.rows ? `${this.t.rows}: ${this.number(0).format(o.rows)}` : this.t.none,
      `${this.t.started}: ${at(this.meta.startedAt)} · ${this.t.finished}: ${at(o.finishedAt)}`,
      ...(this.missing ? [this.t.missing] : []),
      ...(o.lines ?? []).map((x) => `${x.label}: ${x.value}`),
    ];
    this.y += SIZE;
    for (const l of lines) this.paragraph(l, SIZE + 0.5, 'plain');
    this.footer();
    this.writeTotal();
    this.doc.end();
    await this.closed;
    await this.flush();
  }

  /** Bytes to the disk, and a turn for everything else this process does. */
  private async flush(): Promise<void> {
    if (this.failed) throw this.failed;
    for (const chunk of this.made.splice(0)) await this.sink.write(chunk);
    await new Promise((r) => setImmediate(r));
    this.turn = performance.now();
  }

  // ───────────────────────────── cells as text ─────────────────────────────

  private number(digits: number): Intl.NumberFormat {
    let f = this.numbers.get(digits);
    if (!f) {
      f = new Intl.NumberFormat('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
      this.numbers.set(digits, f);
    }
    return f;
  }

  private instant(d: Date): string {
    const p = this.local(d);
    return `${formatDay(p.day, this.meta)} ${formatClock(p.time, this.meta)}`;
  }

  private cell(c: ExportColumn, v: ExportCell): string {
    if (v === null || v === undefined || v === '') return '';
    if (isNumeric(c.type)) {
      const d = decimalOf(v);
      // the decimal text itself: a number with more digits than a double keeps them
      if (d !== null)
        return this.number(decimalsOf(c)).format(d as Intl.StringNumericLiteral) + (c.type === 'PERCENT' ? '%' : '');
    }
    const s = v instanceof Date ? v.toISOString() : String(v);
    if (c.type === 'DATE' && /^\d{4}-\d{2}-\d{2}$/.test(s)) return formatDay(s, this.meta);
    if (c.type === 'TIME' && /^\d{2}:\d{2}$/.test(s)) return formatClock(s, this.meta);
    if (c.type === 'DATETIME') {
      const at = instantOf(v);
      if (at) return this.instant(at);
    }
    return pageText(s);
  }

  private texts(r: readonly ExportCell[]): string[] {
    return this.meta.columns.map((c, i) => this.cell(c, r[i]));
  }

  // ───────────────────────────── drawing ─────────────────────────────

  private set(style: Style, script: Script, size: number): void {
    this.doc.font(`${style}-${script}`).fontSize(size);
  }

  /** Width of a text at size 1 (a word at a time, so that words that come again are not set again). */
  private measure(style: Style, text: string): number {
    const key = `${style}:${text}`;
    const known = this.words.get(key);
    if (known !== undefined) return known;
    let w = 0;
    for (const run of runsOf(text)) {
      this.set(style, run.font, 1);
      const { font } = this.doc._font;
      if (!this.missing) for (const c of run.text) this.missing ||= !font.hasGlyphForCodePoint(c.codePointAt(0)!);
      w += this.doc.widthOfString(run.text);
    }
    if (this.words.size >= WORDS) this.words.clear();
    this.words.set(key, w);
    return w;
  }

  private draw(text: string, x: number, baseline: number, size: number, style: Style): void {
    let at = x;
    const runs = runsOf(text);
    for (const [i, run] of runs.entries()) {
      this.set(style, run.font, size);
      this.doc.text(run.text, at, baseline, { lineBreak: false, baseline: 'alphabetic' });
      if (i < runs.length - 1) at += this.doc.widthOfString(run.text);
    }
  }

  private wrapped(text: string, width: number, max: number, size: number, style: Style): string[] {
    return wrap(text, width / size + EPSILON, max, (s) => this.measure(style, s));
  }

  private get inner(): number {
    return this.size[0] - 2 * MARGIN;
  }
  private get bottom(): number {
    return this.size[1] - MARGIN - FOOTER;
  }

  private page(header: boolean): void {
    if (this.pages) this.footer();
    this.pages++;
    this.doc.addPage({ size: this.size, margin: 0 });
    this.doc.page.xobjects.Total = this.total;
    this.y = MARGIN;
    if (header) this.header();
  }

  /** Lines over the whole width; a new page without table header when they do not fit. */
  private paragraph(text: string, size: number, style: Style, max = 4): void {
    for (const line of this.wrapped(pageText(text), this.inner, max, size, style)) {
      if (this.y + size * LINE > this.bottom) this.page(false);
      this.doc.fillColor('#1f2933');
      this.draw(line, MARGIN, this.y + size * 1.05, size, style);
      this.y += size * LINE;
    }
  }

  /** Name of the report, organization, what it was asked for, person and time; then the table begins. */
  private start(sample: string[][]): void {
    this.widths = this.columnWidths(sample);
    this.page(false);
    const m = this.meta;
    this.paragraph(m.title, 15, 'bold', 2);
    if (m.organization) this.paragraph(m.organization, 10, 'bold', 2);
    this.y += 3;
    for (const x of m.info) this.paragraph(`${x.label}: ${x.value}`, 8.5, 'plain');
    if (m.person) this.paragraph(`${this.t.person}: ${m.person}`, 8.5, 'plain', 1);
    this.paragraph(`${this.t.started}: ${this.instant(m.startedAt)}`, 8.5, 'plain', 1);
    this.y += 6;
    if (this.y > this.size[1] / 2) this.page(true);
    else this.header();
  }

  /**
   * A width per column from the first rows, the smallest page the table fits on, and the rest of that page shared out.
   * Dates and numbers keep room for their whole value.
   */
  private columnWidths(sample: string[][]): number[] {
    const widest = (texts: string[], style: Style) =>
      Math.max(0, ...texts.flatMap((s) => s.split(/[ \n]/)).map((w) => this.measure(style, w) * SIZE));
    const cols = this.meta.columns.map((c, i) => {
      const label = pageText(c.label);
      const cells = sample.map((r) => r[i]!);
      const whole = cells.map((s) => this.measure('plain', s.slice(0, 200)) * SIZE).sort((a, b) => a - b);
      const value = c.type === 'TEXT' ? 0 : Math.min(110, whole.at(-1) ?? 0);
      const word = Math.max(value, Math.min(70, widest([label], 'bold')));
      const min = Math.max(24, word, Math.min(48, widest(cells, 'plain')));
      const like = Math.max(min, Math.min(WIDEST, whole[Math.floor(whole.length * 0.95)] ?? 0));
      return { min: min + 2 * PAD, like: like + 2 * PAD };
    });
    const min = cols.reduce((a, c) => a + c.min, 0);
    const like = cols.reduce((a, c) => a + c.like, 0);
    this.size = PAGES.find((p) => min <= p[0] - 2 * MARGIN) ?? [min + 2 * MARGIN, PAGES.at(-1)![1]];
    const room = this.inner;
    if (like <= room) return cols.map((c) => (c.like * room) / like);
    const k = (room - min) / (like - min);
    return cols.map((c) => c.min + (c.like - c.min) * k);
  }

  private cells(texts: readonly string[], style: Style, max: number): { lines: string[][]; height: number } {
    const lines = texts.map((s, i) => (s ? this.wrapped(s, this.widths![i]! - 2 * PAD, max, SIZE, style) : []));
    return { lines, height: Math.max(1, ...lines.map((l) => l.length)) * SIZE * LINE + PAD };
  }

  private drawCells(lines: string[][], height: number, style: Style): void {
    let x = MARGIN;
    this.doc.fillColor('#1f2933');
    for (const [i, cell] of lines.entries()) {
      const width = this.widths![i]!;
      const right = isNumeric(this.meta.columns[i]!.type);
      for (const [n, line] of cell.entries()) {
        const at = right ? x + width - PAD - this.measure(style, line) * SIZE : x + PAD;
        this.draw(line, at, this.y + PAD / 2 + SIZE * (1.05 + n * LINE), SIZE, style);
      }
      x += width;
    }
    this.y += height;
    this.doc
      .moveTo(MARGIN, this.y)
      .lineTo(MARGIN + this.inner, this.y)
      .lineWidth(0.4)
      .stroke('#c9d1d9');
  }

  private header(): void {
    const { lines, height } = this.cells(
      this.meta.columns.map((c) => pageText(c.label)),
      'bold',
      4,
    );
    this.doc.rect(MARGIN, this.y, this.inner, height).fill('#e8ecf1');
    this.drawCells(lines, height, 'bold');
  }

  private row(texts: string[]): void {
    const { lines, height } = this.cells(texts, 'plain', CELL_LINES);
    if (this.y + height > this.bottom) this.page(true);
    this.drawCells(lines, height, 'plain');
  }

  private footer(): void {
    const y = this.size[1] - MARGIN;
    const size = SIZE;
    this.doc.fillColor('#52606d');
    const name = [this.meta.title, this.meta.organization].filter(Boolean).join(' · ');
    const [line] = this.wrapped(pageText(name), this.inner - 120, 1, size, 'plain');
    this.draw(line!, MARGIN, y, size, 'plain');
    const text = this.t.page(this.pages);
    // room for the number of pages that follows
    const x = this.size[0] - MARGIN - 24;
    this.draw(text, x - this.measure('plain', text) * size, y, size, 'plain');
    // pdfkit draws from the top of the page, the drawing itself stands upright
    this.doc.addContent(`q 1 0 0 -1 ${x.toFixed(2)} ${y.toFixed(2)} cm /Total Do Q`);
  }

  private writeTotal(): void {
    this.set('plain', 'latin', SIZE);
    const font = this.doc._font;
    const [glyphs] = font.encode(String(this.pages));
    this.total.data.Resources = { Font: { [font.id]: font.ref() } };
    this.total.end(`0.322 0.376 0.427 rg BT /${font.id} ${SIZE} Tf <${glyphs.join('')}> Tj ET`);
  }
}
