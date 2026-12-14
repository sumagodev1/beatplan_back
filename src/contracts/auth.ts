import { z } from 'zod';

export const OrgCode = z
  .string()
  .trim()
  .min(2)
  .max(32)
  .regex(/^[A-Za-z0-9_-]+$/)
  .transform((s) => s.toUpperCase());

/** Indian mobile: 10 digits (country code handling is a later concern; see GAPS). */
export const Mobile = z
  .string()
  .trim()
  .regex(/^[6-9]\d{9}$/, 'Expected a 10-digit mobile number');

export const DiscoverRequest = z.object({ orgCode: OrgCode }).meta({ id: 'DiscoverRequest' });
export const DiscoverResponse = z
  .object({ tenantName: z.string(), orgCode: z.string(), loginMethods: z.array(z.string()) })
  .meta({ id: 'DiscoverResponse' });

export const OtpRequest = z.object({ orgCode: OrgCode, mobile: Mobile }).meta({ id: 'OtpRequest' });
export const OtpRequestResponse = z
  .object({ resendAfterSeconds: z.number().int(), expiresInSeconds: z.number().int() })
  .meta({ id: 'OtpRequestResponse' });

export const OtpVerifyRequest = z
  .object({ orgCode: OrgCode, mobile: Mobile, otp: z.string().regex(/^\d{4,8}$/) })
  .meta({ id: 'OtpVerifyRequest' });

export const TokenResponse = z
  .object({ accessToken: z.string(), refreshToken: z.string(), expiresIn: z.number().int() })
  .meta({ id: 'TokenResponse' });
export type TokenResponse = z.infer<typeof TokenResponse>;

export const RefreshRequest = z.object({ refreshToken: z.string().min(10).max(512) }).meta({ id: 'RefreshRequest' });
export const LogoutRequest = RefreshRequest.meta({ id: 'LogoutRequest' });
export const LogoutResponse = z.object({ loggedOut: z.literal(true) }).meta({ id: 'LogoutResponse' });

export const DeviceRegisterRequest = z
  .object({
    deviceId: z.string().trim().min(8).max(128),
    platform: z.enum(['android', 'ios']),
    model: z.string().trim().max(128).optional(),
    osVersion: z.string().trim().max(64).optional(),
    appVersion: z.string().trim().max(32).optional(),
    appBuild: z.number().int().nonnegative().optional(),
    pushToken: z.string().max(512).optional(),
  })
  .meta({ id: 'DeviceRegisterRequest' });
export type DeviceRegisterRequest = z.infer<typeof DeviceRegisterRequest>;
export const DeviceRegisterResponse = z
  .object({ deviceId: z.string(), status: z.enum(['ACTIVE', 'REVOKED', 'BLOCKED']) })
  .meta({ id: 'DeviceRegisterResponse' });
