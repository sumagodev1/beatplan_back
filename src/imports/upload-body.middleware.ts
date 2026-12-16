import { AsyncResource } from 'node:async_hooks';
import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../common/errors/app-error.js';
import { toErrorEnvelope } from '../common/errors/error-envelope.js';

/** Content types of a bulk import upload (PHASE7_CONTRACT §2). `application/octet-stream` is not accepted (M8). */
export const IMPORT_UPLOAD_TYPES = [
  'text/csv',
  'application/csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
];
/** Largest upload body (bytes). */
export const IMPORT_UPLOAD_MAX_BYTES = 30 * 1024 * 1024;
/** POST /api/v1/admin/imports/:kind — the only route that reads a raw body. */
const UPLOAD_PATH = /^\/api\/v1\/admin\/imports\/[A-Za-z_]+\/?$/;

const reply = (req: Request, res: Response, e: AppError) => {
  const m = toErrorEnvelope(e, (req as Request & { id?: string }).id ?? '');
  res.status(m.status).json(m.body);
};

/**
 * Raw body reader of the import upload route only (security review M8). Every other route keeps the 1 MB JSON parser
 * and never buffers a raw body. Before reading a byte it requires a bearer token (the guards verify it after) and a
 * declared length within the limit; a body that grows past the limit while streaming is cut with 413.
 */
export function importUploadBody(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== 'POST' || !UPLOAD_PATH.test(req.path)) return next();
  const type = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (!IMPORT_UPLOAD_TYPES.includes(type)) return next();
  if (!/^Bearer\s+\S+/i.test(req.headers.authorization ?? ''))
    return reply(req, res, new AppError('UNAUTHENTICATED', 'Authentication required'));
  const declared = Number(req.headers['content-length'] ?? NaN);
  const tooLarge = () =>
    new AppError(
      'VALIDATION_FAILED',
      'The file is larger than 30 MB',
      [{ path: 'file', code: 'FILE_TOO_LARGE', params: { maxBytes: IMPORT_UPLOAD_MAX_BYTES } }],
      { status: 413 },
    );
  if (Number.isFinite(declared) && declared > IMPORT_UPLOAD_MAX_BYTES) {
    res.setHeader('Connection', 'close');
    return reply(req, res, tooLarge());
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let done = false;
  req.on('data', (c: Buffer) => {
    if (done) return;
    size += c.length;
    if (size > IMPORT_UPLOAD_MAX_BYTES) {
      done = true;
      chunks.length = 0;
      res.setHeader('Connection', 'close');
      reply(req, res, tooLarge());
      req.pause();
      return;
    }
    chunks.push(c);
  });
  // Stream events fire outside the request's async context: bind them so the guards still see RequestContext.
  req.on(
    'end',
    AsyncResource.bind(() => {
      if (done) return;
      done = true;
      (req as Request & { body: unknown }).body = Buffer.concat(chunks, size);
      next();
    }),
  );
  req.on(
    'error',
    AsyncResource.bind((e: Error) => {
      if (done) return;
      done = true;
      next(e);
    }),
  );
}
