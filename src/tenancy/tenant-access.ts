import type { TenantStatus } from '../generated/prisma/enums.js';
import { AppError } from '../common/errors/app-error.js';

/**
 * Organization lifecycle gate (technical lifecycle, Part D.2; PHASE2_CONTRACT §3).
 * TRIAL / ACTIVE operate; SUSPENDED / EXPIRED → TENANT_SUSPENDED (login and every request blocked);
 * ARCHIVED → read-only (login and reads allowed, writes refused by assertTenantWritable).
 */
export function assertTenantAccessible(status: TenantStatus): void {
  if (status === 'SUSPENDED' || status === 'EXPIRED') {
    throw new AppError('TENANT_SUSPENDED', 'The organization is not active', { status });
  }
}

export function assertTenantWritable(status: TenantStatus): void {
  assertTenantAccessible(status);
  if (status === 'ARCHIVED') {
    throw new AppError('TENANT_SUSPENDED', 'The organization is archived (read-only)', { status });
  }
}

/** Statuses whose change must revoke every session of the organization. */
export const REVOKING_STATUSES: readonly TenantStatus[] = ['SUSPENDED', 'EXPIRED'];
