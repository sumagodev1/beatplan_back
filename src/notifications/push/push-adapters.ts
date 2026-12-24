import { createHash, createSign, sign as edSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect, constants as h2, type ClientHttp2Session } from 'node:http2';
import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.js';
import type { AppConfig } from '../../config/config.schema.js';
import { ChannelAdapter, type ChannelMessage, maskSecrets, MockPushAdapter, type SendResult } from '../channels.js';

/**
 * Phase 10 push transport (PHASE10_CONTRACT §7.5, D-2). One port (`ChannelAdapter` channel PUSH) with adapters:
 * mock (recording, default), Expo push API, FCM HTTP v1, APNs (token auth, HTTP/2). `PushRouter` picks one per message
 * from `PUSH_PROVIDER` + the token's provider. Real keys are owner files (GAPS); every adapter is tested against a
 * local HTTP stub.
 */

/** Hashed user id carried in every push (the phone applies a deep link only for the same signed-in user, D-18). */
export const pushUid = (tenantId: string, userId: string) =>
  createHash('sha256').update(`${tenantId}:${userId}`).digest('hex').slice(0, 16);

/** `data` of every push: version 1. `kind: hint` = silent refresh hint (no inbox row, no title / body). */
export type PushData = {
  v: 1;
  kind: 'notification' | 'hint';
  notificationId: string | null;
  eventCode: string;
  route: string | null;
  params: Record<string, string>;
  uid: string;
};

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const retryable = (status: number) => status === 429 || status >= 500;
const fail = (error: string, o: { permanent?: boolean; invalidToken?: boolean } = {}): SendResult => ({
  ok: false,
  error: maskSecrets(error),
  ...o,
});

/** Data values as strings (FCM data must be string → string; the phone parses `params`). */
export function flatData(d: PushData | undefined): Record<string, string> {
  if (!d) return {};
  return {
    v: String(d.v),
    kind: d.kind,
    notificationId: d.notificationId ?? '',
    eventCode: d.eventCode,
    route: d.route ?? '',
    params: JSON.stringify(d.params),
    uid: d.uid,
  };
}

/**
 * Simulator report H5: expo-notifications (58.x) reads a remote push's data on iOS ONLY from `userInfo.body` (an
 * object; NotificationRecords.swift `serializedNotificationData`), and on Android takes a JSON-object string in
 * `data.body` as the Expo-format payload (NotificationSerializer / RemoteMessageSerializer `dataString`). So the native
 * transports put the data block where the Expo push service puts it; the flat string keys stay too (older app builds,
 * iOS background events). Ids only: titles / bodies are in the visible notification, never in the data.
 */
export function apnsData(d: PushData | undefined): Record<string, unknown> {
  return d ? { ...flatData(d), body: d } : {};
}
export function fcmData(d: PushData | undefined): Record<string, string> {
  return d ? { ...flatData(d), body: JSON.stringify(d) } : {};
}

// ───────────────────────────── Expo ─────────────────────────────

type ExpoTicket = { status: 'ok'; id: string } | { status: 'error'; message?: string; details?: { error?: string } };
export type ExpoReceipt = { status: 'ok' } | { status: 'error'; message?: string; details?: { error?: string } };

