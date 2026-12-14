import { applyDecorators } from '@nestjs/common';
import { PlatformRoles } from '../common/decorators/route-flags.js';

/**
 * Platform role keys (data on platform_users.role_keys; full platform RBAC tables arrive with Phase 4).
 * SUPER_ADMIN — everything. PLATFORM_VIEWER — read-only access to every Super Admin screen (no changes).
 * PLATFORM_SUPPORT — read-only like the viewer, and may be the holder of a support-access grant.
 */
export const SUPER_ADMIN = 'SUPER_ADMIN';
export const PLATFORM_VIEWER = 'PLATFORM_VIEWER';
export const PLATFORM_SUPPORT = 'PLATFORM_SUPPORT';
export const PLATFORM_READ_ROLES = [SUPER_ADMIN, PLATFORM_VIEWER, PLATFORM_SUPPORT] as const;

/** Read endpoint of the Super Admin portal (handler-level; overrides the controller's SUPER_ADMIN default). */
export const PlatformRead = () => applyDecorators(PlatformRoles(...PLATFORM_READ_ROLES));
/** Change endpoint: SUPER_ADMIN only. */
export const PlatformWrite = () => applyDecorators(PlatformRoles(SUPER_ADMIN));
