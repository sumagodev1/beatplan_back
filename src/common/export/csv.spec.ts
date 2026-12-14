import { AppError } from '../errors/app-error.js';
import { assertExportSize, toCsv } from './csv.js';

describe('CSV export (close-out E8)', () => {
  it('starts with a BOM, uses CRLF and quotes cells with commas, quotes or line breaks', () => {
    const csv = toCsv(
      ['a', 'b'],
      [
        ['x,y', 'say "hi"'],
        ['line\nbreak', 3],
      ],
    );
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.slice(1)).toBe('a,b\r\n"x,y","say ""hi"""\r\n"line\nbreak",3\r\n');
  });

  it('neutralises spreadsheet formulas and writes empty cells for null / undefined', () => {
    const csv = toCsv(['c'], [['=SUM(A1)'], ['+1'], ['-2'], ['@x'], [null], [undefined], [-5]]);
    expect(csv.slice(1).split('\r\n')).toEqual(['c', "'=SUM(A1)", "'+1", "'-2", "'@x", '', '', '-5', '']);
  });

  it('row cap → VALIDATION_FAILED details.reason TOO_MANY_ROWS', () => {
    expect(() => assertExportSize(10, 10)).not.toThrow();
    try {
      assertExportSize(11, 10);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect(e).toMatchObject({
        code: 'VALIDATION_FAILED',
        status: 400,
        details: { reason: 'TOO_MANY_ROWS', total: 11, max: 10 },
      });
    }
  });
});
