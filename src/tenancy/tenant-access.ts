import type { TenantStatus } from '../generated/prisma/enums.js';
import { AppError } from '../common/errors/app-error.js';

/** Organization lifecycle gate (technical lifecycle, Part D.2). TRIAL and ACTIVE may operate. */
export function assertTenantOperational(status: TenantStatus): void {
  switch (status) {
    case 'TRIAL':
    case 'ACTIVE':
      return;
    case 'EXPIRED':
      throw new AppError('SUBSCRIPTION_EXPIRED', 'The organization subscription has expired', { status });
    case 'SUSPENDED':
    case 'ARCHIVED':
      throw new AppError('TENANT_SUSPENDED', 'The organization is not active', { status });
  }
}
