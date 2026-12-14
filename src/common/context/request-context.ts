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
  userAgent?: string;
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
