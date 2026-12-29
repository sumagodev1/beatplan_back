import { isRolledBack, isSerializationFailure, retryOnSerializationFailure } from './prisma-errors.js';

const conflict = () => Object.assign(new Error('could not serialize access'), { code: 'P2034' });

describe('serialization failure retry (contract C6)', () => {
  it('detects P2034 / 40001 / driver-adapter wrapped codes', () => {
    expect(isSerializationFailure(conflict())).toBe(true);
    expect(isSerializationFailure({ code: '40001' })).toBe(true);
    expect(isSerializationFailure({ meta: { driverAdapterError: { cause: { originalCode: '40001' } } } })).toBe(true);
    expect(isSerializationFailure(new Error('boom'))).toBe(false);
  });
  it('retries once, then gives up with the original error', async () => {
    let calls = 0;
    await expect(
      retryOnSerializationFailure(() => {
        calls++;
        return Promise.reject(conflict());
      }),
    ).rejects.toMatchObject({ code: 'P2034' });
    expect(calls).toBe(2);
    calls = 0;
    const ok = await retryOnSerializationFailure(() =>
      ++calls === 1 ? Promise.reject(conflict()) : Promise.resolve('ok'),
    );
    expect(ok).toBe('ok');
  });
  it('never retries other errors', async () => {
    let calls = 0;
    await expect(
      retryOnSerializationFailure(() => {
        calls++;
        return Promise.reject(new Error('boom'));
      }),
    ).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });
});

describe('error of COMMIT', () => {
  it('rolled back for certain only when PostgreSQL said so or the time was over', () => {
    const e = (o: object, m = 'x') => Object.assign(new Error(m), o);
    for (const x of [
      e({ code: 'P2002' }),
      conflict(),
      e({ code: '23503' }),
      e({ code: '57014' }, 'canceling statement due to statement timeout'),
      e({ meta: { driverAdapterError: { cause: { originalCode: '23514' } } } }),
      e({ code: 'P2028' }, 'A commit cannot be executed on an expired transaction. The timeout …'),
    ])
      expect(isRolledBack(x), JSON.stringify(x)).toBe(true);
    for (const x of [
      e({}, 'Connection terminated unexpectedly'),
      e({ code: 'ECONNRESET' }),
      e({ code: '57P01' }),
      e({ code: '08006' }),
      e({ code: 'P1017' }),
    ])
      expect(isRolledBack(x), JSON.stringify(x)).toBe(false);
  });
});
