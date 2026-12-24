import { execFileSync } from 'node:child_process';
import 'dotenv/config';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    dbAvailable: boolean;
    dbSkipReason: string;
    ownerUrl: string;
    appUrl: string;
    /** Server errors of this run (support/error-log.ts) */
    errorLog: string;
  }
}

/**
 * Prepares the integration database: TEST_DATABASE_URL (owner) is reset, migrated (incl. RLS) and the API login
 * role is created. If PostgreSQL is unreachable every integration test is SKIPPED with the reason printed.
 */
export default async function setup(project: TestProject): Promise<() => void> {
  const ownerUrl = process.env.TEST_DATABASE_URL ?? '';
  const appTemplate = process.env.DATABASE_URL ?? '';
  let appUrl = '';
  let reason = '';
  if (!ownerUrl || !appTemplate) {
    reason = 'TEST_DATABASE_URL / DATABASE_URL not set';
  } else {
    const a = new URL(appTemplate);
    const t = new URL(ownerUrl);
    t.username = a.username;
    t.password = a.password;
    appUrl = t.toString();
    const client = new pg.Client({ connectionString: ownerUrl, connectionTimeoutMillis: 3000 });
    try {
      await client.connect();
      await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    } catch (e) {
      reason = `PostgreSQL unreachable at TEST_DATABASE_URL (${(e as Error).message || (e as { code?: string }).code || 'connection failed'}). Start it with "docker compose up -d" or "npm run db:embedded".`;
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  if (!reason) {
    const env = { ...process.env, MIGRATION_DATABASE_URL: ownerUrl, DATABASE_URL: appUrl };
    execFileSync('npx', ['prisma', 'migrate', 'deploy'], { env, stdio: 'pipe' });
    execFileSync('node', ['scripts/db-roles.mjs'], { env, stdio: 'pipe' });
  } else {
    console.warn(`\n[integration] SKIPPING database tests: ${reason}\n`);
  }

  project.provide('dbAvailable', !reason);
  project.provide('dbSkipReason', reason);
  project.provide('ownerUrl', ownerUrl);
  project.provide('appUrl', appUrl);
  const errorLog = path.join(mkdtempSync(path.join(tmpdir(), 'beatplan-test-errors-')), 'server-errors.jsonl');
  writeFileSync(errorLog, '');
  project.provide('errorLog', errorLog);

  // teardown: covers a failure in beforeAll as well, where no afterEach runs
  return () => {
    if (!project.vitest.state.getCountOfFailedTests() && !project.vitest.state.getUnhandledErrors().length) return;
    const lines = readFileSync(errorLog, 'utf8').split('\n').filter(Boolean).length;
    console.error(`\n[integration] server errors (5xx) of this run: ${lines} → ${errorLog}\n`);
  };
}
