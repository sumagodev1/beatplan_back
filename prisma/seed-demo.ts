/**
 * Demo seed (idempotent). Everything here is DATA, not code: masters, terminology, workflow, policies and the
 * release catalogue are what the Super Admin / Org Admin will later edit. Runs as the schema owner.
 */
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../src/rbac/disclosure-version.js';
import type { Prisma, PrismaClient } from '../src/generated/prisma/client.js';
import { DEFAULT_PLATFORM_SETTINGS } from '../src/platform/platform-settings.service.js';
import { hashPassword } from '../src/security/password.js';
import { DEFAULT_TENANT_SECURITY } from '../src/security/security-policy.js';

import {
  L,
  MASTERS,
  seedPlatformCatalogue,
  seedUuid,
  SYSTEM_ROLES,
  TERMINOLOGY,
  VISIT_WORKFLOW,
} from './seed-catalogue.js';
import { DEMO_ROLES, demoRoleChannel } from './seed-rbac.js';
import { seedHierarchy, type SeedHierarchyShape } from './seed-hierarchy.js';
import { DEFAULT_WORKFLOWS } from './seed-workflows.js';
import { applyPlanningDefaults } from '../src/planning/planning-defaults.js';
import { applyDashboardDefaults } from '../src/insights/dashboards/defaults.js';
import { upgradeDemoAdminKeys, upgradeDemoBeatTeamAssignment } from './seed-demo-upgrades.js';
import { seedDemoField } from './seed-demo-field.js';
import { seedDemoEntities, seedDemoTeamDay } from './seed-demo-phase10.js';
import { seedDemoPlanning } from './seed-demo-planning.js';
import { seedDemoInsights } from './seed-demo-insights.js';
import { recomputeReportsTo } from '../src/hierarchy/hierarchy-sql.js';
import { applyOrgSetup } from '../src/org-setup/org-defaults.js';
import { areaKm2, bboxOf } from '../src/geo/geo.js';

export {
  FIELD_EMPLOYEE_PERMISSIONS,
  MANAGER_PERMISSIONS,
  ORG_ADMIN_PERMISSIONS,
  seedPlatformCatalogue,
  seedUuid,
  SYSTEM_ROLES,
  VISIT_WORKFLOW,
} from './seed-catalogue.js';

export const DEMO = {
  orgCode: 'DEMO',
  mobile: '9876543210',
  employeeCode: 'EMP-0001',
  managerMobile: '9876543211',
  adminMobile: '9876543212',
  adminEmail: 'admin@demo.local',
  domain: 'demo.local',
  /** Dev-only demo password for the seeded tenant users */
  password: 'Demo@1234',
} as const;

/** Dev seed Super Admin (only when NODE_ENV is explicitly development or test). */
export const DEV_SUPER_ADMIN = { email: 'superadmin@beatplan.local', name: 'Platform Super Admin' } as const;

const hashCache = new Map<string, Promise<string>>();
const cachedHash = (plain: string) => {
  let h = hashCache.get(plain);
  if (!h) {
    h = hashPassword(plain);
    hashCache.set(plain, h);
  }
  return h;
};

const CUSTOMERS = [
  ['Shree Ganesh Kirana', 'Nashik Road'],
  ['Om Sai General Stores', 'College Road'],
  ['Patil Provision', 'Gangapur Road'],
  ['Laxmi Traders', 'Panchavati'],
  ['Mahalaxmi Super Mart', 'Indira Nagar'],
  ['Annapurna Stores', 'Satpur'],
] as const;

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
  /** Verified e-mail domain for discovery by e-mail */
  domain?: string;
  /** Password for the seeded users (default DEMO.password) */
  password?: string;
  managerMobile?: string;
  adminMobile?: string;
  adminEmail?: string;
  /** Subscription plan key (default ENTERPRISE = every module); `null` = no subscription row */
  planKey?: string | null;
  /** Overrides of the security policy (tenant policy data) */
  security?: { loginMethods?: ('OTP' | 'PASSWORD')[]; maxDevicesPerUser?: number };
  /** Phase 5 trees: compact 3-level trees (tests, default) or the realistic DEMO trees */
  hierarchy?: SeedHierarchyShape;
  /** Organization-level `visit.*` policy values (DEMO: photo misses FLAG until the Phase 10 camera — DECISIONS 2026-12-22) */
  visitPolicy?: Record<string, string | number | boolean>;
};

/** Creates/updates one tenant with its field employee, masters, terminology, visit workflow, customers, today's visits. */
/**
 * Id of the LIVE role with this key (role keys are unique among live roles only — a partial index Prisma cannot upsert
 * on): an organization may hold it under another id (created by a migration or the API), else the seed id.
 */
async function liveRoleId(prisma: PrismaClient, tenantId: string, key: string, seedId: string): Promise<string> {
  const live = await prisma.role.findFirst({ where: { tenantId, key, deletedAt: null }, select: { id: true } });
  return live?.id ?? seedId;
}

/**
 * Rows whose synced content the seed changed (2026-12-17). Phones pull customers / beats by (updated_at, id), so a
 * re-seed that adds a contact, sets a priority, … to an EXISTING row must bump its version + updated_at or devices keep
 * the stale copy. Rows the seed created in this run are new anyway and are not bumped.
 */
