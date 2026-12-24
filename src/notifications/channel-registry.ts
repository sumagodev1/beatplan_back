import { Injectable } from '@nestjs/common';
import { type ChannelAdapter, ConsoleEmailChannel, MockSmsAdapter, MockWhatsAppAdapter } from './channels.js';
import { PushRouter } from './push/push-adapters.js';

/** Registry of the outbound adapters by channel (PUSH = the Phase 10 router over mock / Expo / FCM / APNs). */
@Injectable()
export class ChannelRegistry {
  private readonly map = new Map<string, ChannelAdapter>();
  constructor(push: PushRouter, email: ConsoleEmailChannel, sms: MockSmsAdapter, wa: MockWhatsAppAdapter) {
    for (const a of [push, email, sms, wa]) this.map.set(a.channel, a);
  }
  get(channel: string): ChannelAdapter | undefined {
    return this.map.get(channel);
  }
  all(): ChannelAdapter[] {
    return [...this.map.values()];
  }
}
