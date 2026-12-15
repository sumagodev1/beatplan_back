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
