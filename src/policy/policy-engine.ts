/**
 * Pure policy engine (PHASE4_CONTRACT §6, unit tested). Field definitions are platform data (policy_fields); a policy
 * document is `{ section: { field: value } }`. Overrides are PARTIAL (only the paths they set).
 * Effective = DEFAULT ← ORG ← ROLE (highest policy_priority wins per path; tie → lower role key) ← USER.
 */
export type PolicyFieldDef = {
  path: string;
  section: string;
  kind: string;
  options: string[];
  minValue: number | null;
  maxValue: number | null;
  isInteger: boolean;
  defaultValue: unknown;
  legacyKey: string | null;
  /** Organization-level only (role / employee overrides cannot set it) */
  orgOnly?: boolean;
};
export type PolicyDoc = Record<string, Record<string, unknown>>;
export type PolicySource = 'DEFAULT' | 'ORG' | 'USER' | `ROLE:${string}`;
export type RoleLayer = { key: string; priority: number; policy: unknown };
export type PolicyIssue = { path: string; message: string; code?: string; params?: Record<string, number> };

/**
 * Rules between two fields of the organization layer (PHASE11_CONTRACT §4.2d): the distance shown to people without
 * location access (`gps.checkInDistanceLimitM`, a full 100 counts) is never below the check-in radius (`visit.radiusM`).
 * The field that was changed is named: a lower limit → `RANGE` with `{ min }`, a wider radius → `RANGE` with `{ max }`.
 */
