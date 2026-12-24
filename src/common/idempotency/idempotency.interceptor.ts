import { createHash, randomUUID } from 'node:crypto';
import {
  type CallHandler,
  type ExecutionContext,
  HttpException,
  Injectable,
  type NestInterceptor,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { from, lastValueFrom, type Observable } from 'rxjs';
import { ZodError } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { withCommitMark } from '../../prisma/commit-mark.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { RequestContext } from '../context/request-context.js';
import { IDEMPOTENT, type IdempotentOptions, REPLAYED_HEADER } from '../decorators/route-flags.js';
import { AppError } from '../errors/app-error.js';
import { httpRequest } from '../guards/guard-utils.js';
import { logger } from '../logging/logger.js';

const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const TTL_MS = 24 * 3600 * 1000;
/**
 * A claim that saved nothing for this long belongs to a process that died; the next request takes it over. Safe at any
 * length: a slow owner that comes back finds its claim gone and its transaction is rolled back (mark).
 */
const ABANDONED_MS = 10 * 60_000;
/** Storing the result (or releasing the key) is tried again after these pauses, in the background. */
const SETTLE_RETRY_MS = [500, 2_000, 10_000, 60_000];

type Request = {
  key: string;
  method: string;
  path: string;
  requestHash: string;
  repeatable: boolean;
  replayed: () => void;
};
/** Who the key belongs to, and the table of the boundary. */
type Owner = {
  who: { tenantId: string; userId: string } | { platformUserId: string };
  table: (tx: Tx) => Prisma.TransactionClient['idempotencyRecord'];
  run: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  /** Rows of the table can be written in this transaction */
  reaches: (scope: { kind: 'TENANT' | 'PLATFORM'; tenantId: string | null }) => boolean;
};

/**
 * Idempotency-Key handling (H.1) for authenticated create / submit / sync routes marked @Idempotent().
 * Same key + same request → the stored response is replayed (handler not executed again, `Idempotent-Replayed: true`).
 * Same key + different request → CONFLICT. Key still in flight → CONFLICT (retryable).
 * Records are tenant + user scoped (RLS) and expire after 24 h; platform users have their own table.
 *
 * A request saves at most once per key. The record goes IN_PROGRESS → SAVED → COMPLETED: SAVED is written by the
 * handler's own transaction (commit mark), so whatever happens after its commit — the answer cannot be stored, the
 * connection breaks, the process dies — the key still says that the work was saved, and a retry is answered with
 * CONFLICT / ALREADY_SAVED instead of saving a second time. The key is only released when nothing was saved, the handler
 * refused the request, or the route is safe to run again (IdempotentOptions.repeatable).
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor, OnModuleDestroy {
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  onModuleDestroy(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const options = this.reflector.getAllAndOverride<IdempotentOptions | undefined>(IDEMPOTENT, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    // what the guards wrote before (last activity) is not part of the request's own work
    RequestContext.set({ saved: false, repeatable: !!options?.repeatable });
    if (!options) return next.handle();
    const req = httpRequest(ctx);
    const key = req.header('idempotency-key');
    const c = RequestContext.get();
    const platformUserId = !c?.tenantId ? c?.platformUserId : undefined;
    if (!key || ((!c?.tenantId || !c.userId) && !platformUserId)) return next.handle();
    if (!KEY_RE.test(key)) {
      throw new AppError('VALIDATION_FAILED', 'Invalid Idempotency-Key header', [
        { path: 'Idempotency-Key', message: 'invalid' },
      ]);
    }
    const res = ctx.switchToHttp().getResponse<Response>();
    const path = req.path;
    const requestHash = createHash('sha256')
      .update(`${req.method} ${path} ${JSON.stringify(req.body ?? null)}`)
      .digest('hex');
    RequestContext.set({ repeatable: true });
    const owner = platformUserId ? this.platformOwner(platformUserId) : this.tenantOwner(c!.tenantId!, c!.userId!);
    return from(
      this.run(
        owner,
        {
          key,
          method: req.method,
          path,
          requestHash,
          repeatable: !!options.repeatable,
          replayed: () => res.setHeader(REPLAYED_HEADER, 'true'),
        },
        () => lastValueFrom(next.handle()),
      ),
    );
  }

  private tenantOwner(tenantId: string, userId: string): Owner {
    return {
      who: { tenantId, userId },
      table: (tx) => tx.idempotencyRecord,
      run: (fn) => this.prisma.withTenant(tenantId, fn),
      reaches: (s) => s.kind === 'TENANT' && s.tenantId === tenantId,
    };
  }

  /** Platform boundary (Super Admin): e.g. a double-submitted onboarding wizard creates one organization. */
  private platformOwner(platformUserId: string): Owner {
    return {
      who: { platformUserId },
      // same columns as far as they are used here
      table: (tx) => tx.platformIdempotencyRecord as unknown as Prisma.TransactionClient['idempotencyRecord'],
      run: (fn) => this.prisma.withPlatform(fn),
      reaches: () => true, // no RLS on this table
    };
  }

  private async run(o: Owner, r: Request, handler: () => Promise<unknown>): Promise<unknown> {
    const id = randomUUID();
    const mine = { ...o.who, key: r.key };
    const existing = await o.run(async (tx) => {
      const now = Date.now();
      await o.table(tx).deleteMany({
        where: {
          ...mine,
          OR: [
            { expiresAt: { lt: new Date(now) } },
            { status: 'IN_PROGRESS', createdAt: { lt: new Date(now - ABANDONED_MS) } },
          ],
        },
      });
      const data = { id, ...mine, ...rowOf(r), expiresAt: new Date(now + TTL_MS) };
      const n = await o.table(tx).createMany({ data: [data as never], skipDuplicates: true });
      return n.count ? null : { row: await o.table(tx).findFirst({ where: mine }) };
    });
    if (existing) {
      const answer = replay(existing.row, r);
      r.replayed();
      return answer;
    }

    let result: unknown;
    try {
      result = await withCommitMark(async (tx, scope) => {
        if (r.repeatable || !o.reaches(scope)) return;
        const n = await o.table(tx).updateMany({
          where: { id, status: { in: ['IN_PROGRESS', 'SAVED'] } },
          data: { status: 'SAVED' },
        });
        // taken over (ABANDONED_MS): the other request does the work, this transaction must not be saved
        if (!n.count)
          throw new AppError('CONFLICT', 'Idempotency-Key is being processed, retry', undefined, { retryable: true });
      }, handler);
    } catch (e) {
      const refused = e instanceof AppError || e instanceof HttpException || e instanceof ZodError || r.repeatable;
      await this.settle(r, () =>
        o.run((tx) => o.table(tx).deleteMany({ where: { id, ...(refused ? {} : { status: 'IN_PROGRESS' }) } })),
      );
      throw e;
    }
    await this.settle(r, () =>
      o.run((tx) =>
        o.table(tx).updateMany({
          where: { id },
          data: {
            status: 'COMPLETED',
            responseBody: (result ?? null) as Prisma.InputJsonValue,
            ...('tenantId' in o.who ? { responseStatus: 200 } : {}),
          },
        }),
      ),
    );
    return result;
  }

  /** Never fails: the request is decided already. What cannot be written now is tried again in the background. */
  private async settle(r: Request, write: () => Promise<unknown>, attempt = 0): Promise<void> {
    try {
      await write();
    } catch (e) {
      const wait = SETTLE_RETRY_MS[attempt];
      logger.warn({ err: e, path: r.path, attempt }, 'idempotency record not written');
      if (wait === undefined) return;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        void this.settle(r, write, attempt + 1);
      }, wait);
      timer.unref();
      this.timers.add(timer);
    }
  }
}

const rowOf = ({ method, path, requestHash }: Request) => ({ method, path, requestHash });

type Stored = { requestHash: string; path: string; status: string; responseBody: unknown } | null;

function replay(existing: Stored, r: Request): unknown {
  if (!existing)
    throw new AppError('CONFLICT', 'Idempotency-Key is being processed, retry', undefined, { retryable: true });
  if (existing.requestHash !== r.requestHash || existing.path !== r.path)
    throw new AppError('CONFLICT', 'Idempotency-Key was already used for a different request');
  if (existing.status === 'COMPLETED') return existing.responseBody;
  if (existing.status === 'SAVED')
    throw new AppError(
      'CONFLICT',
      'This request was already processed (at least in part) and its answer is no longer available. Reload to see the result.',
      { reason: 'ALREADY_SAVED' },
      { retryable: false },
    );
  throw new AppError('CONFLICT', 'A request with this Idempotency-Key is still in progress', undefined, {
    retryable: true,
  });
}
