import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { Socket } from 'socket.io';
import { NotificationsGateway, type SocketAuth } from '../notifications/notifications.gateway.js';
import { Prisma } from '../generated/prisma/client.js';
import { dayToDate, todayIn } from '../common/dates.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AuthzService } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { grantFor } from '../rbac/scope.js';
import { ScopeService } from '../rbac/scope.service.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';

export type LivePush = {
  userId: string;
  lat: number;
  lng: number;
  accuracyM: number | null;
  recordedAt: string;
  batteryPct: number | null;
  isMock: boolean;
  speedKmh: number | null;
};
type Sub = { socket: Socket; auth: SocketAuth; nodeId: string | null; ids: Set<string>; auditedAt: number };
const REFRESH_MS = 60_000;
/** a long live subscription leaves one more LIVE_VIEW row every 15 minutes (how long someone watched; SEC9-M1) */
const AUDIT_HEARTBEAT_MS = 15 * 60_000;

/**
 * WebSocket live positions (§5.3): `tracking.subscribe { nodeId? }` → `tracking.subscribed { count }` or
 * `tracking.error { code }`; `tracking.position` (LivePush + status LIVE) for the employees in the subscriber's
 * `gps.live.view` scope (module gps_tracking), re-evaluated every 60 s; `tracking.unsubscribe`.
 */
@Injectable()
export class TrackingLive implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('TrackingLive');
  private readonly subs = new Map<string, Sub>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly gateway: NotificationsGateway,
    private readonly prisma: PrismaService,
    private readonly tenants: TenantDirectoryService,
    private readonly authz: AuthzService,
    private readonly scope: ScopeService,
  ) {}

  onModuleInit(): void {
    this.gateway.onConnect((socket, auth) => {
      socket.on('tracking.subscribe', (body: unknown) => void this.subscribe(socket, auth, body));
      socket.on('tracking.unsubscribe', () => this.subs.delete(socket.id));
      socket.on('disconnect', () => this.subs.delete(socket.id));
    });
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Employees the socket's user may follow live; null = not allowed. */
  async visibleIds(auth: SocketAuth, nodeId: string | null): Promise<Set<string> | null> {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) return null;
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const a = await this.authz.resolve(tx, tenant, auth.userId);
      if (!a.permissions.has(PERM.gpsLiveView)) return null;
      const g = grantFor(a.scopes, [PERM.gpsLiveView]);
      const v = { scope: g.scope, actorId: auth.userId, maxDepth: g.maxDepth };
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT u.id::text FROM users u WHERE u.status = 'ACTIVE' AND ${this.scope.sql(v, Prisma.sql`u.id`)}
        ${
          nodeId
            ? Prisma.sql`AND EXISTS (SELECT 1 FROM node_user_assignments na JOIN hierarchy_closure hc ON hc.descendant_id = na.node_id
                 WHERE na.user_id = u.id AND hc.ancestor_id = ${nodeId}::uuid AND na.effective_to IS NULL)`
            : Prisma.empty
        }`;
      return new Set(rows.map((r) => r.id));
    });
  }

  private async subscribe(socket: Socket, auth: SocketAuth, body: unknown) {
    const nodeId =
      body && typeof body === 'object' && typeof (body as { nodeId?: unknown }).nodeId === 'string'
        ? (body as { nodeId: string }).nodeId
        : null;
    if (nodeId && !/^[0-9a-f-]{36}$/i.test(nodeId)) {
      socket.emit('tracking.error', { code: 'VALIDATION_FAILED' });
      return;
    }
    const ids = await this.visibleIds(auth, nodeId).catch(() => null);
    if (!ids) {
      socket.emit('tracking.error', { code: 'FORBIDDEN' });
      return;
    }
    // SEC9-M1: watching positions live is a read of location data — one LIVE_VIEW row per subscription
    await this.audit(socket, auth, ids.size).catch((err: unknown) => this.log.warn({ err }, 'live audit failed'));
    this.subs.set(socket.id, { socket, auth, nodeId, ids, auditedAt: Date.now() });
    socket.emit('tracking.subscribed', { count: ids.size });
    if (!this.timer) {
      this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
      this.timer.unref();
    }
  }

  async refresh(): Promise<void> {
    for (const [id, s] of this.subs) {
      if (!s.socket.connected) {
        this.subs.delete(id);
        continue;
      }
      const ids = await this.visibleIds(s.auth, s.nodeId).catch(() => null);
      if (!ids) {
        this.subs.delete(id);
        s.socket.emit('tracking.error', { code: 'FORBIDDEN' });
        continue;
      }
      // a widened set (new people in scope) and long watches are audited again (SEC9-M1)
      const widened = [...ids].some((x) => !s.ids.has(x));
      s.ids = ids;
      if (widened || Date.now() - s.auditedAt >= AUDIT_HEARTBEAT_MS) {
        await this.audit(s.socket, s.auth, ids.size).catch((err: unknown) =>
          this.log.warn({ err }, 'live audit failed'),
        );
        s.auditedAt = Date.now();
      }
    }
    if (!this.subs.size && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One `location_access_audit` LIVE_VIEW row for a socket subscription (no request context in socket handlers). */
  private async audit(socket: Socket, auth: SocketAuth, subjects: number): Promise<void> {
    await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const day = dayToDate(todayIn(t.timezone));
      await tx.locationAccessAudit.create({
        data: {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          subjectUserId: null,
          kind: 'LIVE_VIEW',
          rangeFrom: day,
          rangeTo: day,
          subjects,
          ip: socket.handshake.address ?? null,
          channel: 'WEB',
        },
      });
    });
  }

  publish(tenantId: string, p: LivePush): void {
    for (const s of this.subs.values())
      if (s.auth.tenantId === tenantId && s.ids.has(p.userId))
        try {
          s.socket.emit('tracking.position', { ...p, status: 'LIVE' });
        } catch (e) {
          this.log.warn({ err: e }, 'tracking push failed');
        }
  }

  get size(): number {
    return this.subs.size;
  }
}
