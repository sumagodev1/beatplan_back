import { resolveTxt } from 'node:dns/promises';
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

/** Production: the TXT record `_beatplan-verify.<domain>` must contain the token (DOMAIN_VERIFIER=dns). */
export class DnsDomainVerifier extends DomainVerifier {
  constructor(private readonly lookup: (name: string) => Promise<string[][]> = resolveTxt) {
    super();
  }

  async verify(domain: string, token: string): Promise<{ ok: boolean; error?: string }> {
    if (!token) return { ok: false, error: 'No verification token' };
    try {
      const records = await this.lookup(verificationRecordName(domain));
      return records.some((chunks) => chunks.join('') === token)
        ? { ok: true }
        : { ok: false, error: 'TXT record found but the value does not match' };
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'ERROR';
      return {
        ok: false,
        error: code === 'ENOTFOUND' || code === 'ENODATA' ? 'TXT record not found' : `DNS lookup failed (${code})`,
      };
    }
  }
}

/** Picks the verifier from config DOMAIN_VERIFIER (default: dns in production, mock elsewhere). */
export function domainVerifierFor(config: { NODE_ENV: string; DOMAIN_VERIFIER?: 'mock' | 'dns' }): DomainVerifier {
  const kind = config.DOMAIN_VERIFIER ?? (config.NODE_ENV === 'production' ? 'dns' : 'mock');
  return kind === 'dns' ? new DnsDomainVerifier() : new MockDomainVerifier();
}
