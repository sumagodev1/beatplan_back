import type { IncomingMessage, ServerResponse } from 'node:http';
import { pinoHttp } from 'pino-http';
import { logger } from './logger.js';

/**
 * The path as it may be written down: no query string (may contain cursors), and no link of the local file storage,
 * whose last part opens the file for whoever has it.
 */
export const loggedPath = (url: string): string => url.split('?')[0]!.replace(/(\/files\/blob\/)[^/]+/i, '$1:token');

/** Access log: method, path, status, latency. Never headers or bodies. */
export const httpLogger = pinoHttp({
  logger,
  genReqId: (req: IncomingMessage & { id?: string }) => req.id ?? 'unknown',
  customLogLevel: (_req, res, err) =>
    err || res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info',
  serializers: {
    req: (req: IncomingMessage & { id?: string }) => ({
      id: req.id,
      method: req.method,
      path: loggedPath(req.url ?? ''),
    }),
    res: (res: ServerResponse) => ({ statusCode: res.statusCode }),
  },
  autoLogging: { ignore: (req) => (req.url ?? '').startsWith('/api/v1/health') },
});
