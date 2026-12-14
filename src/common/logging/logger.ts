import { pino, type Logger } from 'pino';
import { RequestContext } from '../context/request-context.js';

/**
 * Structured JSON logs with requestId + tenantId on every line (Part L.4). No PII: request bodies, headers,
 * mobile numbers and tokens are never logged; use maskMobile() when a reference is unavoidable.
 */
export const logger: Logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'beatplan-api' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      '*.password',
      '*.otp',
      '*.refreshToken',
      '*.accessToken',
    ],
    censor: '[REDACTED]',
  },
  mixin() {
    const ctx = RequestContext.get();
    return ctx ? { requestId: ctx.requestId, tenantId: ctx.tenantId, userId: ctx.userId } : {};
  },
});

export function maskMobile(mobile: string): string {
  return mobile.length <= 4 ? '****' : `${'*'.repeat(mobile.length - 4)}${mobile.slice(-4)}`;
}
