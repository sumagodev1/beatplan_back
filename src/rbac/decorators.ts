import { SetMetadata } from '@nestjs/common';

export const REQUIRE_PERMISSIONS = 'beatplan:requirePermissions';
export const REQUIRE_ANY_PERMISSION = 'beatplan:requireAnyPermission';
export const REQUIRE_LOCATION_DISCLOSURE = 'beatplan:requireLocationDisclosure';

/** Route needs ALL of these catalogue permissions (PermissionGuard → 403 FORBIDDEN / CHANNEL_NOT_ALLOWED). */
export const RequirePermissions = (...keys: string[]) => SetMetadata(REQUIRE_PERMISSIONS, keys);
/** Route needs ANY of these catalogue permissions on the request channel. */
export const RequireAnyPermission = (...keys: string[]) => SetMetadata(REQUIRE_ANY_PERMISSION, keys);
/**
 * Field action that records location: the user must have accepted the background-location disclosure
 * (403 FORBIDDEN details.reason LOCATION_DISCLOSURE until POST /mobile/me/location-disclosure).
 */
export const RequireLocationDisclosure = () => SetMetadata(REQUIRE_LOCATION_DISCLOSURE, true);
