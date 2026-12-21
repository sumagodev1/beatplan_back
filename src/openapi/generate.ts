/**
 * `npm run openapi` → writes docs/openapi.json (consumed by beatplan_front / beatplan_mobileapp `gen:api`).
 * Builds the Nest app without listening and without touching the database.
 */
import 'reflect-metadata';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// Document generation never connects to the database or signs anything: inert placeholders let config validate
// without a .env (e.g. in CI). Real values, when present, are left untouched.
const placeholder = 'openapi-generation-placeholder-not-a-secret';
process.env.DATABASE_URL ??= 'postgresql://openapi:openapi@127.0.0.1:1/openapi';
process.env.JWT_ACCESS_SECRET ??= placeholder;
process.env.PLATFORM_JWT_ACCESS_SECRET ??= `${placeholder}-platform`;
process.env.OTP_PEPPER ??= placeholder;
process.env.SYNC_CURSOR_SECRET ??= placeholder;
process.env.LOG_LEVEL ??= 'silent';
process.env.JOBS_ENABLED = 'false';
process.env.NODE_ENV ??= 'development';

const { NestFactory } = await import('@nestjs/core');
const { AppModule } = await import('../app.module.js');
const { configureApp } = await import('../app.factory.js');
const { buildOpenApiDocument } = await import('./document.js');
const { unresolvedRefs } = await import('./refs.js');

const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
configureApp(app);
await app.init();
const doc = buildOpenApiDocument(app);
const dangling = unresolvedRefs(doc);
if (dangling.length) {
  await app.close();
  throw new Error(`OpenAPI document has unresolved $ref: ${dangling.join(', ')}`);
}
const out = path.resolve(import.meta.dirname, '..', '..', 'docs', 'openapi.json');
mkdirSync(path.dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
await app.close();
process.stdout.write(`OpenAPI written to ${out} (${Object.keys(doc.paths).length} paths)\n`);
