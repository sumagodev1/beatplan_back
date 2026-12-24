import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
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

  invalidate(): void {
    this.cache.invalidate();
  }

  async accepted(user: { locationDisclosureAcceptedAt: Date | null; locationDisclosureVersion: string | null }) {
    if (!user.locationDisclosureAcceptedAt) return false;
    const current = await this.currentVersion();
    return current === null || user.locationDisclosureVersion === current;
  }
}
