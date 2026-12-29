import { strFromU8, unzipSync } from 'fflate';
import { readXlsx } from '../../imports/xlsx.js';
import type { ByteSink } from './spool.js';
import { exportFileName, type ExportCell, type ExportColumn, type TableMeta } from './table.js';
import { writerOf } from './writers.js';
import { columnName, sheetName, XlsxWriter } from './xlsx-writer.js';

/** PHASE11_CONTRACT §6.3, §11.2 B7a: CSV and XLSX (PDF: pdf-writer.spec.ts), formula injection in data, headers and names. */
class Memory implements ByteSink {
  readonly parts: Buffer[] = [];
  write(c: Uint8Array | string): Promise<void> {
    this.parts.push(Buffer.from(c as Uint8Array));
    return Promise.resolve();
  }
  get body() {
    return Buffer.concat(this.parts);
  }
}
const meta = (columns: ExportColumn[], over: Partial<TableMeta> = {}): TableMeta => ({
  title: 'Visit register',
  columns,
  timeZone: 'Asia/Kolkata',
  dateFormat: 'DD/MM/YYYY',
  timeFormat: 'HH:mm',
  locale: 'en',
  organization: 'Sample Traders',
  person: 'Asha Patil',
  info: [{ label: 'Period', value: 'January 2027' }],
  startedAt: new Date('2027-01-04T03:42:00Z'),
  ...over,
});
const write = async (
  format: 'CSV' | 'XLSX',
  columns: ExportColumn[],
  batches: ExportCell[][][],
  over: Partial<TableMeta> = {},
) => {
  const sink = new Memory();
  const w = writerOf(format).create(sink, meta(columns, over));
  await w.begin();
  for (const b of batches) await w.rows(b);
  await w.end({ finishedAt: new Date('2027-01-04T03:45:00Z'), rows: batches.flat().length });
  return sink.body;
};
const text = (key: string, label = key): ExportColumn => ({ key, label, type: 'TEXT' });
const parts = (b: Buffer) =>
  Object.fromEntries(Object.entries(unzipSync(b)).map(([k, v]) => [k, strFromU8(v)])) as Record<string, string>;

const EVIL = [
  '=1+1',
  '+1',
  '-1',
  '@SUM(A1)',
  '\t=1',
  '\r=1',
  ' =1+1',
  '  @x',
  '\u00a0=1',
  '＝1+1',
  '＋1',
  '－1',
  '＠x',
];

describe('CSV', () => {
  it('BOM, CRLF, one header line, plain numbers, ISO dates, Hindi and Marathi text', async () => {
    const b = await write(
      'CSV',
      [
        text('n', 'नाव'),
        { key: 'a', label: 'Amount', type: 'MONEY' },
        { key: 'd', label: 'Day', type: 'DATE' },
        { key: 't', label: 'Time', type: 'TIME' },
        { key: 'at', label: 'At', type: 'DATETIME' },
      ],
      [
        [['आशा "पाटील", पुणे', '-1234567890123.45', '2027-01-04', '09:12', '2027-01-04T03:42:00Z']],
        [[null, -1, null, '', undefined]],
      ],
    );
    expect(b.toString('utf8')).toBe(
      '\ufeffनाव,Amount,Day,Time,At\r\n' +
        '"आशा ""पाटील"", पुणे",-1234567890123.45,2027-01-04,09:12,2027-01-04 09:12\r\n' +
        ',-1,,,\r\n',
    );
  });

  it('formula injection: text, headers (labels, terms, custom field names) and words in number columns', async () => {
    const columns = [
      ...EVIL.map((e, i) => text(`c${i}`, e)),
      { key: 'n', label: '=n', type: 'NUMBER' } as ExportColumn,
    ];
    const body = (await write('CSV', columns, [[[...EVIL, '=2+2']]])).toString('utf8');
    // \r in a cell is quoted, all the others stand as they are
    const line = (cells: string[]) => cells.map((e) => (e.includes('\r') ? `"'${e}"` : `'${e}`)).join(',');
    expect(body).toBe(`\ufeff${line([...EVIL, '=n'])}\r\n${line([...EVIL, '=2+2'])}\r\n`);
  });
});