export function crossFieldIssues(before: PolicyDoc, after: PolicyDoc): PolicyIssue[] {
  const limit = valueAt(after, 'gps.checkInDistanceLimitM');
  const radius = valueAt(after, 'visit.radiusM');
  if (typeof limit !== 'number' || typeof radius !== 'number') return [];
  // only a save that changes one of the two is checked: an organization that was already so (a radius stored under the
  // old name visitRadiusMeters above the limit) can still save every other setting (review of B6d)
  if (valueAt(before, 'gps.checkInDistanceLimitM') === limit && valueAt(before, 'visit.radiusM') === radius) return [];
  const shown = Math.ceil(limit / 100) * 100;
  if (shown >= radius) return [];
  if (valueAt(before, 'gps.checkInDistanceLimitM') !== limit || valueAt(before, 'visit.radiusM') === radius)
    return [
      {
        path: 'policy.gps.checkInDistanceLimitM',
        message: `must be at least the check-in radius (${radius} m)`,
        code: 'RANGE',
        params: { min: radius },
      },
    ];
  return [
    {
      path: 'policy.visit.radiusM',
      message: `must be at most the distance shown without location access (${shown} m)`,
      code: 'RANGE',
      params: { max: shown },
    },
  ];
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Organization switches of the override layers (policy_fields rows, org-only; S04-184). Default ON (seed). A switched
 * off layer is ignored by the engine (stored overrides are kept and apply again when it is switched back on) and its
 * PUT endpoint answers 409 CONFLICT details.reason OVERRIDE_LAYER_DISABLED.
 */
export const OVERRIDE_LAYER_PATHS = {
  ROLE: 'overrides.roleLayerEnabled',
  USER: 'overrides.employeeLayerEnabled',
} as const;
export type OverrideLayer = keyof typeof OVERRIDE_LAYER_PATHS;

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Value of `path` in a policy document (undefined when not set). */
export function valueAt(doc: unknown, path: string): unknown {
  const [section, field] = path.split('.') as [string, string];
  if (!isObj(doc)) return undefined;
  const sec = doc[section];
  return isObj(sec) ? sec[field] : undefined;
}

function checkValue(f: PolicyFieldDef, v: unknown): string | null {
  switch (f.kind) {
    case 'bool':
      return typeof v === 'boolean' ? null : 'must be true or false';
    case 'number': {
      if (typeof v !== 'number' || !Number.isFinite(v)) return 'must be a number';
      if (f.isInteger && !Number.isInteger(v)) return 'must be a whole number';
      if (f.minValue != null && v < f.minValue) return `must be at least ${f.minValue}`;
      if (f.maxValue != null && v > f.maxValue) return `must be at most ${f.maxValue}`;
      return null;
    }
    case 'select':
      return typeof v === 'string' && f.options.includes(v) ? null : `must be one of ${f.options.join(', ')}`;
    case 'time':
      return typeof v === 'string' && TIME.test(v) ? null : 'must be a time HH:MM';
    default:
      return 'unsupported field';
  }
}

/**
 * Validates a partial policy document against the field definitions. Unknown sections / fields and invalid values are
 * reported with their path (`policy.<section>.<field>`). Returns the normalized document (only known, set paths).
 */
export function validatePolicy(
  fields: readonly PolicyFieldDef[],
  doc: unknown,
  opts: { override?: boolean } = {},
): { ok: true; policy: PolicyDoc } | { ok: false; issues: PolicyIssue[] } {
  const byPath = new Map(fields.map((f) => [f.path, f]));
  const issues: PolicyIssue[] = [];
  const out: PolicyDoc = {};
  if (!isObj(doc)) return { ok: false, issues: [{ path: 'policy', message: 'must be an object' }] };
  for (const [section, sec] of Object.entries(doc)) {
    if (!isObj(sec)) {
      issues.push({ path: `policy.${section}`, message: 'must be an object' });
      continue;
    }
    for (const [field, v] of Object.entries(sec)) {
      const f = byPath.get(`${section}.${field}`);
      if (!f) {
        issues.push({ path: `policy.${section}.${field}`, message: 'unknown policy field' });
        continue;
      }
      if (opts.override && f.orgOnly) {
        issues.push({ path: `policy.${section}.${field}`, message: 'organization-level only' });
        continue;
      }
      const err = checkValue(f, v);
      if (err) issues.push({ path: `policy.${section}.${field}`, message: err });
      else (out[section] ??= {})[field] = v;
    }
  }
  return issues.length ? { ok: false, issues } : { ok: true, policy: out };
}

/** Only the known, valid paths of a stored document (stored data is never trusted blindly). */
export function cleanPolicy(fields: readonly PolicyFieldDef[], doc: unknown): PolicyDoc {
  const out: PolicyDoc = {};
  for (const f of fields) {
    const v = valueAt(doc, f.path);
    if (v !== undefined && checkValue(f, v) === null) {
      const [s, k] = f.path.split('.') as [string, string];
      (out[s] ??= {})[k] = v;
    }
  }
  return out;
}

/** Organization layer: the section paths, falling back to the Phase 1–3 flat legacy keys (`legacyKey`). */
export function orgLayer(fields: readonly PolicyFieldDef[], tenantPolicy: unknown): PolicyDoc {
  const out = cleanPolicy(fields, tenantPolicy);
  for (const f of fields) {
    if (!f.legacyKey || valueAt(out, f.path) !== undefined) continue;
    const legacy = f.legacyKey.includes('.')
      ? valueAt(tenantPolicy, f.legacyKey)
      : isObj(tenantPolicy)
        ? tenantPolicy[f.legacyKey]
        : undefined;
    if (legacy !== undefined && checkValue(f, legacy) === null) {
      const [s, k] = f.path.split('.') as [string, string];
      (out[s] ??= {})[k] = legacy;
    }
  }
  return out;
}

/** Is an override layer switched on in the organization layer (platform default when the organization is silent)? */
export function layerEnabled(fields: readonly PolicyFieldDef[], org: unknown, layer: OverrideLayer): boolean {
  const path = OVERRIDE_LAYER_PATHS[layer];
  const v = valueAt(org, path);
  if (typeof v === 'boolean') return v;
  const def = fields.find((f) => f.path === path)?.defaultValue;
  return typeof def === 'boolean' ? def : true;
}

/**
 * Effective policy + per-path source. Org-only fields ignore role / employee values; a layer switched off by the
 * organization (OVERRIDE_LAYER_PATHS) is ignored as a whole.
 */
export function resolvePolicy(
  fields: readonly PolicyFieldDef[],
  input: { org: unknown; roles: readonly RoleLayer[]; user: unknown },
): { effective: PolicyDoc; sources: Record<string, PolicySource> } {
  const layers = {
    org: input.org,
    roles: layerEnabled(fields, input.org, 'ROLE') ? input.roles : [],
    user: layerEnabled(fields, input.org, 'USER') ? input.user : {},
  };
  const effective: PolicyDoc = {};
  const sources: Record<string, PolicySource> = {};
  // Winner per path: highest priority, then lower key → iterate in that order and take the first that sets it.
  // "Lower role key" = plain code-unit order, locale independent (review L1): 'AB' < 'A_B' since 'B' < '_'.
  const byKey = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  const roles = [...layers.roles].sort((a, b) => b.priority - a.priority || byKey(a.key, b.key));
  for (const f of fields) {
    const [s, k] = f.path.split('.') as [string, string];
    let value: unknown = f.defaultValue;
    let source: PolicySource = 'DEFAULT';
    const org = valueAt(layers.org, f.path);
    if (org !== undefined && checkValue(f, org) === null) {
      value = org;
      source = 'ORG';
    }
    for (const r of f.orgOnly ? [] : roles) {
      const v = valueAt(r.policy, f.path);
      if (v !== undefined && checkValue(f, v) === null) {
        value = v;
        source = `ROLE:${r.key}`;
        break;
      }
    }
    const u = f.orgOnly ? undefined : valueAt(layers.user, f.path);
    if (u !== undefined && checkValue(f, u) === null) {
      value = u;
      source = 'USER';
    }
    (effective[s] ??= {})[k] = value;
    sources[f.path] = source;
  }
  return { effective, sources };
}

/**
 * Mirrors the organization's own values into the Phase 1–3 flat legacy keys (older readers keep working); a path the
 * organization no longer sets removes its legacy key (so it falls back to the platform default everywhere).
 */
export function withLegacyKeys(
  fields: readonly PolicyFieldDef[],
  tenantPolicy: Record<string, unknown>,
  orgPolicy: PolicyDoc,
) {
  const out: Record<string, unknown> = { ...tenantPolicy };
  for (const f of fields) {
    if (!f.legacyKey) continue;
    const v = valueAt(orgPolicy, f.path);
    if (f.legacyKey.includes('.')) {
      const [s, k] = f.legacyKey.split('.') as [string, string];
      const sec: Record<string, unknown> = { ...(isObj(out[s]) ? out[s] : {}) };
      if (v === undefined) delete sec[k];
      else sec[k] = v;
      out[s] = sec;
    } else if (v === undefined) delete out[f.legacyKey];
    else out[f.legacyKey] = v;
  }
  return out;
}

/**
 * Flat Phase 1–3 view of an effective policy (mobile bootstrap `policies`, sync push settings): one entry per field
 * whose `legacyKey` is a top-level key (no dot), e.g. attendance.offlineAllowed → allowOfflineAttendance. The mapping
 * is the policy_fields data, never written by hand (review M11).
 */
export function legacyView(fields: readonly PolicyFieldDef[], effective: PolicyDoc): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (!f.legacyKey || f.legacyKey.includes('.')) continue;
    out[f.legacyKey] = valueAt(effective, f.path);
  }
  return out;
}
