import { Injectable } from '@nestjs/common';
import type { AdminRoleRow } from '../contracts/admin.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Live (not soft-deleted) roles of the caller's organization, for role pickers (D1). Tenant from the token only. */
@Injectable()
export class AdminRolesService {
  constructor(private readonly prisma: PrismaService) {}

  list(auth: AuthContext): Promise<AdminRoleRow[]> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.role.findMany({
        where: { deletedAt: null },
        select: { key: true, name: true, channel: true },
        orderBy: [{ name: 'asc' }, { key: 'asc' }],
      });
      return rows.map((r) => ({ key: r.key, name: r.name, channel: r.channel }));
    });
  }
}
