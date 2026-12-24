import type { INestApplication } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import { REPLAYED_HEADER } from './common/decorators/route-flags.js';
import { requestContextMiddleware } from './common/context/request-context.middleware.js';
import { httpLogger } from './common/logging/http-logger.js';
import { APP_CONFIG } from './config/config.module.js';
import { importUploadBody } from './imports/upload-body.middleware.js';
import type { AppConfig } from './config/config.schema.js';

export const API_PREFIX = 'api/v1';

/** `Cache-Control: no-store` + `Pragma: no-cache` (HTTP/1.0 caches) on every response, set before any handler runs. */
export function noStore(_req: unknown, res: { setHeader(name: string, value: string): unknown }, next: () => void) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  next();
}

/** HTTP hardening and cross-cutting middleware shared by main.ts, tests and the OpenAPI generator. */
export function configureApp(app: INestApplication): AppConfig {
  const config = app.get<AppConfig>(APP_CONFIG);
  const express = app as NestExpressApplication;
  express.disable('x-powered-by');
  // Default false: req.ip is the socket peer and X-Forwarded-For is ignored, so rate limits / audit IPs cannot be
  // spoofed. Behind a reverse proxy set TRUST_PROXY to the hop count or the proxy addresses (validated config).
  express.set('trust proxy', config.TRUST_PROXY);
  express.useBodyParser('json', { limit: '1mb' });
  app.use(requestContextMiddleware);
  // Bulk import uploads (PHASE7_CONTRACT §2): the file is the raw request body (CSV / XLSX), read ONLY on
  // POST /admin/imports/:kind, after a bearer-token pre-check, ≤ 30 MB (security review M8). No other route buffers a
  // raw body.
  app.use(importUploadBody);
  app.use(httpLogger);
  app.use(helmet());
  // Every API response (data, errors, CSV exports) is private and must never be written to an HTTP cache: iOS's
  // NSURLCache would otherwise keep tokens (/auth/*), bootstrap and customer PII (/mobile/sync/pull) in a plain SQLite
  // file outside the app's encrypted store, surviving logout / wipe (mobile tester finding, 2026-12-16).
  app.use(noStore);
  app.enableCors({
    origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => {
      // Native mobile apps send no Origin header; browsers must be on the allowlist.
      if (!origin || config.CORS_ORIGINS.includes(origin)) return cb(null, true);
      return cb(null, false);
    },
    credentials: true,
    allowedHeaders: [
      'Authorization',
      'Content-Type',
      'Idempotency-Key',
      'X-Request-Id',
      'X-App-Platform',
      'X-App-Version',
      'X-App-Build',
      'X-Organization-Code',
      'X-Device-Id',
    ],
    exposedHeaders: ['X-Request-Id', 'Retry-After', REPLAYED_HEADER],
  });
  app.setGlobalPrefix(API_PREFIX);
  app.enableShutdownHooks();
  return config;
}
