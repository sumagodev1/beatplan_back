import { z } from 'zod';
import { LanguageLabels } from './common.js';

/** PHASE4_CONTRACT §1 — permission catalogue as the Org Admin sees it (PLATFORM keys never listed). */
export const PERMISSION_CHANNELS = ['WEB', 'MOBILE', 'BOTH', 'PLATFORM'] as const;
export const ROLE_CHANNEL_VALUES = ['WEB', 'MOBILE', 'BOTH', 'NONE'] as const;

export const PermissionItem = z
  .object({
    key: z.string(),
    labels: LanguageLabels,
    descriptionLabels: LanguageLabels,
    channel: z.enum(PERMISSION_CHANNELS),
    sensitive: z.boolean(),
    moduleKey: z.string().nullable(),
    selectable: z.boolean(),
    unavailableReason: z.enum(['MODULE_NOT_ENABLED']).nullable(),
  })
  .meta({ id: 'PermissionItem' });
export const PermissionGroupView = z
  .object({
    key: z.string(),
    labels: LanguageLabels,
    sortOrder: z.number().int(),
    permissions: z.array(PermissionItem),
  })
  .meta({ id: 'PermissionGroupView' });
export const PermissionCatalogueResponse = z
  .object({ catalogueVersion: z.number().int(), groups: z.array(PermissionGroupView) })
  .meta({ id: 'PermissionCatalogueResponse' });
export type PermissionCatalogueResponse = z.infer<typeof PermissionCatalogueResponse>;

export const NAV_SURFACES = ['WEB_ORG', 'WEB_MANAGER', 'WEB_EMPLOYEE', 'MOBILE_TAB', 'MOBILE_DRAWER'] as const;
export const NavigationQuery = z.object({ surface: z.enum(NAV_SURFACES) }).meta({ id: 'NavigationQuery' });

/** §8 / §11 navigation item: permissionKeys any-of; groups have route null and children. */
export type NavigationItemT = {
  key: string;
  labels: z.infer<typeof LanguageLabels>;
  icon: string | null;
  route: string | null;
  order: number;
  permissionKeys: string[];
  moduleKey: string | null;
  /** Phase 10: true on a pinned item of a capped surface (mobile Home / Sync tabs); absent otherwise */
  pinned?: boolean;
  children: NavigationItemT[];
};
export const NavigationItem: z.ZodType<NavigationItemT> = z
  .object({
    key: z.string(),
    labels: LanguageLabels,
    icon: z.string().nullable(),
    route: z.string().nullable(),
    order: z.number().int(),
    permissionKeys: z.array(z.string()),
    moduleKey: z.string().nullable(),
    pinned: z.boolean().optional(),
    get children() {
      return z.array(NavigationItem);
    },
  })
  .meta({ id: 'NavigationItem' });
export const NavigationList = z.array(NavigationItem).meta({ id: 'NavigationList' });
export const MobileNavigation = z
  .object({ tabs: z.array(NavigationItem).max(4), drawer: z.array(NavigationItem) })
  .meta({ id: 'MobileNavigation' });
