import { parentPort } from 'node:worker_threads';
import { KmlError, parseKml } from '../../geo/geo.js';
import { parseUpload, UploadParseError } from '../../imports/parse-upload.js';
import { writeXlsx } from '../../imports/xlsx.js';
import type { ParseJob } from './parse-job.js';

/**
 * Parse worker (security review 2026-12-16, H2 / H3): CSV / XLSX uploads and KML text are parsed off the API's event
 * loop. One job per worker; the parent terminates it on timeout. Replies `{ ok, value }` or `{ ok: false, code, message }`.
 */
function run(job: ParseJob): unknown {
  switch (job.op) {
    case 'upload':
      return parseUpload(new Uint8Array(job.buf), job.fileName, job.maxRows);
    case 'kml':
      return parseKml(job.text);
    case 'xlsxWrite':
      return writeXlsx(job.header, job.rows, job.sheetName);
    case 'sleep': {
      // test-only: a job that never finishes (timeout path)
      if (process.env.NODE_ENV !== 'test') throw new UploadParseError('INVALID_OP', 'Unknown parse op');
      for (;;) {
        /* spin */
      }
    }
  }
}

parentPort?.once('message', (job: ParseJob) => {
  try {
    parentPort!.postMessage({ ok: true, value: run(job) });
  } catch (e) {
    const code = e instanceof UploadParseError || e instanceof KmlError ? e.code : 'PARSE_FAILED';
    parentPort!.postMessage({ ok: false, code, message: e instanceof Error ? e.message : String(e) });
  }
});
