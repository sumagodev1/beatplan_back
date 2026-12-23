import { Injectable, Logger } from '@nestjs/common';
import type { PushData } from './push/push-adapters.js';

export type ChannelMessage = {
  tenantId: string;
  deliveryId: string;
  userId: string;
  channel: 'PUSH' | 'EMAIL' | 'SMS' | 'WHATSAPP';
  /** push token / e-mail / phone number (never logged unmasked) */
  to: string;
  pushProvider?: string;
  title: string;
  body: string;
  link: { route: string; params: Record<string, string> } | null;
  urgent: boolean;
  templateKey: string;
  /** Phase 10 (§7.5): push `data` (version 1); `kind: hint` = silent refresh hint */
  data?: PushData;
};
export type SendResult =
  { ok: true; providerId?: string } | { ok: false; error: string; permanent?: boolean; invalidToken?: boolean };

/**
 * Security audit L2: provider texts may quote the device token (Expo: `"ExponentPushToken[…]" is not a registered …`).
 * Every error stored or logged goes through this; tokens are encrypted everywhere else.
 */
export function maskSecrets(text: string): string {
  return text
    .replace(/Expo(?:nent)?PushToken\[[^\]]*\]/g, 'ExponentPushToken[…]')
    .replace(/\b[A-Za-z0-9_-]{20,}:[A-Za-z0-9_-]{60,}\b/g, '[token]')
    .replace(/\b[0-9a-fA-F]{64}\b/g, '[token]');
}

/** Runs `fn` over `items` with at most `limit` in flight; results in input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

/** In-flight messages per adapter when it has no batch API (FCM / APNs / e-mail / SMS). */
export const SEND_CONCURRENCY = 8;

/** Port of an outbound channel (PHASE9 §2). Real providers (FCM / APNS, SMTP, SMS, WhatsApp) are owner keys (GAPS). */
export abstract class ChannelAdapter {
  abstract readonly channel: ChannelMessage['channel'];
  abstract readonly provider: string;
  /** keys present (mock adapters are always configured) */
  abstract readonly configured: boolean;
  abstract send(m: ChannelMessage): Promise<SendResult>;
  /**
   * Several messages, one result per message in the same order (review H1). Default: `send` with bounded concurrency;
   * a thrown error becomes a retryable failure of that message only.
   */
  sendMany(msgs: ChannelMessage[]): Promise<SendResult[]> {
    return mapLimit(msgs, SEND_CONCURRENCY, (m) =>
      this.send(m).catch((e: unknown): SendResult => ({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      })),
    );
  }
}

/**
 * Recording mock (tests + dev): keeps the last 500 messages; `failNext(n)` / `failAlways` make it fail (retry / DEAD
 * tests); tokens starting with `invalid-` answer "invalid token" (token invalidation, S04-811).
 */
abstract class RecordingAdapter extends ChannelAdapter {
  readonly configured = true;
  readonly sent: ChannelMessage[] = [];
  private failures = 0;
  failAlways = false;
  failNext(n: number): void {
    this.failures = n;
  }
  reset(): void {
    this.sent.length = 0;
    this.failures = 0;
    this.failAlways = false;
  }
  send(m: ChannelMessage): Promise<SendResult> {
    if (this.failAlways || this.failures > 0) {
      if (this.failures > 0) this.failures--;
      return Promise.resolve({ ok: false, error: `${this.provider}: simulated provider failure` });
    }
    if (m.to.startsWith('invalid-'))
      return Promise.resolve({ ok: false, error: 'invalid token', permanent: true, invalidToken: true });
    this.sent.push(m);
    if (this.sent.length > 500) this.sent.shift();
    return Promise.resolve({ ok: true, providerId: `mock-${m.deliveryId}` });
  }
}

@Injectable()
export class MockPushAdapter extends RecordingAdapter {
  readonly channel = 'PUSH' as const;
  readonly provider = 'MOCK_PUSH';
}
@Injectable()
export class MockSmsAdapter extends RecordingAdapter {
  readonly channel = 'SMS' as const;
  readonly provider = 'MOCK_SMS';
}
@Injectable()
export class MockWhatsAppAdapter extends RecordingAdapter {
  readonly channel = 'WHATSAPP' as const;
  readonly provider = 'MOCK_WHATSAPP';
}
/** Dev e-mail: logs subject + masked address (Mailpit / SMTP adapter behind the same port when configured). */
@Injectable()
export class ConsoleEmailChannel extends RecordingAdapter {
  readonly channel = 'EMAIL' as const;
  readonly provider = 'CONSOLE_EMAIL';
  private readonly log = new Logger('EmailChannel');
  override async send(m: ChannelMessage): Promise<SendResult> {
    const r = await super.send(m);
    if (r.ok) this.log.debug(`e-mail ${m.templateKey} → ${m.to.slice(0, 2)}***`);
    return r;
  }
}
