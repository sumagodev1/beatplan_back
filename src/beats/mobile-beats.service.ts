import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { todayIn, type IsoDay } from '../common/dates.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { beatsOfUser } from './beat-records.js';

@Injectable()
export class MobileBeatsService {
  constructor(private readonly prisma: PrismaService) {}

  /** The caller's beats with an assignment running on `date` (default: today in the organization's time zone). */
  async mine(auth: AuthContext, date?: IsoDay) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const today = todayIn(t.timezone);
      const rows = await beatsOfUser(tx, auth.userId, today, { onDate: date ?? today });
      return rows
        .filter((r) => r.record)
        .map((r) => r.record!)
        .sort((a, b) => a.name.localeCompare(b.name));
    });
  }
}
