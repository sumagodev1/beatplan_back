import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { map, type Observable } from 'rxjs';
import type { SuccessEnvelope } from '../../contracts/common.js';
import { RequestContext } from '../context/request-context.js';
import { Paginated } from './envelope.js';

export function toSuccessEnvelope<T>(value: T | Paginated<T>, requestId: string, now = new Date()): SuccessEnvelope<T> {
  const meta = { requestId, timestamp: now.toISOString() };
  if (value instanceof Paginated) {
    return {
      success: true,
      data: value.data,
      meta: { ...value.meta, ...meta },
      pagination: { nextCursor: value.nextCursor, hasMore: value.hasMore, ...(value.page ?? {}) },
    };
  }
  return { success: true, data: value, meta };
}

/** Wraps every controller result in `{ success:true, data, meta:{requestId,timestamp} }`. */
@Injectable()
export class ResponseInterceptor implements NestInterceptor {
  intercept(_ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    return next.handle().pipe(map((value: unknown) => toSuccessEnvelope(value, RequestContext.requestId())));
  }
}
