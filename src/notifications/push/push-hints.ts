import { Inject, Injectable, Logger } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.schema.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { pushBox } from '../notification-pipeline.js';
import { PushRouter, pushUid } from './push-adapters.js';

/** Silent refresh hints the phone reacts to (PHASE10_CONTRACT §7.5): it refetches the matching server state. */
export const PUSH_HINTS = ['authz.changed', 'config.changed', 'team.changed', 'approvals.changed'] as const;
export type PushHint = (typeof PUSH_HINTS)[number];

/** Outbox event types that produce a hint (data, not code paths: the producer already writes these events). */
export const HINT_OF_EVENT: Record<string, PushHint> = {
  'user.roles_changed': 'authz.changed',
  'user.updated': 'team.changed',
  'employee.transferred': 'team.changed',
  'workflow.published': 'config.changed',
  'form.published': 'config.changed',
  'entity.published': 'config.changed',
  'approval.requested': 'approvals.changed',
  'approval.step_started': 'approvals.changed',
  'approval.escalated': 'approvals.changed',
  'approval.decided': 'approvals.changed',
};

/** Events older than this are not hinted (a backlog drained after an upgrade / outage must not storm phones). */
const HINT_MAX_AGE_MS = 60 * 60_000;
/** One hint of a kind per person per window (coalesces bursts like a bulk role change). */
const HINT_WINDOW_MS = 30_000;
/** config.changed goes to every person of the organization with a live token: bounded. */
const BROADCAST_MAX = 10_000;

export type HintTarget = { hint: PushHint; userIds: string[] | 'ALL' };

/**
 * Hint pushes: `data { v: 1, kind: 'hint', eventCode: <hint>, notificationId: null, route: null, params: {}, uid }`,
 * no title / body, no inbox row, no delivery row (best effort; the phone also polls). Respects the organization's PUSH
 * channel switch. Invalid tokens are invalidated like for notifications.
 */
@Injectable()
export class PushHints {
  private readonly log = new Logger('PushHints');
  private readonly last = new Map<string, number>();
  private readonly box: ReturnType<typeof pushBox>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly router: PushRouter,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    this.box = pushBox(config);
  }

  /** Who should hear about an outbox row (inside the row's transaction). */
  async targets(
    tx: Tx,
    row: { eventType: string; aggregateId: string; payload: Record<string, unknown>; createdAt?: Date },
    approvers: string[],
    now = new Date(),
  ): Promise<HintTarget | null> {
    const hint = HINT_OF_EVENT[row.eventType];
    if (!hint) return null;
    if (row.createdAt && now.getTime() - row.createdAt.getTime() > HINT_MAX_AGE_MS) return null;
    const p = row.payload ?? {};
    const str = (v: unknown) => (typeof v === 'string' ? v : null);
    switch (hint) {
      case 'config.changed':
        return { hint, userIds: 'ALL' };
      case 'authz.changed':
        return { hint, userIds: [str(p.userId) ?? row.aggregateId] };
      case 'team.changed': {
        const userId = str(p.userId) ?? row.aggregateId;
        const u = await tx.user.findUnique({ where: { id: userId }, select: { reportsToUserId: true } });
        return { hint, userIds: [userId, ...(u?.reportsToUserId ? [u.reportsToUserId] : [])] };
      }
      case 'approvals.changed': {
        const req = await tx.approvalRequest.findUnique({
          where: { id: str(p.requestId) ?? row.aggregateId },
          select: { requesterUserId: true },
        });
        return { hint, userIds: [...approvers, ...(req ? [req.requesterUserId] : [])] };
      }
    }
  }

  /** Sends one hint to the live push tokens of the people (own transaction, after the event committed). */
  async send(tenantId: string, t: HintTarget, now = new Date()): Promise<number> {
    const sw = await this.prisma.withTenant(tenantId, (tx) =>
      tx.tenantNotificationChannel.findUnique({ where: { tenantId_channel: { tenantId, channel: 'PUSH' } } }),
    );
    if (sw && !sw.enabled) return 0;
    const fresh = (userId: string) => {
      const k = `${tenantId}:${userId}:${t.hint}`;
      const at = this.last.get(k);
      if (at && now.getTime() - at < HINT_WINDOW_MS) return false;
      this.last.set(k, now.getTime());
      return true;
    };
    if (this.last.size > 50_000) this.last.clear();
    const tokens = await this.prisma.withTenant(tenantId, async (tx) => {
      const rows = await tx.pushToken.findMany({
        where: {
          invalidatedAt: null,
          ...(t.userIds === 'ALL' ? {} : { userId: { in: [...new Set(t.userIds)] } }),
        },
        orderBy: { lastSeenAt: 'desc' },
        take: BROADCAST_MAX,
      });
      const active = new Set(
        (
          await tx.user.findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.userId))] }, status: 'ACTIVE' },
            select: { id: true },
          })
        ).map((u) => u.id),
      );
      return rows.filter((r) => active.has(r.userId));
    });
    const users = new Set(tokens.map((x) => x.userId).filter(fresh));
    let sent = 0;
    const invalid: string[] = [];
    for (const tok of tokens) {
      if (!users.has(tok.userId)) continue;
      let to: string;
      try {
        to = this.box.open(tok.tokenEnc);
      } catch {
        continue;
      }
      const r = await this.router
        .send({
          tenantId,
          deliveryId: `hint-${t.hint}-${tok.id}`,
          userId: tok.userId,
          channel: 'PUSH',
          to,
          pushProvider: tok.provider,
          title: '',
          body: '',
          link: null,
          urgent: false,
          templateKey: t.hint,
          data: {
            v: 1,
            kind: 'hint',
            notificationId: null,
            eventCode: t.hint,
            route: null,
            params: {},
            uid: pushUid(tenantId, tok.userId),
          },
        })
        .catch((e: unknown) => ({ ok: false as const, error: String(e), invalidToken: false }));
      if (r.ok) sent++;
      else if (r.invalidToken) invalid.push(tok.id);
    }
    if (invalid.length)
      await this.prisma.withTenant(tenantId, (tx) =>
        tx.pushToken.updateMany({ where: { id: { in: invalid } }, data: { invalidatedAt: now } }),
      );
    if (sent) this.log.debug({ tenantId, hint: t.hint, sent }, 'push hints sent');
    return sent;
  }
}