type SeedTable = 'customers' | 'beats';
export class SeedChanges {
  private readonly created = new Set<string>();
  private readonly changed: Record<SeedTable, Set<string>> = { customers: new Set(), beats: new Set() };
  markCreated(id: string) {
    this.created.add(id);
  }
  touch(table: SeedTable, id: string) {
    if (!this.created.has(id)) this.changed[table].add(id);
  }
  /**
   * Bumps every changed row once. Also heals rows an EARLIER seed run changed without a bump (devices that synced
   * mid-development held stale rows): a customer with a contact, or a beat with a member, written more than a second
   * after the row's own last change.
   */
  async flush(prisma: PrismaClient, tenantId: string) {
    const stale = {
      customers: await prisma.$queryRaw<{ id: string }[]>`
        SELECT c.id::text FROM customers c WHERE c.tenant_id = ${tenantId}::uuid AND EXISTS (
          SELECT 1 FROM customer_contacts cc WHERE cc.tenant_id = c.tenant_id AND cc.customer_id = c.id
             AND greatest(cc.created_at, cc.updated_at) > c.updated_at + interval '1 second')`,
      beats: await prisma.$queryRaw<{ id: string }[]>`
        SELECT b.id::text FROM beats b WHERE b.tenant_id = ${tenantId}::uuid AND EXISTS (
          SELECT 1 FROM beat_customers bc WHERE bc.tenant_id = b.tenant_id AND bc.beat_id = b.id
             AND bc.created_at > b.updated_at + interval '1 second')`,
    };
    for (const table of ['customers', 'beats'] as const) {
      // stale rows are bumped even when created in this run (contacts added later in the same run): next run is a no-op
      for (const r of stale[table]) this.changed[table].add(r.id);
      const ids = [...this.changed[table]];
      if (!ids.length) continue;
      const data = { version: { increment: 1 }, updatedAt: new Date() };
      if (table === 'customers') await prisma.customer.updateMany({ where: { tenantId, id: { in: ids } }, data });
      else await prisma.beat.updateMany({ where: { tenantId, id: { in: ids } }, data });
      this.changed[table].clear();
    }
  }
}

/** Create-only customer by natural key (tenant + code); a new row is recorded in `ch` (no version bump). */
async function ensureCustomer(
  prisma: PrismaClient,
  ch: SeedChanges,
  data: Prisma.CustomerUncheckedCreateInput & { tenantId: string; code: string },
): Promise<{ id: string; created: boolean }> {
  const existing = await prisma.customer.findUnique({
    where: { tenantId_code: { tenantId: data.tenantId, code: data.code } },
    select: { id: true },
  });
  if (existing) return { id: existing.id, created: false };
  const c = await prisma.customer.create({ data, select: { id: true } });
  ch.markCreated(c.id);
  return { id: c.id, created: true };
}

