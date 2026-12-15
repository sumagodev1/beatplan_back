import { SetMetadata } from '@nestjs/common';

export const REQUIRE_PERMISSIONS = 'beatplan:requirePermissions';
export const REQUIRE_ANY_PERMISSION = 'beatplan:requireAnyPermission';
export const AUTHENTICATED_ONLY = 'beatplan:authenticatedOnly';

/** Route needs ALL of these catalogue permissions (PermissionGuard → 403 FORBIDDEN / CHANNEL_NOT_ALLOWED). */
export const RequirePermissions = (...keys: string[]) => SetMetadata(REQUIRE_PERMISSIONS, keys);
/**
 * Route needs ANY of these catalogue permissions on the request channel. Class and method decorators are separate
 * groups that must BOTH be satisfied (AND of ORs): a method-level set never drops the class-level gate (review M7).
 */
export const RequireAnyPermission = (...keys: string[]) => SetMetadata(REQUIRE_ANY_PERMISSION, keys);
/**
 * Explicit marker for a tenant route that any signed-in user of the organization may call (own profile, own
 * sessions, own navigation). PermissionGuard is default-deny: a tenant route with none of RequirePermissions /
 * RequireAnyPermission / AuthenticatedOnly answers 403 (review M6).
 */
export const AuthenticatedOnly = () => SetMetadata(AUTHENTICATED_ONLY, true);
