import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { AppError } from '../common/errors/app-error.js';

export type AccessClaims = { sub: string; tid: string; sid: string; typ: 'access' };

const ISSUER = 'beatplan';
const AUDIENCE = 'beatplan:tenant';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ParsedRefreshToken = { tenantId: string; tokenId: string; secret: string };

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export function safeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Refresh token format: `<tenantId>.<tokenId>.<secret>` — tenant id lets the server open the RLS transaction
 * before looking the token up; only sha256(secret) is stored.
 */
export function formatRefreshToken(tenantId: string, tokenId: string, secret: string): string {
  return `${tenantId}.${tokenId}.${secret}`;
}
export function parseRefreshToken(token: string): ParsedRefreshToken | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [tenantId, tokenId, secret] = parts as [string, string, string];
  if (!UUID.test(tenantId) || !UUID.test(tokenId) || !/^[A-Za-z0-9_-]{32,128}$/.test(secret)) return null;
  return { tenantId, tokenId, secret };
}

@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  get accessTtlSeconds(): number {
    return this.config.JWT_ACCESS_TTL_SECONDS;
  }

  signAccess(claims: Omit<AccessClaims, 'typ'>): Promise<string> {
    return this.jwt.signAsync(
      { tid: claims.tid, sid: claims.sid, typ: 'access' },
      {
        subject: claims.sub,
        issuer: ISSUER,
        audience: AUDIENCE,
        expiresIn: this.config.JWT_ACCESS_TTL_SECONDS,
        secret: this.config.JWT_ACCESS_SECRET,
        algorithm: 'HS256',
      },
    );
  }

  async verifyAccess(token: string): Promise<AccessClaims> {
    try {
      const p = await this.jwt.verifyAsync<Record<string, unknown>>(token, {
        issuer: ISSUER,
        audience: AUDIENCE,
        secret: this.config.JWT_ACCESS_SECRET,
        algorithms: ['HS256'],
      });
      if (
        p.typ !== 'access' ||
        typeof p.sub !== 'string' ||
        typeof p.tid !== 'string' ||
        typeof p.sid !== 'string' ||
        !UUID.test(p.tid) ||
        !UUID.test(p.sub) ||
        !UUID.test(p.sid)
      ) {
        throw new AppError('UNAUTHENTICATED', 'Invalid access token');
      }
      return { sub: p.sub, tid: p.tid, sid: p.sid, typ: 'access' };
    } catch (e) {
      if (e instanceof AppError) throw e;
      if (e instanceof Error && e.name === 'TokenExpiredError') {
        throw new AppError('TOKEN_EXPIRED', 'Access token expired');
      }
      throw new AppError('UNAUTHENTICATED', 'Invalid access token');
    }
  }

  newRefreshSecret(): string {
    return randomBytes(32).toString('base64url');
  }

  refreshExpiry(from = new Date()): Date {
    return new Date(from.getTime() + this.config.REFRESH_TOKEN_TTL_DAYS * 86_400_000);
  }
}
