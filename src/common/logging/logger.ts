import { pino, type DestinationStream, type Logger } from 'pino';
import { RequestContext } from '../context/request-context.js';

/** Keys whose values are never written to logs, at any of the first three nesting levels (bodies, headers, errors). */
const SENSITIVE_KEYS = [
  'authorization',
  'cookie',
  'password',
  'newPassword',
  'currentPassword',
  'passwordHash',
  'otp',
  'mfaCode',
  'token',
  'accessToken',
  'refreshToken',
  'secret',
  'mobile',
  'phone',
  'email',
  'identifier',
  'pushToken',
] as const;

export const REDACT_PATHS: string[] = SENSITIVE_KEYS.flatMap((k) => [k, `*.${k}`, `*.*.${k}`, `*.*.*.${k}`]).concat([
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-device-id"]',
]);

/**
 * Structured JSON logs with requestId + tenantId on every line (Part L.4). No PII: tokens, passwords, OTPs, mobile
 * numbers and e-mails are redacted wherever they appear; use maskMobile() when a reference is unavoidable.
 * Dev-only adapters log `devOtp` / `devBody` deliberately (console SMS / e-mail adapters are refused in production).
 */
export function buildLogger(destination?: DestinationStream): Logger {
  const options = {
    level: process.env.LOG_LEVEL ?? 'info',
    base: { service: 'beatplan-api' },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    mixin() {
      const ctx = RequestContext.get();
      return ctx ? { requestId: ctx.requestId, tenantId: ctx.tenantId, userId: ctx.userId } : {};
    },
  };
  return destination ? pino(options, destination) : pino(options);
}

export const logger: Logger = buildLogger();

export function maskMobile(mobile: string): string {
  return mobile.length <= 4 ? '****' : `${'*'.repeat(mobile.length - 4)}${mobile.slice(-4)}`;
}
