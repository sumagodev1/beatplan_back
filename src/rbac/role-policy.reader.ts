import { Injectable } from '@nestjs/common';
import type { Tx } from '../prisma/prisma.service.js';

/** Reads a role's partial policy override for the role detail (§6; stored in role_policy_overrides). */
@Injectable()
export class RolePolicyReader {
  async roleOverride(tx: Tx, roleId: string): Promise<Record<string, unknown>> {
    const o = await tx.rolePolicyOverride.findFirst({ where: { roleId }, select: { policy: true } });
    const p = o?.policy;
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  }

  /** Number of overridden policy paths per role (role list `overrideCount`, one query for the page). */
  async overrideCounts(tx: Tx, roleIds: string[]): Promise<Map<string, number>> {
    if (!roleIds.length) return new Map();
    const rows = await tx.rolePolicyOverride.findMany({
      where: { roleId: { in: roleIds } },
      select: { roleId: true, policy: true },
    });
    return new Map(rows.map((r) => [r.roleId, countPaths(r.policy)]));
  }
}

/** `{ section: { field: v } }` → number of set paths (anything else counts 0). */
export function countPaths(policy: unknown): number {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return 0;
  let n = 0;
  for (const sec of Object.values(policy as Record<string, unknown>)) {
    if (sec && typeof sec === 'object' && !Array.isArray(sec)) n += Object.keys(sec).length;
  }
  return n;
}
