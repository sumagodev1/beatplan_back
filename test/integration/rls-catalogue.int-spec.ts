/**
 * Catalogue-driven RLS check (Phase 3 review S-L7): EVERY table that has a tenant_id column must have row level
 * security enabled AND forced (so even the table owner is filtered) and the standard tenant policy
 * `tenant_isolation_policy` (A2.9 name). A new tenant table that forgets its RLS migration fails here without anyone
 * having to remember to add it to a list.
 */
import pg from 'pg';
import { inject } from 'vitest';
import { describeDb } from '../support/harness.js';

/**
 * Platform tables that carry a tenant_id as a reference but are NOT tenant data (read by the platform boundary or
 * before a tenant is known). Each entry must say why; adding one needs a security review.
 */
const PLATFORM_TABLES_WITH_TENANT_REFERENCE: Record<string, string> = {
  // Custom-domain → organization lookup used by unauthenticated e-mail discovery (/auth/discover) before any tenant
  // context exists; only VERIFIED rows resolve and no tenant data is stored in it.
  tenant_domains: 'platform lookup (domain → organization), read before a tenant context exists',
  // Maintenance windows are platform-wide; tenant_id is an optional scope (NULL = every organization).
  maintenance_windows: 'platform-managed notice; tenant_id is an optional target, NULL = all organizations',
  // Super Admin audit trail; tenant_id only references the organization a platform action concerned.
  platform_audit_logs: 'platform audit; tenant_id references the organization a platform action concerned',
};

/** Allowed RLS policy names: the tenant policy and the platform read/write boundary (withPlatform). */
const KNOWN_POLICIES = new Set(['tenant_isolation_policy', 'platform_access']);
/** Further policies of one table. RESTRICTIVE only (they take rights away, never give any). */
const RESTRICTIVE_POLICIES = new Set([
  'client_requests.client_requests_keep_policy',
  'location_latest.location_latest_keep_policy',
]);

type Row = { table: string; rls: boolean; force: boolean; policies: string[] | null };

describeDb('RLS catalogue — every tenant_id table is FORCE-RLS isolated', () => {
  let rows: Row[] = [];

  beforeAll(async () => {
    const c = new pg.Client({ connectionString: inject('ownerUrl') });
    await c.connect();
    try {
      const r = await c.query<Row>(`
        SELECT cls.relname AS "table",
               cls.relrowsecurity AS rls,
               cls.relforcerowsecurity AS force,
               (SELECT array_agg(p.polname::text || CASE WHEN p.polpermissive THEN '' ELSE ' (restrictive)' END ORDER BY p.polname)
                  FROM pg_policy p WHERE p.polrelid = cls.oid) AS policies
          FROM information_schema.columns col
          JOIN pg_namespace ns ON ns.nspname = col.table_schema
          JOIN pg_class cls ON cls.relname = col.table_name AND cls.relnamespace = ns.oid
         WHERE col.table_schema = 'public' AND col.column_name = 'tenant_id' AND cls.relkind IN ('r', 'p')
         ORDER BY 1`);
      rows = r.rows;
    } finally {
      await c.end();
    }
  });

  it('finds the tenant tables (sanity)', () => {
    const names = rows.map((r) => r.table);
    for (const t of [
      'users',
      'roles',
      'customers',
      'visits',
      'tenant_subscriptions',
      'usage_daily',
      'hierarchy_closure_history',
    ]) {
      expect(names).toContain(t);
    }
  });

  it('every tenant_id table outside the allow-list has RLS enabled and FORCED', () => {
    const bad = rows
      .filter((r) => !(r.table in PLATFORM_TABLES_WITH_TENANT_REFERENCE))
      .filter((r) => !r.rls || !r.force)
      .map((r) => `${r.table} (rls=${r.rls}, force=${r.force})`);
    expect(bad).toEqual([]);
  });

  it('every such table has the tenant_isolation_policy policy and no unknown policy names', () => {
    const tenantTables = rows.filter((r) => !(r.table in PLATFORM_TABLES_WITH_TENANT_REFERENCE));
    const missing = tenantTables
      .filter((r) => !(r.policies ?? []).includes('tenant_isolation_policy'))
      .map((r) => r.table);
    expect(missing).toEqual([]);
    const unknown = tenantTables.flatMap((r) =>
      (r.policies ?? [])
        .filter((p) => !KNOWN_POLICIES.has(p))
        .map((p) => `${r.table}.${p}`)
        .filter((p) => !(p.endsWith(' (restrictive)') && RESTRICTIVE_POLICIES.has(p.replace(' (restrictive)', '')))),
    );
    expect(unknown).toEqual([]);
  });

  it('the allow-list holds only tables that still exist (no stale exceptions)', () => {
    const names = new Set(rows.map((r) => r.table));
    for (const t of Object.keys(PLATFORM_TABLES_WITH_TENANT_REFERENCE)) expect(names.has(t), t).toBe(true);
  });

  it('the API role ends a session left idle inside a transaction (Phase 11 B2: the sync horizon)', async () => {
    const c = new pg.Client({ connectionString: inject('appUrl') });
    c.on('error', () => undefined); // the server ends the session: expected here
    await c.connect();
    try {
      const [row] = (await c.query<{ v: string }>(`SELECT current_setting('idle_in_transaction_session_timeout') AS v`))
        .rows;
      expect(row!.v).toBe(process.env.DB_API_IDLE_IN_TX_TIMEOUT === '0' ? '0' : '1min');
      await c.query(`SET idle_in_transaction_session_timeout = '300ms'`);
      await c.query('BEGIN');
      await c.query('SELECT 1');
      await new Promise((r) => setTimeout(r, 900));
      await expect(c.query('SELECT 1')).rejects.toThrow(/idle-in-transaction timeout|terminat|connection error/i);
    } finally {
      await c.end().catch(() => undefined);
    }
  });
});
