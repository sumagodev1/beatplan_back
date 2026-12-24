import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { APP_CONFIG } from '../config/config.module.js';
import { isDatabaseBusy } from '../common/prisma-errors.js';
import type { AppConfig } from '../config/config.schema.js';
import { PrismaClient, type Prisma } from '../generated/prisma/client.js';

/**
 * `sync_xid` columns (commit-ordered sync, review H6) are BigInt in Prisma rows; a row that reaches JSON (audit, outbox,
 * snapshots, responses) serialises them as decimal strings instead of throwing.
 */
const bigintProto = BigInt.prototype as unknown as { toJSON?: () => string };
bigintProto.toJSON ??= function (this: bigint) {
  return this.toString();
};

export type Tx = Prisma.TransactionClient;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Sessions run in UTC: the pg adapter reads `timestamptz` values of raw queries in the session time zone as if they
 * were UTC, so a server whose PostgreSQL TimeZone is e.g. Asia/Kolkata shifted every raw timestamp by +5:30 (organization
 * "today" checks failed after 18:30 IST). Organization-local days are always computed with an explicit time zone.
 */
export function createPrismaClient(databaseUrl: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl, options: '-c TimeZone=UTC' }) });
}

/**
 * Single Prisma client. The connection role is NOT the table owner and has NOBYPASSRLS, so tenant tables are
 * only readable inside `withTenant()` (FORCE RLS). Platform tables (tenants, app_versions) have no RLS.
 */
@Injectable()
export class PrismaService implements OnModuleDestroy {
  readonly client: PrismaClient;
  private readonly url: string;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.client = createPrismaClient(config.DATABASE_URL);
    this.url = config.DATABASE_URL;
  }

  /**
   * Runs `fn` while holding a SESSION advisory lock on a dedicated connection (no transaction stays open while `fn`
   * works in its own short transactions — review M7). Returns `{ locked: false }` when someone else holds it.
   */
  async withSessionLock<T>(key: string, fn: () => Promise<T>): Promise<{ locked: true; value: T } | { locked: false }> {
    const { Client } = await import('pg');
    const conn = new Client({ connectionString: this.url });
    await conn.connect();
    try {
      const r = await conn.query<{ ok: boolean }>('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [key]);
      if (!r.rows[0]?.ok) return { locked: false };
      try {
        return { locked: true, value: await fn() };
      } finally {
        await conn.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => undefined);
      }
    } finally {
      await conn.end().catch(() => undefined);
    }
  }

  /**
   * Runs `fn` in one transaction with `SET LOCAL app.current_tenant_id` (via set_config(..., is_local=true)),
   * so every statement — including raw SQL — is filtered by the RLS policy. Audit + outbox writes made with the
   * same `tx` commit or roll back together with the business change.
   */
  async withTenant<T>(
    tenantId: string,
    fn: (tx: Tx) => Promise<T>,
    opts?: { isolationLevel?: Prisma.TransactionIsolationLevel; timeoutMs?: number },
  ): Promise<T> {
    return withTenantTx(this.client, tenantId, fn, opts);
  }

  /**
   * Platform (Super Admin boundary / platform jobs) transaction: sets `app.platform_access = 'on'` (SET LOCAL), which
   * the `platform_access` RLS policy of the tenant-governance tables (subscriptions, status history, quotas, …) accepts
   * across tenants. Business tenant tables (users, visits, …) have no such policy and stay invisible here. Never call
   * this from tenant request code.
   */
  async withPlatform<T>(fn: (tx: Tx) => Promise<T>, opts?: { timeoutMs?: number }): Promise<T> {
    return startTx((started) =>
      this.client.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.platform_access', 'on', true)`;
          started();
          return fn(tx);
        },
        { timeout: opts?.timeoutMs ?? 15_000, maxWait: 5_000 },
      ),
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}

const START_RETRY_MS = [100, 300];
/**
 * Opens a transaction again when the connection could not be had or was lost BEFORE any work of the caller ran (no free
 * connection slot, connection closed by the server). Once `started` was called nothing is ever repeated here. A wait that
 * already took `maxWait` (P2028) is not repeated either.
 */
async function startTx<T>(open: (started: () => void) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    let begun = false;
    try {
      return await open(() => {
        begun = true;
      });
    } catch (e) {
      const wait = START_RETRY_MS[attempt];
      if (begun || wait === undefined || (e as { code?: unknown }).code === 'P2028' || !isDatabaseBusy(e)) throw e;
      await new Promise((r) => setTimeout(r, wait + Math.random() * wait));
    }
  }
}

export async function withTenantTx<T>(
  client: PrismaClient,
  tenantId: string,
  fn: (tx: Tx) => Promise<T>,
  opts?: { isolationLevel?: Prisma.TransactionIsolationLevel; timeoutMs?: number },
): Promise<T> {
  if (!UUID.test(tenantId)) throw new Error('withTenant: tenantId must be a UUID');
  return startTx((started) =>
    client.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
        started();
        return fn(tx);
      },
      { isolationLevel: opts?.isolationLevel, timeout: opts?.timeoutMs ?? 15_000, maxWait: 5_000 },
    ),
  );
}

/**
 * Switches an open transaction to one tenant (`app.current_tenant_id`, transaction-local) with platform access off,
 * so every following statement is RLS-filtered to that tenant. Used by platform changes that must update several
 * organizations atomically in ONE transaction (e.g. a catalogue edit: entitlement history + version + config bump of
 * every affected organization commit together with the catalogue row).
 */
export async function scopeTxToTenant(tx: Tx, tenantId: string): Promise<void> {
  if (!UUID.test(tenantId)) throw new Error('scopeTxToTenant: tenantId must be a UUID');
  await tx.$executeRaw`SELECT set_config('app.platform_access', 'off', true), set_config('app.current_tenant_id', ${tenantId}, true)`;
}
