import { z } from 'zod';

/** Phase 3 review D1 — role choices for the Org Admin (GET /admin/roles). Full roles API: Phase 4. */
export const AdminRoleRow = z
  .object({
    key: z.string(),
    name: z.string(),
    /** Login channel of the role: WEB / MOBILE / BOTH */
    channel: z.string(),
  })
  .meta({ id: 'AdminRoleRow' });
export const AdminRoleList = z.array(AdminRoleRow).meta({ id: 'AdminRoleList' });
export type AdminRoleRow = z.infer<typeof AdminRoleRow>;
