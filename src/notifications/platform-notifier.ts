import { Injectable, Logger } from '@nestjs/common';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { PrismaService } from '../prisma/prisma.service.js';

/**
 * Platform events (APP_UPDATE, MAINTENANCE) → one outbox `notification.requested` row per affected organization
 * (audience ALL), written in each organization's own RLS transaction after the platform change committed
 * (PHASE9_CONTRACT §2; closes TRACEABILITY S04-792 / 793). Best effort: a failing tenant is logged, never blocks.
 */
@Injectable()
export class PlatformNotifier {
  private readonly log = new Logger('PlatformNotifier');
  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
  ) {}

  async fanOut(templateKey: string, data: Record<string, unknown>, tenantId: string | null, dedupeKey: string) {
    const tenants = tenantId
      ? [{ id: tenantId }]
      : await this.prisma.client.tenant.findMany({
          where: { status: { in: ['ACTIVE', 'TRIAL'] } },
          select: { id: true },
        });
    let n = 0;
    for (const t of tenants) {
      try {
        await this.prisma.withTenant(t.id, (tx) =>
          this.outbox.enqueue(tx, {
            tenantId: t.id,
            aggregateType: 'platform',
            aggregateId: dedupeKey,
            eventType: 'notification.requested',
            payload: { templateKey, recipients: { audience: 'ALL' }, data, dedupeKey },
          }),
        );
        n++;
      } catch (e) {
        this.log.warn({ tenantId: t.id, err: e }, 'platform notification fan-out failed');
      }
    }
    return n;
  }
}
