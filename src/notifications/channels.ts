import { Injectable, Logger } from '@nestjs/common';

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
};
export type SendResult =
  | { ok: true; providerId?: string }
  | { ok: false; error: string; permanent?: boolean; invalidToken?: boolean };

/** Port of an outbound channel (PHASE9 §2). Real providers (FCM / APNS, SMTP, SMS, WhatsApp) are owner keys (GAPS). */
export abstract class ChannelAdapter {
  abstract readonly channel: ChannelMessage['channel'];
  abstract readonly provider: string;
  /** keys present (mock adapters are always configured) */
  abstract readonly configured: boolean;
  abstract send(m: ChannelMessage): Promise<SendResult>;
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

/** Registry of the outbound adapters by channel. */
@Injectable()
export class ChannelRegistry {
  private readonly map = new Map<string, ChannelAdapter>();
  constructor(push: MockPushAdapter, email: ConsoleEmailChannel, sms: MockSmsAdapter, wa: MockWhatsAppAdapter) {
    for (const a of [push, email, sms, wa]) this.map.set(a.channel, a);
  }
  get(channel: string): ChannelAdapter | undefined {
    return this.map.get(channel);
  }
  all(): ChannelAdapter[] {
    return [...this.map.values()];
  }
}
