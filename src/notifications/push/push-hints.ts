import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.js';
import { type AppConfig, jobsEnabled } from '../../config/config.schema.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { ChannelMessage } from '../channels.js';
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
/** Tokens per batch of a hint (one sendMany per batch). */
const HINT_BATCH = 500;
/** Sending time per organization and pass (review H2); a cut broadcast resumes from its cursor on the next pass. */
const HINT_BUDGET_MS = 15_000;
/** user_id of an organization-wide hint mark (config.changed). */
export const EVERYONE = '00000000-0000-0000-0000-000000000000';

export type HintTarget = { hint: PushHint; userIds: string[] | 'ALL' };

/**
 * Hint pushes: `data { v: 1, kind: 'hint', eventCode: <hint>, notificationId: null, route: null, params: {}, uid }`,
 * no title / body, no inbox row, no delivery row (best effort; the phone also polls). Respects the organization's PUSH
 * channel switch. Invalid tokens are invalidated like for notifications.
 *
 * Review H2 / M4: the outbox worker only MARKS a hint (`mark`, inside the event's transaction); this worker sends due
 * marks on its own timer, in batches with a time budget, so hints never delay notifications. Window: the first change
 * is hinted at once, later changes within 30 s give ONE trailing hint at the end of the window (shared by every API
 * instance through the table). A hint lost in a crash is not resent (best effort).
 */