@Injectable()
export class ExpoPushAdapter extends ChannelAdapter {
  readonly channel = 'PUSH' as const;
  readonly provider = 'EXPO';
  readonly configured = true;
  /** Expo accepts at most 100 messages per request */
  static readonly CHUNK = 100;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json',
      ...(this.config.EXPO_ACCESS_TOKEN ? { authorization: `Bearer ${this.config.EXPO_ACCESS_TOKEN}` } : {}),
    };
  }

  private body(m: ChannelMessage) {
    const hint = m.data?.kind === 'hint';
    return {
      to: m.to,
      ...(hint ? { _contentAvailable: true } : { title: m.title, body: m.body, sound: 'default' }),
      data: m.data ?? {},
      priority: m.urgent ? 'high' : 'default',
    };
  }

  async send(m: ChannelMessage): Promise<SendResult> {
    return (await this.sendMany([m]))[0]!;
  }

  /** Chunks of 100; one result per message, same order. Ticket ids come back as `providerId` (receipts later). */
  override async sendMany(msgs: ChannelMessage[]): Promise<SendResult[]> {
    const out: SendResult[] = [];
    for (let i = 0; i < msgs.length; i += ExpoPushAdapter.CHUNK) {
      const chunk = msgs.slice(i, i + ExpoPushAdapter.CHUNK);
      let res: Response;
      try {
        res = await fetch(`${this.config.EXPO_PUSH_URL}/send`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(chunk.map((m) => this.body(m))),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        out.push(...chunk.map(() => fail(`expo: ${e instanceof Error ? e.message : String(e)}`)));
        continue;
      }
      if (!res.ok) {
        out.push(...chunk.map(() => fail(`expo: HTTP ${res.status}`, { permanent: !retryable(res.status) })));
        continue;
      }
      const tickets = ((await res.json()) as { data?: ExpoTicket[] }).data ?? [];
      chunk.forEach((_, k) => {
        const t = tickets[k];
        if (!t) out.push(fail('expo: missing ticket'));
        else if (t.status === 'ok') out.push({ ok: true, providerId: t.id });
        else {
          const code = t.details?.error ?? 'Error';
          out.push(
            fail(`expo: ${code}${t.message ? ` ${t.message}` : ''}`, {
              permanent: code !== 'MessageRateExceeded',
              invalidToken: code === 'DeviceNotRegistered',
            }),
          );
        }
      });
    }
    return out;
  }

  /** Receipts of earlier tickets (job step pushReceipts). Missing ids = not ready yet. */
  async receipts(ids: string[]): Promise<Map<string, ExpoReceipt>> {
    const out = new Map<string, ExpoReceipt>();
    for (let i = 0; i < ids.length; i += 1000) {
      const res = await fetch(`${this.config.EXPO_PUSH_URL}/getReceipts`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ ids: ids.slice(i, i + 1000) }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`expo receipts: HTTP ${res.status}`);
      const data = ((await res.json()) as { data?: Record<string, ExpoReceipt> }).data ?? {};
      for (const [k, v] of Object.entries(data)) out.set(k, v);
    }
    return out;
  }
}

// ───────────────────────────── FCM HTTP v1 ─────────────────────────────

type ServiceAccount = { project_id: string; client_email: string; private_key: string; token_uri?: string };

@Injectable()
export class FcmPushAdapter extends ChannelAdapter {
  readonly channel = 'PUSH' as const;
  readonly provider = 'FCM';
  private sa: ServiceAccount | null = null;
  private token: { value: string; until: number } | null = null;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  get configured(): boolean {
    return !!this.config.FCM_SERVICE_ACCOUNT_FILE;
  }

  private account(): ServiceAccount {
    if (!this.sa) {
      if (!this.config.FCM_SERVICE_ACCOUNT_FILE) throw new Error('FCM_SERVICE_ACCOUNT_FILE not set');
      this.sa = JSON.parse(readFileSync(this.config.FCM_SERVICE_ACCOUNT_FILE, 'utf8')) as ServiceAccount;
    }
    return this.sa;
  }

