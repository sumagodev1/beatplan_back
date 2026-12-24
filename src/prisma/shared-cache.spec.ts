import type { Tx } from './prisma.service.js';
import { SharedCache } from './shared-cache.js';
import { assertNoOpenTx, currentTx, inTxScope, newScope, setTxGuard, type TxScope } from './tx-scope.js';

const A = 'tenant-a';
/** A database whose rows only its own open transaction sees until `commit`. */
function setup(ttlMs = 30_000) {
  let committed = 'old';
  const loads: string[] = [];
  const client = { on: 'client', read: () => committed } as unknown as Tx;
  const prisma = {
    client,
    withTenant: async (_: string, fn: (tx: Tx) => Promise<unknown>) => fn(client),
  } as never;
  const cache = new SharedCache<string, string>(prisma, {
    ttlMs,
    tenantOf: (k) => k,
    load: async (db) => {
      const d = db as unknown as { on: string; read: () => string };
      loads.push(d.on);
      await Promise.resolve();
      return d.read();
    },
  });
  const begin = (tenantId = A, kind: TxScope['kind'] = 'TENANT') => {
    let own: string | null = null;
    const scope = newScope({ on: 'tx', read: () => own ?? committed } as unknown as Tx, kind, tenantId);
    return {
      write: (v: string) => (own = v),
      run: <T>(fn: () => Promise<T>) => inTxScope(scope, fn),
      commit: () => {
        if (own) committed = own;
        for (const f of scope.afterCommit) f();
      },
    };
  };
  return { cache, loads, begin, set: (v: string) => (committed = v) };
}

describe('SharedCache: one connection per flow, nothing uncommitted shared', () => {
  beforeEach(() => setTxGuard('warn'));
  afterEach(() => vi.restoreAllMocks());

  it('loads on the connection of the open transaction, once, and shares it after the commit', async () => {
    const { cache, loads, begin } = setup();
    const t = begin();
    await t.run(async () => {
      expect(await Promise.all([cache.get(A), cache.get(A)])).toEqual(['old', 'old']);
    });
    expect(loads).toEqual(['tx']);
    t.commit();
    expect(await cache.get(A)).toBe('old');
    expect(loads).toEqual(['tx']);
  });

  it('what a transaction read of its own writes reaches nobody before the commit, and never after a rollback', async () => {
    const { cache, begin } = setup();
    const t = begin();
    t.write('new');
    await t.run(async () => expect(await cache.get(A)).toBe('new'));
    expect(await cache.get(A)).toBe('old'); // still open, or rolled back
    const u = begin();
    u.write('new');
    cache.invalidate();
    await u.run(async () => expect(await cache.get(A)).toBe('new'));
    u.commit();
    expect(await cache.get(A)).toBe('new');
  });

  it('an invalidation during a load wins: the older rows are not kept, inside and outside a transaction', async () => {
    const { cache, loads, begin, set } = setup();
    const t = begin();
    await t.run(() => cache.get(A));
    set('new');
    cache.invalidate(A);
    t.commit();
    expect(await cache.get(A)).toBe('new');
    cache.invalidate();
    const slow = cache.get(A);
    cache.invalidate();
    await slow;
    const n = loads.length;
    await cache.get(A);
    expect(loads.length).toBe(n + 1);
  });

  it('40 callers outside a transaction share one load; a failed load is tried again', async () => {
    const { cache, loads } = setup();
    await Promise.all(Array.from({ length: 40 }, () => cache.get(A)));
    expect(loads).toEqual(['client']);
    let n = 0;
    const flaky = new SharedCache<string, number>({ client: {} } as never, {
      ttlMs: 1000,
      load: () => (n++ ? Promise.resolve(n) : Promise.reject(new Error('no connection'))),
    });
    await expect(flaky.get('k')).rejects.toThrow('no connection');
    expect(await flaky.get('k')).toBe(2);
  });

  it('time and version decide, and rows of another organization are refused inside a transaction', async () => {
    const { cache, loads, begin } = setup(1000);
    const now = vi.spyOn(Date, 'now').mockReturnValue(10_000);
    await cache.get(A, 1);
    await cache.get(A, 1);
    expect(loads.length).toBe(1);
    await cache.get(A, 2);
    expect(loads.length).toBe(2);
    now.mockReturnValue(11_000);
    await cache.get(A, 2);
    expect(loads.length).toBe(3);
    await expect(begin('tenant-b').run(() => cache.get('tenant-c'))).rejects.toThrow('another organization');
    await expect(begin(A, 'PLATFORM').run(() => cache.get('tenant-c'))).rejects.toThrow('another organization');
  });
});

describe('guard: no second connection inside a transaction', () => {
  afterEach(() => setTxGuard('warn'));
  const scope = () => newScope({} as Tx, 'TENANT', A);
  const guarded = (what: string) => () => Promise.resolve().then(() => assertNoOpenTx(what));

  it('strict: refused inside, allowed outside and for work that goes on after the transaction', async () => {
    setTxGuard('strict');
    expect(() => assertNoOpenTx('x')).not.toThrow();
    await expect(inTxScope(scope(), guarded('withTenant'))).rejects.toThrow(/withTenant: second/);
    let later: Promise<void> | undefined;
    await inTxScope(scope(), () => {
      later = new Promise<void>((r) => setTimeout(r, 5)).then(guarded('later'));
      return Promise.resolve();
    });
    await expect(later).resolves.toBeUndefined();
    expect(currentTx()).toBeNull();
  });

  it('strict: a warm cache counts as empty inside a transaction, so every loader is exercised', async () => {
    const { cache, loads, begin } = setup();
    await cache.get(A);
    await begin().run(() => cache.get(A));
    setTxGuard('strict');
    await begin().run(() => cache.get(A));
    expect(loads).toEqual(['client', 'tx']);
  });

  it('warn: goes on', async () => {
    setTxGuard('warn');
    await expect(inTxScope(scope(), guarded('x'))).resolves.toBeUndefined();
  });
});
