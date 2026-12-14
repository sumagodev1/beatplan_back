import 'dotenv/config';
import { createPrismaClient } from '../src/prisma/prisma.service.js';
import { seedDemo } from './seed-demo.js';

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) throw new Error('MIGRATION_DATABASE_URL is required to seed (owner connection)');
const prisma = createPrismaClient(url);
try {
  const r = await seedDemo(prisma);
  console.log(
    `[seed] demo tenant DEMO ready: ${r.customerIds.length} customers, ${r.visitIds.length} visits for ${r.today}`,
  );
} finally {
  await prisma.$disconnect();
}
