import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { inject } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient } from '../../src/prisma/prisma.service.js';
import { recordServerErrors } from './error-log.js';
import { assertContracts, installContractCheck } from './contract-check.js';
import { settled } from './settled.js';
import {
  seedAppVersions,
  seedPlatformCatalogue,
  seedPlatformSettings,
  seedPlatformUser,
  seedTenant,
  type SeedTenantInput,
} from '../../prisma/seed-demo.js';

export const dbAvailable = inject('dbAvailable');
export const dbSkipReason = inject('dbSkipReason');
/** `describeDb` = describe that is skipped (with the reason in its title) when PostgreSQL is unreachable. */
export const describeDb = (name: string, fn: () => void) =>
  dbAvailable ? describe(name, fn) : describe.skip(`${name} [SKIPPED: ${dbSkipReason}]`, fn);

export type Harness = {
  app: INestApplication;
  http: () => ReturnType<typeof request>;
  /**
   * A pull shows only rows older than every open write transaction of the server, and other test files and databases
   * have theirs. So a pull waits for the ones that are open when it is asked for. `false` = the test wants to see the
   * delay itself (or holds a transaction open).
   */
  pullWaits: boolean;
  owner: PrismaClient;
  appUrl: string;
  close: () => Promise<void>;
};

/** `env` overrides the test defaults below (e.g. a real OTP resend timer for rate-limit tests). */
export async function createHarness(env: Record<string, string> = {}): Promise<Harness> {
  const appUrl = inject('appUrl');
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: appUrl,
    OTP_DEV_FIXED_CODE: '123456',
    OTP_RESEND_SECONDS: '0',
    OTP_MAX_PER_WINDOW: '100',
    SYNC_PULL_SAFETY_LAG_MS: '0',
    SYNC_PULL_PAGE_SIZE: '10',
    APP_VERSION_CACHE_SECONDS: '0',
    RATE_LIMIT_MAX: '100000',
    AUTH_RATE_LIMIT_MAX: '100000',
    AUTH_IP_RATE_LIMIT_MAX: '100000',
    REFRESH_RATE_LIMIT_MAX: '100000',
    PROBE_RATE_LIMIT_MAX: '100000',
    ORG_LOOKUP_RATE_LIMIT_MAX: '100000',
    ORG_LOOKUP_IP_RATE_LIMIT_MAX: '100000',
    // Billing tests simulate future period ends with manual job runs (asOf > today); production refuses this flag.
    JOBS_ALLOW_FUTURE_AS_OF: 'true',
    // Tests run jobs themselves; a developer's .env must not let background workers change rows in between.
    JOBS_ENABLED: 'false',
    DB_WRITE_TX_WARN_SECONDS: '0',
    ...env,
  });
  process.env.PLATFORM_JWT_ACCESS_SECRET ??= 'test-only-platform-secret-0123456789abcdef';
  const { AppModule } = await import('../../src/app.module.js');
  const { configureApp } = await import('../../src/app.factory.js');
  await recordServerErrors();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false, logger: false });
  configureApp(app);
  app.use('/api/v1/mobile/sync/pull', (_req: unknown, _res: unknown, next: (e?: unknown) => void) => {
    if (!harness.pullWaits) return next();
    settled(harness).then(() => next(), next);
  });
  // test-only: JSON success answers are checked against their documented contract (contract-check.ts)
  const contracts = installContractCheck(app);
  await app.init();
  contracts.ready(app);
  const owner = createPrismaClient(inject('ownerUrl'));
  await seedAppVersions(owner);
  await seedPlatformSettings(owner);
  await seedPlatformCatalogue(owner);
  const harness: Harness = {
    app,
    http: () => request(app.getHttpServer()),
    pullWaits: true,
    owner,
    appUrl,
    close: async () => {
      await app.close();
      await owner.$disconnect();
      assertContracts(contracts.mismatches());
      const { txGuardViolations } = await import('../../src/prisma/tx-scope.js');
      if (txGuardViolations.length) throw new Error(txGuardViolations.splice(0).join('\n'));
    },
  };
  return harness;
}

export const uniqueCode = (prefix: string) => `${prefix}${randomUUID().slice(0, 6).toUpperCase()}`;

