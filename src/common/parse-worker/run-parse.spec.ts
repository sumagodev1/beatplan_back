import { strToU8, zipSync } from 'fflate';
import { writeXlsx } from '../../imports/xlsx.js';
import { ParseWorkerError, runParse, transferableCopy } from './run-parse.js';

const upload = (buf: Uint8Array, fileName: string, maxRows = 100) =>
  runParse({ op: 'upload', buf: transferableCopy(buf), fileName, maxRows });

describe('parse worker (security H2 / H3: parsing off the request thread)', () => {
  it('parses CSV and XLSX uploads in a worker', async () => {
    await expect(upload(Buffer.from('a,b\n1,2\n'), 'f.csv')).resolves.toEqual({
      format: 'CSV',
      header: ['a', 'b'],
      rows: [['1', '2']],
    });
    await expect(upload(writeXlsx(['h'], [['x']]), 'f.xlsx')).resolves.toEqual({
      format: 'XLSX',
      header: ['h'],
      rows: [['x']],
    });
  }, 30_000);

  it('returns the parser error code', async () => {
    const bomb = zipSync({ 'xl/worksheets/sheet1.xml': strToU8('<row>'.repeat(150_000)) });
    await expect(upload(bomb, 'f.xlsx')).rejects.toMatchObject({ code: 'XLSX_INVALID' });
    await expect(upload(Buffer.from(''), 'f.csv')).rejects.toMatchObject({ code: 'FILE_EMPTY' });
    await expect(upload(Buffer.from('h\n1\n2\n3\n'), 'f.csv', 2)).rejects.toMatchObject({ code: 'CSV_TOO_MANY_ROWS' });
    await expect(runParse({ op: 'kml', text: '<Placemark>'.repeat(60_000) })).rejects.toBeInstanceOf(ParseWorkerError);
    await expect(runParse({ op: 'kml', text: '<!DOCTYPE x><kml/>' })).rejects.toMatchObject({ code: 'KML_INVALID' });
  }, 30_000);

  it('parses KML in a worker', async () => {
    const kml =
      '<kml><Placemark><name>A</name><Polygon><outerBoundaryIs><LinearRing><coordinates>' +
      '73.78,20 73.79,20 73.79,20.01 73.78,20</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark></kml>';
    const [p] = await runParse({ op: 'kml', text: kml });
    expect(p).toMatchObject({ name: 'A', code: null, geometry: { type: 'Polygon' } });
  }, 30_000);

  it('terminates a worker past the deadline (PARSE_TIMEOUT)', async () => {
    // monotonic clock (Date.now() follows wall-clock adjustments); the error and the elapsed time are kept so a failure
    // says which part broke: the code (a worker that crashed is PARSE_FAILED), too early, or the main thread late
    const t = performance.now();
    const err = await runParse({ op: 'sleep' }, { timeoutMs: 1500 }).then(
      () => null,
      (e: unknown) => e,
    );
    const ms = Math.round(performance.now() - t);
    expect(err, `after ${ms} ms`).toMatchObject({ code: 'PARSE_TIMEOUT' });
    expect(ms, 'not before the deadline').toBeGreaterThanOrEqual(1490);
    expect(ms, 'rejected within 3.5 s of the deadline').toBeLessThan(5000);
  }, 30_000);
});
