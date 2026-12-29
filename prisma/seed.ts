import 'dotenv/config';
import { createPrismaClient } from '../src/prisma/prisma.service.js';
import { seedPlatformCatalogue } from './seed-catalogue.js';
import { seedDemo } from './seed-demo.js';

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) throw new Error('MIGRATION_DATABASE_URL is required to seed (owner connection)');
const dev = process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
const prisma = createPrismaClient(url);
try {
  // Platform catalogue (modules / limits / features, plans, prices, add-ons, STANDARD template): every environment.
  await seedPlatformCatalogue(prisma);
  console.log('[seed] platform catalogue ready');
  if (!dev) {
    console.log('[seed] NODE_ENV is not development/test: demo data skipped');
  } else {
    const r = await seedDemo(prisma);
    console.log(
      `[seed] demo tenant DEMO ready: ${r.customerIds.length} customers, ${r.visitIds.length} visits for ${r.today}; ` +
        'users 9876543210 (field), 9876543211 (manager), admin@demo.local (org admin); super admin superadmin@beatplan.local',
    );
    console.log(`[seed] DEMO upgrade NSK-B3 → team NSK-FIELD-1: ${r.upgrades.nskB3TeamAssignment}`);
    console.log(`[seed] DEMO Phase 11 permissions of ORG_ADMIN: ${r.upgrades.phase11AdminKeys}`);
    console.log(`[seed] DEMO planning: ${JSON.stringify(r.planning)}`);
  }
} finally {
  await prisma.$disconnect();
}
