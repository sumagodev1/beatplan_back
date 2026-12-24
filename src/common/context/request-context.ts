import { AsyncLocalStorage } from 'node:async_hooks';

export type RequestContextStore = {
  requestId: string;
  tenantId?: string;
  tenantCode?: string;
  userId?: string;
  sessionId?: string;
  devicePk?: string;
  platform?: 'android' | 'ios';
  channel?: 'WEB' | 'MOBILE';
  platformUserId?: string;
  platformSessionId?: string;
  appBuild?: number;
  ip?: string;
  /** scheme + Host of the request (dev fallback of absolute file links, simulator H2); validated where used */
  origin?: string;
  userAgent?: string;
  /** Broadest data scope of the caller (TenantGuard, from the database — Phase 4 §5); display / audit only */
  dataScope?: 'OWN' | 'REPORTING_SUBTREE' | 'TERRITORY_SUBTREE' | 'ORG';
  /**
   * Data scope of the caller PER PERMISSION (CR-006): the filter every scoped query uses (ScopeService.visible).
   * permission key → { scope, maxDepth }.
   */
  scopes?: ReadonlyMap<
    string,
    { scope: 'OWN' | 'REPORTING_SUBTREE' | 'TERRITORY_SUBTREE' | 'ORG'; maxDepth: number | null }
  >;
  /** Keys of the granting roles the caller holds (TenantGuard, from the database) — `$ctx.roles` of expressions */
  roleKeys?: readonly string[];
  /** The request may change data (POST, PUT, PATCH, DELETE) */
  changes?: boolean;
  /** Something of this request is saved, or may be (no answer to COMMIT): an error may not say "try again" any more */
  saved?: boolean;
  /** The request has an Idempotency-Key: sending it again never saves a second time */
  repeatable?: boolean;
  /** X-Device-Id as sent by the client (mobile) */
  deviceKey?: string;
};

const als = new AsyncLocalStorage<RequestContextStore>();

export const RequestContext = {
  run<T>(store: RequestContextStore, fn: () => T): T {
    return als.run(store, fn);
  },
  get(): RequestContextStore | undefined {
    return als.getStore();
  },
  /** Merges fields into the current store (guards enrich it as the chain progresses). */
  set(patch: Partial<RequestContextStore>): void {
    const s = als.getStore();
    if (s) Object.assign(s, patch);
  },
  requestId(): string {
    return als.getStore()?.requestId ?? 'no-request';
  },
};