export async function seedTenant(prisma: PrismaClient, input: SeedTenantInput) {
  const ch = new SeedChanges();
  const k = (s: string) => seedUuid(`${input.code}:${s}`);
  const tenantId = k('tenant');
  const tz = 'Asia/Kolkata';
  const tenantData = {
    code: input.code,
    name: input.name,
    status: input.status ?? 'ACTIVE',
    timezone: tz,
    industry: 'FMCG',
    // The DEMO reporting tree has 5 levels (ENTERPRISE allows 15); tests keep the column default.
    ...(input.hierarchy === 'demo' ? { maxHierarchyLevels: 8 } : {}),
    branding: { primaryColor: '#0F5C57' },
    policyDefaults: {
      allowOfflineAttendance: input.allowOfflineAttendance ?? true,
      visitRadiusMeters: 200,
      auth: {
        ...DEFAULT_TENANT_SECURITY.auth,
        loginMethods: input.security?.loginMethods ?? DEFAULT_TENANT_SECURITY.auth.loginMethods,
      },
      device: { maxPerUser: input.security?.maxDevicesPerUser ?? DEFAULT_TENANT_SECURITY.device.maxPerUser },
      ...(input.visitPolicy ? { visit: input.visitPolicy } : {}),
    },
  };
  await prisma.tenant.upsert({
    where: { id: tenantId },
    create: { id: tenantId, ...tenantData, activatedAt: tenantData.status === 'TRIAL' ? null : new Date() },
    update: tenantData,
  });
  const planKey = input.planKey === undefined ? 'ENTERPRISE' : input.planKey;
  if (planKey) {
    const plan = await prisma.subscriptionPlan.findUnique({ where: { key: planKey } });
    if (!plan) throw new Error(`[seed] plan ${planKey} missing — run seedPlatformCatalogue first`);
    const subId = k('subscription');
    const start = todayInTz(tz);
    const end = `${Number(start.slice(0, 4)) + 1}${start.slice(4)}`;
    const subData = {
      tenantId,
      planId: plan.id,
      billingCycle: 'ANNUAL' as const,
      status: 'ACTIVE' as const,
      startDate: new Date(`${start}T00:00:00.000Z`),
      endDate: new Date(`${end}T00:00:00.000Z`),
      levelsBand: 3,
      paymentStatus: 'PAID' as const,
    };
    await prisma.tenantSubscription.upsert({ where: { id: subId }, create: { id: subId, ...subData }, update: {} });
  }
  // The effective device limit is min(policy, plan max_devices_per_user) (close-out E6): an explicit policy value is
  // mirrored as an entitlement override so a seeded tenant really gets the device limit it asks for.
  if (input.security?.maxDevicesPerUser !== undefined) {
    const data = {
      enabled: null,
      limitValue: input.security.maxDevicesPerUser,
      unlimited: false,
      reason: 'Seed: device limit of the seeded security policy',
    };
    await prisma.tenantEntitlementOverride.upsert({
      where: { tenantId_featureKey: { tenantId, featureKey: 'max_devices_per_user' } },
      create: { tenantId, featureKey: 'max_devices_per_user', ...data },
      update: data,
    });
  }

  const roleIds: Record<string, string> = {};
  for (const r of SYSTEM_ROLES) {
    const id = await liveRoleId(prisma, tenantId, r.key, k(`role:${r.key.toLowerCase()}`));
    roleIds[r.key] = id;
    // System roles: ACTIVE with confirmed = calculated channel (Org Admin web, Manager both, Field Employee mobile).
    const data = {
      tenantId,
      key: r.key,
      name: r.name,
      permissionKeys: [...r.permissionKeys],
      dataScope: r.dataScope,
      status: 'ACTIVE' as const,
      calculatedChannel: r.channel,
      confirmedChannel: r.channel,
      confirmedAt: new Date(),
      templateKey: r.key,
      deletedAt: null,
      isSystem: true,
    };
    // a system role a person edited (role history row with an actor; release migrations write none) is kept as it is:
    // a re-run never undoes an Org Admin's edit
    if (await roleEditedByPerson(prisma, id)) continue;
    await prisma.role.upsert({ where: { id }, create: { id, ...data }, update: data });
  }

  const passwordHash = await cachedHash(input.password ?? DEMO.password);
  const adminEmail = input.adminEmail ?? `admin@${input.domain ?? `${input.code.toLowerCase()}.local`}`;
  const people = [
    {
      slot: 'field',
      role: 'FIELD_EMPLOYEE',
      mobile: input.mobile,
      code: input.employeeCode,
      name: input.employeeName,
      email: null,
    },
    {
      slot: 'manager',
      role: 'MANAGER',
      mobile: input.managerMobile ?? DEMO.managerMobile,
      code: `${input.employeeCode}-M`,
      name: 'Sneha Kulkarni',
      email: null,
    },
    {
      slot: 'admin',
      role: 'ORG_ADMIN',
      mobile: input.adminMobile ?? DEMO.adminMobile,
      code: `${input.employeeCode}-A`,
      name: 'Org Admin',
      email: adminEmail,
    },
  ];
  const userIds: Record<string, string> = {};
  for (const p of people) {
    const id = k(`user:${p.slot}`);
    userIds[p.slot] = id;
    const data = {
      tenantId,
      employeeCode: p.code,
      name: p.name,
      mobile: p.mobile,
      email: p.email,
      status: 'ACTIVE' as const,
      // Demo / test users have accepted the background-location disclosure (Phase 4 §7) so field actions work.
      locationDisclosureAcceptedAt: new Date('2026-01-01T00:00:00Z'),
      locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
    };
    await prisma.user.upsert({ where: { id }, create: { id, ...data }, update: data });
    await prisma.userCredential.upsert({
      where: { tenantId_userId: { tenantId, userId: id } },
      create: { tenantId, userId: id, passwordHash },
      update: {},
    });
    const roleId = roleIds[p.role]!;
    await prisma.userRole.upsert({
      where: { tenantId_userId_roleId: { tenantId, userId: id, roleId } },
      create: { tenantId, userId: id, roleId },
      update: {},
    });
  }
  // Phase 5 trees with the seeded people placed (admin above manager above field in both trees, so the manager's
  // REPORTING_SUBTREE / TERRITORY_SUBTREE sees the field user). reports_to_user_id is DERIVED from the tree by the same
  // SQL the API uses (review L10), for the seeded people, in the organization's timezone.
  const { nodeIds } = await seedHierarchy(prisma, tenantId, k, userIds, input.hierarchy ?? 'compact');
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
    await recomputeReportsTo(tx, { userIds: Object.values(userIds).filter((x): x is string => !!x) });
  });
  const userId = userIds.field!;
  const roleId = roleIds.FIELD_EMPLOYEE!;
  if (input.domain) {
    await prisma.tenantDomain.upsert({
      where: { domain: input.domain },
      create: { tenantId, domain: input.domain, status: 'VERIFIED', verifiedAt: new Date() },
      update: { tenantId },
    });
  }

  for (const m of MASTERS) {
    // Upserts go by the NATURAL keys (tenant + key / code): migrations back-fill lists, values, terms and workflows
    // of existing organizations with random ids, so an id-keyed upsert would collide on re-seed (unique violation).
    const { id: listId } = await prisma.masterList.upsert({
      where: { tenantId_key: { tenantId, key: m.key } },
      create: {
        id: k(`master:${m.key}`),
        tenantId,
        key: m.key,
        labels: m.labels,
        isSystem: true,
        allowCustom: !!m.allowCustom,
      },
      update: { labels: m.labels },
      select: { id: true },
    });
    for (const v of m.values) {
      const id = k(`master:${m.key}:${v.code}`);
      const extra = { color: v.color ?? null, metadata: (v.metadata ?? {}) as never, isSystem: true };
      await prisma.masterValue.upsert({
        where: { tenantId_listId_code: { tenantId, listId, code: v.code } },
        create: { id, tenantId, listId, code: v.code, sortOrder: v.sort, labels: v.labels, ...extra },
        update: { sortOrder: v.sort, labels: v.labels, ...extra },
      });
    }
  }
  for (const t of TERMINOLOGY) {
    const id = k(`term:${t.key}`);
    await prisma.tenantTerminology.upsert({
      where: { tenantId_key: { tenantId, key: t.key } },
      create: { id, tenantId, key: t.key, labels: t.labels },
      update: { labels: t.labels },
    });
  }
  const wfId = k('workflow:visit:1');
  await prisma.workflowDefinition.upsert({
    where: { tenantId_key_version: { tenantId, key: 'visit', version: 1 } },
    create: { id: wfId, tenantId, key: 'visit', version: 1, isPublished: true, definition: VISIT_WORKFLOW },
    // Published versions are immutable; existing organizations got v2 of the default in migration 20261231300000.
    update: {},
  });
  for (const w of DEFAULT_WORKFLOWS) {
    const id = k(`workflow:${w.key}:1`);
    await prisma.workflowDefinition.upsert({
      where: { tenantId_key_version: { tenantId, key: w.key, version: 1 } },
      create: {
        id,
        tenantId,
        key: w.key,
        version: 1,
        isPublished: true,
        definition: w.definition as unknown as Prisma.InputJsonValue,
        labels: w.labels,
      },
      update: {},
    });
  }

  // Phase 7: settings row + the default calendar (GENERAL shift, Sunday off) — the STANDARD bundle defaults.
  await applyOrgSetup(prisma, tenantId, undefined);
  // Phase 8: default approval rules of plans / plan changes
  await applyPlanningDefaults(prisma, tenantId);
  // Phase 11 B5: the default dashboards
  await applyDashboardDefaults(prisma, tenantId);
  await seedPeople(prisma, tenantId, k, userIds, nodeIds.TERRITORY ?? {});
  await seedBoundaries(prisma, tenantId, k);

  const customerIds: string[] = [];
  const n = input.customers ?? CUSTOMERS.length;
  const cityNodeId = nodeIds.TERRITORY?.city ?? nodeIds.TERRITORY?.nsk;
  for (let i = 0; i < n; i++) {
    const [name, area] = CUSTOMERS[i % CUSTOMERS.length]!;
    const id = k(`customer:${i + 1}`);
    const phone = `98220${String(10000 + i * 137).slice(0, 5)}`;
    const data = {
      tenantId,
      code: `OUT-${String(i + 1).padStart(4, '0')}`,
      name,
      phone,
      phoneNorm: phone,
      category: ['A', 'B', 'C'][i % 3]!,
      address: `${area}, Nashik`,
      lat: 19.9975 + i * 0.004,
      lng: 73.7898 + i * 0.003,
      assignedUserId: userId,
      // Phase 7 fields (master codes of the STANDARD bundle)
      type: 'RETAILER',
      customerClass: ['A', 'B', 'C'][i % 3]!,
      visitFrequency: 'WEEKLY',
      city: 'Nashik',
      pinCode: '422001',
      territoryNodeId: cityNodeId ?? null,
      source: 'SYSTEM',
    };
    const c = await ensureCustomer(prisma, ch, { id, ...data });
    customerIds.push(c.id);
  }
  if (input.hierarchy === 'demo') await seedDemoCustomers(prisma, ch, tenantId, k, userId, nodeIds.TERRITORY ?? {});
  await seedOpenAssignments(prisma, tenantId);
  if (input.hierarchy === 'demo') await seedDemoBeats(prisma, tenantId, k, userId, nodeIds.TERRITORY?.nsk ?? null);
  await ch.flush(prisma, tenantId);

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
  return {
    tenantId,
    userId,
    roleId,
    managerId: userIds.manager!,
    adminId: userIds.admin!,
    adminEmail,
    customerIds,
    visitIds,
    today,
    nodeIds,
  };
}