  /** OAuth2 access token from a service-account JWT (RS256), cached until 5 minutes before expiry. */
  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > Date.now()) return this.token.value;
    const sa = this.account();
    const aud = sa.token_uri ?? 'https://oauth2.googleapis.com/token';
    const now = Math.floor(Date.now() / 1000);
    const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = b64url(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud,
        iat: now,
        exp: now + 3600,
      }),
    );
    const signer = createSign('RSA-SHA256');
    signer.update(`${head}.${claims}`);
    const jwt = `${head}.${claims}.${b64url(signer.sign(sa.private_key))}`;
    const res = await fetch(aud, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`fcm token: HTTP ${res.status}`);
    const t = (await res.json()) as { access_token: string; expires_in?: number };
    this.token = { value: t.access_token, until: Date.now() + ((t.expires_in ?? 3600) - 300) * 1000 };
    return t.access_token;
  }

  async send(m: ChannelMessage): Promise<SendResult> {
    let token: string;
    try {
      token = await this.accessToken();
    } catch (e) {
      return fail(`fcm: ${e instanceof Error ? e.message : String(e)}`);
    }
    const hint = m.data?.kind === 'hint';
    const message = {
      token: m.to,
      ...(hint ? {} : { notification: { title: m.title, body: m.body } }),
      data: fcmData(m.data),
      android: { priority: m.urgent || hint ? 'HIGH' : 'NORMAL' },
    };
    let res: Response;
    try {
      res = await fetch(`${this.config.FCM_BASE_URL}/v1/projects/${this.account().project_id}/messages:send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ message }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      return fail(`fcm: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (res.ok) return { ok: true, providerId: ((await res.json()) as { name?: string }).name };
    const err = (
      (await res.json().catch(() => ({}))) as {
        error?: {
          status?: string;
          details?: { errorCode?: string; fieldViolations?: { field?: string }[] }[];
        };
      }
    ).error;
    const code = err?.details?.find((d) => d.errorCode)?.errorCode ?? err?.status ?? `HTTP ${res.status}`;
    if (res.status === 401) this.token = null;
    // review M3: INVALID_ARGUMENT is also a malformed / oversized message — the token is dropped only when the
    // field violation names it; otherwise the delivery fails for good and the token stays
    const tokenField = (err?.details ?? []).some((d) =>
      (d.fieldViolations ?? []).some((f) => f.field === 'message.token'),
    );
    const invalid = code === 'UNREGISTERED' || (res.status === 400 && code === 'INVALID_ARGUMENT' && tokenField);
    return fail(`fcm: ${code}`, {
      invalidToken: invalid,
      permanent: invalid || code === 'INVALID_ARGUMENT' || (!retryable(res.status) && res.status !== 401),
    });
  }
}

// ───────────────────────────── APNs (token auth, HTTP/2) ─────────────────────────────

@Injectable()
export class ApnsPushAdapter extends ChannelAdapter implements OnModuleDestroy {
  readonly channel = 'PUSH' as const;
  readonly provider = 'APNS';
  private jwt: { value: string; until: number } | null = null;
  private session: ClientHttp2Session | null = null;
  private readonly log = new Logger('ApnsPushAdapter');

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {
    super();
  }

  get configured(): boolean {
    return !!(this.config.APNS_KEY_FILE && this.config.APNS_KEY_ID && this.config.APNS_TEAM_ID);
  }

  /** ES256 provider token, refreshed every 50 minutes (Apple: between 20 and 60). */
  private token(): string {
    if (this.jwt && this.jwt.until > Date.now()) return this.jwt.value;
    const key = readFileSync(this.config.APNS_KEY_FILE!, 'utf8');
    const head = b64url(JSON.stringify({ alg: 'ES256', kid: this.config.APNS_KEY_ID }));
    const claims = b64url(JSON.stringify({ iss: this.config.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) }));
    const sig = edSign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
    this.jwt = { value: `${head}.${claims}.${b64url(sig)}`, until: Date.now() + 50 * 60_000 };
    return this.jwt.value;
  }

  private client(): ClientHttp2Session {
    if (!this.session || this.session.closed || this.session.destroyed) {
      this.session = connect(this.config.APNS_HOST);
      this.session.on('error', (e: Error) => this.log.warn({ err: e.message }, 'apns session error'));
      this.session.unref();
    }
    return this.session;
  }

  close(): void {
    this.session?.close();
    this.session = null;
  }

  /** review L4: the HTTP/2 session is closed on shutdown */
  onModuleDestroy(): void {
    this.close();
  }

  /** review L4: a timed-out request drops the session (a dead connection must not cost 15 s per message) */
  private drop(): void {
    this.session?.destroy();
    this.session = null;
  }

  send(m: ChannelMessage): Promise<SendResult> {
    if (!this.configured) return Promise.resolve(fail('apns: not configured', { permanent: true }));
    const hint = m.data?.kind === 'hint';
    const body = JSON.stringify({
      aps: hint
        ? { 'content-available': 1 }
        : { alert: { title: m.title, body: m.body }, sound: 'default', 'mutable-content': 1 },
      ...apnsData(m.data),
    });
    return new Promise<SendResult>((resolve) => {
      let req;
      try {
        req = this.client().request({
          [h2.HTTP2_HEADER_METHOD]: 'POST',
          [h2.HTTP2_HEADER_PATH]: `/3/device/${encodeURIComponent(m.to)}`,
          authorization: `bearer ${this.token()}`,
          'apns-topic': this.config.APNS_TOPIC ?? '',
          'apns-push-type': hint ? 'background' : 'alert',
          'apns-priority': hint ? '5' : '10',
          'content-type': 'application/json',
        });
      } catch (e) {
        resolve(fail(`apns: ${e instanceof Error ? e.message : String(e)}`));
        return;
      }
      let status = 0;
      let id: string | undefined;
      let raw = '';
      req.setTimeout(15_000, () => {
        req.close(h2.NGHTTP2_CANCEL);
        this.drop();
      });
      req.on('response', (h) => {
        status = Number(h[h2.HTTP2_HEADER_STATUS]);
        id = h['apns-id'] as string | undefined;
      });
      req.setEncoding('utf8');
      req.on('data', (c: string) => (raw += c));
      req.on('error', (e: Error) => resolve(fail(`apns: ${e.message}`)));
      req.on('close', () => {
        if (status === 200) return resolve({ ok: true, providerId: id });
        if (!status) return resolve(fail('apns: no response'));
        let reason = `HTTP ${status}`;
        try {
          reason = (JSON.parse(raw) as { reason?: string }).reason ?? reason;
        } catch {
          /* empty body */
        }
        if (status === 403 && reason === 'ExpiredProviderToken') this.jwt = null;
        const invalid = status === 410 || reason === 'BadDeviceToken' || reason === 'Unregistered';
        resolve(
          fail(`apns: ${reason}`, {
            invalidToken: invalid,
            permanent: invalid || (!retryable(status) && reason !== 'ExpiredProviderToken'),
          }),
        );
      });
      req.end(body);
    });
  }
}

