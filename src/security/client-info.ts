import type { Request } from 'express';
import type { LoginChannel } from '../contracts/auth.js';
import { requestChannel } from './channels.js';

export type ClientInfo = {
  ip: string | null;
  userAgent: string | null;
  channel: LoginChannel;
  /** X-Device-Id (installation id), mobile only */
  deviceKey: string | null;
  /** android / ios / web */
  platform: 'android' | 'ios' | 'web';
};

export function clientInfo(req: Request): ClientInfo {
  const header = req.header('x-app-platform');
  const channel = requestChannel(header);
  const p = (header ?? '').trim().toLowerCase();
  const deviceKey = req.header('x-device-id')?.trim();
  return {
    ip: req.ip ?? null,
    userAgent: req.header('user-agent')?.slice(0, 512) ?? null,
    channel,
    deviceKey: channel === 'MOBILE' && deviceKey ? deviceKey.slice(0, 128) : null,
    platform: p === 'android' || p === 'ios' ? p : 'web',
  };
}

/** Login history never stores a full mobile number or e-mail. */
export function maskIdentifier(identifier: string): string {
  const v = identifier.trim();
  const at = v.indexOf('@');
  if (at > 0) return `${v.slice(0, 1)}***${v.slice(at)}`;
  if (/^\d{6,}$/.test(v)) return `${'*'.repeat(v.length - 4)}${v.slice(-4)}`;
  return v.length <= 3 ? '***' : `${v.slice(0, 2)}***${v.slice(-1)}`;
}