/**
 * Phase 7 people data: an employee profile per seeded person (department / designation / grade / employment type /
 * joining date — master codes) and field teams (the field user is a primary member of the first one, led by the
 * manager). Idempotent (natural keys).
 */
async function seedPeople(
  prisma: PrismaClient,
  tenantId: string,
  k: (s: string) => string,
  userIds: Record<string, string>,
  territory: Record<string, string>,
) {
  const profiles: Record<
    string,
    { departmentCode: string; designationCode: string; gradeCode: string; joiningDate: string }
  > = {
    field: { departmentCode: 'SALES', designationCode: 'SALES_EXECUTIVE', gradeCode: 'G1', joiningDate: '2025-06-02' },
    manager: { departmentCode: 'SALES', designationCode: 'AREA_MANAGER', gradeCode: 'G3', joiningDate: '2023-01-16' },
    admin: { departmentCode: 'ADMIN', designationCode: 'ADMINISTRATOR', gradeCode: 'G4', joiningDate: '2022-04-01' },
  };
  for (const [slot, p] of Object.entries(profiles)) {
    const userId = userIds[slot];
    if (!userId) continue;
    const data = {
      departmentCode: p.departmentCode,
      designationCode: p.designationCode,
      gradeCode: p.gradeCode,
      employmentTypeCode: 'PERMANENT',
      joiningDate: new Date(`${p.joiningDate}T00:00:00.000Z`),
    };
    await prisma.employeeProfile.upsert({
      where: { tenantId_userId: { tenantId, userId } },
      create: { id: k(`profile:${slot}`), tenantId, userId, ...data },
      update: {},
    });
  }
  const city = territory.nsk ?? territory.city ?? null;
  const teams = [
    { code: 'NSK-FIELD-1', name: 'Nashik Field Team 1', hi: 'नाशिक फील्ड टीम 1', mr: 'नाशिक फील्ड टीम 1', node: city },
    { code: 'NSK-FIELD-2', name: 'Nashik Field Team 2', hi: 'नाशिक फील्ड टीम 2', mr: 'नाशिक फील्ड टीम 2', node: city },
    {
      code: 'PUN-FIELD-1',
      name: 'Pune Field Team 1',
      hi: 'पुणे फील्ड टीम 1',
      mr: 'पुणे फील्ड टीम 1',
      node: territory.pune ?? null,
    },
  ];
  for (const t of teams) {
    const id = k(`team:${t.code}`);
    const existing = await prisma.team.findFirst({ where: { tenantId, code: t.code, deletedAt: null } });
    if (existing) continue;
    await prisma.team.create({
      data: {
        id,
        tenantId,
        code: t.code,
        name: t.name,
        labels: { en: t.name, hi: t.hi, mr: t.mr },
        leadUserId: t.code === 'NSK-FIELD-1' ? (userIds.manager ?? null) : null,
        territoryNodeId: t.node,
      },
    });
    if (t.code === 'NSK-FIELD-1' && userIds.field)
      await prisma.teamMembership.create({
        data: {
          id: k(`team-member:${t.code}:field`),
          tenantId,
          teamId: id,
          userId: userIds.field,
          isPrimary: true,
          effectiveFrom: new Date('2025-06-02T00:00:00.000Z'),
        },
      });
  }
}