@Injectable()
export class PushHints implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('PushHints');
  private readonly box: ReturnType<typeof pushBox>;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly router: PushRouter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {
    this.box = pushBox(config);
  }

  onApplicationBootstrap(): void {
    if (!jobsEnabled(this.config)) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.run()
        .catch((e: unknown) => this.log.error({ err: e }, 'push hints pass failed'))
        .finally(() => (this.running = null));
    }, this.config.OUTBOX_POLL_MS);
    this.timer.unref();
  }
  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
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
    const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    switch (hint) {
      case 'config.changed':
        return { hint, userIds: 'ALL' };
      case 'authz.changed':
        return { hint, userIds: [str(p.userId) ?? row.aggregateId] };
      case 'team.changed': {
        const userId = str(p.userId) ?? row.aggregateId;
        const u = await tx.user.findUnique({ where: { id: userId }, select: { reportsToUserId: true } });
        // review L5: a transfer names the managers before and after — the old manager's team list changes too
        return {
          hint,
          userIds: [
            ...new Set([userId, ...(u?.reportsToUserId ? [u.reportsToUserId] : []), ...strs(p.managerUserIds)]),
          ],
        };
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

  /**
   * Marks the hint as due (inside the event's transaction): at once when nothing was sent within the window, else at
   * the end of the window (one trailing hint for any number of changes); an already due mark keeps its time.
   */
  async mark(tx: Tx, tenantId: string, t: HintTarget, now = new Date()): Promise<void> {
    const users = t.userIds === 'ALL' ? [EVERYONE] : [...new Set(t.userIds)];
    if (!users.length) return;
    await tx.$executeRaw`
      INSERT INTO push_hint_marks (tenant_id, user_id, hint, due_at, updated_at)
      SELECT ${tenantId}::uuid, u, ${t.hint}, ${now}, ${now} FROM unnest(${users}::uuid[]) u
      ON CONFLICT (tenant_id, user_id, hint) DO UPDATE SET
        due_at = COALESCE(push_hint_marks.due_at,
                          GREATEST(EXCLUDED.due_at,
                                   COALESCE(push_hint_marks.last_sent_at + ${HINT_WINDOW_MS} * INTERVAL '1 millisecond',
                                            EXCLUDED.due_at))),
        updated_at = EXCLUDED.updated_at`;
  }

  /** One pass: every organization with due hints (the timer; tests call it directly). Returns hints sent. */
  async run(now = new Date(), opts: { tenantId?: string } = {}): Promise<number> {
    const tenants = opts.tenantId
      ? [opts.tenantId]
      : (
          await this.prisma.client.$queryRaw<{ tenant_id: string }[]>`
            SELECT tenant_id::text FROM push_hint_due_tenants(${now}, 500)`
        ).map((r) => r.tenant_id);
    let sent = 0;
    for (const tenantId of tenants) {
      try {
        sent += await this.runTenant(tenantId, now);
      } catch (e) {
        this.log.warn({ tenantId, err: e instanceof Error ? e.message : String(e) }, 'push hints failed');
      }
    }
    return sent;
  }

  private async runTenant(tenantId: string, now: Date): Promise<number> {
    const until = Date.now() + HINT_BUDGET_MS;
    // claim every due mark of the organization (another instance skips the locked rows)
    const marks = await this.prisma.withTenant(tenantId, async (tx) => {
      const rows = await tx.$queryRaw<{ user_id: string; hint: PushHint; cursor_token_id: string | null }[]>`
        UPDATE push_hint_marks m SET due_at = NULL, last_sent_at = ${now}, updated_at = ${now}
          FROM (SELECT tenant_id, user_id, hint FROM push_hint_marks
                 WHERE due_at <= ${now} ORDER BY due_at LIMIT 5000 FOR UPDATE SKIP LOCKED) d
         WHERE m.tenant_id = d.tenant_id AND m.user_id = d.user_id AND m.hint = d.hint
        RETURNING m.user_id::text, m.hint, m.cursor_token_id::text`;
      const sw = await tx.tenantNotificationChannel.findUnique({
        where: { tenantId_channel: { tenantId, channel: 'PUSH' } },
      });
      return sw && !sw.enabled ? [] : rows;
    });
    let sent = 0;
    // organization-wide marks first (one per hint), then per-person marks grouped by hint
    for (const m of marks.filter((x) => x.user_id === EVERYONE)) {
      let cursor = m.cursor_token_id;
      for (;;) {
        if (Date.now() >= until) {
          // budget spent: resume from the cursor on the next pass
          await this.prisma.withTenant(tenantId, (tx) =>
            tx.pushHintMark.update({
              where: { tenantId_userId_hint: { tenantId, userId: EVERYONE, hint: m.hint } },
              data: { dueAt: now, cursorTokenId: cursor },
            }),
          );
          break;
        }
        const r = await this.sendBatch(tenantId, m.hint, null, cursor, now);
        sent += r.sent;
        cursor = r.last;
        if (!r.last) {
          await this.prisma.withTenant(tenantId, (tx) =>
            tx.pushHintMark.updateMany({
              where: { tenantId, userId: EVERYONE, hint: m.hint },
              data: { cursorTokenId: null },
            }),
          );
          break;
        }
      }
    }
    const byHint = new Map<PushHint, string[]>();
    for (const m of marks.filter((x) => x.user_id !== EVERYONE))
      byHint.set(m.hint, [...(byHint.get(m.hint) ?? []), m.user_id]);
    for (const [hint, users] of byHint) {
      let cursor: string | null = null;
      for (;;) {
        const r = await this.sendBatch(tenantId, hint, users, cursor, now);
        sent += r.sent;
        cursor = r.last;
        if (!r.last) break;
      }
    }
    if (sent) this.log.debug({ tenantId, sent }, 'push hints sent');
    return sent;
  }

  /** One batch of live tokens (ordered by id after `cursor`) → sendMany. `last` = cursor for the next batch, or null. */
  private async sendBatch(
    tenantId: string,
    hint: PushHint,
    users: string[] | null,
    cursor: string | null,
    now: Date,
  ): Promise<{ sent: number; last: string | null }> {
    const tokens = await this.prisma.withTenant(tenantId, async (tx) => {
      const rows = await tx.pushToken.findMany({
        where: {
          invalidatedAt: null,
          ...(users ? { userId: { in: users } } : {}),
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: HINT_BATCH,
      });
      const active = new Set(
        (
          await tx.user.findMany({
            where: { id: { in: [...new Set(rows.map((r) => r.userId))] }, status: 'ACTIVE' },
            select: { id: true },
          })
        ).map((u) => u.id),
      );
      return { rows, live: rows.filter((r) => active.has(r.userId)) };
    });
    const msgs: { tokenId: string; m: ChannelMessage }[] = [];
    for (const tok of tokens.live) {
      let to: string;
      try {
        to = this.box.open(tok.tokenEnc);
      } catch {
        continue;
      }
      msgs.push({
        tokenId: tok.id,
        m: {
          tenantId,
          deliveryId: `hint-${hint}-${tok.id}`,
          userId: tok.userId,
          channel: 'PUSH',
          to,
          pushProvider: tok.provider,
          title: '',
          body: '',
          link: null,
          urgent: false,
          templateKey: hint,
          data: {
            v: 1,
            kind: 'hint',
            notificationId: null,
            eventCode: hint,
            route: null,
            params: {},
            uid: pushUid(tenantId, tok.userId),
          },
        },
      });
    }
    const results = msgs.length ? await this.router.sendMany(msgs.map((x) => x.m)) : [];
    const invalid = msgs
      .filter((_, i) => {
        const r = results[i];
        return r && !r.ok && r.invalidToken;
      })
      .map((x) => x.tokenId);
    if (invalid.length)
      await this.prisma.withTenant(tenantId, (tx) =>
        tx.pushToken.updateMany({ where: { id: { in: invalid } }, data: { invalidatedAt: now } }),
      );
    const last = tokens.rows.length === HINT_BATCH ? tokens.rows[tokens.rows.length - 1]!.id : null;
    return { sent: results.filter((r) => r.ok).length, last };
  }
}
