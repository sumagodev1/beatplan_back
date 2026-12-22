import { Logger } from '@nestjs/common';
import {
  type OnGatewayInit,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';
import { TokenService } from '../auth/token.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';

export type SocketAuth = { tenantId: string; userId: string; sessionId: string; deviceId: string | null };
type Subscriber = (socket: Socket, auth: SocketAuth) => void | Promise<void>;
/** Re-check of every connection (tenant status, session, device, user) — PHASE9 §2. */
const RECHECK_MS = 60_000;

const room = (tenantId: string, userId: string) => `u:${tenantId}:${userId}`;

/**
 * PHASE9_CONTRACT §2 real-time: Socket.IO at path `/ws` (same port as the API). Handshake `auth.token` = access token,
 * re-validated: organization accessible, session live, device active, user active; re-checked every 60 s. Rooms per
 * user. Events: `notification.new`, `notification.count`, `approvals.count`; modules register extra handlers
 * (`tracking.subscribe`, …) through `onConnect`. In-process adapter (Redis adapter = GAPS, Phase 14).
 */
@WebSocketGateway({ path: '/ws', cors: { origin: true, credentials: true }, transports: ['websocket', 'polling'] })
export class NotificationsGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  private readonly log = new Logger('NotificationsGateway');
  @WebSocketServer() server?: Server;
  private readonly subscribers: Subscriber[] = [];
  private recheck: NodeJS.Timeout | null = null;

  constructor(
    private readonly tokens: TokenService,
    private readonly tenants: TenantDirectoryService,
    private readonly prisma: PrismaService,
  ) {}

  onConnect(s: Subscriber): void {
    this.subscribers.push(s);
  }

  /** Validates a socket's session; null = refuse. */
  async authenticate(token: unknown): Promise<SocketAuth | null> {
    if (typeof token !== 'string' || !token) return null;
    try {
      const c = await this.tokens.verifyAccess(token);
      return await this.check({ tenantId: c.tid, userId: c.sub, sessionId: c.sid, deviceId: null });
    } catch {
      return null;
    }
  }

  private async check(a: SocketAuth): Promise<SocketAuth | null> {
    const tenant = await this.tenants.findById(a.tenantId);
    if (!tenant || tenant.status === 'SUSPENDED' || tenant.status === 'EXPIRED') return null;
    return this.prisma.withTenant(a.tenantId, async (tx) => {
      const session = await tx.session.findFirst({ where: { id: a.sessionId, userId: a.userId } });
      if (!session || session.revokedAt || session.expiresAt <= new Date()) return null;
      if (session.deviceId) {
        const d = await tx.device.findFirst({ where: { id: session.deviceId }, select: { status: true } });
        if (d?.status !== 'ACTIVE') return null;
      }
      const u = await tx.user.findFirst({ where: { id: a.userId }, select: { status: true } });
      if (u?.status !== 'ACTIVE') return null;
      return { ...a, deviceId: session.deviceId };
    });
  }

  /**
   * SEC9-L6: the handshake is validated in Socket.IO middleware, so `connect` fires only for a valid session and the
   * module handlers are attached synchronously in `handleConnection` — a `tracking.subscribe` sent right after
   * `connect` is never lost. A refused handshake = `connect_error` with message UNAUTHENTICATED.
   */
  afterInit(server: Server): void {
    server.use((socket, next) => {
      const hs = socket.handshake as { auth?: Record<string, unknown>; headers: Record<string, unknown> };
      const header =
        typeof hs.headers.authorization === 'string' ? hs.headers.authorization.replace(/^Bearer\s+/i, '') : null;
      void this.authenticate(hs.auth?.token ?? header).then(
        (auth) => {
          if (!auth) return next(new Error('UNAUTHENTICATED'));
          (socket.data as { auth?: SocketAuth }).auth = auth;
          next();
        },
        () => next(new Error('UNAUTHENTICATED')),
      );
    });
  }

  async handleConnection(socket: Socket): Promise<void> {
    const auth = (socket.data as { auth?: SocketAuth }).auth;
    if (!auth) {
      socket.emit('error', { code: 'UNAUTHENTICATED' });
      socket.disconnect(true);
      return;
    }
    // handlers first (synchronously, before any await)
    const pending = this.subscribers.map((s) => s(socket, auth));
    await socket.join(room(auth.tenantId, auth.userId));
    await Promise.all(pending.map((p) => Promise.resolve(p)));
    socket.emit('notification.count', { unread: await this.unread(auth.tenantId, auth.userId) });
    if (!this.recheck) {
      this.recheck = setInterval(() => void this.recheckAll(), RECHECK_MS);
      this.recheck.unref();
    }
  }

  handleDisconnect(): void {
    if (this.recheck && this.server && this.server.of('/').sockets.size === 0) {
      clearInterval(this.recheck);
      this.recheck = null;
    }
  }

  async recheckAll(): Promise<void> {
    if (!this.server) return;
    for (const s of this.server.of('/').sockets.values()) {
      const a = (s.data as { auth?: SocketAuth }).auth;
      if (!a || !(await this.check(a).catch(() => null))) s.disconnect(true);
    }
  }

  hasListeners(tenantId: string, userId: string): boolean {
    return !!this.server?.of('/').adapter.rooms.get(room(tenantId, userId))?.size;
  }

  emitTo(tenantId: string, userId: string, event: string, payload: unknown): void {
    this.server?.to(room(tenantId, userId)).emit(event, payload);
  }

  /** After a commit: `notification.new` for the given notifications + `notification.count` to connected recipients. */
  async notifyUsers(tenantId: string, userIds: string[], notificationIds: string[] = []): Promise<void> {
    const online = userIds.filter((u) => this.hasListeners(tenantId, u));
    if (!online.length) return;
    try {
      await this.prisma.withTenant(tenantId, async (tx) => {
        const notes = notificationIds.length
          ? await tx.notification.findMany({
              where: { id: { in: notificationIds }, userId: { in: online } },
              select: { id: true, userId: true, eventCode: true, title: true, titleLabels: true },
            })
          : [];
        for (const n of notes)
          this.emitTo(tenantId, n.userId, 'notification.new', {
            id: n.id,
            eventCode: n.eventCode,
            title: n.title,
            titleLabels: n.titleLabels,
          });
        const counts = await tx.notification.groupBy({
          by: ['userId'],
          where: { userId: { in: online }, readAt: null },
          _count: true,
        });
        for (const u of online)
          this.emitTo(tenantId, u, 'notification.count', { unread: counts.find((c) => c.userId === u)?._count ?? 0 });
      });
    } catch (e) {
      this.log.warn({ err: e }, 'socket notify failed');
    }
  }

  /** PHASE9 §9: `approvals.count { mine, overdue }` to the connected users (inbox badges) after an engine event. */
  async approvalCounts(tenantId: string, userIds: string[]): Promise<void> {
    const online = [...new Set(userIds)].filter((u) => this.hasListeners(tenantId, u));
    if (!online.length) return;
    try {
      const rows = await this.prisma.withTenant(
        tenantId,
        (tx) =>
          tx.$queryRaw<{ userId: string; mine: number; overdue: number }[]>`
          SELECT x.user_id::text AS "userId", count(*)::int AS mine, count(*) FILTER (WHERE x.overdue)::int AS overdue
            FROM (SELECT a.user_id, r.id, bool_or(s.due_at IS NOT NULL AND s.due_at < now()) AS overdue
                    FROM approval_requests r
                    JOIN approval_steps s ON s.request_id = r.id AND s.step_index = r.current_step AND s.status = 'PENDING'
                    JOIN approval_step_approvers a ON a.step_id = s.id AND a.request_id = r.id
                   WHERE r.status = 'PENDING' AND a.status = 'PENDING' AND a.user_id = ANY(${online}::uuid[])
                   GROUP BY a.user_id, r.id) x
           GROUP BY x.user_id`,
      );
      for (const u of online) {
        const r = rows.find((x) => x.userId === u);
        this.emitTo(tenantId, u, 'approvals.count', { mine: r?.mine ?? 0, overdue: r?.overdue ?? 0 });
      }
    } catch (e) {
      this.log.warn({ err: e }, 'socket approvals count failed');
    }
  }

  async unread(tenantId: string, userId: string): Promise<number> {
    return this.prisma.withTenant(tenantId, (tx) => tx.notification.count({ where: { userId, readAt: null } }));
  }
}
