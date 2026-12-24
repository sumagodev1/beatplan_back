/**
 * DEMO additions of Phase 10 (PHASE10_CONTRACT §10 N.16), idempotent and re-runnable. Runs as the schema owner.
 *
 * 1. Two organization entities, published v1 (rows mirror EntityStudioService.create + publish: entity, append-only
 *    version, generated `entity.<key>.*` tenant permissions, authz version bump):
 *    - `asset`: the Phase 6 Asset register sample (web + phone online);
 *    - `shelf_check`: a phone-first record marked `mobileOffline` (synced to the phone, created offline).
 *    Create-only: an entity the organization already has (any version, edited or not) is never touched.
 *    The DEMO Field Employee / Manager roles get view / create / update of `shelf_check`, the Manager also of `asset`.
 * 2. The manager's team in a field day: two more field employees in Rahul's team and reporting node — Priya checked in
 *    today with a completed and a planned visit and a latest position, Amit not checked in with a planned visit — so the
 *    manager's phone (team live, member day) has a team to look at.
 */
import { hashPassword } from '../src/security/password.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../src/rbac/disclosure-version.js';
import { type IsoDay, startOfDayIn } from '../src/common/dates.js';
import { EntityDefinitionInput } from '../src/contracts/entities.js';
import { ENTITY_MODULE, entityPermissionRows } from '../src/entities/entity-permissions.js';
import type { Prisma, PrismaClient } from '../src/generated/prisma/client.js';
import { recomputeReportsTo } from '../src/hierarchy/hierarchy-sql.js';
import { FIELD_EMPLOYEE_PERMISSIONS } from './seed-catalogue.js';
import { roleEditedByPerson } from './seed-demo.js';

type L3 = { en: string; hi: string; mr: string };
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });
const day = (d: IsoDay) => new Date(`${d}T00:00:00.000Z`);

type DemoCtx = {
  tenantId: string;
  userId: string;
  managerId: string;
  adminId: string;
  today: IsoDay;
  password: string;
};

export const DEMO_ENTITIES = [
  {
    key: 'asset',
    labels: L('Asset', 'संपत्ति', 'मालमत्ता'),
    pluralLabels: L('Assets', 'संपत्तियाँ', 'मालमत्ता'),
    icon: 'Package',
    definition: {
      schema: {
        schemaVersion: 1,
        fields: [
          { key: 'name', type: 'text', labels: L('Name', 'नाम', 'नाव'), required: true, maxLength: 120 },
          { key: 'assetTag', type: 'text', labels: L('Asset tag', 'संपत्ति टैग', 'मालमत्ता टॅग'), required: true },
          {
            key: 'purchaseValue',
            type: 'currency',
            labels: L('Purchase value', 'ख़रीद मूल्य', 'खरेदी किंमत'),
            min: 0,
            step: 0.01,
          },
          { key: 'purchasedOn', type: 'date', labels: L('Purchased on', 'ख़रीद तिथि', 'खरेदी दिनांक') },
          {
            key: 'condition',
            type: 'dropdown',
            labels: L('Condition', 'स्थिति', 'स्थिती'),
            options: [
              { value: 'GOOD', labels: L('Good', 'अच्छी', 'चांगली') },
              { value: 'REPAIR', labels: L('Needs repair', 'मरम्मत चाहिए', 'दुरुस्ती हवी') },
            ],
          },
          { key: 'photo', type: 'photo', labels: L('Photo', 'फ़ोटो', 'फोटो'), maxFiles: 2 },
        ],
      },
      titleTemplate: '{assetTag} – {name}',
      searchFields: ['name', 'assetTag'],
      listColumns: ['name', 'assetTag', 'condition'],
      ownerMode: 'CREATOR',
    },
  },
  {
    key: 'shelf_check',
    labels: L('Shelf check', 'शेल्फ़ जाँच', 'शेल्फ तपासणी'),
    pluralLabels: L('Shelf checks', 'शेल्फ़ जाँच', 'शेल्फ तपासण्या'),
    icon: 'ClipboardCheck',
    definition: {
      schema: {
        schemaVersion: 1,
        fields: [
          { key: 'outlet', type: 'text', labels: L('Outlet', 'दुकान', 'दुकान'), required: true, maxLength: 120 },
          { key: 'facings', type: 'number', labels: L('Facings', 'फ़ेसिंग', 'फेसिंग'), required: true, min: 0 },
          { key: 'photo', type: 'photo', labels: L('Shelf photo', 'शेल्फ़ फ़ोटो', 'शेल्फ फोटो'), maxFiles: 3 },
          { key: 'location', type: 'geo', labels: L('Location', 'स्थान', 'ठिकाण') },
          { key: 'remarks', type: 'longtext', labels: L('Remarks', 'टिप्पणी', 'शेरा'), maxLength: 1000 },
        ],
      },
      titleTemplate: '{outlet}',
      searchFields: ['outlet'],
      listColumns: ['outlet', 'facings'],
      ownerMode: 'CREATOR',
      mobileOffline: true,
    },
  },
] as const;

