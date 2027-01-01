import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.js';
import { type AppConfig, jobsEnabled } from '../config/config.schema.js';
import type { NotificationRequest } from '../contracts/notifications.js';
import { wordsOf } from '../masters/term-text.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { CATALOGUE_BY_KEY, resolveTemplateKey, SECURITY_ALERT_REASONS, scalar } from './catalogue.js';
import { deviceLabel } from './notification-format.js';
import { eventMetas, NotificationPipeline } from './notification-pipeline.js';
import { NotificationsGateway } from './notifications.gateway.js';
import { PushHints } from './push/push-hints.js';
import { approvalOwnLink, approvalPeriod } from '../approvals/approval-own-link.js';

export type OutboxRow = {
  id: string;
  tenantId: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: Record<string, unknown>;
  attempts: number;
  /** when the event happened (stale backlog guard) */
  createdAt?: Date;
};

/** Outbox event types this worker consumes (everything else stays PENDING for its own consumer, e.g. webhooks). */
export const NOTIFICATION_EVENT_TYPES = [
  'planning.notification',
  'notification.requested',
  'approval.requested',
  'approval.step_started',
  'approval.reminder',
  'approval.escalated',
  'approval.decided',
  'approval.stuck',
  'workflow.notify',
  // Phase 9 (§9): workflow side-effect consumers registered by their modules (tasks, SLA timers)
  'workflow.createTask',
  'workflow.startSla',
  'security.new_device_login',
  'security.suspicious_login',
  'security.password_reset',
  'security.refresh_token_reuse',
  'tenant.status_changed',
  // Phase 10 (§7.5): silent push hints only (no notification of their own; see push-hints.ts HINT_OF_EVENT)
  'user.roles_changed',
  'user.updated',
  'employee.transferred',
  'workflow.published',
  'form.published',
  'entity.published',
] as const;

type DrainTotals = {
  events: number;
  notifications: number;
  failed: number;
  dead: number;
  sent: number;
  deliveryFailed: number;
  deliveryDead: number;
};

/** Outbox retry schedule (row processing errors; delivery retries are separate). */
const OUTBOX_BACKOFF_S = [10, 30, 60, 300, 900, 1800, 3600];
const OUTBOX_MAX_ATTEMPTS = 8;
/** Sending time per organization and pass (review H1); what is left is sent on the next pass. */
const SEND_BUDGET_MS = 20_000;

/** A module consuming an outbox event type inside the row's transaction (no notification of its own). */
export type OutboxConsumer = (tx: Tx, row: OutboxRow) => Promise<void>;

