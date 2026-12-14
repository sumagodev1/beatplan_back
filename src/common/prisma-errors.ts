/** Prisma error helpers (unique violation = P2002, also surfaced as raw 23505 through driver adapters). */
export function isUniqueViolation(e: unknown): boolean {
  if (typeof e !== 'object' || e === null) return false;
  const code = (e as { code?: unknown }).code;
  if (code === 'P2002' || code === '23505') return true;
  const msg = (e as { message?: unknown }).message;
  return typeof msg === 'string' && msg.includes('Unique constraint failed');
}
