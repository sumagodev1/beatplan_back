import { readPdf } from '../../../test/support/pdf.js';
import { ELLIPSIS, pageText, runsOf, syllables, wrap } from './pdf-text.js';
import { PdfWriter } from './pdf-writer.js';
import type { ExportCell, ExportColumn, TableMeta } from './table.js';

/** PHASE11_CONTRACT §6.3, PDF: pages, formats of the organization, Hindi and Marathi. */
const col = (key: string, label: string, type: ExportColumn['type'] = 'TEXT'): ExportColumn => ({ key, label, type });
const COLUMNS = [
  col('n', 'No.', 'NUMBER'),
  col('name', 'Name'),
  col('d', 'Day', 'DATE'),
  col('t', 'Time', 'TIME'),
  col('at', 'Last visit', 'DATETIME'),
  col('a', 'Amount', 'MONEY'),
  col('p', 'Share', 'PERCENT'),
];
const make = async (rows: ExportCell[][], over: Partial<TableMeta> = {}) => {
  const parts: Uint8Array[] = [];
  const sink = { write: (c: Uint8Array | string) => Promise.resolve(void parts.push(Buffer.from(c as Uint8Array))) };
  const w = new PdfWriter(sink, {
    title: 'Customer list',
    columns: COLUMNS,
    timeZone: 'Asia/Kolkata',
    dateFormat: 'DD/MM/YYYY',
    timeFormat: 'hh:mm A',
    locale: 'en',
    organization: 'Sample Traders',
    person: 'Asha Patil',
    info: [{ label: 'Status', value: 'Active' }],
    startedAt: new Date('2027-01-04T03:42:00Z'),
    ...over,
  });
  await w.begin();
  await w.rows(rows);
  await w.end({ finishedAt: new Date('2027-01-04T10:45:00Z'), rows: rows.length });
  return readPdf(Buffer.concat(parts));
};
const row = (i: number): ExportCell[] => [
  i,
  `Customer ${i}`,
  '2027-01-04',
  '21:05',
  '2027-01-04T03:42:00Z',
  '-1234567.5',
  59.38,
];

