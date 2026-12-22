import { Injectable } from '@nestjs/common';
import type { LeaveBalance } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { randomUUID } from 'node:crypto';
import { availableOf, type LeaveTypeRule, r2, yearEnd } from './leave-rules.js';

export type LedgerKind =
  'ACCRUAL' | 'USE' | 'RESTORE' | 'ADJUST' | 'CARRY_FORWARD' | 'LAPSE' | 'PENDING_HOLD' | 'PENDING_RELEASE';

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
/** Ledger kinds that change what is available in a year (a posting to a closed year re-balances its year end). */
const MOVES_AVAILABLE = new Set<LedgerKind>([
  'ACCRUAL',
  'USE',
  'RESTORE',
  'ADJUST',
  'CARRY_FORWARD',
  'PENDING_HOLD',
  'PENDING_RELEASE',
]);

@Injectable()
export class LeaveLedger {
  private rules: ((tx: Tx, typeCode: string) => Promise<LeaveTypeRule | null>) | null = null;

  /** The leave module tells the ledger the carry-forward rule of a type (year-end deltas, review M16). */
  setRules(fn: (tx: Tx, typeCode: string) => Promise<LeaveTypeRule | null>): void {
    this.rules = fn;
  }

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
    const saved = await tx.leaveBalance.update({
      where: { id: b.id },
      data: { [f.field]: next, version: { increment: 1 }, updatedAt: new Date() },
    });
    // review M16: a decision / backdated request / adjustment that posts to a year whose year end already ran
    // re-balances that year end (more or less lapse / carry), so released days are never lost and approved days never
    // drive a closed year negative unnoticed
    if (saved.closedAt && MOVES_AVAILABLE.has(e.kind) && !(e.periodKey ?? '').startsWith(`YEAR_END:${e.year}`))
      return this.reconcileYearEnd(tx, saved, e.actorUserId ?? null);
    return saved;
  }

  /** Year-end delta of a closed year: target = yearEnd(rule, available before the year end) vs what was posted. */
  async reconcileYearEnd(tx: Tx, b: LeaveBalance, actorUserId: string | null): Promise<LeaveBalance> {
    const rule = this.rules ? await this.rules(tx, b.typeCode) : null;
    if (!rule) return b;
    const y = b.year;
    const rows = await tx.$queryRaw<{ kind: string; year: number; amount: string }[]>`
      SELECT kind, year, sum(amount)::text AS amount FROM leave_accruals
       WHERE user_id = ${b.userId}::uuid AND type_code = ${b.typeCode}
         AND (period_key = ${`YEAR_END:${y}`} OR period_key LIKE ${`YEAR_END:${y}:%`})
       GROUP BY kind, year`;
    const sum = (kind: string, year: number) =>
      rows.filter((r) => r.kind === kind && r.year === year).reduce((a, r) => a + Number(r.amount), 0);
    const lapsed = r2(sum('LAPSE', y) - sum('ADJUST', y));
    const carried = r2(sum('CARRY_FORWARD', y + 1) + sum('ADJUST', y + 1));
    const before = r2(availableOf(figures(b)) + lapsed);
    const target = yearEnd(rule, before);
    const dl = r2(target.lapse - lapsed);
    const dc = r2(target.carry - carried);
    const key = `YEAR_END:${y}:${randomUUID()}`;
    const base = { tenantId: b.tenantId, userId: b.userId, typeCode: b.typeCode, actorUserId, periodKey: key };
    let out = b;
    if (dl > 0)
      out = await this.post(tx, { ...base, year: y, kind: 'LAPSE', amount: dl, reason: 'Year end (re-balanced)' });
    if (dl < 0)
      out = await this.post(tx, { ...base, year: y, kind: 'ADJUST', amount: -dl, reason: 'Year end (re-balanced)' });
    if (dc > 0)
      await this.post(tx, {
        ...base,
        year: y + 1,
        kind: 'CARRY_FORWARD',
        amount: dc,
        reason: `Carried from ${y} (re-balanced)`,
      });
    if (dc < 0)
      await this.post(tx, {
        ...base,
        year: y + 1,
        kind: 'ADJUST',
        amount: dc,
        reason: `Carried from ${y} (re-balanced)`,
      });
    return dl !== 0 ? out : tx.leaveBalance.findUniqueOrThrow({ where: { id: b.id } });
  }
}
