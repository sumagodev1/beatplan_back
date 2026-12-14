import type { IncomingMessage, ServerResponse } from 'node:http';
import { pinoHttp } from 'pino-http';
import { logger } from './logger.js';

/** Access log: method, path (no query string — may contain cursors), status, latency. Never headers or bodies. */
export const httpLogger = pinoHttp({
  logger,
  genReqId: (req: IncomingMessage & { id?: string }) => req.id ?? 'unknown',
  customLogLevel: (_req, res, err) =>
    err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
  serializers: {
    req: (req: IncomingMessage & { id?: string }) => ({
      id: req.id,
      method: req.method,
      path: (req.url ?? '').split('?')[0],
    }),
    res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
  },
  autoLogging: { ignore: (req) => (req.url ?? '').startsWith('/api/v1/health') },
});
