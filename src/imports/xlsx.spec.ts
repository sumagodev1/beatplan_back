import { strToU8, zipSync } from 'fflate';
import { cell, parseBool, parseDay } from './import-handler.js';
import { columnIndex, columnName, excelSerialToDay, readXlsx, writeXlsx, XlsxError } from './xlsx.js';
import { parseUpload } from './parse-upload.js';
import { isoWeekday, shiftMinutes, weekOfMonth, weeklyOffOn } from '../org-setup/org-setup.service.js';

describe('xlsx reader / writer', () => {
  it('round-trips strings including XML specials, unicode and empty cells', () => {
    const buf = writeXlsx(
      ['a', 'b & c', 'नाम'],
      [
        ['1', '', '<x>'],
        ['"q"', 'मराठी', ''],
      ],
    );
    expect(readXlsx(buf)).toEqual([
      ['a', 'b & c', 'नाम'],
      ['1', '', '<x>'],
      ['"q"', 'मराठी', ''],
    ]);
  });

  it('reads shared strings, numbers, booleans, sparse cells and skips trailing empty rows', () => {
    const sheet =
      '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>' +
      '<row r="3"><c r="A3"><v>45678</v></c><c r="B3" t="b"><v>1</v></c><c r="C3" t="str"><v>x&amp;y</v></c></row>' +
      '<row r="4"><c r="A4" t="s"><v>2</v></c></row>' +
      '</sheetData></worksheet>';
    const shared = '<sst><si><t>code</t></si><si><r><t>na</t></r><r><t>me</t></r></si><si><t></t></si></sst>';
    const buf = zipSync({
      'xl/worksheets/sheet1.xml': strToU8(sheet),
      'xl/sharedStrings.xml': strToU8(shared),
    });
    expect(readXlsx(buf)).toEqual([['code', '', 'name'], [], ['45678', 'TRUE', 'x&y']]);
  });

  it('refuses non-zip and over-limit workbooks', () => {
    expect(() => readXlsx(strToU8('not a zip'))).toThrow(XlsxError);
    const rows = Array.from({ length: 5 }, (_, i) => [String(i)]);
    expect(() => readXlsx(writeXlsx(['h'], rows), { maxRows: 3 })).toThrow(/More than 3 rows/);
  });

  it('column names and indexes', () => {
    expect(columnName(0)).toBe('A');
    expect(columnName(27)).toBe('AB');
    expect(columnIndex('AB')).toBe(27);
    expect(excelSerialToDay('45678')).toBe('2025-01-21');
    expect(excelSerialToDay('12')).toBeNull();
  });

  it('parseUpload detects XLSX by signature and CSV otherwise', () => {
    const x = parseUpload(Buffer.from(writeXlsx(['a'], [['1']])), 'f.bin', 10);
    expect(x).toEqual({ format: 'XLSX', header: ['a'], rows: [['1']] });
    const c = parseUpload(Buffer.from('﻿a,b\n1,2\n'), 'f.csv', 10);
    expect(c).toEqual({ format: 'CSV', header: ['a', 'b'], rows: [['1', '2']] });
  });
});