describe('PDF', () => {
  it('title, organization, filters, person and times once; dates, times and amounts as the organization writes them', async () => {
    const { pages, total } = await make([row(1)]);
    expect(pages).toHaveLength(1);
    expect(total).toBe('1');
    const texts = pages[0]!.pieces.map((p) => p.text);
    expect(texts.slice(0, 5)).toEqual([
      'Customer list',
      'Sample Traders',
      'Status: Active',
      'Made by: Asha Patil',
      'Started: 04/01/2027 09:12 AM',
    ]);
    expect(texts.slice(5, 12)).toEqual(COLUMNS.map((c) => c.label));
    expect(texts.slice(12, 19)).toEqual([
      '1',
      'Customer 1',
      '04/01/2027',
      '09:05 PM',
      '04/01/2027 09:12 AM',
      '-12,34,567.50',
      '59.38%',
    ]);
    expect(texts.slice(19)).toEqual([
      'Rows: 1',
      'Started: 04/01/2027 09:12 AM · Finished: 04/01/2027 04:15 PM',
      'Customer list · Sample Traders',
      'Page 1 of ',
    ]);
    const iso = await make([row(1)], { dateFormat: 'YYYY-MM-DD', timeFormat: 'HH:mm' });
    expect(iso.pages[0]!.text).toContain('|2027-01-04|21:05|2027-01-04 09:12|');
  });

  it('a long table: the head on every page, page x of y, every row once and in order, nothing outside the page', async () => {
    const n = 400;
    const { pages, total } = await make(Array.from({ length: n }, (_, i) => row(i + 1)));
    expect(pages.length).toBeGreaterThan(5);
    expect(total).toBe(String(pages.length));
    for (const [i, p] of pages.entries()) {
      expect(p.text).toContain(COLUMNS.map((c) => c.label).join('|'));
      expect(p.text).toContain(`|Page ${i + 1} of `);
      for (const x of p.pieces) {
        expect(x.x).toBeGreaterThanOrEqual(28);
        expect(x.x).toBeLessThan(p.width - 28);
        expect(x.y).toBeGreaterThanOrEqual(28 - 0.1);
      }
      // rows end above the foot
      expect(Math.min(...p.pieces.slice(0, -2).map((x) => x.y))).toBeGreaterThan(40);
    }
    const names = pages.flatMap((p) => p.pieces.filter((x) => /^Customer \d+$/.test(x.text)).map((x) => x.text));
    expect(names).toEqual(Array.from({ length: n }, (_, i) => `Customer ${i + 1}`));
  });

  it('dates, times and amounts are never broken over two lines, also in a wide table', async () => {
    const columns = [0, 1, 2].flatMap((k) => COLUMNS.map((c) => ({ ...c, key: `${c.key}${k}` })));
    const { pages } = await make([[...row(1), ...row(2), ...row(3)]], { columns });
    for (const v of ['04/01/2027', '09:05 PM', '04/01/2027 09:12 AM', '-12,34,567.50', '59.38%'])
      expect(pages[0]!.pieces.filter((p) => p.text === v)).toHaveLength(3);
    // as many columns as a report may have: the page grows with them
    const many = Array.from({ length: 60 }, (_, i) => col(`c${i}`, `Heading ${i}`, 'DATETIME'));
    const wide = await make([many.map(() => '2027-01-04T03:42:00Z')], { columns: many });
    expect(wide.pages[0]!.pieces.filter((p) => p.text === '04/01/2027 09:12 AM')).toHaveLength(60);
    expect(Math.max(...wide.pages[0]!.pieces.map((p) => p.x))).toBeLessThan(wide.pages[0]!.width - 28);
  });

  it('Hindi and Marathi: joined letters are one sign, headings and page numbers in the language', async () => {
    const { pages, fonts, total } = await make([['क्षेत्र'], ['त्र्यंबकेश्वर'], ['पुणे 411001 MH']], {
      columns: [col('n', 'नाव')],
      locale: 'mr',
      title: 'ग्राहक यादी',
    });
    expect(fonts).toBe(4); // plain and bold of both
    const of = (s: string) => pages[0]!.pieces.find((p) => p.text === s);
    // क्षे त्र: seven characters, three signs (क्ष, the vowel sign above it, त्र)
    expect(of('क्षेत्र')?.glyphs).toBe(3);
    expect(of('त्र्यंबकेश्वर')!.glyphs).toBeLessThan('त्र्यंबकेश्वर'.length - 3);
    expect(pages[0]!.text).toContain('पुणे |411001 MH');
    expect(pages[0]!.text).toMatch(/पृष्ठ \|?1 \/ /);
    expect(total).toBe('1');
  });

  it('data is only drawn: no link, script, form or attachment, no marks that turn the text around', async () => {
    const evil = ['=HYPERLINK("http://x")', 'http://example.com', ') Tj /JS (x', 'a\u202egpj.exe', 'x\u0000\u0007y'];
    const { pages, raw } = await make(
      evil.map((e) => [e]),
      { columns: [col('n', '=1+1')], title: '/OpenAction (x)' },
    );
    expect(raw).not.toMatch(/\/(URI|Link|JavaScript|JS|OpenAction|AcroForm|EmbeddedFile|Launch|Annots)\b(?! \\?\()/);
    expect(pages[0]!.text).toContain('=HYPERLINK("http://x")|http://example.com|) Tj /JS (x|agpj.exe|x y');
  });

  it('long text is cut with …; characters of other scripts are named at the end; no rows says so', async () => {
    const { pages } = await make([['word '.repeat(5_000)], ['ગુજરાતી 🙂']], { columns: [col('n', 'Remark')] });
    const lines = pages[0]!.pieces.filter((p) => p.text.startsWith('word'));
    expect(lines).toHaveLength(12);
    expect(lines.at(-1)!.text.endsWith(ELLIPSIS)).toBe(true);
    expect(pages.at(-1)!.text).toContain('Some characters cannot be shown in a PDF');
    const none = await make([], { locale: 'hi' });
    expect(none.pages[0]!.text).toContain('कोई पंिक्त नहीं'); // in the order of the signs
    expect(none.pages[0]!.text).not.toContain('PDF');
  });

  it('the server has its turn: 1 500 rows are not made in one piece', async () => {
    await make([row(1)]);
    let worst = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      worst = Math.max(worst, performance.now() - last);
      last = performance.now();
    }, 1);
    await make(Array.from({ length: 1_500 }, (_, i) => row(i)));
    clearInterval(timer);
    expect(worst).toBeLessThan(400); // room for a busy machine
  });
});

describe('text of a page', () => {
  const width = (s: string) => [...s].length;
  it('lines: words whole, long words between syllables, the text of an exact fit stays on its line', () => {
    expect(wrap('aa bb cc', 5, 9, width)).toEqual(['aa bb', 'cc']);
    expect(wrap('abcdefgh', 3, 9, width)).toEqual(['abc', 'def', 'gh']);
    expect(wrap('a\n\nb', 5, 9, width)).toEqual(['a', '', 'b']);
    expect(wrap('aa bb cc dd', 5, 1, width)).toEqual([`aa b${ELLIPSIS}`]);
    expect(wrap('', 5, 9, width)).toEqual(['']);
  });
  it('syllables stay whole, runs go to the right font', () => {
    expect(syllables('क्षेत्र')).toEqual(['क्षे', 'त्र']);
    expect(syllables('कर्मचाऱ्यांनी').join('')).toBe('कर्मचाऱ्यांनी');
    for (const s of syllables('कर्मचाऱ्यांनी')) expect(s).not.toMatch(/^[\u0900-\u0903\u093a-\u094f]/);
    expect(runsOf('पुणे 411 MH')).toEqual([
      { font: 'deva', text: 'पुणे ' },
      { font: 'latin', text: '411 MH' },
    ]);
    expect(pageText('a\u202eb\u200bc\r\nd\u0007e\ud800')).toBe('abc\nd e\ufffd');
  });
});