export async function seedTestTenant(h: Harness, prefix: string, over: Partial<SeedTenantInput> = {}) {
  const code = uniqueCode(prefix);
  const r = await seedTenant(h.owner, {
    code,
    name: `Tenant ${code}`,
    mobile: '9876543210',
    employeeCode: 'EMP-1',
    employeeName: 'Field User',
    // Tests log the same user in from many fresh device ids; the binding policy (default 1) is tested explicitly.
    security: { maxDevicesPerUser: 20 },
    ...over,
  });
  // Planning horizon (P8-B2, default 7 days ahead): suites plan future weeks / months freely; the horizon itself is
  // tested with the production default restored (phase8-plans).
  const os = await h.owner.orgSettings.findUnique({ where: { tenantId: r.tenantId }, select: { planning: true } });
  if (os)
    await h.owner.orgSettings.update({
      where: { tenantId: r.tenantId },
      data: { planning: { ...((os.planning as object) ?? {}), daysAhead: 90 } },
    });
  // Phase 9 visit execution (§6.2): suites written before it complete visits without attendance, photo or a minimum
  // duration; phase9-visits restores the production defaults.
  const t = await h.owner.tenant.findUnique({ where: { id: r.tenantId }, select: { policyDefaults: true } });
  const pd = (t?.policyDefaults ?? {}) as Record<string, Record<string, unknown>>;
  await h.owner.tenant.update({
    where: { id: r.tenantId },
    data: {
      policyDefaults: {
        ...pd,
        visit: { ...(pd.visit ?? {}), requireAttendance: false, photoRequired: false, minDurationMin: 0 },
      },
    },
  });
  return { ...r, code };
}

export const ANDROID = (build = 1) => ({
  'X-App-Platform': 'android',
  'X-App-Version': '1.0.0',
  'X-App-Build': String(build),
});

export type Session = { accessToken: string; refreshToken: string; deviceId: string; headers: Record<string, string> };

export const WEB = { 'X-App-Platform': 'web' };
export const DEMO_PASSWORD = 'Demo@1234';

/** Full mobile login: OTP request → verify → device registration. */
export async function login(h: Harness, orgCode: string, mobile = '9876543210', register = true): Promise<Session> {
  await h.http().post('/api/v1/auth/otp/request').set(ANDROID()).send({ orgCode, mobile }).expect(200);
  const v = await h
    .http()
    .post('/api/v1/auth/otp/verify')
    .set(ANDROID())
    .send({ orgCode, mobile, otp: '123456' })
    .expect(200);
  const { accessToken, refreshToken } = v.body.data as { accessToken: string; refreshToken: string };
  const deviceId = `test-device-${randomUUID()}`;
  const headers = { ...ANDROID(), Authorization: `Bearer ${accessToken}`, 'X-Device-Id': deviceId };
  if (register) {
    await h
      .http()
      .post('/api/v1/mobile/devices/register')
      .set(headers)
      .send({ deviceId, platform: 'android', model: 'Test' })
      .expect(200);
  }
  return { accessToken, refreshToken, deviceId, headers };
}

export const syncOp = (o: Record<string, unknown>) => ({
  operationId: randomUUID(),
  entityId: randomUUID(),
  baseVersion: null,
  clientTime: new Date().toISOString(),
  payload: {},
  ...o,
});

export type WebSession = { accessToken: string; refreshToken: string; headers: Record<string, string> };

/** Web password login (X-App-Platform: web → WEB channel). */
export async function webLogin(
  h: Harness,
  orgCode: string,
  identifier: string,
  password = DEMO_PASSWORD,
): Promise<WebSession> {
  const r = await h
    .http()
    .post('/api/v1/auth/password/login')
    .set(WEB)
    .send({ orgCode, identifier, password })
    .expect(200);
  const { accessToken, refreshToken } = r.body.data as { accessToken: string; refreshToken: string };
  return { accessToken, refreshToken, headers: { ...WEB, Authorization: `Bearer ${accessToken}` } };
}

