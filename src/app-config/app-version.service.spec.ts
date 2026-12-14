import { AppError } from '../common/errors/app-error.js';
import type { AppConfig } from '../config/config.schema.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { AppVersionService } from './app-version.service.js';

function make(row: Record<string, unknown> | null) {
  const findUnique = vi.fn().mockResolvedValue(row);
  const prisma = { client: { appVersion: { findUnique } } } as unknown as PrismaService;
  const svc = new AppVersionService(prisma, { APP_VERSION_CACHE_SECONDS: 0 } as AppConfig);
  return { svc, findUnique };
}
const row = (o: Record<string, unknown> = {}) => ({
  platform: 'android',
  latestBuild: 5,
  minimumSupportedBuild: 3,
  blockedBuilds: [4],
  latestVersionName: '1.2.0',
  storeUrl: 'https://store',
  maintenanceMode: false,
  message: { en: 'Down', hi: 'बंद' },
  configurationVersion: 7,
  ...o,
});

describe('AppVersionService', () => {
  it('parses headers; returns null for web clients', () => {
    const { svc } = make(row());
    expect(svc.parseClient(undefined, undefined)).toBeNull();
    expect(svc.parseClient('Android', '12')).toEqual({ platform: 'android', build: 12 });
  });
  it('rejects bad platform / build headers with VALIDATION_FAILED', () => {
    const { svc } = make(row());
    expect(() => svc.parseClient('windows', '1')).toThrow(AppError);
    expect(() => svc.parseClient('ios', '1.0.0')).toThrow(/integer build/);
    expect(() => svc.parseClient('ios', undefined)).toThrow(/integer build/);
  });
  it('maps the DB row to the exact app-config contract', async () => {
    const { svc } = make(row());
    await expect(svc.getAppConfig('android')).resolves.toEqual({
      platform: 'android',
      latestBuild: 5,
      minimumSupportedBuild: 3,
      blockedBuilds: [4],
      latestVersionName: '1.2.0',
      storeUrl: 'https://store',
      maintenanceMode: false,
      message: { en: 'Down', hi: 'बंद' },
      configurationVersion: 7,
    });
  });
  it('FORCE_UPDATE_REQUIRED = HTTP 426, not retryable, with store details', async () => {
    const { svc } = make(row());
    const err = await svc.enforce({ platform: 'android', build: 2 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ code: 'FORCE_UPDATE_REQUIRED', status: 426, retryable: false });
    expect((err as AppError).details).toMatchObject({
      reason: 'BELOW_MINIMUM',
      storeUrl: 'https://store',
      currentBuild: 2,
    });
    await expect(svc.enforce({ platform: 'android', build: 4 })).rejects.toMatchObject({
      code: 'FORCE_UPDATE_REQUIRED',
    });
  });
  it('recommended update passes', async () => {
    const { svc } = make(row());
    await expect(svc.enforce({ platform: 'android', build: 3 })).resolves.toEqual({ kind: 'RECOMMENDED_UPDATE' });
  });
  it('maintenance → MAINTENANCE_BLOCKED (503)', async () => {
    const { svc } = make(row({ maintenanceMode: true }));
    await expect(svc.enforce({ platform: 'android', build: 5 })).rejects.toMatchObject({
      code: 'MAINTENANCE_BLOCKED',
      status: 503,
    });
  });
  it('does not block when no release row is configured for the platform', async () => {
    const { svc } = make(null);
    await expect(svc.enforce({ platform: 'ios', build: 1 })).resolves.toEqual({ kind: 'OK' });
  });
});
