import 'dotenv/config';
import { createPrismaClient } from '../src/prisma/prisma.service.js';
import { seedDemo } from './seed-demo.js';

if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
  throw new Error('[seed] the development seed runs only when NODE_ENV is explicitly development or test');
}
const url = process.env.MIGRATION_DATABASE_URL;
if (!url) throw new Error('MIGRATION_DATABASE_URL is required to seed (owner connection)');
const prisma = createPrismaClient(url);
try {
  const r = await seedDemo(prisma);
  console.log(
    `[seed] demo tenant DEMO ready: ${r.customerIds.length} customers, ${r.visitIds.length} visits for ${r.today}; ` +
      'users 9876543210 (field), 9876543211 (manager), admin@demo.local (org admin); super admin superadmin@beatplan.local',
  );
} finally {
  await prisma.$disconnect();
}