/** Creates a fresh platform user (unique e-mail) and logs in on the web. */
export async function platformUser(h: Harness, roles = ['SUPER_ADMIN'], password = 'Platform@Pass1') {
  const email = `sa-${randomUUID().slice(0, 8)}@beatplan.test`;
  const user = await seedPlatformUser(h.owner, { email, name: 'Test SA', password, roles });
  return { email, password, id: user.id };
}

export async function platformLogin(h: Harness, roles = ['SUPER_ADMIN']) {
  const u = await platformUser(h, roles);
  const r = await h
    .http()
    .post('/api/v1/platform/auth/login')
    .set(WEB)
    .send({ email: u.email, password: u.password })
    .expect(200);
  const data = r.body.data as { accessToken: string; refreshToken: string };
  return { ...u, ...data, headers: { ...WEB, Authorization: `Bearer ${data.accessToken}` } };
}

/** Onboarding wizard payload (POST /platform/tenants) with a unique code; `over` is merged per section. */
export function wizardPayload(
  over: {
    company?: Record<string, unknown>;
    subscription?: Record<string, unknown>;
    admin?: Record<string, unknown>;
    [k: string]: unknown;
  } = {},
) {
  const code = uniqueCode('ONB');
  const { company, subscription, admin, ...rest } = over;
  return {
    company: {
      code,
      name: `Onboarded ${code}`,
      legalName: `${code} Private Limited`,
      industry: 'FMCG',
      contactName: 'Asha Rao',
      contactEmail: `contact@${code.toLowerCase()}.test`,
      country: 'IN',
      timezone: 'Asia/Kolkata',
      ...company,
    },
    subscription: { planKey: 'GROWTH', billingCycle: 'MONTHLY', trial: false, ...subscription },
    templateKey: 'STANDARD',
    branding: { primaryColor: '#123456' },
    admin: { name: 'First Admin', email: `admin@${code.toLowerCase()}.test`, mobile: '9000000001', ...admin },
    reason: 'New customer signed',
    ...rest,
  };
}

/** Web OTP sign-in (mobile number + dev OTP) — for users without a password, e.g. a freshly onboarded Org Admin. */
export async function webOtpLogin(h: Harness, orgCode: string, mobile: string): Promise<WebSession> {
  await h.http().post('/api/v1/auth/otp/request').set(WEB).send({ orgCode, mobile }).expect(200);
  const v = await h
    .http()
    .post('/api/v1/auth/otp/verify')
    .set(WEB)
    .send({ orgCode, mobile, otp: '123456' })
    .expect(200);
  const { accessToken, refreshToken } = v.body.data as { accessToken: string; refreshToken: string };
  return { accessToken, refreshToken, headers: { ...WEB, Authorization: `Bearer ${accessToken}` } };
}

/** The test's own timeout is shorter for most tests; this one only ends a wait that will never end. */
const JOB_WAIT_MS = 120_000;

/**
 * Manual job runs are asynchronous (D4): POST /platform/jobs/:key/run returns the claimed run (RUNNING); this helper
 * polls GET /platform/jobs/runs/:id until the run has finished and returns it in the same `{status, body}` shape.
 * Give `tenantId` where the job knows it: the organizations of every earlier spec are in the database as well (measured:
 * usage.metering 0.1 s for one, 20 s for 600).
 */
export async function runJobAndWait(
  h: Harness,
  headers: Record<string, string>,
  key: string,
  body: Record<string, unknown>,
): Promise<{
  status: number;
  body: {
    success: boolean;
    data: Record<string, unknown> & { status: string; summary: Record<string, number> };
    error?: { code: string };
  };
}> {
  const r = await h.http().post(`/api/v1/platform/jobs/${key}/run`).set(headers).send(body);
  if (r.status !== 200) return r;
  const id = (r.body as { data: { id: string } }).data.id;
  const started = performance.now();
  while (performance.now() - started < JOB_WAIT_MS) {
    const g = await h.http().get(`/api/v1/platform/jobs/runs/${id}`).set(headers);
    if (g.status !== 200) return g;
    if ((g.body as { data: { status: string } }).data.status !== 'RUNNING') return g;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`job run ${id} (${key}) did not finish within ${JOB_WAIT_MS / 1000} s`);
}
