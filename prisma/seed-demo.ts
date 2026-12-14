/**
 * Demo seed (idempotent). Everything here is DATA, not code: masters, terminology, workflow, policies and the
 * release catalogue are what the Super Admin / Org Admin will later edit. Runs as the schema owner.
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '../src/generated/prisma/client.js';

/** Deterministic UUID (v5-like) so re-running the seed updates instead of duplicating. */
export function seedUuid(name: string): string {
  const h = createHash('sha1').update(`beatplan-seed:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

export const DEMO = { orgCode: 'DEMO', mobile: '9876543210', employeeCode: 'EMP-0001' } as const;

const L = (en: string, hi: string, mr: string) => ({ en, hi, mr });

const MASTERS: {
  key: string;
  labels: ReturnType<typeof L>;
  values: { code: string; sort: number; labels: ReturnType<typeof L> }[];
}[] = [
  {
    key: 'customer_category',
    labels: L('Customer category', 'ग्राहक श्रेणी', 'ग्राहक श्रेणी'),
    values: [
      { code: 'A', sort: 1, labels: L('Category A (key)', 'श्रेणी A (मुख्य)', 'श्रेणी A (मुख्य)') },
      { code: 'B', sort: 2, labels: L('Category B', 'श्रेणी B', 'श्रेणी B') },
      { code: 'C', sort: 3, labels: L('Category C', 'श्रेणी C', 'श्रेणी C') },
    ],
  },
  {
    key: 'visit_outcome',
    labels: L('Visit outcome', 'विज़िट परिणाम', 'भेटीचा परिणाम'),
    values: [
      { code: 'ORDER', sort: 1, labels: L('Order taken', 'ऑर्डर मिला', 'ऑर्डर मिळाली') },
      { code: 'COLLECTION', sort: 2, labels: L('Payment collected', 'भुगतान प्राप्त', 'पेमेंट मिळाले') },
      { code: 'NO_ORDER', sort: 3, labels: L('No order', 'कोई ऑर्डर नहीं', 'ऑर्डर नाही') },
      { code: 'OTHER', sort: 9, labels: L('Other', 'अन्य', 'इतर') },
    ],
  },
  {
    key: 'missed_reason',
    labels: L('Missed-visit reason', 'छूटी विज़िट का कारण', 'चुकलेल्या भेटीचे कारण'),
    values: [
      { code: 'SHOP_CLOSED', sort: 1, labels: L('Shop closed', 'दुकान बंद', 'दुकान बंद') },
      { code: 'OWNER_ABSENT', sort: 2, labels: L('Owner not available', 'मालिक उपलब्ध नहीं', 'मालक उपलब्ध नाहीत') },
      { code: 'TIME_SHORTAGE', sort: 3, labels: L('Not enough time', 'समय कम', 'वेळ अपुरा') },
      { code: 'OTHER', sort: 9, labels: L('Other', 'अन्य', 'इतर') },
    ],
  },
];

const TERMINOLOGY = [
  { key: 'customer', labels: L('Outlet', 'आउटलेट', 'आउटलेट') },
  { key: 'customers', labels: L('Outlets', 'आउटलेट्स', 'आउटलेट्स') },
  { key: 'beat', labels: L('Route plan', 'रूट प्लान', 'रूट प्लॅन') },
  { key: 'visit', labels: L('Visit', 'विज़िट', 'भेट') },
];

export const VISIT_WORKFLOW = {
  states: [
    { code: 'PLANNED', category: 'OPEN', labels: L('Planned', 'नियोजित', 'नियोजित') },
    { code: 'IN_PROGRESS', category: 'IN_PROGRESS', labels: L('In progress', 'जारी', 'सुरू आहे') },
    { code: 'COMPLETED', category: 'DONE', labels: L('Completed', 'पूर्ण', 'पूर्ण') },
    { code: 'MISSED', category: 'CANCELLED', labels: L('Missed', 'छूटा', 'चुकलेली') },
  ],
  transitions: [
    { from: 'PLANNED', to: 'IN_PROGRESS', action: 'check_in' },
    { from: 'IN_PROGRESS', to: 'COMPLETED', action: 'complete' },
    { from: 'PLANNED', to: 'MISSED', action: 'mark_missed' },
  ],
};

const CUSTOMERS = [
  ['Shree Ganesh Kirana', 'Nashik Road'],
  ['Om Sai General Stores', 'College Road'],
  ['Patil Provision', 'Gangapur Road'],
  ['Laxmi Traders', 'Panchavati'],
  ['Mahalaxmi Super Mart', 'Indira Nagar'],
  ['Annapurna Stores', 'Satpur'],
] as const;

export const FIELD_EMPLOYEE_PERMISSIONS = [
  'attendance.self.mark',
  'visit.self.execute',
  'customer.self.create',
  'sync.self.use',
];

export function todayInTz(tz: string, at = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    at,
  );
}

export type SeedTenantInput = {
  code: string;
  name: string;
  mobile: string;
  employeeCode: string;
  employeeName: string;
  status?: 'TRIAL' | 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'ARCHIVED';
  allowOfflineAttendance?: boolean;
  customers?: number;
};

/** Creates/updates one tenant with its field employee, masters, terminology, visit workflow, customers, today's visits. */
export async function seedTenant(prisma: PrismaClient, input: SeedTenantInput) {
  const k = (s: string) => seedUuid(`${input.code}:${s}`);
  const tenantId = k('tenant');
  const tz = 'Asia/Kolkata';
  const tenantData = {
    code: input.code,
    name: input.name,
    status: input.status ?? 'ACTIVE',
    timezone: tz,
    industry: 'FMCG',
    branding: { primaryColor: '#2457D6' },
    policyDefaults: { allowOfflineAttendance: input.allowOfflineAttendance ?? true, visitRadiusMeters: 200 },
  };
  await prisma.tenant.upsert({ where: { id: tenantId }, create: { id: tenantId, ...tenantData }, update: tenantData });

  const userId = k('user:field');
  const userData = {
    tenantId,
    employeeCode: input.employeeCode,
    name: input.employeeName,
    mobile: input.mobile,
    status: 'ACTIVE' as const,
  };
  await prisma.user.upsert({ where: { id: userId }, create: { id: userId, ...userData }, update: userData });

  const roleId = k('role:field_employee');
  const roleData = {
    tenantId,
    key: 'field_employee',
    name: 'Field Employee',
    permissionKeys: FIELD_EMPLOYEE_PERMISSIONS,
    isSystem: true,
  };
  await prisma.role.upsert({ where: { id: roleId }, create: { id: roleId, ...roleData }, update: roleData });
  await prisma.userRole.upsert({
    where: { tenantId_userId_roleId: { tenantId, userId, roleId } },
    create: { tenantId, userId, roleId },
    update: {},
  });

  for (const m of MASTERS) {
    const listId = k(`master:${m.key}`);
    await prisma.masterList.upsert({
      where: { id: listId },
      create: { id: listId, tenantId, key: m.key, labels: m.labels, isSystem: true },
      update: { labels: m.labels },
    });
    for (const v of m.values) {
      const id = k(`master:${m.key}:${v.code}`);
      await prisma.masterValue.upsert({
        where: { id },
        create: { id, tenantId, listId, code: v.code, sortOrder: v.sort, labels: v.labels },
        update: { sortOrder: v.sort, labels: v.labels },
      });
    }
  }
  for (const t of TERMINOLOGY) {
    const id = k(`term:${t.key}`);
    await prisma.tenantTerminology.upsert({
      where: { id },
      create: { id, tenantId, key: t.key, labels: t.labels },
      update: { labels: t.labels },
    });
  }
  const wfId = k('workflow:visit:1');
  await prisma.workflowDefinition.upsert({
    where: { id: wfId },
    create: { id: wfId, tenantId, key: 'visit', version: 1, isPublished: true, definition: VISIT_WORKFLOW },
    update: { definition: VISIT_WORKFLOW, isPublished: true },
  });

  const customerIds: string[] = [];
  const n = input.customers ?? CUSTOMERS.length;
  for (let i = 0; i < n; i++) {
    const [name, area] = CUSTOMERS[i % CUSTOMERS.length]!;
    const id = k(`customer:${i + 1}`);
    customerIds.push(id);
    const data = {
      tenantId,
      code: `OUT-${String(i + 1).padStart(4, '0')}`,
      name,
      phone: `98220${String(10000 + i * 137).slice(0, 5)}`,
      category: ['A', 'B', 'C'][i % 3]!,
      address: `${area}, Nashik`,
      lat: 19.9975 + i * 0.004,
      lng: 73.7898 + i * 0.003,
      assignedUserId: userId,
    };
    await prisma.customer.upsert({ where: { id }, create: { id, ...data }, update: {} });
  }

  const today = todayInTz(tz);
  const visitIds: string[] = [];
  for (let i = 0; i < Math.min(5, customerIds.length); i++) {
    const id = k(`visit:${today}:${i + 1}`);
    visitIds.push(id);
    await prisma.visit.upsert({
      where: { id },
      create: {
        id,
        tenantId,
        customerId: customerIds[i]!,
        userId,
        plannedDate: new Date(`${today}T00:00:00.000Z`),
        sequence: i + 1,
        status: 'PLANNED',
        workflowVersion: 1,
      },
      update: {},
    });
  }
  return { tenantId, userId, roleId, customerIds, visitIds, today };
}

export async function seedAppVersions(prisma: PrismaClient) {
  const message = L(
    'Scheduled maintenance is in progress. Please try again shortly.',
    'निर्धारित रखरखाव चल रहा है। कृपया थोड़ी देर बाद प्रयास करें।',
    'नियोजित देखभाल सुरू आहे. कृपया थोड्या वेळाने पुन्हा प्रयत्न करा.',
  );
  const rows = [
    { platform: 'android' as const, storeUrl: 'https://play.google.com/store/apps/details?id=com.sumago.beatplan' },
    { platform: 'ios' as const, storeUrl: 'https://apps.apple.com/app/id0000000000' },
  ];
  for (const r of rows) {
    const data = {
      latestBuild: 1,
      minimumSupportedBuild: 1,
      blockedBuilds: [],
      latestVersionName: '1.0.0',
      storeUrl: r.storeUrl,
      maintenanceMode: false,
      message,
      configurationVersion: 1,
    };
    await prisma.appVersion.upsert({
      where: { platform: r.platform },
      create: { platform: r.platform, ...data },
      update: {},
    });
  }
}

export async function seedDemo(prisma: PrismaClient) {
  await seedAppVersions(prisma);
  return seedTenant(prisma, {
    code: DEMO.orgCode,
    name: 'Sumago Demo FMCG',
    mobile: DEMO.mobile,
    employeeCode: DEMO.employeeCode,
    employeeName: 'Rahul Patil',
  });
}
