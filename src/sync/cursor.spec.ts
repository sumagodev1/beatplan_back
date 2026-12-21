import { decodeCursor, encodeCursor } from './cursor.js';

const secret = 'x'.repeat(40);
const T = '11111111-1111-4111-8111-111111111111';
const U = '22222222-2222-4222-8222-222222222222';
const now = Date.parse('2026-06-01T00:00:00Z');
const check = { tenantId: T, userId: U, dataset: 'visits' as const, now, ttlMs: 30 * 86_400_000 };
const pos = { x: '123456', id: '33333333-3333-4333-8333-333333333333' };

describe('sync cursor', () => {
  it('round-trips a position and is opaque', () => {
    const c = encodeCursor({ t: T, u: U, d: 'visits', p: pos, iat: now }, secret);
    expect(c).not.toContain(T);
    expect(decodeCursor(c, secret, check)).toEqual({ position: pos });
  });
  it('round-trips the beginning (null position)', () => {
    const c = encodeCursor({ t: T, u: U, d: 'visits', p: null, iat: now }, secret);
    expect(decodeCursor(c, secret, check)).toEqual({ position: null });
  });
  it('is bound to tenant, user and dataset', () => {
    const c = encodeCursor({ t: T, u: U, d: 'visits', p: pos, iat: now }, secret);
    expect(decodeCursor(c, secret, { ...check, tenantId: U })).toBeNull();
    expect(decodeCursor(c, secret, { ...check, userId: T })).toBeNull();
    expect(decodeCursor(c, secret, { ...check, dataset: 'customers' })).toBeNull();
  });
  it('rejects tampering, wrong secret, garbage', () => {
    const c = encodeCursor({ t: T, u: U, d: 'visits', p: pos, iat: now }, secret);
    const [body, sig] = c.split('.');
    const forged = Buffer.from(JSON.stringify({ v: 2, t: T, u: U, d: 'visits', p: null, iat: now })).toString(
      'base64url',
    );
    expect(decodeCursor(`${forged}.${sig}`, secret, check)).toBeNull();
    expect(decodeCursor(`${body}.${sig}x`, secret, check)).toBeNull();
    expect(decodeCursor(c, 'y'.repeat(40), check)).toBeNull();
    expect(decodeCursor('not-a-cursor', secret, check)).toBeNull();
    expect(decodeCursor('', secret, check)).toBeNull();
  });
  it('refuses a v1 (updated_at) cursor so the client re-pulls once', () => {
    const body = Buffer.from(
      JSON.stringify({ v: 1, t: T, u: U, d: 'visits', p: { ts: '2026-05-31T10:00:00.000Z', id: pos.id }, iat: now }),
    ).toString('base64url');
    const c = encodeCursor({ t: T, u: U, d: 'visits', p: pos, iat: now }, secret);
    const sig = c.split('.')[1];
    expect(decodeCursor(`${body}.${sig}`, secret, check)).toBeNull();
  });
  it('expires after the TTL', () => {
    const old = encodeCursor({ t: T, u: U, d: 'visits', p: pos, iat: now - 31 * 86_400_000 }, secret);
    expect(decodeCursor(old, secret, check)).toBeNull();
  });
});
