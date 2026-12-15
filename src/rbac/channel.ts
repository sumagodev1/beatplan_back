import type { LoginChannel } from '../contracts/auth.js';

/** Catalogue channel of one permission (F.6). */
export type PermissionChannel = 'WEB' | 'MOBILE' | 'BOTH' | 'PLATFORM';
/** Calculated / confirmed channel of a role. NONE = no (selectable) permission yet. */
export type RoleChannel = 'WEB' | 'MOBILE' | 'BOTH' | 'NONE';

export type ChannelEntry = { channel: string; selectable?: boolean };

/**
 * F.6 login-channel calculation — ONE pure function used everywhere (roles, templates, seed checks):
 * any PLATFORM permission ⇒ WEB (always, nothing else); otherwise the union of WEB-only ⇒ web, MOBILE-only ⇒ mobile,
 * BOTH ⇒ web + mobile. Unselectable permissions (module not in the subscription) and unknown keys are ignored, so
 * they never add a channel.
 */
export function channelOf(entries: Iterable<ChannelEntry | undefined>): RoleChannel {
  let web = false;
  let mobile = false;
  for (const e of entries) {
    if (!e || e.selectable === false) continue;
    if (e.channel === 'PLATFORM') return 'WEB';
    if (e.channel === 'WEB' || e.channel === 'BOTH') web = true;
    if (e.channel === 'MOBILE' || e.channel === 'BOTH') mobile = true;
  }
  if (web && mobile) return 'BOTH';
  if (web) return 'WEB';
  if (mobile) return 'MOBILE';
  return 'NONE';
}

/** Channels a role value opens: BOTH → [WEB, MOBILE]; NONE / null / unknown → []. */
export function loginChannelsOf(channel: string | null | undefined): LoginChannel[] {
  switch (channel) {
    case 'BOTH':
      return ['WEB', 'MOBILE'];
    case 'WEB':
      return ['WEB'];
    case 'MOBILE':
      return ['MOBILE'];
    default:
      return [];
  }
}

/** Union of several role channels, in the stable order WEB, MOBILE. */
export function unionChannels(channels: Iterable<string | null | undefined>): LoginChannel[] {
  const set = new Set<LoginChannel>();
  for (const c of channels) for (const l of loginChannelsOf(c)) set.add(l);
  return (['WEB', 'MOBILE'] as const).filter((c) => set.has(c));
}

/** Does a permission's catalogue channel include the request channel? (PLATFORM never does on the tenant side.) */
export function permissionAllowsChannel(permissionChannel: string, request: LoginChannel): boolean {
  if (permissionChannel === 'BOTH') return true;
  return permissionChannel === request;
}

/**
 * Channel a role actually grants: its confirmed channel ∩ the channel its permissions calculate to NOW (F.6). A plan /
 * module change or a permission removal can only shrink what was confirmed, never widen it (widening needs the Org
 * Admin's confirmation): confirmed BOTH + only WEB permissions left ⇒ WEB.
 */
export function grantedChannel(confirmed: string | null | undefined, calculated: RoleChannel): RoleChannel {
  const c = loginChannelsOf(confirmed);
  const k = loginChannelsOf(calculated);
  const both = c.filter((x) => k.includes(x));
  if (both.length === 2) return 'BOTH';
  return both[0] ?? 'NONE';
}
