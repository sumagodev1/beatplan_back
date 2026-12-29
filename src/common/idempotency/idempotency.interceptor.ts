import { createHash, randomUUID } from 'node:crypto';
import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import { from, lastValueFrom, type Observable } from 'rxjs';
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
 * `created_at` of a record that is not COMPLETED is its last sign of life: the running request renews it, however long
 * the work takes (closing a week may run for half an hour). The values follow from each other, tests make them shorter.
 */
export const idempotencyTimes = {
  renewMs: 30_000,
  /**
   * A SAVED record with a younger sign of life belongs to a request that is still running, or whose answer is still
   * being stored (SETTLE_RETRY_MS): "in progress". Only after that nobody will bring the answer any more.
   */
  get runningMs() {
    return 4 * this.renewMs;
  },
  /**
   * A claim that saved nothing and gave no sign for this long belongs to a process that died; the next request takes it
   * over. Safe at any length: a slow owner that comes back finds its claim gone and is rolled back (mark).
   */
  get abandonedMs() {
    return 20 * this.renewMs;
  },
};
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
/**
 * The key's own rows are not the request's work: writing them neither makes the request "saved" (what an error may say
 * depends on it) nor asks for a commit mark.
 */
function apart<T>(fn: () => Promise<T>): Promise<T> {
  const c = RequestContext.get();
  return c ? RequestContext.run({ ...c, changes: false }, fn) : fn();
}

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
 * Same key + different request → CONFLICT (IDEMPOTENCY_KEY_REUSED). Key still in flight → CONFLICT (retryable).
 * Records are tenant + user scoped (RLS) and expire after 24 h; platform users have their own table.
 *
 * A request saves at most once per key. The record goes IN_PROGRESS → SAVED → COMPLETED: SAVED is written by the
 * handler's own transaction (commit mark), so whatever happens after its commit — the answer cannot be stored, the
 * connection breaks, the process dies — the key still says that the work was saved, and a retry is answered with
 * CONFLICT / ALREADY_SAVED instead of saving a second time (while the first request may still answer: "in progress").
 * The key is only released when nothing was saved, or the route is safe to run again (IdempotentOptions.repeatable).
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor, OnModuleDestroy {
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly renewals = new Set<NodeJS.Timeout>();

  constructor(
    private readonly reflector: Reflector,
    private readonly prisma: PrismaService,
  ) {}

  onModuleDestroy(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const t of this.renewals) clearInterval(t);
    this.renewals.clear();
  }

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    const options = this.reflector.getAllAndOverride<IdempotentOptions | undefined>(IDEMPOTENT, [
      ctx.getHandler(),
      ctx.getClass(),
    ]);
    // what the guards wrote before (last activity) is not part of the request's own work
    RequestContext.set({ saved: false, repeatable: false });
    if (!options) return next.handle();
    const req = httpRequest(ctx);
    const repeatable = typeof options.repeatable === 'function' ? options.repeatable(req.body) : !!options.repeatable;
    RequestContext.set({ repeatable });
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
      .update(`${req.method} ${path} ${JSON.stringify(comparable(req.body, options.volatile))}`)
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
          repeatable,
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
      run: (fn) => apart(() => this.prisma.withTenant(tenantId, fn)),
      reaches: (s) => s.kind === 'TENANT' && s.tenantId === tenantId,
    };
  }

  /** Platform boundary (Super Admin): e.g. a double-submitted onboarding wizard creates one organization. */
  private platformOwner(platformUserId: string): Owner {
    return {
      who: { platformUserId },
      // same columns as far as they are used here
      table: (tx) => tx.platformIdempotencyRecord as unknown as Prisma.TransactionClient['idempotencyRecord'],
      run: (fn) => apart(() => this.prisma.withPlatform(fn)),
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
            { status: 'IN_PROGRESS', createdAt: { lt: new Date(now - idempotencyTimes.abandonedMs) } },
          ],
        },
      });
      const data = { id, ...mine, ...rowOf(r), createdAt: new Date(now), expiresAt: new Date(now + TTL_MS) };
      const n = await o.table(tx).createMany({ data: [data as never], skipDuplicates: true });
      return n.count ? null : { row: await o.table(tx).findFirst({ where: mine }) };
    });
    if (existing) {
      const answer = replay(existing.row, r);
      r.replayed();
      return answer;
    }

    const stopRenewal = this.renew(o, r, id);
    let result: unknown;
    try {
      result = await withCommitMark(async (tx, scope) => {
        if (r.repeatable || !o.reaches(scope)) return;
        const n = await o.table(tx).updateMany({
          where: { id, status: { in: ['IN_PROGRESS', 'SAVED'] } },
          data: { status: 'SAVED' },
        });
        if (n.count) return;
        // Taken over (abandonedMs). Free again when the other request saved nothing (refused): then this one has it back.
        // Otherwise the other one does the work, and this transaction must not be saved.
        const again = { id, ...mine, ...rowOf(r), status: 'SAVED', expiresAt: new Date(Date.now() + TTL_MS) };
        const back = await o.table(tx).createMany({ data: [again as never], skipDuplicates: true });
        if (!back.count)
          throw new AppError('CONFLICT', 'Idempotency-Key is being processed, retry', undefined, { retryable: true });
      }, handler);
    } catch (e) {
      stopRenewal();
      // What is saved stays saved, also when the handler refused afterwards; its answer will not come any more.
      const over = new Date(Date.now() - idempotencyTimes.runningMs);
      await this.settle(r, () =>
        o.run(async (tx) => {
          await o.table(tx).deleteMany({ where: { id, status: 'IN_PROGRESS' } });
          await o.table(tx).updateMany({ where: { id, status: 'SAVED' }, data: { createdAt: over } });
        }),
      );
      throw e;
    }
    await this.settle(
      r,
      () =>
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
      stopRenewal,
    );
    return result;
  }

  /** Signs of life until the returned function is called. One that fails is no harm, the next one follows. */
  private renew(o: Owner, r: Request, id: string): () => void {
    let writing = false;
    const timer = setInterval(() => {
      if (writing) return;
      writing = true;
      o.run((tx) =>
        o.table(tx).updateMany({
          where: { id, status: { in: ['IN_PROGRESS', 'SAVED'] } },
          data: { createdAt: new Date() },
        }),
      )
        .catch((e: unknown) => logger.warn({ err: e, path: r.path }, 'idempotency record not renewed'))
        .finally(() => (writing = false));
    }, idempotencyTimes.renewMs);
    timer.unref();
    this.renewals.add(timer);
    return () => {
      clearInterval(timer);
      this.renewals.delete(timer);
    };
  }

  /**
   * Never fails: the request is decided already. What cannot be written now is tried again in the background; `done` is
   * called when it is written or given up.
   */
  private async settle(r: Request, write: () => Promise<unknown>, done?: () => void, attempt = 0): Promise<void> {
    try {
      await write();
    } catch (e) {
      const wait = SETTLE_RETRY_MS[attempt];
      logger.warn({ err: e, path: r.path, attempt }, 'idempotency record not written');
      if (wait !== undefined) {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          void this.settle(r, write, done, attempt + 1);
        }, wait);
        timer.unref();
        this.timers.add(timer);
        return;
      }
    }
    done?.();
  }
}

const comparable = (body: unknown, volatile: readonly string[] = []): unknown =>
  volatile.length && typeof body === 'object' && body !== null
    ? Object.fromEntries(Object.entries(body).filter(([k]) => !volatile.includes(k)))
    : (body ?? null);

const rowOf = ({ method, path, requestHash }: Request) => ({ method, path, requestHash });

type Stored = { requestHash: string; path: string; status: string; responseBody: unknown; createdAt: Date } | null;

function replay(existing: Stored, r: Request): unknown {
  if (!existing)
    throw new AppError('CONFLICT', 'Idempotency-Key is being processed, retry', undefined, { retryable: true });
  if (existing.requestHash !== r.requestHash || existing.path !== r.path)
    throw new AppError('CONFLICT', 'Idempotency-Key was already used for a different request', {
      reason: 'IDEMPOTENCY_KEY_REUSED',
    });
  if (existing.status === 'COMPLETED') return existing.responseBody;
  if (existing.status === 'SAVED' && Date.now() - existing.createdAt.getTime() >= idempotencyTimes.runningMs)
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
