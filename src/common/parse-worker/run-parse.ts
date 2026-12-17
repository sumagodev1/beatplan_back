import { Worker } from 'node:worker_threads';
import type { KmlPlacemark } from '../../geo/geo.js';
import type { ParsedUpload } from '../../imports/parse-upload.js';
import type { ParseJob } from './parse-job.js';

/**
 * Error of an off-thread parse: the parser's own code (XLSX_INVALID, XLSX_TOO_LARGE, CSV_TOO_MANY_ROWS, FILE_EMPTY,
 * KML_INVALID, …), PARSE_TIMEOUT when the worker ran past the deadline, PARSE_FAILED for anything else (crash, OOM).
 */
export class ParseWorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ParseWorkerError';
  }
}

export const PARSE_TIMEOUT_MS = 20_000;

// Compiled build: parse.worker.js beside this file. Sources (vitest / tsx): the .ts worker through the tsx loader.
const fromTs = import.meta.url.endsWith('.ts');
const workerUrl = new URL(fromTs ? './parse.worker.ts' : './parse.worker.js', import.meta.url);

type Result<J> = J extends { op: 'upload' }
  ? ParsedUpload
  : J extends { op: 'kml' }
    ? KmlPlacemark[]
    : J extends { op: 'xlsxWrite' }
      ? Uint8Array
      : never;

/**
 * Runs one parse job in a fresh worker thread (security review 2026-12-16, H2 / H3) so a large or hostile file never
 * blocks the API's event loop: bounded heap, terminated after `timeoutMs`. The upload buffer is copied once into a
 * transferable ArrayBuffer.
 */
export function runParse<J extends ParseJob>(job: J, opts: { timeoutMs?: number } = {}): Promise<Result<J>> {
  const timeoutMs = opts.timeoutMs ?? PARSE_TIMEOUT_MS;
  return new Promise<Result<J>>((resolve, reject) => {
    const worker = new Worker(workerUrl, {
      execArgv: fromTs ? ['--import', 'tsx'] : [],
      resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 64 },
      stdout: false,
      stderr: false,
    });
    let settled = false;
    const done = (f: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      f();
      void worker.terminate();
    };
    const timer = setTimeout(
      () => done(() => reject(new ParseWorkerError('PARSE_TIMEOUT', `Parsing took longer than ${timeoutMs} ms`))),
      timeoutMs,
    );
    worker.once('message', (m: { ok: boolean; value?: unknown; code?: string; message?: string }) =>
      done(() =>
        m.ok
          ? resolve(m.value as Result<J>)
          : reject(new ParseWorkerError(m.code ?? 'PARSE_FAILED', m.message ?? 'The file could not be read')),
      ),
    );
    worker.once('error', (e) =>
      done(() => reject(new ParseWorkerError('PARSE_FAILED', e instanceof Error ? e.message : String(e)))),
    );
    worker.once('exit', (code) =>
      done(() => reject(new ParseWorkerError('PARSE_FAILED', `The parser stopped (exit ${code})`))),
    );
    if (job.op === 'upload') worker.postMessage(job, [job.buf]);
    else worker.postMessage(job);
  });
}

/** Copies a Buffer / Uint8Array view into its own ArrayBuffer (safe to transfer: pooled Buffers share memory). */
export function transferableCopy(buf: Uint8Array): ArrayBuffer {
  const ab = new ArrayBuffer(buf.byteLength);
  new Uint8Array(ab).set(buf);
  return ab;
}
