import { Injectable } from '@nestjs/common';
import { logger } from '../common/logging/logger.js';

/**
 * Custom-domain ownership proof. Production: DNS TXT lookup of `_beatplan-verify.<domain>` (and later HTTPS
 * certificate provisioning) — needs the owner's DNS / CDN setup (GAPS). Dev / test: MockDomainVerifier.
 */
export abstract class DomainVerifier {
  abstract verify(domain: string, token: string): Promise<{ ok: boolean; error?: string }>;
}

/** Accepts every domain except the reserved `.invalid` TLD (RFC 2606), so both outcomes can be exercised. */
@Injectable()
export class MockDomainVerifier extends DomainVerifier {
  verify(domain: string): Promise<{ ok: boolean; error?: string }> {
    const ok = !domain.endsWith('.invalid');
    logger.info({ domain, ok }, 'mock domain verification (no DNS lookup — see GAPS)');
    return Promise.resolve(ok ? { ok } : { ok, error: 'TXT record not found' });
  }
}

export const verificationRecordName = (domain: string) => `_beatplan-verify.${domain}`;
