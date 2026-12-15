import { createHmac, timingSafeEqual } from 'node:crypto';
import type { PullDataset } from '../contracts/sync.js';

/** Position inside a dataset ordered by (updated_at, id). null = beginning. */
export type CursorPosition = { ts: string; id: string } | null;

export type CursorPayload = {
  v: 1;
  t: string; // tenant id
  u: string; // user id
  /** Dataset, for scoped datasets suffixed with the data-scope fingerprint (`customers|REPORTING_SUBTREE:…`) */
  d: PullDataset | `${PullDataset}|${string}`;
  p: CursorPosition;
  iat: number; // issued at (ms)
};

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const sign = (body: string, secret: string) => createHmac('sha256', secret).update(body).digest('base64url');

/** Opaque cursor = base64url(JSON{tenant,user,dataset,position(updated_at,id),iat}) + "." + HMAC. */
export function encodeCursor(payload: Omit<CursorPayload, 'v'>, secret: string): string {
  const body = b64(JSON.stringify({ v: 1, ...payload }));
  return `${body}.${sign(body, secret)}`;
}

export type CursorCheck = {
  tenantId: string;
  userId: string;
  dataset: PullDataset | `${PullDataset}|${string}`;
  now: number;
  ttlMs: number;
};

/**
 * Returns the position, or null when the cursor is tampered, malformed, bound to another tenant / user / dataset,
 * or expired — the caller answers `resetRequired: true` and the client re-pulls from the beginning.
 */
export function decodeCursor(cursor: string, secret: string, check: CursorCheck): { position: CursorPosition } | null {
  const [body, sig, extra] = cursor.split('.');
  if (!body || !sig || extra !== undefined) return null;
  const expected = Buffer.from(sign(body, secret));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  let p: unknown;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof p !== 'object' || p === null) return null;
  const c = p as Partial<CursorPayload>;
  if (c.v !== 1 || c.t !== check.tenantId || c.u !== check.userId || c.d !== check.dataset) return null;
  if (typeof c.iat !== 'number' || check.now - c.iat > check.ttlMs || c.iat - check.now > 60_000) return null;
  const pos = c.p;
  if (pos === null) return { position: null };
  if (!pos || typeof pos.ts !== 'string' || typeof pos.id !== 'string' || Number.isNaN(Date.parse(pos.ts))) return null;
  return { position: { ts: pos.ts, id: pos.id } };
}
