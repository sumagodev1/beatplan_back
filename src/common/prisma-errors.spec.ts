import { isSerializationFailure, retryOnSerializationFailure } from './prisma-errors.js';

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
