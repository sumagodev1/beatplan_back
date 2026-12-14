import { z } from 'zod';

const secret = z.string().min(32, 'must be at least 32 characters');
const bool = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

export const ConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    DATABASE_URL: z.url(),
    JWT_ACCESS_SECRET: secret,
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(180).default(30),
    OTP_PEPPER: secret,
    OTP_TTL_SECONDS: z.coerce.number().int().min(60).max(1800).default(300),
    OTP_RESEND_SECONDS: z.coerce.number().int().min(0).max(600).default(30),
    /** Max OTP requests per user per 15 minutes. */
    OTP_MAX_PER_WINDOW: z.coerce.number().int().min(1).max(100).default(5),
    OTP_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
    OTP_DEV_FIXED_CODE: z
      .string()
      .regex(/^\d{6}$/)
      .optional()
      .or(z.literal('').transform(() => undefined)),
    SMS_PROVIDER: z.enum(['console']).default('console'),
    SYNC_CURSOR_SECRET: secret,
    SYNC_CURSOR_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    SYNC_PULL_PAGE_SIZE: z.coerce.number().int().min(10).max(1000).default(200),
    /** Rows newer than now - lag are held back one pull so slow concurrent commits are never skipped. */
    SYNC_PULL_SAFETY_LAG_MS: z.coerce.number().int().min(0).max(60_000).default(2000),
    SYNC_OFFLINE_THRESHOLD_SECONDS: z.coerce.number().int().min(30).default(300),
    CORS_ORIGINS: z
      .string()
      .default('')
      .transform((s) =>
        s
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      ),
    RATE_LIMIT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
    SWAGGER_ENABLED: bool,
    APP_VERSION_CACHE_SECONDS: z.coerce.number().int().min(0).max(600).default(15),
  })
  .superRefine((c, ctx) => {
    if (c.NODE_ENV === 'production') {
      if (c.OTP_DEV_FIXED_CODE) {
        ctx.addIssue({ code: 'custom', path: ['OTP_DEV_FIXED_CODE'], message: 'forbidden in production' });
      }
      if (c.SMS_PROVIDER === 'console') {
        ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'console SMS adapter is dev-only' });
      }
      if (c.CORS_ORIGINS.includes('*')) {
        ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'wildcard CORS forbidden in production' });
      }
    }
  });

export type AppConfig = z.infer<typeof ConfigSchema>;

/** Validates process.env once at boot; throws with every invalid key listed (values never printed). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
