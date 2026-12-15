import { Injectable } from '@nestjs/common';
import type { Tx } from '../prisma/prisma.service.js';

/** Reads a role's partial policy override for the role detail (§6). Filled by the policy engine (module 5). */
@Injectable()
export class RolePolicyReader {
  roleOverride(_tx: Tx, _roleId: string): Promise<Record<string, unknown>> {
    return Promise.resolve({});
  }
}