/** Simplified DEMO boundaries ([lng, lat] rings) of the seeded TERRITORY nodes, by node code. */
const DEMO_BOUNDARIES: Record<string, number[][]> = {
  MH: [
    [72.6, 15.6],
    [74.3, 15.6],
    [76.0, 16.4],
    [78.3, 17.8],
    [80.9, 19.0],
    [80.4, 21.4],
    [77.6, 21.9],
    [74.0, 22.1],
    [72.7, 20.2],
    [72.6, 15.6],
  ],
  NSK: [
    [73.7, 19.93],
    [73.88, 19.93],
    [73.9, 20.0],
    [73.88, 20.1],
    [73.7, 20.1],
    [73.68, 20.0],
    [73.7, 19.93],
  ],
  PUN: [
    [73.75, 18.43],
    [73.98, 18.43],
    [74.0, 18.53],
    [73.98, 18.63],
    [73.75, 18.63],
    [73.73, 18.53],
    [73.75, 18.43],
  ],
};

async function seedBoundaries(prisma: PrismaClient, tenantId: string, k: (s: string) => string) {
  const nodes = await prisma.hierarchyNode.findMany({
    where: { tenantId, treeKey: 'TERRITORY', deletedAt: null, code: { in: Object.keys(DEMO_BOUNDARIES) } },
  });
  for (const n of nodes) {
    const exists = await prisma.territoryBoundary.findFirst({ where: { tenantId, nodeId: n.id, deletedAt: null } });
    if (exists) continue;
    const ring = DEMO_BOUNDARIES[n.code]!;
    const geometry = { type: 'Polygon' as const, coordinates: [ring as [number, number][]] };
    const id = k(`boundary:${n.id}`);
    await prisma.territoryBoundary.create({
      data: {
        id,
        tenantId,
        nodeId: n.id,
        geometry,
        source: 'GEOJSON',
        vertexCount: ring.length - 1,
        areaKm2: areaKm2(geometry),
        ...bboxOf(geometry),
      },
    });
    await prisma.territoryBoundaryHistory.create({
      data: {
        tenantId,
        nodeId: n.id,
        boundaryId: id,
        version: 1,
        action: 'SAVED',
        geometry,
        vertexCount: ring.length - 1,
        reason: 'Demo seed',
      },
    });
  }
}

/**
 * DEMO: 44 more customers on two grids (≈ 650 m apart, so no seeded pair looks like a duplicate): 24 around Nashik
 * assigned to Rahul (territory NSK), 20 around Pune (territory PUN, unassigned).
 */
const DEMO_NAME_A = ['Shivam', 'Sai Krupa', 'Jai Bhavani', 'Navkar', 'Gurukrupa', 'Samarth', 'Vighnaharta', 'Siddhi'];
const DEMO_NAME_B = ['Kirana', 'Medical', 'Agencies', 'Provision Stores', 'Dairy', 'Bakers'];
const DEMO_TYPES = ['RETAILER', 'RETAILER', 'WHOLESALER', 'MODERN_TRADE', 'RETAILER', 'DISTRIBUTOR'];

async function seedDemoCustomers(
  prisma: PrismaClient,
  ch: SeedChanges,
  tenantId: string,
  k: (s: string) => string,
  rahul: string,
  territory: Record<string, string>,
) {
  const cities = [
    { key: 'NSK', n: 24, lat: 19.965, lng: 73.73, node: territory.nsk, user: rahul, city: 'Nashik', pin: '4220' },
    { key: 'PUN', n: 20, lat: 18.49, lng: 73.81, node: territory.pune, user: null, city: 'Pune', pin: '4110' },
  ];
  let seq = 0;
  for (const c of cities) {
    for (let i = 0; i < c.n; i++) {
      seq++;
      const code = `CUS-${c.key}-${String(i + 1).padStart(3, '0')}`;
      const phone = `97${c.key === 'NSK' ? '30' : '40'}${String(100000 + i * 7919).slice(-6)}`;
      const data = {
        tenantId,
        code,
        name: `${DEMO_NAME_A[i % DEMO_NAME_A.length]} ${DEMO_NAME_B[(i + seq) % DEMO_NAME_B.length]} ${c.city} ${i + 1}`,
        phone,
        phoneNorm: phone,
        type: DEMO_TYPES[i % DEMO_TYPES.length]!,
        category: ['A', 'B', 'C'][i % 3]!,
        customerClass: ['A', 'B', 'B', 'C'][i % 4]!,
        priority: ['HIGH', 'MEDIUM', 'LOW'][i % 3]!,
        visitFrequency: ['WEEKLY', 'FORTNIGHTLY', 'MONTHLY'][i % 3]!,
        address: `Shop ${i + 1}, Main Road`,
        city: c.city,
        state: 'Maharashtra',
        pinCode: `${c.pin}${String(1 + (i % 9)).padStart(2, '0')}`,
        lat: Math.round((c.lat + Math.floor(i / 6) * 0.006) * 1e6) / 1e6,
        lng: Math.round((c.lng + (i % 6) * 0.007) * 1e6) / 1e6,
        locationAccuracyM: 15,
        territoryNodeId: c.node ?? null,
        assignedUserId: c.user,
        source: 'SYSTEM',
      };
      // every DEMO customer has a primary contact (owner); every fourth one a second (manager)
      const { id } = await ensureCustomer(prisma, ch, { id: k(`customer:${code}`), ...data });
      const has = await prisma.customerContact.findFirst({ where: { tenantId, customerId: id } });
      if (!has) {
        ch.touch('customers', id);
        const owner = DEMO_OWNERS[i % DEMO_OWNERS.length]!;
        await prisma.customerContact.create({
          data: { tenantId, customerId: id, name: owner, designation: 'Owner', phone, isPrimary: true, sortOrder: 0 },
        });
        if (i % 4 === 0)
          await prisma.customerContact.create({
            data: {
              tenantId,
              customerId: id,
              name: `${DEMO_OWNERS[(i + 3) % DEMO_OWNERS.length]!} (Manager)`,
              designation: 'Store manager',
              phone: `96${c.key === 'NSK' ? '30' : '40'}${String(200000 + i * 6007).slice(-6)}`,
              isPrimary: false,
              sortOrder: 1,
            },
          });
      }
    }
  }
  await seedDemoReviewData(prisma, ch, tenantId, k, rahul, territory);
}

