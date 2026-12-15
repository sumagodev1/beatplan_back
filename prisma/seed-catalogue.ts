/**
 * Platform catalogue seed (idempotent; safe in every environment): entitlement catalogue (modules / limits /
 * features), subscription plans with entitlements and prices, add-ons, and the STANDARD tenant template. All of it is
 * DATA the Super Admin edits later (D.2, A2.5 "commercial values are entered by Sumago management"). The prices below
 * are placeholder demo values until Sumago enters the real ones (GAPS).
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { DEFAULT_TENANT_SECURITY } from '../src/security/security-policy.js';
import { seedPolicyFields } from './seed-policy.js';
import { ROLE_TEMPLATES, SYSTEM_ROLE_TEMPLATE_KEYS, seedRbacCatalogue, templateChannel } from './seed-rbac.js';

/** Deterministic UUID (v5-like) so re-running the seed updates instead of duplicating. */
export function seedUuid(name: string): string {
  const h = createHash('sha1').update(`beatplan-seed:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

export const L = (en: string, hi: string, mr: string) => ({ en, hi, mr });

export const MASTERS: {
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
      { code: 'TIME_SHORTAGE', sort: 3, labels: L('Not enough time', 'समय कम', 'वेळ अपुरी') },
      { code: 'OTHER', sort: 9, labels: L('Other', 'अन्य', 'इतर') },
    ],
  },
];

export const TERMINOLOGY = [
  { key: 'customer', labels: L('Outlet', 'आउटलेट', 'आउटलेट') },
  { key: 'customers', labels: L('Outlets', 'आउटलेट', 'आउटलेट') },
  { key: 'beat', labels: L('Route plan', 'रूट प्लान', 'रूट प्लॅन') },
  { key: 'visit', labels: L('Visit', 'विज़िट', 'भेट') },
];

export const VISIT_WORKFLOW = {
  states: [
    { code: 'PLANNED', category: 'OPEN', labels: L('Planned', 'नियोजित', 'नियोजित') },
    { code: 'IN_PROGRESS', category: 'IN_PROGRESS', labels: L('In progress', 'जारी', 'सुरू आहे') },
    { code: 'COMPLETED', category: 'DONE', labels: L('Completed', 'पूर्ण', 'पूर्ण') },
    { code: 'MISSED', category: 'CANCELLED', labels: L('Missed', 'छूट गई', 'चुकलेली') },
  ],
  transitions: [
    { from: 'PLANNED', to: 'IN_PROGRESS', action: 'check_in' },
    { from: 'IN_PROGRESS', to: 'COMPLETED', action: 'complete' },
    { from: 'PLANNED', to: 'MISSED', action: 'mark_missed' },
  ],
};

const systemTemplate = (key: string) => {
  const t = ROLE_TEMPLATES.find((r) => r.key === key);
  if (!t) throw new Error(`role template ${key} missing`);
  return t;
};
export const FIELD_EMPLOYEE_PERMISSIONS = systemTemplate('FIELD_EMPLOYEE').permissionKeys;
export const MANAGER_PERMISSIONS = systemTemplate('MANAGER').permissionKeys;
export const ORG_ADMIN_PERMISSIONS = systemTemplate('ORG_ADMIN').permissionKeys;

/**
 * Seeded system roles every organization starts with: copies of the I.11 role templates (prisma/seed-rbac.ts). The
 * channel is CALCULATED from the permissions (F.6) — never typed by hand.
 */
export const SYSTEM_ROLES = SYSTEM_ROLE_TEMPLATE_KEYS.map((key) => {
  const t = systemTemplate(key);
  return {
    key: t.key,
    name: t.labels.en,
    channel: templateChannel(t) as 'WEB' | 'MOBILE' | 'BOTH',
    dataScope: t.dataScope as 'OWN' | 'REPORTING_SUBTREE' | 'TERRITORY_SUBTREE' | 'ORG',
    permissionKeys: t.permissionKeys,
  };
});

type Kind = 'MODULE' | 'LIMIT' | 'FEATURE';
/** Entitlement catalogue (C-17 module union; S04-117 dimensions). */
export const FEATURE_CATALOGUE: {
  key: string;
  kind: Kind;
  category: string;
  en: string;
  unit?: string;
  /** MODULE: stored-record metric telling the module holds data (downgrade preflight) */
  usageMetric?: 'visits' | 'attendance' | 'customers';
}[] = [
  { key: 'beat_planning', kind: 'MODULE', category: 'CORE', en: 'Beat planning', usageMetric: 'visits' },
  { key: 'visits', kind: 'MODULE', category: 'CORE', en: 'Visits', usageMetric: 'visits' },
  { key: 'attendance', kind: 'MODULE', category: 'CORE', en: 'Attendance', usageMetric: 'attendance' },
  { key: 'customers', kind: 'MODULE', category: 'CORE', en: 'Customers', usageMetric: 'customers' },
  { key: 'gps_tracking', kind: 'MODULE', category: 'CORE', en: 'GPS tracking' },
  { key: 'targets', kind: 'MODULE', category: 'CORE', en: 'Targets' },
  { key: 'tasks', kind: 'MODULE', category: 'CORE', en: 'Tasks' },
  { key: 'expenses', kind: 'MODULE', category: 'CORE', en: 'Expenses & claims' },
  { key: 'approvals', kind: 'MODULE', category: 'CORE', en: 'Approvals' },
  { key: 'notifications', kind: 'MODULE', category: 'CORE', en: 'Notifications' },
  { key: 'reports', kind: 'MODULE', category: 'CORE', en: 'Reports' },
  { key: 'report_builder', kind: 'MODULE', category: 'CORE', en: 'Report builder' },
  { key: 'integrations', kind: 'MODULE', category: 'CORE', en: 'Integrations hub (webhooks / API)' },
  { key: 'sso', kind: 'MODULE', category: 'CORE', en: 'Single sign-on' },
  { key: 'dynamic_entities', kind: 'MODULE', category: 'CORE', en: 'Dynamic entities & workflows' },
  { key: 'sfa', kind: 'MODULE', category: 'EXTENSION', en: 'Sales force automation' },
  { key: 'ddm', kind: 'MODULE', category: 'EXTENSION', en: 'Dealer & distribution' },
  { key: 'pha', kind: 'MODULE', category: 'EXTENSION', en: 'Pharma' },
  { key: 'mnt', kind: 'MODULE', category: 'EXTENSION', en: 'Service & maintenance' },
  { key: 'mfg', kind: 'MODULE', category: 'EXTENSION', en: 'Manufacturing' },
  { key: 'dst', kind: 'MODULE', category: 'EXTENSION', en: 'Distribution & store audit' },
  { key: 'max_users', kind: 'LIMIT', category: 'LIMIT', en: 'Maximum users', unit: 'users' },
  { key: 'max_hierarchy_levels', kind: 'LIMIT', category: 'LIMIT', en: 'Maximum hierarchy levels', unit: 'levels' },
  { key: 'storage_gb', kind: 'LIMIT', category: 'LIMIT', en: 'Storage', unit: 'GB' },
  { key: 'max_devices_per_user', kind: 'LIMIT', category: 'LIMIT', en: 'Devices per user', unit: 'devices' },
  { key: 'api_calls_per_day', kind: 'LIMIT', category: 'LIMIT', en: 'API / webhook calls per day', unit: 'calls' },
  { key: 'custom_domain', kind: 'FEATURE', category: 'FEATURE', en: 'Custom domains' },
  { key: 'white_label', kind: 'FEATURE', category: 'FEATURE', en: 'White-label branding' },
  { key: 'advanced_security', kind: 'FEATURE', category: 'FEATURE', en: 'Advanced security' },
  { key: 'data_export', kind: 'FEATURE', category: 'FEATURE', en: 'Data export' },
  { key: 'industry_blueprints', kind: 'FEATURE', category: 'FEATURE', en: 'Industry blueprints' },
];

const STARTER_MODULES = ['beat_planning', 'visits', 'attendance', 'customers', 'notifications', 'reports'];
const GROWTH_MODULES = [...STARTER_MODULES, 'gps_tracking', 'targets', 'tasks', 'expenses', 'approvals'];
const PRO_MODULES = [...GROWTH_MODULES, 'report_builder', 'integrations', 'dynamic_entities'];
const ENTERPRISE_MODULES = [...PRO_MODULES, 'sso', 'sfa', 'ddm', 'pha', 'mnt', 'mfg', 'dst'];

/** Tiers (S02-086..089). limits: null = unlimited. */
export const PLANS = [
  {
    key: 'STARTER',
    name: 'Starter',
    tierOrder: 1,
    description: 'Core users, beat plans, visits, attendance, basic hierarchy quotas',
    modules: STARTER_MODULES,
    features: ['data_export'],
    limits: { max_users: 25, max_hierarchy_levels: 3, storage_gb: 5, max_devices_per_user: 1, api_calls_per_day: 0 },
    monthly: 2999,
  },
  {
    key: 'GROWTH',
    name: 'Growth',
    tierOrder: 2,
    description: 'Starter + GPS, targets, tasks, expenses and approvals',
    modules: GROWTH_MODULES,
    features: ['data_export'],
    limits: {
      max_users: 100,
      max_hierarchy_levels: 5,
      storage_gb: 25,
      max_devices_per_user: 2,
      api_calls_per_day: 10000,
    },
    monthly: 7999,
  },
  {
    key: 'PROFESSIONAL',
    name: 'Professional',
    tierOrder: 3,
    description: 'Growth + dynamic entities / workflows, report builder, webhooks / API hub, higher quotas',
    modules: PRO_MODULES,
    features: ['data_export', 'white_label', 'industry_blueprints'],
    limits: {
      max_users: 500,
      max_hierarchy_levels: 8,
      storage_gb: 100,
      max_devices_per_user: 2,
      api_calls_per_day: 100000,
    },
    monthly: 19999,
  },
  {
    key: 'ENTERPRISE',
    name: 'Enterprise',
    tierOrder: 4,
    description: 'Professional + custom domains, SSO / advanced security, industry extensions, unlimited quotas',
    modules: ENTERPRISE_MODULES,
    features: ['data_export', 'white_label', 'industry_blueprints', 'custom_domain', 'advanced_security'],
    limits: {
      max_users: null,
      max_hierarchy_levels: 15,
      storage_gb: null,
      max_devices_per_user: 3,
      api_calls_per_day: null,
    },
    monthly: 49999,
  },
] as const;

/** Depth bands (levels) and their price factor. Placeholder commercial values (GAPS). */
const BANDS = [
  { minLevels: 1, maxLevels: 3, factor: 1 },
  { minLevels: 4, maxLevels: 6, factor: 1.25 },
  { minLevels: 7, maxLevels: null, factor: 1.5 },
] as const;
const CYCLES = [
  { cycle: 'MONTHLY', months: 1, discount: 1 },
  { cycle: 'QUARTERLY', months: 3, discount: 0.95 },
  { cycle: 'ANNUAL', months: 12, discount: 0.85 },
] as const;

export const ADDONS = [
  {
    key: 'EXTRA_USERS_10',
    name: '10 extra users',
    featureKey: 'max_users',
    kind: 'LIMIT',
    limitIncrement: 10,
    monthly: 999,
  },
  {
    key: 'EXTRA_STORAGE_10',
    name: '10 GB extra storage',
    featureKey: 'storage_gb',
    kind: 'LIMIT',
    limitIncrement: 10,
    monthly: 499,
  },
  {
    key: 'GPS_TRACKING',
    name: 'GPS tracking module',
    featureKey: 'gps_tracking',
    kind: 'MODULE',
    limitIncrement: null,
    monthly: 1999,
  },
] as const;

const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/** STANDARD template: the default configuration every new organization starts from (editable afterwards). */
export const STANDARD_TEMPLATE_BUNDLE = {
  policies: {
    allowOfflineAttendance: true,
    visitRadiusMeters: 200,
    auth: DEFAULT_TENANT_SECURITY.auth,
    device: DEFAULT_TENANT_SECURITY.device,
  },
  branding: { primaryColor: '#0F5C57' },
  terminology: TERMINOLOGY.map((t) => ({ key: t.key, labels: t.labels })),
  masters: MASTERS.map((m) => ({
    key: m.key,
    labels: m.labels,
    values: m.values.map((v) => ({ code: v.code, sortOrder: v.sort, labels: v.labels })),
  })),
  workflows: [{ key: 'visit', definition: VISIT_WORKFLOW }],
  roles: SYSTEM_ROLES.map((r) => ({
    key: r.key,
    name: r.name,
    dataScope: r.dataScope,
    permissionKeys: [...r.permissionKeys],
  })),
  adminRoleKey: 'ORG_ADMIN',
  hierarchyLevels: [
    { treeKey: 'ORG_REPORTING', levelOrder: 1, name: 'Head office' },
    { treeKey: 'ORG_REPORTING', levelOrder: 2, name: 'Region' },
    { treeKey: 'ORG_REPORTING', levelOrder: 3, name: 'Area' },
    { treeKey: 'TERRITORY', levelOrder: 1, name: 'Country' },
    { treeKey: 'TERRITORY', levelOrder: 2, name: 'State' },
    { treeKey: 'TERRITORY', levelOrder: 3, name: 'City' },
  ],
  hierarchyTrees: [
    {
      key: 'ORG_REPORTING',
      sortOrder: 10,
      labels: { en: 'Reporting structure', hi: 'रिपोर्टिंग संरचना', mr: 'अहवाल रचना' },
      settings: { removedNodeEscalation: 'PARENT_THEN_ORG_ADMIN', openItems: 'PARENT' },
    },
    {
      key: 'TERRITORY',
      sortOrder: 20,
      labels: { en: 'Territory', hi: 'क्षेत्र', mr: 'क्षेत्र' },
      settings: { removedNodeEscalation: 'PARENT_THEN_ORG_ADMIN', openItems: 'PARENT' },
    },
  ],
  hierarchyLevelFallbackLabels: { en: 'Level {n}', hi: 'स्तर {n}', mr: 'स्तर {n}' },
};

/** Upserts the whole platform catalogue. Existing rows keep Super Admin edits except the seeded definitions. */
export async function seedPlatformCatalogue(prisma: PrismaClient) {
  await seedRbacCatalogue(prisma);
  await seedPolicyFields(prisma);
  for (const [i, f] of FEATURE_CATALOGUE.entries()) {
    const data = {
      kind: f.kind,
      category: f.category,
      labels: { en: f.en },
      unit: f.unit ?? null,
      sortOrder: i + 1,
      usageMetric: f.usageMetric ?? null,
    };
    await prisma.featureCatalogue.upsert({
      where: { key: f.key },
      create: { key: f.key, ...data },
      // Existing rows keep Super Admin edits; only a missing usage metric is filled in.
      update: {},
    });
    if (f.usageMetric) {
      await prisma.featureCatalogue.updateMany({
        where: { key: f.key, usageMetric: null },
        data: { usageMetric: f.usageMetric },
      });
    }
  }
  for (const p of PLANS) {
    const id = seedUuid(`plan:${p.key}`);
    await prisma.subscriptionPlan.upsert({
      where: { key: p.key },
      create: { id, key: p.key, name: p.name, tierOrder: p.tierOrder, description: p.description },
      update: {},
    });
    const plan = await prisma.subscriptionPlan.findUniqueOrThrow({ where: { key: p.key } });
    const grants: { featureKey: string; enabled: boolean; limitValue: number | null }[] = [
      ...p.modules.map((m) => ({ featureKey: m, enabled: true, limitValue: null })),
      ...p.features.map((f) => ({ featureKey: f, enabled: true, limitValue: null })),
      ...Object.entries(p.limits).map(([k, v]) => ({ featureKey: k, enabled: true, limitValue: v })),
    ];
    for (const g of grants) {
      await prisma.planEntitlement.upsert({
        where: { planId_featureKey: { planId: plan.id, featureKey: g.featureKey } },
        create: { planId: plan.id, ...g },
        update: {},
      });
    }
    for (const b of BANDS) {
      for (const c of CYCLES) {
        const amount = money(p.monthly * b.factor * c.months * c.discount);
        await prisma.planPrice.upsert({
          where: { planId_billingCycle_minLevels: { planId: plan.id, billingCycle: c.cycle, minLevels: b.minLevels } },
          create: { planId: plan.id, billingCycle: c.cycle, minLevels: b.minLevels, maxLevels: b.maxLevels, amount },
          update: {},
        });
      }
    }
  }
  for (const a of ADDONS) {
    const prices = Object.fromEntries(CYCLES.map((c) => [c.cycle, money(a.monthly * c.months * c.discount)]));
    await prisma.addon.upsert({
      where: { key: a.key },
      create: {
        key: a.key,
        name: a.name,
        featureKey: a.featureKey,
        kind: a.kind,
        limitIncrement: a.limitIncrement,
        prices,
      },
      update: {},
    });
  }
  await prisma.tenantTemplate.upsert({
    where: { key: 'STANDARD' },
    create: {
      key: 'STANDARD',
      name: 'Standard field sales',
      description: 'Default masters, terminology, visit workflow, system roles and policies',
      industry: 'FMCG',
      bundle: STANDARD_TEMPLATE_BUNDLE,
    },
    update: {},
  });
}
