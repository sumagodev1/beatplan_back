/**
 * RFC 4180 CSV reader (imports): quoted cells with "" escapes, CR / LF / CRLF line ends, UTF-8 BOM stripped, blank
 * trailing lines ignored. Limits protect the API: at most `maxRows` data rows and `maxCells` cells per row.
 */
export type CsvTable = { header: string[]; rows: string[][] };

export class CsvError extends Error {
  constructor(
    readonly code: 'CSV_EMPTY' | 'CSV_TOO_MANY_ROWS' | 'CSV_TOO_MANY_COLUMNS' | 'CSV_UNTERMINATED_QUOTE',
    message: string,
  ) {
    super(message);
    this.name = 'CsvError';
  }
}

export function parseCsv(
  text: string,
  opts: { maxRows?: number; maxCells?: number; lowercaseHeader?: boolean } = {},
): CsvTable {
  const maxRows = opts.maxRows ?? 10_000;
  const maxCells = opts.maxCells ?? 200;
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const records: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  const pushCell = () => {
    row.push(cell);
    cell = '';
    if (row.length > maxCells) throw new CsvError('CSV_TOO_MANY_COLUMNS', `More than ${maxCells} columns`);
  };
  const pushRow = () => {
    pushCell();
    if (!(row.length === 1 && row[0] === '')) records.push(row);
    row = [];
    if (records.length > maxRows + 1) throw new CsvError('CSV_TOO_MANY_ROWS', `More than ${maxRows} rows`);
  };
  while (i < src.length) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      cell += c;
      i++;
      continue;
    }
    if (c === '"' && cell === '') {
      quoted = true;
      i++;
    } else if (c === ',') {
      pushCell();
      i++;
    } else if (c === '\r' || c === '\n') {
      pushRow();
      i += c === '\r' && src[i + 1] === '\n' ? 2 : 1;
    } else {
      cell += c;
      i++;
    }
  }
  if (quoted) throw new CsvError('CSV_UNTERMINATED_QUOTE', 'A quoted cell is not closed');
  if (cell !== '' || row.length) pushRow();
  const [header, ...rows] = records;
  if (!header) throw new CsvError('CSV_EMPTY', 'The file has no header row');
  return { header: header.map((h) => (opts.lowercaseHeader === false ? h.trim() : h.trim().toLowerCase())), rows };
}

/** Rows as objects keyed by the (lower-cased) header; missing cells are ''. */
export function csvObjects(t: CsvTable): Record<string, string>[] {
  return t.rows.map((r) => Object.fromEntries(t.header.map((h, i) => [h, r[i] ?? ''])));
}