const DEMO_OWNERS = [
  'Sunil Jadhav',
  'Meena Kulkarni',
  'Prakash Shinde',
  'Anita Deshmukh',
  'Rohit Pawar',
  'Kavita More',
];

/**
 * DEMO review data (Phase 7 review, idempotent): two field-captured customers waiting for verification and one
 * suspected duplicate (same phone as CUS-NSK-001, overridden with a reason) open in the duplicate review queue.
 */
async function seedDemoReviewData(
  prisma: PrismaClient,
  ch: SeedChanges,
  tenantId: string,
  k: (s: string) => string,
  rahul: string,
  territory: Record<string, string>,
) {
  const pending = [
    { code: 'CUS-NSK-P01', name: 'Om Sai Kirana Nashik Road', phone: '9730555001', lat: 19.951, lng: 73.836 },
    { code: 'CUS-NSK-P02', name: 'Laxmi Medical Dwarka', phone: '9730555002', lat: 19.987, lng: 73.799 },
  ];
  for (const p of pending) {
    const { id } = await ensureCustomer(prisma, ch, {
      id: k(`customer:${p.code}`),
      tenantId,
      code: p.code,
      name: p.name,
      phone: p.phone,
      phoneNorm: p.phone,
      type: 'RETAILER',
      category: 'B',
      customerClass: 'B',
      priority: 'MEDIUM',
      visitFrequency: 'WEEKLY',
      address: 'Captured in the field',
      city: 'Nashik',
      state: 'Maharashtra',
      pinCode: '422101',
      lat: p.lat,
      lng: p.lng,
      locationAccuracyM: 12,
      locationCapturedAt: new Date(),
      territoryNodeId: territory.nsk ?? null,
      assignedUserId: rahul,
      verificationStatus: 'PENDING_VERIFICATION',
      source: 'MOBILE',
      createdBy: rahul,
    });
    if (!(await prisma.customerContact.findFirst({ where: { tenantId, customerId: id } }))) {
      ch.touch('customers', id);
      await prisma.customerContact.create({
        data: { tenantId, customerId: id, name: 'Shop owner', designation: 'Owner', phone: p.phone, isPrimary: true },
      });
    }
  }
  // the base outlets (OUT-*) of the DEMO organization get a priority and an owner contact too
  const withContact = new Set(
    (await prisma.customerContact.findMany({ where: { tenantId }, select: { customerId: true } })).map(
      (x) => x.customerId,
    ),
  );
  const bare = (
    await prisma.customer.findMany({
      where: { tenantId, deletedAt: null },
      select: { id: true, phone: true, priority: true },
      orderBy: { code: 'asc' },
    })
  ).filter((c) => !withContact.has(c.id));
  for (const [i, c] of bare.entries()) {
    ch.touch('customers', c.id);
    if (!c.priority)
      await prisma.customer.update({ where: { id: c.id }, data: { priority: ['HIGH', 'MEDIUM', 'LOW'][i % 3]! } });
    await prisma.customerContact.create({
      data: {
        tenantId,
        customerId: c.id,
        name: DEMO_OWNERS[i % DEMO_OWNERS.length]!,
        designation: 'Owner',
        phone: c.phone,
        isPrimary: true,
      },
    });
  }
  const original = await prisma.customer.findFirst({ where: { tenantId, code: 'CUS-NSK-001' } });
  if (!original) return;
  const dupCode = 'CUS-NSK-D01';
  const dup = await ensureCustomer(prisma, ch, {
    id: k(`customer:${dupCode}`),
    tenantId,
    code: dupCode,
    name: `${original.name.split(' ').slice(0, 2).join(' ')} Traders`,
    phone: original.phone,
    phoneNorm: original.phoneNorm,
    type: 'WHOLESALER',
    category: 'A',
    customerClass: 'A',
    priority: 'HIGH',
    visitFrequency: 'FORTNIGHTLY',
    address: 'Opposite the original shop',
    city: 'Nashik',
    state: 'Maharashtra',
    pinCode: original.pinCode,
    lat: original.lat,
    lng: original.lng === null ? null : Math.round((original.lng + 0.0004) * 1e6) / 1e6,
    locationAccuracyM: 20,
    territoryNodeId: original.territoryNodeId,
    assignedUserId: rahul,
    source: 'WEB',
  });
  await prisma.duplicateCandidate.upsert({
    where: { tenantId_customerId_candidateId: { tenantId, customerId: dup.id, candidateId: original.id } },
    create: {
      tenantId,
      customerId: dup.id,
      candidateId: original.id,
      score: 1,
      distanceM: 42,
      matchedOn: ['phone'],
      overrideReason: 'SHARED_PHONE',
      remark: 'Same owner runs a second shop',
      source: 'WEB',
    },
    update: {},
  });
  if (!(await prisma.customerContact.findFirst({ where: { tenantId, customerId: dup.id } }))) {
    ch.touch('customers', dup.id);
    await prisma.customerContact.create({
      data: {
        tenantId,
        customerId: dup.id,
        name: 'Second shop owner',
        designation: 'Owner',
        phone: original.phone,
        isPrimary: true,
      },
    });
  }
}

