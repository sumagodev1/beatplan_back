/**
 * docs/authz-seed.json (PHASE4_CONTRACT §11): the authorization seed published for beatplan_front / beatplan_mobileapp
 * (backend = single source of contracts). Built ONLY from the seed modules the database is seeded / migrated from —
 * never a hand copy. Written by `npm run openapi` (scripts/gen-authz-seed.ts); a unit test fails when the committed
 * file is stale (src/contracts/authz-seed.spec.ts).
 */
import { ENTITY_ACTION_CHANNEL, ENTITY_MODULE, ENTITY_PERMISSION_GROUP } from '../src/entities/entity-permissions.js';
import { SYNC_PULL_GATES, SYNC_PUSH_GATES } from '../src/rbac/permission-keys.js';
import { DEFAULT_LOCATION_DISCLOSURE_VERSION } from '../src/rbac/disclosure-version.js';
import { SYSTEM_ROLES } from './seed-catalogue.js';
import { POLICY_FIELDS, policyFieldRow } from './seed-policy.js';
import {
  DEMO_ROLES,
  demoRoleChannel,
  PERMISSION_CATALOGUE_VERSION,
  PERMISSION_GATES,
  PERMISSIONS,
  ROLE_STATUS_TRANSITIONS,
  ROLE_TEMPLATES,
  navigationRows,
  navigationSurfaceRows,
  permissionGroupRows,
  templateChannel,
} from './seed-rbac.js';

export const AUTHZ_SEED_PATH = 'docs/authz-seed.json';

export function buildAuthzSeed() {
  return {
    version: PERMISSION_CATALOGUE_VERSION,
    catalogue: PERMISSIONS.map((p) => ({
      key: p.key,
      groupKey: p.group,
      moduleKey: p.module,
      channel: p.channel,
      sensitive: p.sensitive ?? false,
      labels: p.labels,
    })),
    groups: permissionGroupRows(),
    /**
     * Phase 6: per-organization generated permissions (tenant_permissions) — not in the platform catalogue above;
     * GET /admin/permissions returns them for the caller's organization (group `records`).
     */
    generatedPermissions: {
      pattern: 'entity.<entityKey>.<action>',
      groupKey: ENTITY_PERMISSION_GROUP,
      moduleKey: ENTITY_MODULE,
      actions: Object.entries(ENTITY_ACTION_CHANNEL).map(([action, channel]) => ({ action, channel })),
    },
    gates: Object.fromEntries(PERMISSION_GATES.map((g) => [g.key, [...g.anyOf]])),
    syncPushGates: Object.fromEntries(
      Object.entries(SYNC_PUSH_GATES).flatMap(([entity, ops]) =>
        Object.entries(ops).map(([op, gate]) => [`${entity}/${op}`, gate]),
      ),
    ),
    syncPullGates: { ...SYNC_PULL_GATES },
    surfaces: navigationSurfaceRows(),
    navigation: navigationRows(),
    policyFields: POLICY_FIELDS.map((f, i) => {
      const r = policyFieldRow(f, i);
      return {
        path: f.path,
        section: r.section,
        type: r.kind,
        options: r.options,
        min: r.minValue,
        max: r.maxValue,
        integer: r.isInteger,
        unit: r.unit,
        default: r.defaultValue,
        legacyKey: r.legacyKey,
        orgOnly: r.orgOnly,
        future: r.future,
        labels: r.labels,
      };
    }),
    roleTemplates: ROLE_TEMPLATES.map((t) => ({
      key: t.key,
      labels: t.labels,
      descriptionLabels: t.descriptionLabels,
      dataScope: t.dataScope,
      scopeMaxDepth: t.scopeMaxDepth ?? null,
      permissionKeys: [...t.permissionKeys],
      calculatedChannel: templateChannel(t),
      platformOnly: t.platformOnly,
      sortOrder: t.sortOrder,
    })),
    systemRoles: SYSTEM_ROLES.map((r) => ({
      key: r.key,
      name: r.name,
      dataScope: r.dataScope,
      permissionKeys: [...r.permissionKeys],
    })),
    // BUILD_GUIDE A2.4 example roles of the demo organization (demo data, not templates)
    demoRoles: DEMO_ROLES.map((r) => ({
      key: r.key,
      name: r.name,
      dataScope: r.dataScope,
      scopeMaxDepth: r.scopeMaxDepth ?? null,
      permissionKeys: [...r.permissionKeys],
      calculatedChannel: demoRoleChannel(r),
    })),
    roleStatusTransitions: ROLE_STATUS_TRANSITIONS.map((t) => ({ ...t })),
    locationDisclosure: { currentVersion: DEFAULT_LOCATION_DISCLOSURE_VERSION },
  };
}

export const authzSeedJson = () => JSON.stringify(buildAuthzSeed(), null, 2) + '\n';
