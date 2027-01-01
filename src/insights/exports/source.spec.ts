import { Prisma } from '../../generated/prisma/client.js';
import { ExportAccessService } from './export-access.js';
import { type ExportSource, ExportSources, storedBits, SubjectSet, withBits } from './source.js';

/** §6.6: a source without its access rule does not exist: neither for the compiler nor when the server starts. */
const good: ExportSource<{ a: 1 }, { scope: string }, number> = {
  key: 'test.one',
  access: {
    requires: () => ['report.standard.view'],
    modules: () => ['reports'],
    grant: () => Promise.resolve({ scope: 'x' }),
    scopeType: () => 'ORG',
    scopeHash: () => Promise.resolve('x'),
    stillValid: () => Promise.resolve(true),
    mayDownload: () => Promise.resolve(true),
  },
  prepare: () => Promise.resolve({ definition: { a: 1 }, title: 'T', columns: [] }),
  // its keys are those of its screen
  narrower: () => false,
  countQuery: () => Prisma.sql`SELECT 1`,
  batch: () => Promise.resolve({ rows: [], next: null, subjects: { userIds: [], customerIds: [], nodeIds: [] } }),
};

describe('export sources', () => {
  it('registers a complete source once', () => {
    const s = new ExportSources();
    s.register(good);
    expect(s.get('test.one')).toBeDefined();
    expect(() => s.register(good)).toThrow('registered twice');
    expect(() => s.register({ ...good, key: 'Bad key' })).toThrow('not valid');
  });

  it.each(['requires', 'modules', 'grant', 'scopeType', 'scopeHash', 'stillValid', 'mayDownload'] as const)(
    'refuses one without %s',
    (part) => {
      const s = new ExportSources();
      const { [part]: _left, ...access } = good.access;
      // @ts-expect-error the compiler refuses it as well
      const broken: typeof good = { ...good, access };
      expect(() => s.register(broken)).toThrow(`no access check (${part})`);
      expect(s.get('test.one')).toBeUndefined();
    },
  );

  it('refuses one without any access rule', () => {
    const { access: _left, ...rest } = good;
    // @ts-expect-error access is not optional
    const broken: typeof good = rest;
    expect(() => new ExportSources().register(broken)).toThrow('no access check');
  });

  it.each(['requires', 'modules'] as const)('an empty list of %s allows nobody', async (part) => {
    const access = new ExportAccessService(null!, null!, null!);
    vi.spyOn(access, 'viewer').mockResolvedValue({
      auth: { tenantId: 't', tenantCode: 'T', userId: 'u', sessionId: '' },
      authz: { permissions: new Set(['report.export.run', 'report.standard.view']), roles: [] },
      modules: new Set(['reports']),
    } as never);
    const ask = (s: typeof good) => access.check(null!, 'u', 't', s, { a: 1 });
    expect(await ask(good)).toMatchObject({ allowed: true });
    expect(await ask({ ...good, access: { ...good.access, [part]: () => [] } })).toMatchObject({
      allowed: false,
      details: { reason: 'NO_ACCESS_RULE' },
    });
  });
});

describe('subjects of a file with their openings (§6.6)', () => {
  const none = { userIds: [], customerIds: [], nodeIds: [] };
  it('the same person in several batches: an opening counts as soon as it was open once, the value is in the file', () => {
    const set = new SubjectSet(10);
    set.add({ ...none, userIds: ['u1', 'u2'], bits: { u1: 0b011 } });
    set.add({ ...none, userIds: ['u1'], bits: { u1: 0b101 } });
    set.add({ ...none, userIds: ['u2'], bits: { u2: 0b001 } });
    set.add({ ...none, nodeIds: ['n1'] });
    const v = set.view();
    expect(v.userIds).toEqual(['u1', 'u2']);
    expect(v.bits).toEqual({ u1: 0b111 });
    // users, customers, nodes in this order, one bit each: the lists and the bits keep length and order
    expect(storedBits(v)).toEqual([0b111, 1, 1]);
    expect(withBits({ userIds: v.userIds, customerIds: [], nodeIds: v.nodeIds }, storedBits(v))).toEqual(v);
  });

  it('a source that read only a part of the owners makes the set full (the file is held against its hash)', () => {
    const set = new SubjectSet(10);
    expect(set.add({ userIds: ['a'], customerIds: [], nodeIds: [] })).toBe(true);
    expect(set.add({ userIds: ['b'], customerIds: [], nodeIds: [], tooMany: true })).toBe(false);
    expect(set.add({ userIds: ['c'], customerIds: [], nodeIds: [] })).toBe(false);
    expect(set.view()).toEqual({ userIds: [], customerIds: [], nodeIds: [], bits: {} });
  });

  it('the limit counts subjects, however many openings they have', () => {
    const set = new SubjectSet(2);
    expect(set.add({ ...none, customerIds: ['c1', 'c2'], bits: { c1: 0b11111, c2: 0b10 } })).toBe(true);
    expect(set.add({ ...none, customerIds: ['c1', 'c2'], bits: { c1: 0b1 } })).toBe(true);
    expect(set.add({ ...none, customerIds: ['c3'] })).toBe(false);
    expect(set.view()).toEqual({ ...none, bits: {} });
  });

  it('a stored row without bits (held against the hash) is the rows only', () => {
    expect(withBits({ userIds: [], customerIds: [], nodeIds: [] }, [])).toEqual({ ...none, bits: {} });
  });
});