/**
 * DEMO beats (PHASE7_CONTRACT §5): Rahul's 30 Nashik customers split over three beats (Mon/Thu, Tue/Fri, Wed/Sat) in a
 * west-to-east order, assigned to him from 2026-01-01. Idempotent (skips existing codes).
 */
const DEMO_BEATS = [
  { code: 'NSK-B1', name: 'Nashik Road – College Road', days: [1, 4], priority: 'HIGH', team: null },
  { code: 'NSK-B2', name: 'Gangapur – Satpur', days: [2, 5], priority: 'MEDIUM', team: null },
  // covered by Rahul's team (he is a member; the area manager leads it)
  { code: 'NSK-B3', name: 'Panchavati – Indira Nagar', days: [3, 6], priority: 'MEDIUM', team: 'NSK-FIELD-1' },
];

async function seedDemoBeats(
  prisma: PrismaClient,
  tenantId: string,
  k: (s: string) => string,
  rahul: string,
  nskNode: string | null,
) {
  const customers = await prisma.customer.findMany({
    where: { tenantId, assignedUserId: rahul, deletedAt: null },
    orderBy: [{ lng: 'asc' }, { code: 'asc' }],
    select: { id: true },
  });
  for (const [i, b] of DEMO_BEATS.entries()) {
    const id = k(`beat:${b.code}`);
    if (await prisma.beat.findUnique({ where: { id } })) continue;
    await prisma.beat.create({
      data: {
        id,
        tenantId,
        code: b.code,
        name: b.name,
        territoryNodeId: nskNode,
        preferredDays: b.days,
        frequency: 'WEEKLY',
        priority: b.priority,
      },
    });
    const mine = customers.filter((_, j) => j % DEMO_BEATS.length === i);
    await prisma.beatCustomer.createMany({
      data: mine.map((c, j) => ({ tenantId, beatId: id, customerId: c.id, sequence: j + 1 })),
    });
    const team = b.team ? await prisma.team.findFirst({ where: { tenantId, code: b.team, deletedAt: null } }) : null;
    await prisma.beatAssignment.create({
      data: {
        tenantId,
        beatId: id,
        kind: team ? 'TEAM' : 'USER',
        userId: team ? null : rahul,
        teamId: team?.id ?? null,
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
        reason: 'Seed',
      },
    });
    await prisma.beatHistory.create({
      data: { tenantId, beatId: id, version: 1, action: 'CREATED', changes: { seed: true }, reason: 'Seed' },
    });
  }
}

/** Every assigned / territory customer without an open assignment row gets one (idempotent). */
async function seedOpenAssignments(prisma: PrismaClient, tenantId: string) {
  const rows = await prisma.customer.findMany({
    where: {
      tenantId,
      deletedAt: null,
      OR: [{ assignedUserId: { not: null } }, { territoryNodeId: { not: null } }],
    },
    select: { id: true, assignedUserId: true, territoryNodeId: true, createdAt: true },
  });
  const open = new Set(
    (
      await prisma.customerAssignment.findMany({ where: { tenantId, validTo: null }, select: { customerId: true } })
    ).map((a) => a.customerId),
  );
  const missing = rows.filter((r) => !open.has(r.id));
  if (missing.length)
    await prisma.customerAssignment.createMany({
      data: missing.map((r) => ({
        tenantId,
        customerId: r.id,
        userId: r.assignedUserId,
        territoryNodeId: r.territoryNodeId,
        validFrom: r.createdAt,
        reason: 'Seed',
      })),
    });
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
      // Phase 10 (N.16): build 2 is the Phase 10 app (beatplan_mobileapp/version.json); build 1 stays supported
      latestBuild: 2,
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
    // existing databases: raise the latest build to 2 once (a Super Admin value of 2 or more is kept)
    await prisma.appVersion.updateMany({
      where: { platform: r.platform, latestBuild: { lt: 2 } },
      data: { latestBuild: 2, updatedAt: new Date() },
    });
  }
}

/** Platform settings defaults (created once; later edits are kept). */
export async function seedPlatformSettings(prisma: PrismaClient) {
  for (const [key, value] of Object.entries(DEFAULT_PLATFORM_SETTINGS)) {
    await prisma.platformSetting.upsert({
      where: { key },
      create: { key, value: value as object },
      update: {},
    });
  }
}

/** Creates (or resets) a platform user. Used by the dev seed and tests. Refused in production. */
export async function seedPlatformUser(
  prisma: PrismaClient,
  input: { email: string; name: string; password: string; roles?: string[] },
) {
  if (process.env.NODE_ENV !== 'development' && process.env.NODE_ENV !== 'test') {
    throw new Error('Refusing to seed platform users unless NODE_ENV is explicitly development or test');
  }
  const passwordHash = await cachedHash(input.password);
  const data = {
    fullName: input.name,
    passwordHash,
    roleKeys: input.roles ?? ['SUPER_ADMIN'],
    status: 'ACTIVE' as const,
    failedLoginCount: 0,
    lockedUntil: null,
  };
  return prisma.platformUser.upsert({
    where: { email: input.email.toLowerCase() },
    create: { email: input.email.toLowerCase(), ...data },
    update: data,
  });
}

/**
 * BUILD_GUIDE A2.4 example roles in one organization (demo data, idempotent): custom (non-system) roles, ACTIVE with
 * confirmed = calculated channel — as if the Org Admin had created and confirmed them. Returns role ids by key.
 */
