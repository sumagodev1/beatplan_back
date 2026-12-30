import { type ArgumentsHost, Catch, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { RequestContext } from '../context/request-context.js';
import { logger } from '../logging/logger.js';
import { toErrorEnvelope } from './error-envelope.js';

/** Every error leaves the API as `{ success:false, error:{code,message,details,retryable}, meta:{requestId} }`. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    const mapped = toErrorEnvelope(exception, RequestContext.requestId(), RequestContext.get());
    if (mapped.unexpected) {
      logger.error({ err: exception }, mapped.retryAfterSeconds ? 'database busy' : 'unhandled error');
    }
    if (res.headersSent) return;
    if (mapped.body.error.code === 'RATE_LIMITED' && !res.getHeader('Retry-After')) {
      const { retryAfterSeconds } = (mapped.body.error.details ?? {}) as { retryAfterSeconds?: unknown };
      const known = typeof retryAfterSeconds === 'number';
      res.setHeader('Retry-After', known ? String(Math.max(1, Math.ceil(retryAfterSeconds))) : '60');
    }
    if (mapped.retryAfterSeconds) res.setHeader('Retry-After', String(mapped.retryAfterSeconds));
    res.status(mapped.status).json(mapped.body);
  }
}
