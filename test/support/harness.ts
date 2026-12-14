import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { inject } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient } from '../../src/prisma/prisma.service.js';
import { seedAppVersions, seedTenant, type SeedTenantInput } from '../../prisma/seed-demo.js';

export const dbAvailable = inject('dbAvailable');
export const dbSkipReason = inject('dbSkipReason');
/** `describeDb` = describe that is skipped (with the reason in its title) when PostgreSQL is unreachable. */
export const describeDb = (name: string, fn: () => void) =>
  dbAvailable ? describe(name, fn) : describe.skip(`${name} [SKIPPED: ${dbSkipReason}]`, fn);

export type Harness = {
  app: INestApplication;
  http: () => ReturnType<typeof request>;
  owner: PrismaClient;
  appUrl: string;
  close: () => Promise<void>;
};

export async function createHarness(): Promise<Harness> {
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
  });
  const { AppModule } = await import('../../src/app.module.js');
  const { configureApp } = await import('../../src/app.factory.js');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bodyParser: false, logger: false });
  configureApp(app);
  await app.init();
  const owner = createPrismaClient(inject('ownerUrl'));
  await seedAppVersions(owner);
  return {
    app,
    http: () => request(app.getHttpServer()),
    owner,
    appUrl,
    close: async () => {
      await app.close();
      await owner.$disconnect();
    },
  };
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
    ...over,
  });
  return { ...r, code };
}

export const ANDROID = (build = 1) => ({
  'X-App-Platform': 'android',
  'X-App-Version': '1.0.0',
  'X-App-Build': String(build),
});

export type Session = { accessToken: string; refreshToken: string; deviceId: string; headers: Record<string, string> };

/** Full mobile login: OTP request → verify → device registration. */
export async function login(h: Harness, orgCode: string, mobile = '9876543210', register = true): Promise<Session> {
  await h.http().post('/api/v1/auth/otp/request').send({ orgCode, mobile }).expect(200);
  const v = await h.http().post('/api/v1/auth/otp/verify').send({ orgCode, mobile, otp: '123456' }).expect(200);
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