const humanize = (k: string) => k.replace(/[_.]/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

/**
 * PHASE9_CONTRACT §2: in-process outbox worker (BullMQ later behind the same port — GAPS). Finds organizations with
 * work through `notification_work_tenants()` (ids only), then per row one RLS transaction: map → pipeline →
 * PUBLISHED; errors → FAILED with backoff, DEAD after 8 tries. Then sends due deliveries per organization.
 */
@Injectable()
export class OutboxDispatcher implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('OutboxDispatcher');
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;
  private readonly consumers = new Map<string, OutboxConsumer>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly pipeline: NotificationPipeline,
    private readonly gateway: NotificationsGateway,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly hints?: PushHints,
  ) {}

  onApplicationBootstrap(): void {
    if (!jobsEnabled(this.config)) return;
    this.log.log('outbox dispatcher started');
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.drain()
        .catch((e: unknown) => this.log.error({ err: e }, 'outbox drain failed'))
        .finally(() => (this.running = null));
    }, this.config.OUTBOX_POLL_MS);
    this.timer.unref();
  }
  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  /** Registers the consumer of `eventType` (one per type; the type must be in NOTIFICATION_EVENT_TYPES). */
  registerConsumer(eventType: (typeof NOTIFICATION_EVENT_TYPES)[number], fn: OutboxConsumer): void {
    this.consumers.set(eventType, fn);
  }

  /** One pass over every organization with work (tests call it directly). */
  async drain(now = new Date(), opts: { tenantId?: string } = {}) {
    const totals: DrainTotals = {
      events: 0,
      notifications: 0,
      failed: 0,
      dead: 0,
      sent: 0,
      deliveryFailed: 0,
      deliveryDead: 0,
    };
    const tenants = opts.tenantId
      ? [opts.tenantId]
      : (
          await this.prisma.client.$queryRaw<{ tenant_id: string }[]>`
            SELECT tenant_id::text FROM notification_work_tenants(${[...NOTIFICATION_EVENT_TYPES]}::text[], 500, ${now})`
        ).map((r) => r.tenant_id);
    for (const tenantId of tenants) {
      // review H1: one organization's failure never stops the others (logged; its rows stay due for the next pass)
      try {
        await this.drainTenant(tenantId, now, totals);
      } catch (e) {
        this.log.error(
          { tenantId, err: e instanceof Error ? e.message : String(e) },
          'outbox drain of organization failed',
        );
      }
    }
    return totals;
  }

  private async drainTenant(tenantId: string, now: Date, totals: DrainTotals) {
    for (let round = 0; round < 50; round++) {
      const ids = await this.prisma.withTenant(
        tenantId,
        (tx) =>
          tx.$queryRaw<{ id: string }[]>`
            SELECT id::text FROM outbox_events
             WHERE status IN ('PENDING', 'FAILED') AND available_at <= ${now}
               AND event_type = ANY(${[...NOTIFICATION_EVENT_TYPES]}::text[])
             ORDER BY created_at LIMIT 100`,
      );
      if (!ids.length) break;
      for (const { id } of ids) {
        const r = await this.processOne(tenantId, id, now);
        if (r === 'done') totals.events++;
        else if (r === 'failed') totals.failed++;
        else if (r === 'dead') totals.dead++;
      }
      if (ids.length < 100) break;
    }
    // review H1: claim (short transaction, lease) → send outside any transaction → record (short transaction);
    // a time budget per organization keeps one large backlog from holding up the others (the rest waits a tick)
    const until = Date.now() + SEND_BUDGET_MS;
    for (let round = 0; round < 50 && Date.now() < until; round++) {
      const claimed = await this.prisma.withTenant(tenantId, (tx) => this.pipeline.claimDue(tx, tenantId, now));
      if (!claimed.length) break;
      const results = await this.pipeline.sendClaimed(claimed);
      const s = await this.prisma.withTenant(tenantId, (tx) => this.pipeline.recordResults(tx, claimed, results, now));
      totals.sent += s.sent;
      totals.deliveryFailed += s.failed;
      totals.deliveryDead += s.dead;
      if (claimed.length < 200) break;
    }
  }

  private async processOne(tenantId: string, id: string, now: Date): Promise<'done' | 'skip' | 'failed' | 'dead'> {
    let users: string[] = [];
    let notes: string[] = [];
    let approvers: string[] = [];
    try {
      const r = await this.prisma.withTenant(
        tenantId,
        async (tx) => {
          const [row] = await tx.$queryRaw<OutboxRow[]>`
            SELECT id::text, tenant_id::text AS "tenantId", aggregate_type AS "aggregateType", aggregate_id AS "aggregateId",
                   event_type AS "eventType", payload, attempts, created_at AS "createdAt"
              FROM outbox_events WHERE id = ${id}::uuid AND status IN ('PENDING', 'FAILED') FOR UPDATE SKIP LOCKED`;
          if (!row) return 'skip' as const;
          if (row.eventType.startsWith('approval.'))
            approvers = (
              await tx.$queryRaw<{ user_id: string }[]>`
                SELECT DISTINCT user_id::text FROM approval_step_approvers
                 WHERE request_id::text = ${scalar(row.payload?.requestId ?? row.aggregateId)}`
            ).map((x) => x.user_id);
          const consumer = this.consumers.get(row.eventType);
          if (consumer) await consumer(tx, row);
          // review H2: the hint is only marked here (same transaction); the hint worker sends it on its own timer
          if (this.hints) {
            const hint = await this.hints.targets(tx, row, approvers, now);
            if (hint) await this.hints.mark(tx, tenantId, hint, now);
          }
          for (const req of await this.map(tx, row)) {
            const d = await this.pipeline.deliver(
              tx,
              tenantId,
              { ...req, sourceEventId: row.id, eventAt: row.createdAt },
              now,
            );
            users = users.concat(d.userIds);
            notes = notes.concat(d.notificationIds);
          }
          await tx.$executeRaw`UPDATE outbox_events SET status = 'PUBLISHED', published_at = ${now}, last_error = NULL
                                WHERE id = ${id}::uuid`;
          return 'done' as const;
        },
        { timeoutMs: 120_000 },
      );
      if (users.length) await this.gateway.notifyUsers(tenantId, [...new Set(users)], notes);
      if (approvers.length) await this.gateway.approvalCounts(tenantId, approvers);
      return r;
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      this.log.warn({ tenantId, outboxId: id, err: msg }, 'outbox row failed');
      return this.prisma.withTenant(tenantId, async (tx) => {
        const [cur] = await tx.$queryRaw<{ attempts: number }[]>`
          SELECT attempts FROM outbox_events WHERE id = ${id}::uuid FOR UPDATE`;
        const attempts = (cur?.attempts ?? 0) + 1;
        const dead = attempts >= OUTBOX_MAX_ATTEMPTS;
        const next = new Date(
          now.getTime() + OUTBOX_BACKOFF_S[Math.min(attempts, OUTBOX_BACKOFF_S.length) - 1]! * 1000,
        );
        await tx.$executeRaw`
          UPDATE outbox_events SET attempts = ${attempts}, last_error = ${msg}, available_at = ${next},
                 status = ${dead ? 'DEAD' : 'FAILED'}::"OutboxStatus"
           WHERE id = ${id}::uuid`;
        return dead ? ('dead' as const) : ('failed' as const);
      });
    }
  }

  /** Outbox row → notification requests (recipients resolved here when the producer did not name them). */
  async map(tx: Tx, row: OutboxRow): Promise<NotificationRequest[]> {
    const p = row.payload ?? {};
    const ids = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is string => typeof v === 'string') : []);
    switch (row.eventType) {
      case 'planning.notification':
        return [
          {
            templateKey: scalar(p.template),
            recipients: ids(p.recipients),
            data: (p.data as Record<string, unknown>) ?? {},
          },
        ];
      case 'notification.requested':
        return [p as unknown as NotificationRequest];
      case 'approval.requested':
      case 'approval.step_started':
      case 'approval.reminder':
      case 'approval.escalated':
      case 'approval.decided':
      case 'approval.stuck': {
        const requestId = scalar(p.requestId ?? row.aggregateId);
        const req = await tx.approvalRequest.findUnique({ where: { id: requestId } });
        if (!req) return [];
        const data = {
          requestId,
          entityKey: req.entityKey,
          entityLabel: await this.entityLabel(tx, req.entityKey),
          requesterUserId: req.requesterUserId,
          status: scalar(p.status ?? req.status),
        };
        // simulator round 3: one notice per decision — the core object's specific notice (leave / claim) replaces this
        // one while its event is on; switched off (or unknown) → this one is sent, so the requester hears exactly once
        if (row.eventType === 'approval.decided' && typeof p.notice === 'string' && p.notice) {
          const specific = CATALOGUE_BY_KEY.get(p.notice);
          if (specific) {
            const meta = (await eventMetas(tx)).get(specific.event);
            if (!meta || meta.enabled || specific.mandatory) return [];
          }
        }
        if (row.eventType === 'approval.decided' || row.eventType === 'approval.stuck') {
          // simulator part 2 N3: what was asked (type, its days), the decision and the decider's reason; the link opens
          // the requester's own item (leave, claim, correction, plan, visit …), not the approval inbox
          const snap = ((req.recordSnapshot ?? {}) as { data?: Record<string, unknown> }).data ?? {};
          const typeCode =
            req.entityKey === 'leave_request' && typeof snap.typeCode === 'string' ? snap.typeCode : null;
          return [
            {
              templateKey: row.eventType,
              recipients: [req.requesterUserId],
              data: {
                ...data,
                recordId: req.recordId,
                period: approvalPeriod(snap) ?? '',
                detail: typeCode ? { master: 'leave_type', code: typeCode } : '',
                comment: row.eventType === 'approval.decided' && typeof p.comment === 'string' ? p.comment : '',
              },
              link: approvalOwnLink(req.entityKey, req.recordId, requestId, snap),
            },
          ];
        }
        let to: string[] = [];
        if (row.eventType === 'approval.reminder') to = ids(p.approverIds);
        else if (row.eventType === 'approval.escalated') to = ids(p.toUserIds);
        else {
          const step = row.eventType === 'approval.step_started' ? Number(p.stepIndex) : req.currentStep;
          to = (
            await tx.$queryRaw<{ user_id: string }[]>`
              SELECT a.user_id::text FROM approval_step_approvers a JOIN approval_steps s ON s.id = a.step_id
               WHERE s.request_id = ${requestId}::uuid AND s.step_index = ${step} AND a.status = 'PENDING'`
          ).map((r) => r.user_id);
          // approval.requested + step_started of step 0 would double the first notification
          if (row.eventType === 'approval.step_started' && step === 0) return [];
        }
        const key =
          row.eventType === 'approval.reminder'
            ? 'approval.sla_reminder'
            : row.eventType === 'approval.step_started'
              ? 'approval.requested'
              : row.eventType;
        return [
          {
            templateKey: key,
            recipients: to,
            data,
            dedupeKey: `${requestId}:${row.eventType}:${scalar(p.stepIndex ?? '')}:${scalar(p.reminder ?? '')}`,
          },
        ];
      }
      case 'workflow.notify': {
        const cfg = (p.config ?? {}) as { to?: string; template?: string };
        let to: string | null = null;
        if (cfg.to === 'OWNER') to = (p.ownerUserId as string) ?? null;
        else if (cfg.to === 'ACTOR') to = (p.actorUserId as string) ?? null;
        else if (cfg.to === 'MANAGER' && p.ownerUserId)
          to =
            (await tx.user.findUnique({ where: { id: scalar(p.ownerUserId) }, select: { reportsToUserId: true } }))
              ?.reportsToUserId ?? null;
        if (!to) return [];
        const rec = !p.recordId
          ? null
          : p.entityKey === 'visit'
            ? await tx.visit
                .findUnique({ where: { id: scalar(p.recordId) }, select: { customer: { select: { name: true } } } })
                .then((v) => (v?.customer ? { title: v.customer.name } : null))
            : await tx.entityRecord.findUnique({ where: { id: scalar(p.recordId) }, select: { title: true } });
        const key = cfg.template && resolveTemplateKey(cfg.template) ? cfg.template : 'workflow.notify';
        return [
          {
            templateKey: key,
            recipients: [to],
            data: { ...p, title: rec?.title ?? humanize(scalar(p.entityKey ?? '')), state: p.to },
          },
        ];
      }
      case 'security.new_device_login':
        // simulator re-test: one device phrase ("Pixel 8 (Android)" / "iOS"), never "ios device ios"
        return [
          {
            templateKey: 'security.new_device_login',
            recipients: [row.aggregateId],
            data: { ...p, device: deviceLabel(p.platform, p.model) },
          },
        ];
      case 'security.suspicious_login':
      case 'security.password_reset':
      case 'security.refresh_token_reuse': {
        const user = row.eventType === 'security.refresh_token_reuse' ? scalar(p.userId ?? '') : row.aggregateId;
        return [
          {
            templateKey: 'security.alert',
            recipients: [user],
            data: { reason: SECURITY_ALERT_REASONS[row.eventType] ?? { en: humanize(row.eventType.slice(9)) } },
          },
        ];
      }
      case 'tenant.status_changed':
        if (p.to !== 'SUSPENDED') return [];
        return [{ templateKey: 'org.suspended', recipients: { audience: 'ADMINS' }, data: { status: scalar(p.to) } }];
      default:
        return [];
    }
  }

  /**
   * Review L6 + simulator re-test: the entity's name in every language (the pipeline picks the recipient's) — its
   * term, else its workflow's name, else the key in words. Never the request title (a person's name + codes).
   */
  private async entityLabel(tx: Tx, entityKey: string): Promise<Record<string, string>> {
    const [t] = await tx.$queryRaw<{ own: Record<string, string> | null; platform: Record<string, string> | null }[]>`
      SELECT t.labels AS own, c.labels AS platform FROM terminology_terms c
        LEFT JOIN tenant_terminology t ON t.term_key = c.key AND t.deleted_at IS NULL
       WHERE c.key = ${entityKey}`;
    const words = t && wordsOf(t.own, t.platform);
    const wf = words
      ? null
      : await tx.workflowDefinition.findFirst({
          where: { key: entityKey, isPublished: true },
          orderBy: { version: 'desc' },
          select: { labels: true },
        });
    const labels = Object.fromEntries(
      Object.entries((words ?? wf?.labels ?? {}) as Record<string, unknown>).filter(
        (e): e is [string, string] => typeof e[1] === 'string' && !!e[1],
      ),
    );
    return { ...labels, en: labels.en ?? humanize(entityKey) };
  }
}
