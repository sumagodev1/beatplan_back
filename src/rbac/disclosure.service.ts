import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

/** Platform setting holding the disclosure text version users must have accepted (string, or absent = any). */
export const DISCLOSURE_VERSION_KEY = 'location_disclosure.current_version';
const TTL_MS = 30_000;

/**
 * Background-location disclosure state (PHASE4_CONTRACT §7, audit L-7). Accepted = an acceptance exists AND, when the
 * platform setting `location_disclosure.current_version` is set, it was for that text version — a new disclosure
 * text therefore forces re-acceptance.
 */
@Injectable()
export class DisclosureService {
  private cache: { at: number; version: string | null } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async currentVersion(): Promise<string | null> {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache.version;
    const row = await this.prisma.client.platformSetting.findUnique({ where: { key: DISCLOSURE_VERSION_KEY } });
    const v = row?.value;
    const version = typeof v === 'string' && v.trim() ? v.trim() : null;
    this.cache = { at: Date.now(), version };
    return version;
  }

  invalidate(): void {
    this.cache = null;
  }

  async accepted(user: { locationDisclosureAcceptedAt: Date | null; locationDisclosureVersion: string | null }) {
    if (!user.locationDisclosureAcceptedAt) return false;
    const current = await this.currentVersion();
    return current === null || user.locationDisclosureVersion === current;
  }
}
