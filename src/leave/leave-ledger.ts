import { Injectable } from '@nestjs/common';
import type { LeaveBalance } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { availableOf, r2 } from './leave-rules.js';

export type LedgerKind =
  | 'ACCRUAL'
  | 'USE'
  | 'RESTORE'
  | 'ADJUST'
  | 'CARRY_FORWARD'
  | 'LAPSE'
  | 'PENDING_HOLD'
  | 'PENDING_RELEASE';

/** Balance field each ledger kind moves (amounts are positive except ADJUST, which is signed). */
const FIELD: Record<LedgerKind, { field: 'opening' | 'accrued' | 'used' | 'pending' | 'adjusted'; sign: 1 | -1 }> = {
  ACCRUAL: { field: 'accrued', sign: 1 },
  USE: { field: 'used', sign: 1 },
  RESTORE: { field: 'used', sign: -1 },
  ADJUST: { field: 'adjusted', sign: 1 },
  CARRY_FORWARD: { field: 'opening', sign: 1 },
  LAPSE: { field: 'adjusted', sign: -1 },
  PENDING_HOLD: { field: 'pending', sign: 1 },
  PENDING_RELEASE: { field: 'pending', sign: -1 },
};

export const figures = (b: LeaveBalance) => ({
  opening: Number(b.opening),
  accrued: Number(b.accrued),
  used: Number(b.used),
  pending: Number(b.pending),
  adjusted: Number(b.adjusted),
});
export const availableOfRow = (b: LeaveBalance | null) => (b ? availableOf(figures(b)) : 0);

/**
 * The leave ledger (PHASE9_CONTRACT §4): every balance change is one append-only `leave_accruals` row and the matching
 * field of `leave_balances` (row locked, version + 1). Balances are never edited directly.
 */
@Injectable()
export class LeaveLedger {
  /** The balance row (created at zero when missing), locked for the transaction. */
  async row(tx: Tx, tenantId: string, userId: string, typeCode: string, year: number): Promise<LeaveBalance> {
    await tx.$executeRaw`
      INSERT INTO leave_balances (id, tenant_id, user_id, type_code, year)
      VALUES (gen_random_uuid(), ${tenantId}::uuid, ${userId}::uuid, ${typeCode}, ${year})
      ON CONFLICT (tenant_id, user_id, type_code, year) DO NOTHING`;
    const [b] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM leave_balances
       WHERE tenant_id = ${tenantId}::uuid AND user_id = ${userId}::uuid AND type_code = ${typeCode} AND year = ${year}
       FOR UPDATE`;
    return tx.leaveBalance.findUniqueOrThrow({ where: { id: b!.id } });
  }

  async post(
    tx: Tx,
    e: {
      tenantId: string;
      userId: string;
      typeCode: string;
      year: number;
      kind: LedgerKind;
      amount: number;
      reason?: string | null;
      requestId?: string | null;
      actorUserId?: string | null;
      periodKey?: string | null;
    },
  ): Promise<LeaveBalance> {
    const amount = r2(e.amount);
    const b = await this.row(tx, e.tenantId, e.userId, e.typeCode, e.year);
    if (amount === 0) return b;
    await tx.leaveAccrual.create({
      data: {
        tenantId: e.tenantId,
        userId: e.userId,
        typeCode: e.typeCode,
        year: e.year,
        kind: e.kind,
        amount,
        periodKey: e.periodKey ?? null,
        reason: e.reason ?? null,
        requestId: e.requestId ?? null,
        actorUserId: e.actorUserId ?? null,
      },
    });
    const f = FIELD[e.kind];
    const next = r2(Number(b[f.field]) + f.sign * amount);
    return tx.leaveBalance.update({
      where: { id: b.id },
      data: { [f.field]: next, version: { increment: 1 }, updatedAt: new Date() },
    });
  }
}
