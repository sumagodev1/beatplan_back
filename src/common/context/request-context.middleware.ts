import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { outsideTx } from '../../prisma/tx-scope.js';
import { RequestContext } from './request-context.js';

const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{8,128}$/;

/** First element of the pipeline (F.1): assigns the request id and opens the async context. */
export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header('x-request-id');
  const requestId = incoming && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  (req as Request & { id: string }).id = requestId;
  res.setHeader('X-Request-Id', requestId);
  const platform = (req.header('x-app-platform') ?? '').trim().toLowerCase();
  const channel =
    platform === 'android' || platform === 'ios' ? 'MOBILE' : platform === '' || platform === 'web' ? 'WEB' : undefined;
  RequestContext.run(
    {
      requestId,
      ip: req.ip,
      origin: req.get('host') ? `${req.protocol}://${req.get('host')}` : undefined,
      userAgent: req.header('user-agent')?.slice(0, 512),
      deviceKey: req.header('x-device-id')?.trim().slice(0, 128) || undefined,
      channel,
      changes: !['GET', 'HEAD', 'OPTIONS'].includes(req.method),
    },
    () => outsideTx(() => next()),
  );
}