describe('XLSX', () => {
  it('formula injection: every text is a string cell, there is no formula and no link anywhere', async () => {
    const files = parts(
      await write(
        'XLSX',
        EVIL.map((e, i) => text(`c${i}`, e)),
        [[EVIL]],
        { title: '=HYPERLINK("x")' },
      ),
    );
    const sheet = files['xl/worksheets/sheet1.xml']!;
    expect(sheet).not.toMatch(/<f[ >]/);
    expect(sheet.match(/<c /g)).toHaveLength(EVIL.length * 2);
    expect(sheet.match(/t="inlineStr"/g)).toHaveLength(EVIL.length * 2);
    expect(Object.keys(files).filter((f) => /external|link|macro|vba/i.test(f))).toEqual([]);
    expect(files['xl/workbook.xml']).toContain('<sheet name="HYPERLINK(&quot;x&quot;)"');
  });

  it('numbers, percentages and dates are typed cells in the organization format; old dates stay readable', async () => {
    const b = await write(
      'XLSX',
      [
        text('n', 'Name & <Co>'),
        { key: 'a', label: 'Amount', type: 'MONEY' },
        { key: 'p', label: 'Share', type: 'PERCENT' },
        { key: 'd', label: 'Day', type: 'DATE' },
        { key: 't', label: 'Time', type: 'TIME' },
        { key: 'at', label: 'At', type: 'DATETIME' },
      ],
      [
        [['आशा <b> & "x" \u0007_x0041_', '-1.50', 59.38, '2027-01-04', '09:12', '2027-01-04T03:42:00Z']],
        [['', 'n/a', null, '1899-05-01', '25:00', 'soon']],
      ],
    );
    const files = parts(b);
    const s = files['xl/worksheets/sheet1.xml']!;
    expect(s).toContain(
      '<c r="B2" s="2"><v>-1.50</v></c><c r="C2" s="3"><v>59.38</v></c><c r="D2" s="4"><v>46391</v></c>',
    );
    expect(s).toContain('<c r="E2" s="5"><v>0.38333333333333336</v></c>');
    expect(s).toContain('<v>46391.38333333333</v>');
    expect(s).toContain('<autoFilter ref="A1:F3"/>');
    expect(s).toContain('state="frozen"');
    expect(files['xl/styles.xml']).toContain('formatCode="dd\\/mm\\/yyyy"');
    expect(files['xl/styles.xml']).toContain('formatCode="0.00&quot;%&quot;"');
    const rows = readXlsx(b);
    expect(rows[0]).toEqual(['Name & <Co>', 'Amount', 'Share', 'Day', 'Time', 'At']);
    expect(rows[2]).toEqual(['', 'n/a', '', '1899-05-01', '25:00', 'soon']);
    // a text that looks like Excel's own code for a character is kept as it was typed
    expect(s).toContain('आशा &lt;b&gt; &amp; &quot;x&quot; _x005F_x0041_');
    // the last sheet: what the file is, when it was started and finished
    expect(files['xl/worksheets/sheet2.xml']).toMatch(
      /Report.*Visit register.*Period.*January 2027.*Started.*46391\.38.*Finished.*Rows.*<v>2<\/v>/,
    );
    expect(files['xl/workbook.xml']).toContain('<sheet name="Information" sheetId="2"');
  });

  it('a new sheet when one is full, by rows and by size, each with its header', async () => {
    for (const limits of [
      { rows: 4, bytes: 2 ** 31 },
      { rows: 1_048_576, bytes: 700 },
    ]) {
      const sink = new Memory();
      const w = new XlsxWriter(sink, meta([text('a', 'A')]), limits);
      await w.begin();
      await w.rows(Array.from({ length: 5 }, (_, i) => [`r${i}`]));
      await w.rows(Array.from({ length: 2 }, (_, i) => [`s${i}`]));
      await w.end({ finishedAt: new Date(), rows: 7 });
      const files = parts(sink.body);
      const sheets = Object.keys(files).filter((f) => f.startsWith('xl/worksheets/')).length - 1;
      expect(sheets).toBeGreaterThan(1);
      const seen = Array.from({ length: sheets }, (_, i) => files[`xl/worksheets/sheet${i + 1}.xml`]!);
      for (const s of seen) expect(s).toContain('<row r="1"><c r="A1" s="1"');
      expect(seen.join('').match(/>[rs]\d</g)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 's0', 's1'].map((x) => `>${x}<`));
      expect(files['xl/workbook.xml']).toContain('name="Visit register (2)"');
    }
  });

  it('names of columns, sheets and files', () => {
    expect([0, 25, 26, 701, 702].map(columnName)).toEqual(['A', 'Z', 'AA', 'ZZ', 'AAA']);
    expect(sheetName("'a/b:c*?[x]\\", new Set())).toBe('a b c x');
    expect(sheetName('History', new Set())).toBe('History (2)');
    expect(sheetName('x'.repeat(40), new Set(['x'.repeat(31)]))).toBe(`${'x'.repeat(27)} (2)`);
    expect(sheetName('', new Set())).toBe('Export');
    expect(exportFileName('=cmd|../../a"b\n', '2027-01-04', 'csv')).toBe('cmd .. .. a b 2027-01-04.csv');
    expect(exportFileName('भेट नोंदवही', '2027-01-04', 'xlsx')).toBe('भेट नोंदवही 2027-01-04.xlsx');
    expect(exportFileName('...', '2027-01-04', 'csv')).toBe('export 2027-01-04.csv');
  });
});

it('a format that cannot be made: a clear answer with the ones that can', () => {
  expect(() => writerOf('ODS' as never)).toThrowError(
    expect.objectContaining({
      code: 'VALIDATION_FAILED',
      details: [
        { path: 'format', code: 'NOT_AVAILABLE', params: { format: 'ODS', available: ['CSV', 'XLSX', 'PDF'] } },
      ],
    }) as Error,
  );
});
