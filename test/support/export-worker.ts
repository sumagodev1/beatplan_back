/**
 * A server process that only runs exports, for the tests that measure memory and kill a process (B7a):
 *   node --max-old-space-size=128 --import tsx test/support/export-worker.ts
 * Takes every waiting job, then prints { startRssMb, peakRssMb, heapLimitMb, lastTxMs } and ends. lastTxMs = age of the
 * transaction that ended the last job, when it was about to commit.
 */
import 'dotenv/config';
import path from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { loadConfig } from '../../src/config/config.schema.js';
import { fileSecret, FilesService } from '../../src/files/files.service.js';
import { LocalDiskStorageAdapter, MockScanAdapter } from '../../src/files/storage.adapter.js';
import { ExportAccessService } from '../../src/insights/exports/export-access.js';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { ExportSources } from '../../src/insights/exports/source.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { AuthzService } from '../../src/rbac/authz.service.js';
import { PermissionCatalogueService } from '../../src/rbac/catalogue.service.js';
import { EntitlementService } from '../../src/saas/entitlement.service.js';
import { numbersSource } from './export-sources.js';

const config = loadConfig();
const prisma = new PrismaService(config);
const entitlements = new EntitlementService(prisma);
const authz = new AuthzService(prisma, new PermissionCatalogueService(prisma), entitlements);
const storage = new LocalDiskStorageAdapter(path.resolve(config.STORAGE_LOCAL_DIR), fileSecret(config), () => '');
const files = new FilesService(prisma, storage, new MockScanAdapter(), null!, null!, entitlements, config, null!);
const sources = new ExportSources();
sources.register(numbersSource());
let lastTxMs = 0;
sources.onClosed(async (tx) => {
  const [r] = await tx.$queryRaw<{ ms: number }[]>`
    SELECT (extract(epoch FROM clock_timestamp() - transaction_timestamp()) * 1000)::float8 AS ms`;
  lastTxMs = Math.round(r!.ms);
});
const runner = new ExportRunner(
  prisma,
  sources,
  new ExportAccessService(authz, entitlements, sources),
  files,
  storage,
  entitlements,
  config,
);
const startRssMb = Math.round(process.memoryUsage().rss / 1024 ** 2);
await runner.drain();
process.stdout.write(
  `${JSON.stringify({
    startRssMb,
    // kilobytes on macOS and Linux
    peakRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    lastTxMs,
    heapLimitMb: Math.round(getHeapStatistics().heap_size_limit / 1024 ** 2),
  })}\n`,
);
await prisma.client.$disconnect();
