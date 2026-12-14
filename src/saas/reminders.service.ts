import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { ReminderQuery, ReminderRow } from '../contracts/billing.js';
import { dateToDay, dayToDate, todayIn } from '../common/dates.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { reminderSchedule } from './reminders.js';
import { SubscriptionsService } from './subscriptions.service.js';

type Row = z.infer<typeof ReminderRow>;

/**
 * Renewal reminder list (D8): stored rows (SENDING / SENT / FAILED / SKIPPED) plus the computed SCHEDULED rows — the
 * reminders still to come for every current subscription (not stored, id null). Ordered by due date, newest first;
 * upcoming reminders are due on or after today, so they lead the list and stored rows follow.
 */
@Injectable()
export class RenewalRemindersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  async list(q: z.infer<typeof ReminderQuery>): Promise<{ items: Row[]; total: number }> {
    const policy = await this.subscriptions.billingPolicy();
    const inRange = (day: string) => (!q.from || day >= q.from) && (!q.to || day <= q.to);
    const where: Prisma.RenewalReminderWhereInput = {
      ...(q.tenantId ? { tenantId: q.tenantId } : {}),
      ...(q.from || q.to
        ? { dueOn: { ...(q.from ? { gte: dayToDate(q.from) } : {}), ...(q.to ? { lte: dayToDate(q.to) } : {}) } }
        : {}),
    };
    const { subs, handled } = await this.prisma.withPlatform(async (tx) => {
      const current = await tx.tenantSubscription.findMany({
        where: { status: { in: ['TRIAL', 'ACTIVE'] }, ...(q.tenantId ? { tenantId: q.tenantId } : {}) },
      });
      const rows = current.length
        ? await tx.renewalReminder.findMany({
            where: { subscriptionId: { in: current.map((s) => s.id) } },
            select: { subscriptionId: true, periodEnd: true, daysBefore: true },
          })
        : [];
      return { subs: current, handled: rows };
    });
    const tenants = await this.tenantNames([...new Set(subs.map((s) => s.tenantId))]);
    const done = new Set(handled.map((h) => `${h.subscriptionId}:${dateToDay(h.periodEnd)}:${h.daysBefore}`));
    const scheduled: Row[] = [];
    for (const s of subs) {
      const t = tenants.get(s.tenantId);
      if (!t || t.status === 'ARCHIVED') continue;
      const end = dateToDay(s.endDate);
      const today = todayIn(t.timezone);
      for (const r of reminderSchedule(end, policy.renewalReminderDays)) {
        if (r.dueOn < today || done.has(`${s.id}:${end}:${r.daysBefore}`) || !inRange(r.dueOn)) continue;
        scheduled.push({
          id: null,
          tenantId: s.tenantId,
          tenantCode: t.code,
          tenantName: t.name,
          subscriptionId: s.id,
          periodEnd: end,
          daysBefore: r.daysBefore,
          dueOn: r.dueOn,
          status: 'SCHEDULED',
          sentAt: null,
        });
      }
    }
    scheduled.sort((a, b) => b.dueOn.localeCompare(a.dueOn) || a.tenantCode.localeCompare(b.tenantCode));

    const offset = (q.page - 1) * q.pageSize;
    const fromScheduled = scheduled.slice(offset, offset + q.pageSize);
    const storedSkip = Math.max(0, offset - scheduled.length);
    const storedTake = q.pageSize - fromScheduled.length;
    const [stored, storedTotal] = await this.prisma.withPlatform((tx) =>
      Promise.all([
        storedTake > 0
          ? tx.renewalReminder.findMany({
              where,
              orderBy: [{ dueOn: 'desc' }, { sentAt: 'desc' }],
              skip: storedSkip,
              take: storedTake,
            })
          : Promise.resolve([]),
        tx.renewalReminder.count({ where }),
      ]),
    );
    const names = await this.tenantNames([...new Set(stored.map((r) => r.tenantId))]);
    const storedRows: Row[] = stored.map((r) => ({
      id: r.id,
      tenantId: r.tenantId,
      tenantCode: names.get(r.tenantId)?.code ?? '',
      tenantName: names.get(r.tenantId)?.name ?? '',
      subscriptionId: r.subscriptionId,
      periodEnd: dateToDay(r.periodEnd),
      daysBefore: r.daysBefore,
      dueOn: dateToDay(r.dueOn),
      status: r.status as Row['status'],
      sentAt: r.status === 'SKIPPED' || r.status === 'SENDING' ? null : r.sentAt.toISOString(),
    }));
    return { items: [...fromScheduled, ...storedRows], total: scheduled.length + storedTotal };
  }

  private async tenantNames(ids: string[]) {
    if (!ids.length) return new Map<string, { code: string; name: string; status: string; timezone: string }>();
    const rows = await this.prisma.client.tenant.findMany({
      where: { id: { in: ids } },
      select: { id: true, code: true, name: true, status: true, timezone: true },
    });
    return new Map(rows.map((t) => [t.id, t]));
  }
}