describe('xlsx reader is linear and strict (security H2, review L4)', () => {
  const book = (sheet: string, extra: Record<string, Uint8Array> = {}) =>
    zipSync({ 'xl/worksheets/sheet1.xml': strToU8(sheet), ...extra }, { level: 9 });
  const ms = (f: () => unknown) => {
    const t = performance.now();
    f();
    return performance.now() - t;
  };

  it.each([100_000, 150_000])('%i unclosed <row> tags are refused in < 200 ms', (n) => {
    const buf = book(`<worksheet><sheetData>${'<row>'.repeat(n)}</sheetData></worksheet>`);
    expect(buf.length).toBeLessThan(5000);
    const t = ms(() => expect(() => readXlsx(buf, { maxRows: 200_000 })).toThrow(XlsxError));
    expect(t).toBeLessThan(200);
  });

  it('unclosed <c> / <si> and mismatched tags → XLSX_INVALID', () => {
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return (e as XlsxError).code;
      }
      return null;
    };
    expect(code(() => readXlsx(book('<worksheet><sheetData><row><c><v>1</v></row></sheetData></worksheet>')))).toBe(
      'XLSX_INVALID',
    );
    const ss = strToU8(`<sst>${'<si><t>x</t>'.repeat(50_000)}</sst>`);
    const t = ms(() =>
      expect(code(() => readXlsx(book('<worksheet><sheetData/></worksheet>', { 'xl/sharedStrings.xml': ss })))).toBe(
        'XLSX_INVALID',
      ),
    );
    expect(t).toBeLessThan(200);
    expect(code(() => readXlsx(book('<!DOCTYPE x [<!ENTITY a "b">]><worksheet><sheetData/></worksheet>')))).toBe(
      'XLSX_INVALID',
    );
  });

  it('a relationship id with regex metacharacters is compared as text (no SyntaxError)', () => {
    const buf = zipSync({
      'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="a" r:id="rId1[(*+?"/></sheets></workbook>'),
      'xl/_rels/workbook.xml.rels': strToU8(
        '<Relationships><Relationship Id="rId1[(*+?" Target="worksheets/data.xml"/></Relationships>',
      ),
      'xl/worksheets/data.xml': strToU8(
        '<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>ok</t></is></c></row></sheetData></worksheet>',
      ),
    });
    expect(readXlsx(buf)).toEqual([['ok']]);
  });

  it('caps the uncompressed size relative to maxRows', () => {
    const big = `<worksheet><sheetData><row r="1"><c t="inlineStr"><is><t>${'x'.repeat(2_000_000)}</t></is></c></row></sheetData></worksheet>`;
    expect(() => readXlsx(book(big), { maxRows: 10 })).toThrow(/too large/);
    expect(readXlsx(book(big), { maxRows: 1000 })[0]![0]).toHaveLength(2_000_000);
  });

  it('skips phonetic runs and formulas, keeps cached values and CDATA', () => {
    const sheet =
      '<worksheet><sheetData><row r="1">' +
      '<c r="A1" t="str"><f>CONCAT("a","b")</f><v>ab</v></c>' +
      '<c r="B1" t="inlineStr"><is><r><t>na</t></r><rPh><t>ignored</t></rPh><r><t xml:space="preserve"><![CDATA[me<]]></t></r></is></c>' +
      '<c r="C1" t="s"><v>0</v></c>' +
      '</row></sheetData></worksheet>';
    const ss = strToU8('<sst><si><t>k</t><rPh sb="0" eb="1"><t>K</t></rPh></si></sst>');
    expect(readXlsx(book(sheet, { 'xl/sharedStrings.xml': ss }))).toEqual([['ab', 'name<', 'k']]);
  });
});

describe('import cell helpers', () => {
  it('parseDay accepts ISO, DD/MM/YYYY, Excel serials; refuses impossible dates', () => {
    expect(parseDay('2027-1-5')).toBe('2027-01-05');
    expect(parseDay('05/01/2027')).toBe('2027-01-05');
    expect(parseDay('5-1-2027')).toBe('2027-01-05');
    expect(parseDay('2027-02-30')).toBeNull();
    expect(parseDay('hello')).toBeNull();
    expect(parseDay('45678')).toBe('2025-01-21');
  });
  it('parseBool', () => {
    expect(parseBool('', true)).toBe(true);
    expect(parseBool('Yes', false)).toBe(true);
    expect(parseBool('0', true)).toBe(false);
    expect(parseBool('maybe', true)).toBeNull();
    expect(cell({ rowNo: 2, data: { a: ' x ' } }, 'a')).toBe('x');
  });
});

describe('calendar helpers', () => {
  it('weekday, week of month, alternate-week offs, overnight shifts', () => {
    expect(isoWeekday('2027-01-03')).toBe(7);
    expect(isoWeekday('2027-01-04')).toBe(1);
    expect(weekOfMonth('2027-01-09')).toBe(2);
    expect(weekOfMonth('2027-01-29')).toBe(5);
    const offs = [
      { weekday: 7, weeks: [], halfDay: false },
      { weekday: 6, weeks: [2, 4], halfDay: true },
    ];
    expect(weeklyOffOn(offs, '2027-01-03')).toBe('FULL');
    expect(weeklyOffOn(offs, '2027-01-09')).toBe('HALF');
    expect(weeklyOffOn(offs, '2027-01-16')).toBeNull();
    expect(shiftMinutes('09:30', '18:30')).toBe(540);
    expect(shiftMinutes('22:00', '06:00')).toBe(480);
  });
});
