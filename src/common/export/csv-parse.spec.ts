import { toCsv } from './csv.js';
import { CsvError, csvObjects, parseCsv } from './csv-parse.js';

describe('parseCsv', () => {
  it('reads quoted cells, escapes, CRLF, BOM and Devanagari', () => {
    const t = parseCsv('﻿code,Label_EN,label_hi\r\nA,"Shop, closed","दुकान ""बंद"""\nB,x,\n\n');
    expect(t.header).toEqual(['code', 'label_en', 'label_hi']);
    expect(t.rows).toEqual([
      ['A', 'Shop, closed', 'दुकान "बंद"'],
      ['B', 'x', ''],
    ]);
    expect(csvObjects(t)[1]).toEqual({ code: 'B', label_en: 'x', label_hi: '' });
  });
  it('round-trips the exporter', () => {
    const csv = toCsv(
      ['a', 'b'],
      [
        ['x,y', 'multi\nline'],
        ['"q"', ''],
      ],
    );
    expect(parseCsv(csv).rows).toEqual([
      ['x,y', 'multi\nline'],
      ['"q"', ''],
    ]);
  });
  it('enforces limits and reports broken quoting', () => {
    expect(() => parseCsv('')).toThrow(CsvError);
    expect(() => parseCsv('a\n"open')).toThrow(/not closed/);
    expect(() => parseCsv('a\n1\n2\n3', { maxRows: 2 })).toThrow(/rows/);
    expect(() => parseCsv('a,b,c', { maxCells: 2 })).toThrow(/columns/);
  });
});
