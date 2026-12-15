import { Injectable } from '@nestjs/common';
import type { Tx } from '../prisma/prisma.service.js';

/** Reads a role's partial policy override for the role detail (§6; stored in role_policy_overrides). */
@Injectable()
export class RolePolicyReader {
  async roleOverride(tx: Tx, roleId: string): Promise<Record<string, unknown>> {
    const o = await tx.rolePolicyOverride.findFirst({ where: { roleId }, select: { policy: true } });
    const p = o?.policy;
    return p && typeof p === 'object' && !Array.isArray(p) ? (p) : {};
  }
}