// ───────────────────────────── router ─────────────────────────────

/**
 * The PUSH channel of the registry. mock (default): every message → mock adapter (provider MOCK_PUSH, as Phase 9).
 * expo: EXPO tokens → Expo. native: FCM tokens → FCM, APNS tokens → APNs. MOCK tokens → mock in every mode; any
 * other token / mode pair → permanent failure (`UNSUPPORTED_TOKEN_PROVIDER`), never silently dropped.
 */
@Injectable()
export class PushRouter extends ChannelAdapter {
  readonly channel = 'PUSH' as const;
  readonly configured = true;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    readonly mock: MockPushAdapter,
    readonly expo: ExpoPushAdapter,
    readonly fcm: FcmPushAdapter,
    readonly apns: ApnsPushAdapter,
  ) {
    super();
  }

  get provider(): string {
    return { mock: 'MOCK_PUSH', expo: 'EXPO', native: 'NATIVE' }[this.config.PUSH_PROVIDER];
  }

  /** Adapter for a token of `tokenProvider` (FCM / APNS / EXPO / MOCK) under the configured mode. */
  adapterFor(tokenProvider: string | undefined): ChannelAdapter | null {
    const mode = this.config.PUSH_PROVIDER;
    if (mode === 'mock' || tokenProvider === 'MOCK') return this.mock;
    if (mode === 'expo') return tokenProvider === 'EXPO' ? this.expo : null;
    if (tokenProvider === 'FCM') return this.fcm;
    if (tokenProvider === 'APNS') return this.apns;
    return null;
  }

  send(m: ChannelMessage): Promise<SendResult> {
    const a = this.adapterFor(m.pushProvider);
    if (!a) return Promise.resolve(fail(`UNSUPPORTED_TOKEN_PROVIDER ${m.pushProvider ?? ''}`, { permanent: true }));
    return a.send(m);
  }

  /**
   * Review H1: one batch per adapter (Expo: requests of 100; FCM / APNs: bounded concurrency), the adapters in
   * parallel — a slow provider delays only its own messages. One result per message, same order.
   */
  override async sendMany(msgs: ChannelMessage[]): Promise<SendResult[]> {
    const out = new Array<SendResult>(msgs.length);
    const groups = new Map<ChannelAdapter, number[]>();
    msgs.forEach((m, i) => {
      const a = this.adapterFor(m.pushProvider);
      if (!a) out[i] = fail(`UNSUPPORTED_TOKEN_PROVIDER ${m.pushProvider ?? ''}`, { permanent: true });
      else groups.set(a, [...(groups.get(a) ?? []), i]);
    });
    await Promise.all(
      [...groups].map(async ([a, idx]) => {
        let rs: SendResult[];
        try {
          rs = await a.sendMany(idx.map((i) => msgs[i]!));
        } catch (e) {
          rs = idx.map(() => fail(`${a.provider}: ${e instanceof Error ? e.message : String(e)}`));
        }
        idx.forEach((i, k) => (out[i] = rs[k] ?? fail(`${a.provider}: missing result`)));
      }),
    );
    return out;
  }
}
