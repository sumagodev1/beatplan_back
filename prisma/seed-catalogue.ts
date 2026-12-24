/**
 * Platform catalogue seed (idempotent; safe in every environment): entitlement catalogue (modules / limits /
 * features), subscription plans with entitlements and prices, add-ons, and the STANDARD tenant template. All of it is
 * DATA the Super Admin edits later (D.2, A2.5 "commercial values are entered by Sumago management"). The prices below
 * are placeholder demo values until Sumago enters the real ones (GAPS).
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { DEFAULT_TENANT_SECURITY } from '../src/security/security-policy.js';
import { MASTER_DEFAULTS, TERM_CATALOGUE } from './seed-masters.js';
import { ORG_SETUP_DEFAULTS } from './seed-org.js';
import { seedPolicyFields } from './seed-policy.js';
import { DEFAULT_WORKFLOWS, VISIT_WORKFLOW_LABELS } from './seed-workflows.js';
import { ROLE_TEMPLATES, SYSTEM_ROLE_TEMPLATE_KEYS, seedRbacCatalogue, templateChannel } from './seed-rbac.js';

/** Deterministic UUID (v5-like) so re-running the seed updates instead of duplicating. */
export function seedUuid(name: string): string {
  const h = createHash('sha1').update(`beatplan-seed:${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

export const L = (en: string, hi: string, mr: string) => ({ en, hi, mr });

/** Default masters of every new organization (BUILD_GUIDE D.2): prisma/seed-masters.ts. */
export const MASTERS = MASTER_DEFAULTS;

export const TERMINOLOGY = [
  { key: 'customer', labels: L('Outlet', 'आउटलेट', 'आउटलेट') },
  { key: 'customers', labels: L('Outlets', 'आउटलेट', 'आउटलेट') },
  { key: 'beat', labels: L('Route plan', 'रूट प्लान', 'रूट प्लॅन') },
  { key: 'visit', labels: L('Visit', 'विज़िट', 'भेट') },
];

/**
 * Default visit workflow (BUILD_GUIDE F.3.3; v2 since Phase 7): Phase 1 states + exception states. UNPLANNED is an
 * entry state (no transition leads to it: a visit created on the spot, visit.unplanned.create); RESCHEDULE_REQUESTED
 * waits for the plan (Phase 8 approves reschedules). Organizations change it in the workflow studio.
 */
export const VISIT_WORKFLOW = {
  states: [
    { code: 'PLANNED', category: 'OPEN', labels: L('Planned', 'नियोजित', 'नियोजित') },
    { code: 'UNPLANNED', category: 'OPEN', labels: L('Unplanned', 'अनियोजित', 'अनियोजित') },
    {
      code: 'RESCHEDULE_REQUESTED',
      category: 'OPEN',
      labels: L('Reschedule requested', 'पुनर्निर्धारण का अनुरोध', 'वेळ बदलण्याची विनंती'),
    },
    { code: 'IN_PROGRESS', category: 'IN_PROGRESS', labels: L('In progress', 'जारी', 'सुरू आहे') },
    { code: 'COMPLETED', category: 'DONE', labels: L('Completed', 'पूर्ण', 'पूर्ण') },
    { code: 'MISSED', category: 'CANCELLED', labels: L('Missed', 'छूट गई', 'चुकलेली') },
    { code: 'CANCELLED', category: 'CANCELLED', labels: L('Cancelled', 'रद्द', 'रद्द') },
  ],
  transitions: [
    { from: 'PLANNED', to: 'IN_PROGRESS', action: 'check_in' },
    { from: 'UNPLANNED', to: 'IN_PROGRESS', action: 'check_in' },
    { from: 'RESCHEDULE_REQUESTED', to: 'IN_PROGRESS', action: 'check_in' },
    { from: 'IN_PROGRESS', to: 'COMPLETED', action: 'complete' },
    { from: 'PLANNED', to: 'MISSED', action: 'mark_missed' },
    {
      from: 'PLANNED',
      to: 'RESCHEDULE_REQUESTED',
      action: 'request_reschedule',
      labels: L('Request reschedule', 'पुनर्निर्धारण का अनुरोध करें', 'वेळ बदलण्याची विनंती करा'),
      reasonRequired: true,
    },
    {
      from: 'PLANNED',
      to: 'CANCELLED',
      action: 'cancel',
      labels: L('Cancel', 'रद्द करें', 'रद्द करा'),
      reasonRequired: true,
    },
    {
      from: 'RESCHEDULE_REQUESTED',
      to: 'CANCELLED',
      action: 'cancel',
      labels: L('Cancel', 'रद्द करें', 'रद्द करा'),
      reasonRequired: true,
    },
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
  /** MODULE: policy sections that are this module's settings on the organization's module settings screen (OA-25) */
  policySections?: string[];
}[] = [
  {
    key: 'beat_planning',
    kind: 'MODULE',
    category: 'CORE',
    en: 'Beat planning',
    usageMetric: 'visits',
    policySections: ['beat', 'planning'],
  },
  { key: 'visits', kind: 'MODULE', category: 'CORE', en: 'Visits', usageMetric: 'visits', policySections: ['visit'] },
  {
    key: 'attendance',
    kind: 'MODULE',
    category: 'CORE',
    en: 'Attendance',
    usageMetric: 'attendance',
    policySections: ['attendance', 'leave'],
  },
  {
    key: 'customers',
    kind: 'MODULE',
    category: 'CORE',
    en: 'Customers',
    usageMetric: 'customers',
    policySections: ['customer'],
  },
  { key: 'gps_tracking', kind: 'MODULE', category: 'CORE', en: 'GPS tracking', policySections: ['gps'] },
  { key: 'targets', kind: 'MODULE', category: 'CORE', en: 'Targets' },
  { key: 'tasks', kind: 'MODULE', category: 'CORE', en: 'Tasks' },
  { key: 'expenses', kind: 'MODULE', category: 'CORE', en: 'Expenses & claims' },
  { key: 'approvals', kind: 'MODULE', category: 'CORE', en: 'Approvals' },
  { key: 'notifications', kind: 'MODULE', category: 'CORE', en: 'Notifications', policySections: ['notification'] },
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
  { key: 'max_custom_entities', kind: 'LIMIT', category: 'LIMIT', en: 'Custom entities', unit: 'entities' },
  { key: 'max_forms', kind: 'LIMIT', category: 'LIMIT', en: 'Custom forms', unit: 'forms' },
  { key: 'max_workflows', kind: 'LIMIT', category: 'LIMIT', en: 'Workflows', unit: 'workflows' },
  { key: 'max_approval_levels', kind: 'LIMIT', category: 'LIMIT', en: 'Approval levels per rule', unit: 'levels' },
  // Phase 11 (PHASE11_CONTRACT §6.4): rows of finished background exports per calendar month and organization
  { key: 'export_rows_per_month', kind: 'LIMIT', category: 'LIMIT', en: 'Export rows per month', unit: 'rows' },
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
    limits: {
      max_users: 25,
      max_hierarchy_levels: 3,
      storage_gb: 5,
      max_devices_per_user: 1,
      api_calls_per_day: 0,
      max_custom_entities: 0,
      max_forms: 0,
      max_workflows: 0,
      max_approval_levels: 5,
      export_rows_per_month: 1_000_000,
    },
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
      max_custom_entities: 0,
      max_forms: 0,
      max_workflows: 0,
      max_approval_levels: 5,
      export_rows_per_month: 10_000_000,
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
      max_custom_entities: 20,
      max_forms: 50,
      max_workflows: 30,
      max_approval_levels: 5,
      export_rows_per_month: 50_000_000,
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
      max_custom_entities: null,
      max_forms: null,
      max_workflows: null,
      max_approval_levels: 5,
      export_rows_per_month: null,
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
    ...(m.allowCustom ? { allowCustom: true } : {}),
    values: m.values.map((v) => ({
      code: v.code,
      sortOrder: v.sort,
      labels: v.labels,
      ...(v.color ? { color: v.color } : {}),
      ...(v.metadata ? { metadata: v.metadata } : {}),
    })),
  })),
  orgSetup: ORG_SETUP_DEFAULTS,
  workflows: [
    { key: 'visit', labels: VISIT_WORKFLOW_LABELS, definition: VISIT_WORKFLOW },
    ...DEFAULT_WORKFLOWS.map((w) => ({ key: w.key, labels: w.labels, definition: w.definition })),
  ],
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
  for (const [i, t] of TERM_CATALOGUE.entries()) {
    // Super Admin edits of default labels are kept; new keys are added.
    await prisma.terminologyTerm.upsert({
      where: { key: t.key },
      create: { key: t.key, labels: t.labels, groupKey: t.group, sortOrder: (i + 1) * 10 },
      update: {},
    });
  }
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
    if (f.policySections?.length) {
      await prisma.featureCatalogue.updateMany({
        where: { key: f.key, policySections: { isEmpty: true } },
        data: { policySections: f.policySections },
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
      bundle: STANDARD_TEMPLATE_BUNDLE as never,
    },
    update: {},
  });
  await mergeStandardTemplate(prisma);
}

type TemplateRole = { key: string; permissionKeys: string[] };

/**
 * System roles of an upgraded STANDARD template. A template no Super Admin has edited (version 1: only
 * `PATCH /platform/templates/:key` with a bundle raises it) follows the current role templates, so new organizations get
 * the same roles as on a fresh database. An edited template is returned unchanged: a permission removed on purpose must
 * not come back. Roles that are not system roles are never touched. Returns null when nothing changes.
 */
export function syncTemplateRoles<R extends TemplateRole>(stored: R[], version: number): (R | TemplateRole)[] | null {
  if (version > 1) return null;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((k) => b.includes(k));
  const current = new Map<string, TemplateRole>(STANDARD_TEMPLATE_BUNDLE.roles.map((x) => [x.key, x]));
  let changed = false;
  const roles: (R | TemplateRole)[] = stored.map((role) => {
    const want = current.get(role.key);
    current.delete(role.key);
    if (!want || same(role.permissionKeys, want.permissionKeys)) return role;
    changed = true;
    return { ...role, permissionKeys: [...want.permissionKeys] };
  });
  return changed || current.size ? [...roles, ...current.values()] : null;
}

/**
 * Phase 6: an existing STANDARD template keeps every Super Admin edit; only master lists (and terminology keys) it does
 * not have yet are appended, so organizations created afterwards start with all D.2 lists. The system roles of an
 * unedited template follow the role templates (`syncTemplateRoles`).
 */
async function mergeStandardTemplate(prisma: PrismaClient) {
  const t = await prisma.tenantTemplate.findUnique({ where: { key: 'STANDARD' } });
  if (!t || !t.bundle || typeof t.bundle !== 'object') return;
  const bundle = t.bundle as {
    masters?: { key: string }[];
    terminology?: { key: string }[];
    workflows?: { key: string }[];
    roles?: TemplateRole[];
    orgSetup?: unknown;
  };
  const masters = bundle.masters ?? [];
  const terminology = bundle.terminology ?? [];
  const workflows = bundle.workflows ?? [];
  const addM = STANDARD_TEMPLATE_BUNDLE.masters.filter((m) => !masters.some((x) => x.key === m.key));
  const addT = STANDARD_TEMPLATE_BUNDLE.terminology.filter((m) => !terminology.some((x) => x.key === m.key));
  const addW = STANDARD_TEMPLATE_BUNDLE.workflows.filter((m) => !workflows.some((x) => x.key === m.key));
  const addOrgSetup = bundle.orgSetup === undefined;
  const roles = syncTemplateRoles(bundle.roles ?? [], t.version);
  if (t.version > 1) {
    // review: an edited template keeps its roles; say which permissions of this release its system roles miss
    const want = new Map(STANDARD_TEMPLATE_BUNDLE.roles.map((x) => [x.key, x.permissionKeys]));
    for (const r of bundle.roles ?? []) {
      const miss = (want.get(r.key) ?? []).filter((k) => !r.permissionKeys.includes(k));
      if (miss.length)
        console.warn(`[seed] STANDARD template v${t.version} (edited): role ${r.key} misses ${miss.join(', ')}`);
    }
  }
  if (!addM.length && !addT.length && !addW.length && !addOrgSetup && !roles) return;
  // security audit L8: written only while the template is still the version read (a Super Admin edit saved meanwhile
  // wins; the next seed reads it again), and a role change leaves a platform audit row
  const r = await prisma.tenantTemplate.updateMany({
    where: { key: 'STANDARD', version: t.version, updatedAt: t.updatedAt },
    data: {
      bundle: {
        ...bundle,
        masters: [...masters, ...addM],
        terminology: [...terminology, ...addT],
        workflows: [...workflows, ...addW],
        ...(roles ? { roles } : {}),
        ...(addOrgSetup ? { orgSetup: STANDARD_TEMPLATE_BUNDLE.orgSetup } : {}),
      } as never,
    },
  });
  if (!r.count) {
    console.warn('[seed] STANDARD template changed while the seed ran: left as saved');
    return;
  }
  if (roles)
    await prisma.platformAuditLog.create({
      data: {
        actorPlatformUserId: null,
        action: 'template.roles_synced',
        entity: 'tenant_template',
        entityId: t.id,
        reason: 'Sumago release: system roles of the unedited STANDARD template follow the role templates',
        before: { roles: (bundle.roles ?? []).map((x) => ({ key: x.key, permissionKeys: x.permissionKeys })) },
        after: { roles: roles.map((x) => ({ key: x.key, permissionKeys: x.permissionKeys })) },
      },
    });
}
