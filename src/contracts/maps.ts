import { z } from 'zod';
import { IsoDate } from './common.js';
import { ChangeReason } from './platform-admin.js';

/** Map keys (Super Admin) and the Google Roads line of the day timeline (docs/generated/MAP_SETTINGS_CONTRACT.md). */

/** What anyone ever sees of a stored key. `readable: false` = stored, but the server secret has changed since. */
export const MapKeyState = z
  .object({ set: z.boolean(), last4: z.string().nullable(), readable: z.boolean() })
  .meta({ id: 'MapKeyState' });
const NewKey = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{20,200}$/, 'not a Google API key')
  .nullable();
const DailyLimit = z.number().int().min(1).max(100_000);

export const MapSettings = z
  .object({
    version: z.number().int(),
    webKey: MapKeyState,
    roadsKey: MapKeyState,
    /** Country whose borders and names Google uses (two letters) */
    region: z.string(),
    /** Google Roads requests per organization and day, unless the organization has its own limit */
    roadsDailyLimit: z.number().int(),
    updatedAt: z.string().nullable(),
  })
  .meta({ id: 'MapSettings' });
/** A key that is left out stays; null removes it. A stored key is never sent back. */
export const MapSettingsUpdate = z
  .object({
    version: z.number().int().min(0),
    reason: ChangeReason,
    webKey: NewKey.optional(),
    roadsKey: NewKey.optional(),
    region: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    roadsDailyLimit: DailyLimit.optional(),
  })
  .strict()
  .meta({ id: 'MapSettingsUpdate' });

const KeySource = z.enum(['OWN', 'DEFAULT', 'NONE']);
export const TenantMapSettings = z
  .object({
    version: z.number().int(),
    webKey: MapKeyState,
    roadsKey: MapKeyState,
    /** Which key the organization uses in the end */
    webKeySource: KeySource,
    roadsKeySource: KeySource,
    roadsEnabled: z.boolean(),
    roadsDailyLimit: z.number().int().nullable(),
    effectiveDailyLimit: z.number().int(),
    roadsRequestsToday: z.number().int(),
    /** Google refused the key, or its limit at Google is reached: nothing is sent for an hour. null = no problem */
    roadsProblem: z.enum(['KEY_REFUSED', 'QUOTA']).nullable(),
    roadsProblemAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
  })
  .meta({ id: 'TenantMapSettings' });
export const TenantMapSettingsUpdate = z
  .object({
    version: z.number().int().min(0),
    reason: ChangeReason,
    webKey: NewKey.optional(),
    roadsKey: NewKey.optional(),
    roadsEnabled: z.boolean().optional(),
    roadsDailyLimit: DailyLimit.nullable().optional(),
  })
  .strict()
  .meta({ id: 'TenantMapSettingsUpdate' });

/** For the signed-in web client. The key is a browser key: Google restricts it to the site's address. */
export const MapConfig = z
  .object({ provider: z.enum(['GOOGLE', 'NONE']), webKey: z.string().nullable(), region: z.string() })
  .meta({ id: 'MapConfig' });

/** UNAVAILABLE on purpose names no reason: a manager must not learn from it who declined to share the route. */
export const ROAD_PATH_STATUSES = [
  'UNAVAILABLE',
  'DAY_OPEN',
  'NO_POINTS',
  'PENDING',
  'READY',
  'FAILED',
  'LIMIT',
] as const;
export const RoadPathQuery = z.object({ userId: z.uuid(), date: IsoDate });
export const RoadPathAnswer = z
  .object({
    status: z.enum(ROAD_PATH_STATUSES),
    /** ROAD = placed on roads by Google (draw it on a Google map only); RECORDED = the recorded points as they are */
    segments: z.array(
      z.object({
        kind: z.enum(['ROAD', 'RECORDED']),
        points: z.array(z.object({ lat: z.number(), lng: z.number() })),
      }),
    ),
    /** true = made by the mock adapter, not by Google */
    simulated: z.boolean(),
  })
  .meta({ id: 'RoadPathAnswer' });

export const RouteSharingState = z
  .object({
    /** false = the organization does not use Google Roads: there is nothing to ask */
    available: z.boolean(),
    textVersion: z.string(),
    /** null = not answered for this text */
    accepted: z.boolean().nullable(),
    at: z.string().nullable(),
  })
  .meta({ id: 'RouteSharingState' });
export const RouteSharingRequest = z
  .object({
    /** P11-C82: the person this belongs to. Only compared: anybody else signed in → 409 PERSON_MISMATCH */
    forUserId: z.uuid().optional(),
    textVersion: z.string().min(1).max(40),
    accepted: z.boolean(),
    /** Phone time of the answer; a "no" given offline counts from then, a "yes" always from its receipt */
    answeredAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()
  .meta({ id: 'RouteSharingRequest' });
