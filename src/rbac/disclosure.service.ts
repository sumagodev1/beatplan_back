import { Injectable } from '@nestjs/common';
import { deviceMoment, type DeviceMoment } from '../common/device-moment.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { SharedCache } from '../prisma/shared-cache.js';
import { DISCLOSURE_VERSION_KEY } from './disclosure-version.js';

export { DISCLOSURE_VERSION_KEY } from './disclosure-version.js';

const TTL_MS = 30_000;

/**
 * Background-location disclosure state (PHASE4_CONTRACT §7, audit L-7). Accepted = an acceptance exists AND, when the
 * platform setting `location_disclosure.current_version` is set, it was for that text version — a new disclosure
 * text therefore forces re-acceptance.
 */
@Injectable()
export class DisclosureService {
  private readonly cache: SharedCache<'version', string | null>;

  constructor(prisma: PrismaService) {
    this.cache = new SharedCache(prisma, {
      ttlMs: TTL_MS,
      load: async (db) => {
        const v = (await db.platformSetting.findUnique({ where: { key: DISCLOSURE_VERSION_KEY } }))?.value;
        return typeof v === 'string' && v.trim() ? v.trim() : null;
      },
    });
  }

  currentVersion(): Promise<string | null> {
    return this.cache.get('version');
  }

  /** Since when a text version exists: its publication, or since when it is the current one. Null = unknown. */
  private async existsSince(tx: Tx, version: string): Promise<Date | null> {
    const text = await tx.locationDisclosure.findUnique({ where: { version }, select: { publishedAt: true } });
    if (text) return text.publishedAt;
    const s = await tx.platformSetting.findUnique({ where: { key: DISCLOSURE_VERSION_KEY } });
    return s?.value === version ? s.updatedAt : null;
  }

  /** The moment of a consent on the phone's clock: not in the future, not before the text or the account existed. */
  async consentMoment(
    tx: Tx,
    o: { sent: string | undefined; version: string; accountSince: Date; toleranceMin: number; now: Date },
  ): Promise<DeviceMoment> {
    const text = o.sent === undefined ? null : await this.existsSince(tx, o.version);
    const notBefore = text && text > o.accountSince ? text : o.accountSince;
    return deviceMoment(o.sent, { now: o.now, toleranceMin: o.toleranceMin, notBefore });
  }

  invalidate(): void {
    this.cache.invalidate();
  }

  async accepted(user: { locationDisclosureAcceptedAt: Date | null; locationDisclosureVersion: string | null }) {
    if (!user.locationDisclosureAcceptedAt) return false;
    const current = await this.currentVersion();
    return current === null || user.locationDisclosureVersion === current;
  }
}
