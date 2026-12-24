import type { PrismaService, Tx } from './prisma.service.js';
import { currentTx, txGuardStrict } from './tx-scope.js';

type Entry<V> = { at: number; version: number | undefined; value: V };
type Source = Pick<PrismaService, 'client' | 'withTenant'>;

/**
 * A short in-memory cache of rows every request needs (catalogue, gates, policy fields, entitlements …). One rule for
 * all of them:
 * - outside a transaction a missing entry is loaded once, however many callers wait for it;
 * - inside one it is loaded on that transaction's own connection, never on a second one. The value belongs to that
 *   transaction only and is shared after its commit, and only if nothing was invalidated in the meantime: rows that
 *   are rolled back never reach another request.
 */
export class SharedCache<K, V> {
  private readonly entries = new Map<K, Entry<V>>();
  private readonly loading = new Map<K, { version: number | undefined; epoch: number; value: Promise<V> }>();
  /** Raised by every invalidation: a load that began before it is not kept */
  private epoch = 0;

  constructor(
    private readonly prisma: Source,
    private readonly o: {
      ttlMs: number | (() => number);
      load: (db: Tx, key: K) => Promise<V>;
      /** Rows under RLS: the organization they are read for */
      tenantOf?: (key: K) => string;
      max?: number;
    },
  ) {}

  /** `version`: an entry is only good for the version it was loaded for (tenants.entitlement_version …). */
  async get(key: K, version?: number): Promise<V> {
    const scope = currentTx();
    if (!scope || !txGuardStrict()) {
      const hit = this.entries.get(key);
      if (hit && this.good(hit, version)) return hit.value;
    }
    return scope ? this.inside(scope, key, version) : this.outside(key, version);
  }

  private good(e: Entry<V>, version: number | undefined): boolean {
    const ttl = typeof this.o.ttlMs === 'function' ? this.o.ttlMs() : this.o.ttlMs;
    return Date.now() - e.at < ttl && (version === undefined || e.version === version);
  }

  private inside(scope: NonNullable<ReturnType<typeof currentTx>>, key: K, version: number | undefined): Promise<V> {
    const tenantId = this.o.tenantOf?.(key);
    if (tenantId !== undefined && (scope.kind !== 'TENANT' || scope.tenantId !== tenantId))
      throw new Error('SharedCache: rows of another organization cannot be read inside this transaction');
    let memo = scope.memo.get(this) as typeof this.loading | undefined;
    if (!memo) scope.memo.set(this, (memo = new Map()));
    const known = memo.get(key);
    if (known && known.epoch === this.epoch && known.version === version) return known.value;
    const [at, epoch] = [Date.now(), this.epoch];
    const value = this.o.load(scope.tx, key);
    memo.set(key, { version, epoch, value });
    value.then(
      (v) => scope.afterCommit.push(() => this.keep(key, { at, version, value: v }, epoch)),
      () => memo.delete(key),
    );
    return value;
  }

  private outside(key: K, version: number | undefined): Promise<V> {
    const busy = this.loading.get(key);
    if (busy && busy.epoch === this.epoch && busy.version === version) return busy.value;
    const [at, epoch] = [Date.now(), this.epoch];
    const tenantId = this.o.tenantOf?.(key);
    const value =
      tenantId === undefined
        ? this.o.load(this.prisma.client, key)
        : this.prisma.withTenant(tenantId, (tx) => this.o.load(tx, key));
    const mine = { version, epoch, value };
    this.loading.set(key, mine);
    const done = () => {
      if (this.loading.get(key) === mine) this.loading.delete(key);
    };
    value.then((v) => {
      this.keep(key, { at, version, value: v }, epoch);
      done();
    }, done);
    return value;
  }

  private keep(key: K, e: Entry<V>, epoch: number): void {
    if (epoch !== this.epoch) return;
    const old = this.entries.get(key);
    // a slow transaction does not put back what somebody read later
    if (old && old.at > e.at) return;
    this.entries.delete(key);
    this.entries.set(key, e);
    if (this.entries.size > (this.o.max ?? 10_000)) this.entries.delete(this.entries.keys().next().value as K);
  }

  invalidate(key?: K): void {
    this.epoch++;
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
  }
}
