import { Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { RoleStatus } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { AuthzService } from './authz.service.js';
import { calculateChannel, PermissionCatalogueService } from './catalogue.service.js';

/**
 * Stale role channels after a plan / module change (review M8). Runs inside the entitlement change's tenant
 * transaction with the NEW plan modules: every live role whose calculated channel changed gets the new value; an
 * ACTIVE role whose channel no longer equals the confirmed one moves to RECONFIRMATION_REQUIRED (and back to ACTIVE
 * when it matches again) — rows of role_status_transitions with action `modules_changed`. Holders keep only
 * confirmed ∩ calculated (AuthzService), so lost-channel sessions are revoked in the same transaction.
 */
@Injectable()
export class RoleChannelsService {
  constructor(
    private readonly catalogue: PermissionCatalogueService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
  ) {}

  async recalculate(
    tx: Tx,
    tenantId: string,
    planModules: ReadonlySet<string>,
    reason: string,
  ): Promise<{ roles: number; revokedSessions: number }> {
    const cat = await this.catalogue.loadTx(tx);
    const roles = await tx.role.findMany({ where: { deletedAt: null }, orderBy: { key: 'asc' } });
    let changed = 0;
    for (const r of roles) {
      const calc = calculateChannel(cat, r.permissionKeys, planModules);
      if (calc === r.calculatedChannel) continue;
      let status: RoleStatus = r.status;
      if (r.status === 'ACTIVE' && calc !== r.confirmedChannel) status = 'RECONFIRMATION_REQUIRED';
      else if (r.status === 'RECONFIRMATION_REQUIRED' && calc === r.confirmedChannel) status = 'ACTIVE';
      else if (r.status === 'DRAFT' || r.status === 'PENDING_CHANNEL_CONFIRMATION') {
        status = calc === 'NONE' ? 'DRAFT' : 'PENDING_CHANNEL_CONFIRMATION';
      }
      const updated = await tx.role.update({
        where: { id: r.id },
        data: { calculatedChannel: calc, status, version: { increment: 1 } },
      });
      const snapshot = {
        key: updated.key,
        status: updated.status,
        calculatedChannel: updated.calculatedChannel,
        confirmedChannel: updated.confirmedChannel,
        permissionKeys: [...updated.permissionKeys].sort(),
      };
      await tx.roleVersion.create({
        data: {
          tenantId,
          roleId: r.id,
          version: updated.version,
          action: 'channel_recalculated',
          snapshot,
          actorUserId: null,
          reason,
        },
      });
      await this.audit.record(tx, {
        tenantId,
        actorUserId: null,
        action: 'role.channel_recalculated',
        entity: 'role',
        entityId: r.id,
        before: { status: r.status, calculatedChannel: r.calculatedChannel },
        after: { status: updated.status, calculatedChannel: updated.calculatedChannel },
        reason,
        metadata: { sensitive: true, trigger: 'entitlements' },
      });
      changed++;
    }
    if (!changed) return { roles: 0, revokedSessions: 0 };
    const tenant = await this.authz.bump(tx, tenantId);
    const revokedSessions = await this.authz.revokeLostChannelSessions(
      tx,
      tenant,
      { allUsers: true },
      new Date(),
      planModules,
    );
    return { roles: changed, revokedSessions };
  }
}
