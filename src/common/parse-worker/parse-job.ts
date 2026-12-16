/** Jobs of the parse worker (see parse.worker.ts). `buf` is transferred, not copied. */
export type ParseJob =
  | { op: 'upload'; buf: ArrayBuffer; fileName: string; maxRows: number }
  | { op: 'kml'; text: string }
  /** Builds an XLSX export (security review M9): returns the zipped workbook bytes. */
  | { op: 'xlsxWrite'; header: string[]; rows: string[][]; sheetName: string }
  /** Test-only (NODE_ENV=test): never finishes — exercises the timeout. */
  | { op: 'sleep' };
