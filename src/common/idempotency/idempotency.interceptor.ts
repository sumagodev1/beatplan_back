import { createHash } from 'node:crypto';
import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { from, lastValueFrom, type Observable } from 'rxjs';
import type { Prisma } from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { RequestContext } from '../context/request-context.js';
import { IDEMPOTENT } from '../decorators/route-flags.js';
import { AppError } from '../errors/app-error.js';
import { isUniqueViolation } from '../prisma-errors.js';
import { flag, httpRequest } from '../guards/guard-utils.js';

const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const TTL_MS = 24 * 3600 * 1000;

/**
 * Idempotency-Key handling (H.1) for authenticated create / submit / sync routes marked @Idempotent().
 * Same key + same request → the stored response is replayed (handler not executed again).
 * Same key + different request → CONFLICT. Key still in flight → CONFLICT (retryable).
 * Records are tenant + user scoped (RLS) and expire after 24 h.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (!flag(this.reflector, ctx, IDEMPOTENT)) return next.handle();
    const req = httpRequest(ctx);
    const key = req.header('idempotency-key');
    const c = RequestContext.get();
    if (!key || !c?.tenantId || !c.userId) return next.handle();
    if (!KEY_RE.test(key)) {
      throw new AppError('VALIDATION_FAILED', 'Invalid Idempotency-Key header', [
        { path: 'Idempotency-Key', message: 'invalid' },
      ]);
    }
    const { tenantId, userId } = c;
    const path = req.path;
    const requestHash = createHash('sha256')
      .update(`${req.method} ${path} ${JSON.stringify(req.body ?? null)}`)
      .digest('hex');

    return from(this.run(tenantId, userId, key, req.method, path, requestHash, () => lastValueFrom(next.handle())));
  }

  private async run(
    tenantId: string,
    userId: string,
    key: string,
    method: string,
    path: string,
    requestHash: string,
    handler: () => Promise<unknown>,
  ): Promise<unknown> {
    const where = { tenantId_userId_key: { tenantId, userId, key } };
    const claimed = await this.prisma.withTenant(tenantId, async (tx) => {
      await tx.idempotencyRecord.deleteMany({ where: { tenantId, userId, key, expiresAt: { lt: new Date() } } });
      try {
        await tx.idempotencyRecord.create({
          data: { tenantId, userId, key, method, path, requestHash, expiresAt: new Date(Date.now() + TTL_MS) },
        });
        return null;
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        return 'exists' as const;
      }
    });

    if (claimed === 'exists') {
      const existing = await this.prisma.withTenant(tenantId, (tx) => tx.idempotencyRecord.findUnique({ where }));
      if (!existing)
        throw new AppError('CONFLICT', 'Idempotency-Key is being processed, retry', undefined, { retryable: true });
      if (existing.requestHash !== requestHash || existing.path !== path) {
        throw new AppError('CONFLICT', 'Idempotency-Key was already used for a different request');
      }
      if (existing.status !== 'COMPLETED') {
        throw new AppError('CONFLICT', 'A request with this Idempotency-Key is still in progress', undefined, {
          retryable: true,
        });
      }
      return existing.responseBody;
    }

    try {
      const result = await handler();
      await this.prisma.withTenant(tenantId, (tx) =>
        tx.idempotencyRecord.update({
          where,
          data: { status: 'COMPLETED', responseStatus: 200, responseBody: (result ?? null) as Prisma.InputJsonValue },
        }),
      );
      return result;
    } catch (e) {
      await this.prisma
        .withTenant(tenantId, (tx) => tx.idempotencyRecord.deleteMany({ where: { tenantId, userId, key } }))
        .catch(() => undefined);
      throw e;
    }
  }
}