/** A role a person changed through the app (role_versions row with an actor); release migrations / seeds write none. */
export async function roleEditedByPerson(prisma: Pick<PrismaClient, 'roleVersion'>, roleId: string): Promise<boolean> {
  return !!(await prisma.roleVersion.findFirst({
    where: { roleId, actorUserId: { not: null } },
    select: { id: true },
  }));
}

export async function seedDemoRoles(prisma: PrismaClient, tenantId: string): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const r of DEMO_ROLES) {
    const id = await liveRoleId(prisma, tenantId, r.key, seedUuid(`${tenantId}:demo-role:${r.key}`));
    ids[r.key] = id;
    const channel = demoRoleChannel(r);
    if (channel === 'NONE') throw new Error(`[seed] demo role ${r.key} has no permission`);
    const data = {
      tenantId,
      key: r.key,
      name: r.name,
      description: 'BUILD_GUIDE A2.4 example role (demo data)',
      permissionKeys: [...new Set(r.permissionKeys)].sort(),
      dataScope: r.dataScope,
      scopeMaxDepth: r.scopeMaxDepth ?? null,
      status: 'ACTIVE' as const,
      calculatedChannel: channel,
      confirmedChannel: channel,
      confirmedAt: new Date(),
      deletedAt: null,
      isSystem: false,
    };
    await prisma.role.upsert({ where: { id }, create: { id, ...data }, update: data });
  }
  return ids;
}

/** DEMO only: role SELF_PLANNER (plan.own.create, MOBILE) for the field user — create / edit / submit own daily plans. */
async function seedDemoSelfPlanner(prisma: PrismaClient, tenantId: string, userId: string): Promise<void> {
  const key = 'SELF_PLANNER';
  const id = await liveRoleId(prisma, tenantId, key, seedUuid(`${tenantId}:demo-role:${key}`));
  const data = {
    tenantId,
    key,
    name: 'Self planner',
    description: 'Plans own daily visits on the phone (demo data)',
    permissionKeys: ['plan.own.create'],
    dataScope: 'OWN' as const,
    scopeMaxDepth: null,
    status: 'ACTIVE' as const,
    calculatedChannel: 'MOBILE',
    confirmedChannel: 'MOBILE',
    confirmedAt: new Date(),
    deletedAt: null,
    isSystem: false,
  };
  // create-only after the first run: an organization edit of the role stays
  await prisma.role.upsert({ where: { id }, create: { id, ...data }, update: {} });
  await prisma.userRole.upsert({
    where: { tenantId_userId_roleId: { tenantId, userId, roleId: id } },
    create: { tenantId, userId, roleId: id },
    update: {},
  });
}

export async function seedDemo(prisma: PrismaClient) {
  await seedPlatformCatalogue(prisma);
  await seedAppVersions(prisma);
  await seedPlatformSettings(prisma);
  const password = process.env.SEED_SUPERADMIN_PASSWORD || 'ChangeMe!2026';
  await seedPlatformUser(prisma, { email: DEV_SUPER_ADMIN.email, name: DEV_SUPER_ADMIN.name, password });
  const demo = await seedTenant(prisma, {
    code: DEMO.orgCode,
    name: 'Sumago Demo FMCG',
    mobile: DEMO.mobile,
    employeeCode: DEMO.employeeCode,
    employeeName: 'Rahul Patil',
    domain: DEMO.domain,
    adminEmail: DEMO.adminEmail,
    hierarchy: 'demo',
    // Phase 10 (N.16): the phone has a camera now — visit evidence is back to the platform default (BLOCK); the
    // Phase 9 simulator FLAG override is gone (policyDefaults are rewritten on every seed run).
  });
  await seedDemoRoles(prisma, demo.tenantId);
  // Phase 10 (PHASE10_CONTRACT §11.9.1): Rahul may plan his own days on the phone (plan.own.create is in no template)
  await seedDemoSelfPlanner(prisma, demo.tenantId, demo.userId);
  // DEMO only: databases seeded before NSK-B3 moved to Rahul's team (beats are create-only) — 2026-12-17
  const nskB3 = await upgradeDemoBeatTeamAssignment(prisma, {
    tenantId: demo.tenantId,
    tenantCode: DEMO.orgCode,
    adminId: demo.adminId,
    fieldUserId: demo.userId,
    beatId: seedUuid(`${DEMO.orgCode}:beat:NSK-B3`),
    teamCode: 'NSK-FIELD-1',
  });
  // DEMO only: its admin role counts as edited (our live tests), so the Phase 11 migration did not add the new keys
  const adminKeys = await upgradeDemoAdminKeys(prisma, demo.tenantId);
  // Phase 8: month targets down the tree, Rahul's weekly + daily plans, a carry-forward chain, open exceptions
  const planning = await seedDemoPlanning(prisma, demo, (s) => seedUuid(`${DEMO.orgCode}:${s}`));
  // Phase 9: Rahul's field day — attendance + GPS trail, visits with evidence, tasks, a claim two levels up, leave
  const field = await seedDemoField(prisma, demo, (s) => seedUuid(`${DEMO.orgCode}:${s}`));
  // Phase 10 (N.16): Asset + offline shelf-check entities, the manager's team in today's field day
  const k10 = (s: string) => seedUuid(`${DEMO.orgCode}:${s}`);
  const ctx10 = { ...demo, password: DEMO.password };
  const entities = await seedDemoEntities(prisma, ctx10, k10);
  const team = await seedDemoTeamDay(prisma, ctx10, k10);
  // Phase 11 (B10): four weeks of finished field days for the dashboards, reports and the guides' pictures
  const insights = await seedDemoInsights(prisma, demo, k10);
  return {
    ...demo,
    upgrades: { nskB3TeamAssignment: nskB3, phase11AdminKeys: adminKeys },
    planning,
    field,
    phase10: { ...entities, ...team },
    insights,
  };
}
