/** A process of its own for test/integration/session-lock.int-spec.ts: the job scheduler while no database answers. */
import 'dotenv/config';
import { loadConfig } from '../../src/config/config.schema.js';
import { InProcessJobScheduler } from '../../src/jobs/in-process-scheduler.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';

const config = { ...loadConfig(), JOBS_ENABLED: true, JOBS_TICK_SECONDS: 0.2 };
const prisma = new PrismaService(config);
const job = { key: 'child.job', runAt: '00:00', description: 'test', run: () => Promise.resolve({}) };
const scheduler = new InProcessJobScheduler([job], config, prisma, null!);
scheduler.onApplicationBootstrap();
await new Promise((r) => setTimeout(r, 1500));
process.stdout.write(`${JSON.stringify({ alive: true })}\n`);
await scheduler.onModuleDestroy();
await prisma.onModuleDestroy();
