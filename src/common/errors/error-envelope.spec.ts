import { HttpException, NotFoundException } from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { z } from 'zod';
import { ErrorEnvelope } from '../../contracts/common.js';
import { ERROR_CODES, ERROR_HTTP } from '../../contracts/error-codes.js';
import { paginated } from '../http/envelope.js';
import { toSuccessEnvelope } from '../http/response.interceptor.js';
import { CommitOutcomeUnknownError, markDatabaseError } from '../prisma-errors.js';
import { AppError } from './app-error.js';
import { toErrorEnvelope } from './error-envelope.js';

describe('standard error envelope', () => {
  it('maps AppError exactly to {success:false,error:{code,message,details,retryable},meta:{requestId}}', () => {
    const m = toErrorEnvelope(new AppError('FORCE_UPDATE_REQUIRED', 'Update', { reason: 'BELOW_MINIMUM' }), 'req-1');
    expect(m.status).toBe(426);
    expect(m.body).toEqual({
      success: false,
      error: {
        code: 'FORCE_UPDATE_REQUIRED',
        message: 'Update',
        details: { reason: 'BELOW_MINIMUM' },
        retryable: false,
      },
      meta: { requestId: 'req-1' },
    });
    expect(ErrorEnvelope.parse(m.body)).toBeTruthy();
  });
  it('maps zod errors to VALIDATION_FAILED with field paths', () => {
    const r = z.object({ a: z.string() }).safeParse({});
    const m = toErrorEnvelope(r.error, 'r');
    expect(m.status).toBe(400);
    expect(m.body.error.code).toBe('VALIDATION_FAILED');
    expect(m.body.error.details).toEqual([{ path: 'a', message: expect.any(String) }]);
  });
  it('maps framework exceptions to stable codes', () => {
    expect(toErrorEnvelope(new NotFoundException(), 'r').body.error.code).toBe('NOT_FOUND');
    const t = toErrorEnvelope(new ThrottlerException(), 'r');
    expect(t.status).toBe(429);
    expect(t.body.error).toMatchObject({ code: 'RATE_LIMITED', retryable: true });
    expect(toErrorEnvelope(new HttpException('x', 401), 'r').body.error.code).toBe('UNAUTHENTICATED');
    expect(toErrorEnvelope({ type: 'entity.parse.failed', status: 400 }, 'r').body.error.code).toBe(
      'VALIDATION_FAILED',
    );
  });
  it('never leaks internals for unexpected errors', () => {
    const m = toErrorEnvelope(new Error('password=secret at db.ts:12'), 'r');
    expect(m.status).toBe(500);
    expect(m.unexpected).toBe(true);
    expect(m.body.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Unexpected server error', retryable: true });
  });
  it('maps MAINTENANCE_BLOCKED to 503 and DEVICE_REVOKED to 403', () => {
    expect(ERROR_HTTP.MAINTENANCE_BLOCKED.status).toBe(503);
    expect(ERROR_HTTP.DEVICE_REVOKED.status).toBe(403);
    expect(ERROR_CODES).toContain('DUPLICATE');
  });
});

describe('standard success envelope', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  it('wraps data with meta', () => {
    expect(toSuccessEnvelope({ a: 1 }, 'req', now)).toEqual({
      success: true,
      data: { a: 1 },
      meta: { requestId: 'req', timestamp: '2026-01-01T00:00:00.000Z' },
    });
  });
  it('adds pagination for paginated results', () => {
    expect(toSuccessEnvelope(paginated([1], 'c2', true), 'req', now)).toEqual({
      success: true,
      data: [1],
      meta: { requestId: 'req', timestamp: '2026-01-01T00:00:00.000Z' },
      pagination: { nextCursor: 'c2', hasMore: true },
    });
  });
  it('maps a database unique violation to DUPLICATE (409), never a 500', () => {
    const m = toErrorEnvelope(Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }), 'r');
    expect(m).toMatchObject({ status: 409, unexpected: false, body: { error: { code: 'DUPLICATE' } } });
  });
  it('maps a serialization failure (P2034 / 40001) to CONFLICT 409 retryable, never a 500', () => {
    for (const e of [
      Object.assign(new Error('Transaction failed due to a write conflict or a deadlock'), { code: 'P2034' }),
      Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' }),
    ]) {
      expect(toErrorEnvelope(e, 'r')).toMatchObject({
        status: 409,
        unexpected: false,
        body: { error: { code: 'CONFLICT', retryable: true } },
      });
    }
  });
  it('maps an exclusion violation (23P01, overlapping dated rows) to CONFLICT 409 OVERLAPPING_ASSIGNMENT', () => {
    for (const e of [
      Object.assign(new Error('conflicting key value violates exclusion constraint "x"'), { code: '23P01' }),
      Object.assign(new Error('driver error'), { meta: { driverAdapterError: { cause: { originalCode: '23P01' } } } }),
    ]) {
      expect(toErrorEnvelope(e, 'r')).toMatchObject({
        status: 409,
        unexpected: false,
        body: { error: { code: 'CONFLICT', details: { reason: 'OVERLAPPING_ASSIGNMENT' } } },
      });
    }
  });

  it('a NUL character the database cannot store (22021, 22P05) → 400 VALIDATION_FAILED, naming no value', () => {
    for (const e of [
      Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00 secret-value'), { code: '22021' }),
      Object.assign(new Error('driver error'), { meta: { driverAdapterError: { cause: { originalCode: '22P05' } } } }),
      Object.assign(new Error('driver error'), { meta: { code: '22021' } }),
      new Error('wrapped', { cause: Object.assign(new Error('unsupported Unicode escape sequence'), {}) }),
    ]) {
      const m = toErrorEnvelope(e, 'r');
      expect(m).toMatchObject({
        status: 400,
        unexpected: false,
        body: { error: { code: 'VALIDATION_FAILED', details: { reason: 'INVALID_CHARACTER' } } },
      });
      expect(JSON.stringify(m)).not.toContain('secret-value');
    }
    // another data error stays a server error
    expect(toErrorEnvelope(Object.assign(new Error('x'), { code: '22003' }), 'r').status).toBe(500);
  });

  it('a NUL character after a part of the request was saved is no "nothing happened" 400 (P11-B207)', () => {
    const nul = Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00 secret-value'), {
      code: '22021',
    });
    const m = toErrorEnvelope(nul, 'r', { saved: true });
    expect([m.status, m.body.error.code, m.unexpected]).toEqual([500, 'INTERNAL_ERROR', true]);
    expect(JSON.stringify(m)).not.toContain('secret-value');
    // before anything was saved it stays the 400
    expect(toErrorEnvelope(nul, 'r', { saved: false }).status).toBe(400);
  });

  it('busy database → 503 with Retry-After; a transaction used after its end stays an unexpected 500', () => {
    const e = (o: object) => toErrorEnvelope(Object.assign(new Error((o as { m?: string }).m ?? 'x'), o), 'r');
    for (const busy of [
      { code: 'P2037' },
      { code: 'P2024' },
      { code: '57P01' },
      { code: 'P2028', m: 'Transaction API error: Unable to start a transaction in the given time.' },
      {
        code: 'P2028',
        m: 'A commit cannot be executed on an expired transaction. The timeout for this transaction was …',
      },
      { cause: { kind: 'ConnectionClosed' } },
      { meta: { driverAdapterError: { cause: { originalCode: '53300' } } } },
      {
        code: 'P2010',
        meta: {
          driverAdapterError: {
            cause: { originalCode: '57014', originalMessage: 'canceling statement due to statement timeout' },
          },
        },
      },
      // the limit fell between two statements; or the server speaks another language
      { code: 'P2010', cause: { code: '57014' }, m: 'canceling statement due to user request' },
      { code: 'P2010', cause: { code: '57014' }, m: 'storniere Anfrage wegen Zeitüberschreitung der Anfrage' },
      { m: 'Connection terminated unexpectedly' },
      { m: 'Client has encountered a connection error and is not queryable' },
    ]) {
      const r = e(busy);
      expect([r.status, r.retryAfterSeconds, r.unexpected], JSON.stringify(busy)).toEqual([503, 2, true]);
      expect(r.body.error).toMatchObject({
        code: 'INTERNAL_ERROR',
        retryable: true,
        details: { reason: 'SERVER_BUSY' },
      });
    }
    for (const bug of [
      { code: 'P2028', m: 'Transaction already closed: Could not perform operation.' },
      { code: 'P2010', cause: { kind: 'postgres', code: '42601' } },
      {},
    ])
      expect(e(bug).status, JSON.stringify(bug)).toBe(500);
  });

  it('connection errors of Redis, file storage and others are no busy database', () => {
    const refused = (o: object = {}) =>
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', ...o });
    const other = toErrorEnvelope(refused(), 'r');
    expect([other.status, other.retryAfterSeconds, other.body.error.details]).toEqual([500, undefined, undefined]);
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EPIPE']) {
      expect(toErrorEnvelope(refused({ code }), 'r').status).toBe(500);
      expect(toErrorEnvelope(markDatabaseError(refused({ code })), 'r').status).toBe(503);
    }
    expect(toErrorEnvelope(refused({ name: 'PrismaClientInitializationError' }), 'r').status).toBe(503);
  });

  it('"try again" is only said when nothing was saved, or when repeating is safe', () => {
    const busy = Object.assign(new Error('x'), { code: 'P2024' });
    const lost = new CommitOutcomeUnknownError(new Error('Connection terminated unexpectedly'));
    const of = (e: unknown, request = {}) => {
      const r = toErrorEnvelope(e, 'r', request);
      const { reason } = r.body.error.details as { reason: string };
      return [r.status, reason, r.body.error.retryable, r.retryAfterSeconds];
    };
    expect(of(busy)).toEqual([503, 'SERVER_BUSY', true, 2]);
    expect(of(busy, { saved: true })).toEqual([503, 'RESULT_UNKNOWN', false, undefined]);
    expect(of(busy, { saved: true, repeatable: true })).toEqual([503, 'RESULT_UNKNOWN', true, 2]);
    expect(of(lost)).toEqual([503, 'RESULT_UNKNOWN', false, undefined]);
    expect(of(lost, { repeatable: true })).toEqual([503, 'RESULT_UNKNOWN', true, 2]);
  });
});