const ALL_ACTIONS = (e: string) =>
  ['view', 'create', 'update', 'delete', 'export', 'import'].map((a) => `entity.${e}.${a}`);

/**
 * Role grants of the DEMO entities (system role key → permission keys). Generated keys are granted to no role by the
 * product (DECISIONS 2026-12-15, least privilege); this is DEMO data, as if the DEMO Org Admin had granted them —
 * including to their own role so the DEMO web users can open the records (web review H5).
 */
const ENTITY_GRANTS: Record<string, string[]> = {
  ORG_ADMIN: [...ALL_ACTIONS('asset'), ...ALL_ACTIONS('shelf_check')],
  // Simulator run 2 (role channel): NOT the Field Employee. Entity view / create / update are BOTH-channel keys, so by
  // F.6 they make the field role calculate BOTH (RECONFIRMATION_REQUIRED, web for field staff one confirmation away).
  // The DEMO offline shelf check is done from the manager's phone.
  MANAGER: [
    'entity.shelf_check.view',
    'entity.shelf_check.create',
    'entity.shelf_check.update',
    'entity.asset.view',
    'entity.asset.create',
    'entity.asset.update',
  ],
};

export async function seedDemoEntities(prisma: PrismaClient, d: DemoCtx, k: (s: string) => string) {
  const created: string[] = [];
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${d.tenantId}, true)`;
    for (const e of DEMO_ENTITIES) {
      if (await tx.dynamicEntity.findFirst({ where: { tenantId: d.tenantId, key: e.key }, select: { id: true } }))
        continue;
      const definition = EntityDefinitionInput.parse(e.definition) as unknown as Prisma.InputJsonValue;
      const id = k(`entity:${e.key}`);
      await tx.dynamicEntity.create({
        data: {
          id,
          tenantId: d.tenantId,
          key: e.key,
          labels: e.labels,
          pluralLabels: e.pluralLabels,
          icon: e.icon,
          status: 'ACTIVE',
          publishedVersion: 1,
          draft: definition,
          draftDirty: false,
          version: 2,
          createdBy: d.adminId,
        },
      });
      await tx.dynamicEntityVersion.create({
        data: {
          tenantId: d.tenantId,
          entityId: id,
          entityKey: e.key,
          version: 1,
          definition,
          publishedBy: d.adminId,
          reason: 'Demo seed (Phase 10)',
        },
      });
      for (const p of entityPermissionRows(e.key, e.pluralLabels)) {
        await tx.tenantPermission.upsert({
          where: { tenantId_key: { tenantId: d.tenantId, key: p.key } },
          create: {
            tenantId: d.tenantId,
            key: p.key,
            entityKey: e.key,
            action: p.action,
            labels: p.labels,
            channel: p.channel,
            sensitive: p.sensitive,
            sortOrder: p.sortOrder,
            moduleKey: ENTITY_MODULE,
            isActive: true,
          },
          update: {},
        });
      }
      created.push(e.key);
    }
    // grants on the DEMO system roles nobody edited (seedTenant rewrites those every run, so they are re-added)
    const live = new Set(
      (
        await tx.tenantPermission.findMany({ where: { tenantId: d.tenantId, isActive: true }, select: { key: true } })
      ).map((p) => p.key),
    );
    let changed = created.length > 0;
    for (const [roleKey, keys] of Object.entries(ENTITY_GRANTS)) {
      const role = await tx.role.findFirst({ where: { tenantId: d.tenantId, key: roleKey, deletedAt: null } });
      // additive and only on a role no person edited: a key the organization removed stays removed
      if (!role || (await roleEditedByPerson(tx, role.id))) continue;
      const add = keys.filter((x) => live.has(x) && !role.permissionKeys.includes(x));
      if (!add.length) continue;
      await tx.role.update({
        where: { id: role.id },
        data: { permissionKeys: [...role.permissionKeys, ...add].sort() },
      });
      // a re-run only restores what seedTenant just rewrote: the effective permissions did not change
      if (created.length) changed = true;
    }
    if (await undoFieldEntityGrant(tx, d.tenantId)) changed = true;
    if (changed) await tx.tenant.update({ where: { id: d.tenantId }, data: { authzVersion: { increment: 1 } } });
  });
  return { entitiesCreated: created };
}

/** The shelf-check keys earlier DEMO runs granted to the Field Employee role. */
const FORMER_FIELD_GRANT = ['entity.shelf_check.view', 'entity.shelf_check.create', 'entity.shelf_check.update'];

/**
 * Simulator run 2 (role channel): databases seeded by an earlier DEMO run hold the three shelf-check keys on the Field
 * Employee role, which therefore calculates BOTH and waits in RECONFIRMATION_REQUIRED (confirmed MOBILE). Only in that
 * exact state (confirmed MOBILE, waiting, and nothing but the product template + those keys) the keys are taken out
 * again — a narrowing back to the product role, never a widening — with a role_versions row (actor null = DEMO seed)
 * and the role ACTIVE on MOBILE. Any other state (an Org Admin added other keys or confirmed BOTH) is left alone.
 */
async function undoFieldEntityGrant(tx: Prisma.TransactionClient, tenantId: string): Promise<boolean> {
  const role = await tx.role.findFirst({ where: { tenantId, key: 'FIELD_EMPLOYEE', deletedAt: null } });
  if (!role || role.status !== 'RECONFIRMATION_REQUIRED' || role.confirmedChannel !== 'MOBILE') return false;
  const held = role.permissionKeys.filter((x) => FORMER_FIELD_GRANT.includes(x));
  const rest = role.permissionKeys.filter((x) => !FORMER_FIELD_GRANT.includes(x));
  if (!held.length || rest.some((x) => !FIELD_EMPLOYEE_PERMISSIONS.includes(x))) return false;
  const updated = await tx.role.update({
    where: { id: role.id },
    data: {
      permissionKeys: rest.sort(),
      calculatedChannel: 'MOBILE',
      status: 'ACTIVE',
      version: { increment: 1 },
      updatedAt: new Date(),
    },
  });
  await tx.roleVersion.create({
    data: {
      tenantId,
      roleId: role.id,
      version: updated.version,
      action: 'permissions_changed',
      snapshot: {
        key: updated.key,
        permissionKeys: updated.permissionKeys,
        calculatedChannel: updated.calculatedChannel,
        confirmedChannel: updated.confirmedChannel,
        status: updated.status,
        version: updated.version,
      },
      actorUserId: null,
      reason: 'DEMO seed: shelf-check keys of an earlier DEMO run removed (they made the field role BOTH)',
    },
  });
  return true;
}

const TEAM = [
  // formerName: the name an earlier seed run gave (it clashed with the DEMO manager); renamed only while unchanged
  {
    slot: 'field2',
    code: 'EMP-0002',
    name: 'Priya Deshmukh',
    formerName: 'Sneha Kulkarni',
    mobile: '9876543213',
    checkedIn: true,
  },
  { slot: 'field3', code: 'EMP-0003', name: 'Amit Shinde', mobile: '9876543214', checkedIn: false },
] as const;

/**
 * The manager's team in today's field day (see file header). People are upserted every run; their placement is created
 * once (a later transfer by a person is kept); today's attendance / visits are created once per day.
 */
export async function seedDemoTeamDay(prisma: PrismaClient, d: DemoCtx, k: (s: string) => string) {
  const passwordHash = await hashPassword(d.password);
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: d.tenantId }, select: { timezone: true } });
  const fieldRole = await prisma.role.findFirstOrThrow({
    where: { tenantId: d.tenantId, key: 'FIELD_EMPLOYEE', deletedAt: null },
  });
  const rahulPlaces = await prisma.nodeUserAssignment.findMany({
    where: { tenantId: d.tenantId, userId: d.userId, isPrimary: true, effectiveTo: null },
  });
  const rahulTeam = await prisma.teamMembership.findFirst({
    where: { tenantId: d.tenantId, userId: d.userId, effectiveTo: null },
  });
  const wf = await prisma.workflowDefinition.findFirst({
    where: { tenantId: d.tenantId, key: 'visit', isPublished: true },
    orderBy: { version: 'desc' },
    select: { version: true },
  });
  const customers = await prisma.customer.findMany({
    where: { tenantId: d.tenantId, deletedAt: null },
    orderBy: { code: 'asc' },
    select: { id: true, lat: true, lng: true },
    take: 6,
  });
  // Who plays each team member. Databases seeded before Phase 10, or where people were added in the app, may already
  // hold a person with the employee code (unique per organization) or the active mobile: that person is reused as they
  // are (never a duplicate, never overwritten); one of the core DEMO people is never taken over (the member is skipped).
  const core = new Set([d.userId, d.managerId, d.adminId]);
  const members: { p: (typeof TEAM)[number]; id: string; own: boolean }[] = [];
  for (const p of TEAM) {
    const own = k(`user:${p.slot}`);
    if (await prisma.user.findUnique({ where: { id: own }, select: { id: true } })) {
      members.push({ p, id: own, own: true });
      continue;
    }
    const clash = await prisma.user.findFirst({
      where: {
        tenantId: d.tenantId,
        OR: [{ employeeCode: { equals: p.code, mode: 'insensitive' } }, { mobile: p.mobile, status: 'ACTIVE' }],
      },
      // the employee-code holder first: that is the hard constraint
      orderBy: [{ createdAt: 'asc' }],
      select: { id: true, employeeCode: true },
    });
    if (!clash) {
      members.push({ p, id: own, own: true });
      continue;
    }
    if (core.has(clash.id)) continue;
    members.push({ p, id: clash.id, own: false });
  }
  const ids = members.filter((m) => m.own).map((m) => m.id);
  for (const { p, id, own } of members) {
    // a reused person keeps their record, sign-in, roles, profile and placement exactly as the organization has them
    if (!own) continue;
    const data = {
      tenantId: d.tenantId,
      employeeCode: p.code,
      name: p.name,
      mobile: p.mobile,
      email: null,
      status: 'ACTIVE' as const,
      locationDisclosureAcceptedAt: new Date('2026-01-01T00:00:00Z'),
      locationDisclosureVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION,
    };
    // a person the organization changed since (status, name …) keeps those changes: create-only after the first run
    await prisma.user.upsert({ where: { id }, create: { id, ...data }, update: {} });
    if ('formerName' in p)
      await prisma.user.updateMany({ where: { id, tenantId: d.tenantId, name: p.formerName }, data: { name: p.name } });
    await prisma.userCredential.upsert({
      where: { tenantId_userId: { tenantId: d.tenantId, userId: id } },
      create: { tenantId: d.tenantId, userId: id, passwordHash },
      update: {},
    });
    await prisma.userRole.upsert({
      where: { tenantId_userId_roleId: { tenantId: d.tenantId, userId: id, roleId: fieldRole.id } },
      create: { tenantId: d.tenantId, userId: id, roleId: fieldRole.id },
      update: {},
    });
    await prisma.employeeProfile.upsert({
      where: { tenantId_userId: { tenantId: d.tenantId, userId: id } },
      create: {
        tenantId: d.tenantId,
        userId: id,
        departmentCode: 'SALES',
        designationCode: 'SALES_EXECUTIVE',
        gradeCode: 'G1',
        employmentTypeCode: 'PERMANENT',
        joiningDate: new Date('2025-09-01T00:00:00.000Z'),
      },
      update: {},
    });
    const placed = await prisma.nodeUserAssignment.count({ where: { tenantId: d.tenantId, userId: id } });
    if (!placed)
      for (const a of rahulPlaces)
        await prisma.nodeUserAssignment.create({
          data: {
            tenantId: d.tenantId,
            treeKey: a.treeKey,
            nodeId: a.nodeId,
            userId: id,
            isPrimary: true,
            effectiveFrom: new Date('2025-09-01T00:00:00.000Z'),
          },
        });
    if (rahulTeam && !(await prisma.teamMembership.count({ where: { tenantId: d.tenantId, userId: id } })))
      await prisma.teamMembership.create({
        data: {
          tenantId: d.tenantId,
          teamId: rahulTeam.teamId,
          userId: id,
          isPrimary: true,
          effectiveFrom: new Date('2025-09-01T00:00:00.000Z'),
        },
      });
  }
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${d.tenantId}, true)`;
    await recomputeReportsTo(tx, { userIds: ids });
  });

  // ── today's field day (once per day; times later than now are not written) ──
  const now = new Date();
  const at = (hh: number, mm = 0) =>
    new Date(startOfDayIn(d.today, tenant.timezone).getTime() + (hh * 60 + mm) * 60_000);
  const isWorkingDay = !(await prisma.attendanceDay.findFirst({
    where: {
      tenantId: d.tenantId,
      userId: d.userId,
      date: day(d.today),
      statusCode: { in: ['WEEKLY_OFF', 'HOLIDAY'] },
    },
  }));
  let visits = 0;
  for (const { p, id: userId } of members) {
    const n = TEAM.indexOf(p);
    const person = await prisma.user.findUnique({ where: { id: userId }, select: { status: true } });
    if (person?.status !== 'ACTIVE') continue;
    const mine = customers.slice(3 + n * 2, 5 + n * 2).length
      ? customers.slice(3 + n * 2, 5 + n * 2)
      : customers.slice(0, 2);
    for (const [s, c] of mine.entries()) {
      const vid = k(`team:visit:${p.slot}:${d.today}:${s}`);
      if (await prisma.visit.findUnique({ where: { id: vid }, select: { id: true } })) continue;
      const done = p.checkedIn && s === 0 && at(11, 30) <= now;
      await prisma.visit.create({
        data: {
          id: vid,
          tenantId: d.tenantId,
          customerId: c.id,
          userId,
          plannedDate: day(d.today),
          sequence: s + 1,
          status: done ? 'COMPLETED' : 'PLANNED',
          workflowVersion: wf?.version ?? 1,
          source: 'PLANNED',
          ...(done
            ? {
                checkInAt: at(11, 0),
                checkInLat: c.lat,
                checkInLng: c.lng,
                checkInAccuracyM: 11,
                radiusResult: 'INSIDE',
                completedAt: at(11, 30),
                checkOutAt: at(11, 30),
                checkOutLat: c.lat,
                checkOutLng: c.lng,
                durationMin: 30,
                outcome: 'ORDER',
                productive: true,
                version: 3,
              }
            : {}),
          createdBy: d.managerId,
        },
      });
      visits++;
    }
    const checkIn = at(9, 20);
    if (!p.checkedIn || !isWorkingDay || checkIn > now) continue;
    const dayId = k(`team:att:${p.slot}:${d.today}`);
    const exists = await prisma.attendanceDay.findFirst({
      where: { tenantId: d.tenantId, userId, date: day(d.today), deletedAt: null },
    });
    if (exists || (await prisma.attendanceDay.findUnique({ where: { id: dayId }, select: { id: true } }))) continue;
    await prisma.attendanceDay.create({
      data: {
        id: dayId,
        tenantId: d.tenantId,
        userId,
        date: day(d.today),
        checkInAt: checkIn,
        checkInLat: 19.9989,
        checkInLng: 73.7921,
        checkInAccuracyM: 14,
        lateMinutes: 0,
      },
    });
    await prisma.attendanceEvent.create({
      data: {
        id: k(`team:attev:${p.slot}:${d.today}`),
        tenantId: d.tenantId,
        dayId,
        userId,
        date: day(d.today),
        kind: 'CHECK_IN',
        at: checkIn,
        lat: 19.9989,
        lng: 73.7921,
        accuracyM: 14,
        source: 'SYNC',
        actorUserId: userId,
      },
    });
    const last = { lat: 20.0012, lng: 73.7964 };
    await prisma.locationLatest.upsert({
      where: { userId },
      create: { userId, tenantId: d.tenantId, recordedAt: now, ...last, accuracyM: 12, batteryPct: 81, updatedAt: now },
      update: {},
    });
  }
  return {
    teamMembers: members.length,
    teamMembersReused: members.filter((m) => !m.own).length,
    teamVisitsCreated: visits,
  };
}
