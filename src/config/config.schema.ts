import { isIP } from 'node:net';
import { z } from 'zod';
import { DEFAULT_YEAR_RANGE } from '../common/date-range.js';

const secret = z.string().min(32, 'must be at least 32 characters');
/** Placeholder markers from .env.example — never acceptable as a production secret. */
const PLACEHOLDER_MARKERS = ['replace-with', 'change-me'];
const isPlaceholder = (v: string) => PLACEHOLDER_MARKERS.some((m) => v.toLowerCase().includes(m));

/**
 * Express `trust proxy`: `false` (default — req.ip is the socket address; X-Forwarded-For is ignored), a hop count
 * (`1` = one reverse proxy in front), or a comma list of trusted proxy addresses / CIDRs / express keywords.
 */
const PROXY_KEYWORDS = ['loopback', 'linklocal', 'uniquelocal'];
export type TrustProxy = false | number | string[];
const trustProxy = z
  .string()
  .trim()
  .default('false')
  .transform((v, ctx): TrustProxy => {
    if (v === '' || v === 'false' || v === '0') return false;
    if (/^\d+$/.test(v)) return Number(v);
    const items = v
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
    for (const item of items) {
      const [addr, prefix, extra] = item.split('/');
      const okPrefix = prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= 128);
      if (!(PROXY_KEYWORDS.includes(item) || (isIP(addr ?? '') && okPrefix && extra === undefined))) {
        ctx.addIssue({
          code: 'custom',
          message: 'expected false, a hop count, or a comma list of IPs / CIDRs / loopback|linklocal|uniquelocal',
        });
        return z.NEVER;
      }
    }
    return items;
  });

const bool = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

export const ConfigSchema = z
  .object({
    /**
     * Required, no default: dev-only features (fixed OTP, console SMS / e-mail adapters, dev seeds) are only ever
     * enabled when the environment is explicitly `development` or `test`.
     */
    NODE_ENV: z.enum(['development', 'test', 'production']),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
    DATABASE_URL: z.url(),
    /**
     * Connections of this instance (instances × DB_POOL_MAX stays below max_connections of PostgreSQL) and how long a
     * request waits for a free one before it answers 503.
     */
    DB_POOL_MAX: z.coerce.number().int().min(2).max(200).default(20),
    DB_POOL_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(3_000),
    /**
     * Age of the oldest open write transaction of the database server from which it is logged, and from which the log
     * line carries `alert: true` (it holds back the pull of every phone). 0 = not measured.
     */
    DB_WRITE_TX_WARN_SECONDS: z.coerce.number().int().min(0).max(86_400).default(30),
    DB_WRITE_TX_ALERT_SECONDS: z.coerce.number().int().min(1).max(86_400).default(120),
    /** A second connection inside a transaction: `strict` = error (default in tests), `warn` = logged (default elsewhere). */
    DB_TX_GUARD: z.enum(['strict', 'warn']).optional(),
    JWT_ACCESS_SECRET: secret,
    JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(180).default(30),
    /** Separate signing secret for the platform (Super Admin) boundary — must differ from JWT_ACCESS_SECRET. */
    PLATFORM_JWT_ACCESS_SECRET: secret,
    PLATFORM_REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
    PLATFORM_RESET_TOKEN_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
    /** Validity of the set-password link sent when a Super Admin creates a platform user (close-out E1). */
    PLATFORM_INVITE_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(72),
    /**
     * Cards of dashboards and answers of /kpis, calendar and map calculated at once, per person and on this instance
     * (never more than half of DB_POOL_MAX). More wait without a connection: how long at most (the web gives a request
     * up after 15 seconds, the phone after 20: waiting and calculating must fit into that), and how many of one person;
     * then 429. The people of one organization together never have the last place.
     */
    CARD_RUNS_PER_PERSON: z.coerce.number().int().min(1).max(50).default(4),
    CARD_RUNS_MAX: z.coerce.number().int().min(1).max(100).default(8),
    CARD_WAIT_MS: z.coerce.number().int().min(100).max(60_000).default(8_000),
    CARD_WAITING_PER_PERSON: z.coerce.number().int().min(1).max(500).default(40),
    /** Longest single query of a standard report on the screen (PHASE11_CONTRACT §4.1); above it 503 REPORT_TIMEOUT */
    REPORT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
    /**
     * Standard reports that run at once, per person and on this instance (keep it well below DB_POOL_MAX); more → 429.
     * The people of one organization together never have the last place.
     */
    REPORT_RUNS_PER_PERSON: z.coerce.number().int().min(1).max(50).default(2),
    REPORT_RUNS_MAX: z.coerce.number().int().min(1).max(200).default(8),
    /** Maximum rows of one CSV export (close-out E8); above → 400 VALIDATION_FAILED TOO_MANY_ROWS. */
    EXPORT_MAX_ROWS: z.coerce.number().int().min(1).max(100_000).default(10_000),
    /** Exports as background jobs (Phase 11 §6.4): rows, file size and running time of one job. */
    EXPORT_JOB_MAX_ROWS: z.coerce.number().int().min(1).max(20_000_000).default(2_000_000),
    /** Rows of a PDF: made to be read and printed. */
    EXPORT_PDF_MAX_ROWS: z.coerce.number().int().min(1).max(100_000).default(10_000),
    EXPORT_JOB_MAX_BYTES: z.coerce
      .number()
      .int()
      .min(1024)
      .max(2 ** 32)
      .default(2 ** 30),
    /**
     * Most people, customers and nodes one file may be about: their ids are kept in memory while it is made, and stored
     * for the check at the download. 100 000 fit into a process of 128 MB, 250 000 do not.
     */
    EXPORT_JOB_MAX_SUBJECTS: z.coerce.number().int().min(1).max(100_000).default(100_000),
    EXPORT_JOB_MAX_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
    /**
     * A file of a report whose data is still being prepared (REPORT_BUILDING) waits in the queue at most this long, then
     * ends FAILED. The first fill after an update takes about 5 hours for a very large organization (§13.B7b).
     */
    EXPORT_REPORT_WAIT_HOURS: z.coerce.number().int().min(1).max(72).default(12),
    /** Export jobs this instance runs at once; 0 = none (another instance runs them). Needs JOBS_ENABLED. */
    EXPORT_WORKERS: z.coerce.number().int().min(0).max(16).default(2),
    /**
     * KPI facts job (Phase 11 §2.6): goal of one write transaction of the facts and period steps; the chunk (person-days,
     * or people of a period block) adapts to it between the lower and the upper limit; at most 5 000, so one chunk
     * stays a short transaction even with a generous goal (review should).
     */
    FACTS_TX_GOAL_MS: z.coerce.number().int().min(50).max(10_000).default(500),
    FACTS_CHUNK_MIN: z.coerce.number().int().min(1).max(5_000).default(20),
    FACTS_CHUNK_MAX: z.coerce.number().int().min(1).max(5_000).default(2_000),
    /** Temporary files of running exports (private to the server, deleted after each attempt). */
    EXPORT_SPOOL_DIR: z.string().min(1).default('.local/export-spool'),
    /** Base URL of the admin web used in password-reset e-mails. */
    PLATFORM_WEB_URL: z.url().default('http://localhost:5173'),
    EMAIL_PROVIDER: z.enum(['console']).default('console'),
    EMAIL_FROM: z.string().default('Beatplan <no-reply@beatplan.local>'),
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
    /**
     * Custom-domain ownership check (S-M5): `dns` = DNS TXT lookup of _beatplan-verify.<domain>; `mock` (dev / test
     * default) verifies everything except *.invalid. Production refuses `mock`.
     */
    DOMAIN_VERIFIER: z.enum(['mock', 'dns']).optional(),
    SYNC_CURSOR_SECRET: secret,
    SYNC_CURSOR_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
    SYNC_PULL_PAGE_SIZE: z.coerce.number().int().min(10).max(1000).default(200),
    /** Rows newer than now - lag are held back one pull so slow concurrent commits are never skipped. */
    SYNC_PULL_SAFETY_LAG_MS: z.coerce.number().int().min(0).max(60_000).default(2000),
    SYNC_OFFLINE_THRESHOLD_SECONDS: z.coerce.number().int().min(30).default(300),
    /**
     * §4.2d (B6d): a reload of a dataset whose record shape changed is spread over this many hours, each person at a time
     * of its own after the moment the migration wrote; 0 = at once.
     */
    SYNC_RESHAPE_SPREAD_HOURS: z.coerce
      .number()
      .int()
      .min(0)
      .max(24 * 14)
      .default(24),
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
    /** Per-IP limit of the unauthenticated auth endpoints (login, OTP, forgot / reset, logout; discover: ORG_LOOKUP_*). */
    AUTH_RATE_LIMIT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
    /**
     * AUTH_RATE_LIMIT_MAX counts per IP + organization code + identifier (mobile / e-mail): one person's guesses are
     * limited without blocking everybody behind the same IP (office NAT, local development). This separate, higher
     * ceiling still bounds everything one IP sends to the auth endpoints (same TTL).
     */
    AUTH_IP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(200),
    /**
     * Organization lookup before sign-in (/auth/discover): per IP + organization code (or e-mail domain), separate from
     * the sign-in buckets above (2026-12-17).
     */
    ORG_LOOKUP_RATE_LIMIT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    ORG_LOOKUP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
    /** Per-IP ceiling over all organization lookups in the same TTL, whatever the code / domain (SEC2-M3). */
    ORG_LOOKUP_IP_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(60),
    /** Looser per-IP limit for /auth/refresh and /platform/auth/refresh (many users behind one NAT refresh often). */
    REFRESH_RATE_LIMIT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    REFRESH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
    /** Per session + IP limit of scope-probing searches (duplicate check, security review H1). */
    PROBE_RATE_LIMIT_TTL_SECONDS: z.coerce.number().int().positive().default(60),
    PROBE_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
    /**
     * A refresh token presented again within this many seconds of its first use, while the token it produced was never
     * used, is treated as a retried lost response (new sibling pair) instead of token theft (contract C5).
     */
    REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(300).default(30),
    /** Max password-reset OTPs per user per 24 h (silently not sent beyond; no enumeration). */
    PASSWORD_RESET_MAX_PER_DAY: z.coerce.number().int().min(1).max(50).default(5),
    TRUST_PROXY: trustProxy,
    SWAGGER_ENABLED: bool,
    /** Swagger UI in production needs this explicit second switch (the API description is not public by default). */
    SWAGGER_ALLOW_IN_PRODUCTION: bool,
    APP_VERSION_CACHE_SECONDS: z.coerce.number().int().min(0).max(600).default(15),
    /**
     * In-process scheduler of the nightly jobs (renewal reminders, subscription expiry, usage metering). Unset = on,
     * except NODE_ENV=test. Turn off on all but one instance until jobs move to BullMQ (GAPS).
     */
    JOBS_ENABLED: z
      .enum(['true', 'false', '1', '0'])
      .optional()
      .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
    /** Time zone of the job schedule (daily run times). */
    JOBS_TIMEZONE: z.string().default('Asia/Kolkata'),
    /**
     * Calendar years a date or date-time may carry on input (web, phone, imports, form answers): a year still being
     * typed (0027) or one digit too many is a field error. Stored values outside it stay readable.
     */
    DATE_MIN_YEAR: z.coerce.number().int().min(1).max(9999).default(DEFAULT_YEAR_RANGE.minYear),
    DATE_MAX_YEAR: z.coerce.number().int().min(1).max(9999).default(DEFAULT_YEAR_RANGE.maxYear),
    /** How often the scheduler checks for due jobs. */
    JOBS_TICK_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
    /**
     * Test / demo only: lets a manual job run (POST /platform/jobs/:key/run) use a business date AFTER today, to
     * simulate future period ends. Default off (asOf > today → 400); refused in production.
     */
    JOBS_ALLOW_FUTURE_AS_OF: bool,
    /**
     * Phase 9 files (PHASE9_CONTRACT §1): `local` (default) keeps objects under STORAGE_LOCAL_DIR and serves short-lived
     * HMAC links at /api/v1/files/blob/:token; `s3` uses S3 / MinIO presigned URLs (S3_* below).
     */
    STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_DIR: z.string().default('.local/files'),
    /** Signing key of local blob links; unset = derived from JWT_ACCESS_SECRET (separate HMAC domain). */
    FILES_SIGNING_SECRET: secret.optional(),
    /** Key of the hashes in client_requests; unset = derived from JWT_ACCESS_SECRET. May change at any time. */
    CLIENT_REQUEST_HASH_SECRET: secret.optional(),
    /**
     * Prefix of local blob links. Links handed to clients are ALWAYS absolute (simulator H2: a phone cannot resolve a
     * relative upload URL): an absolute value is used as is; a path (default `/api/v1`) is joined to API_PUBLIC_URL,
     * else — outside production — to the origin of the request (scheme + Host), else http://localhost:PORT.
     */
    FILES_PUBLIC_BASE_URL: z
      .string()
      .default('/api/v1')
      .refine((v) => v.startsWith('/') || /^https?:\/\/[^\s/]+(\/.*)?$/.test(v), 'an absolute http(s) URL or a path'),
    /** Public origin of this API as clients reach it (e.g. https://api.example.com, http://192.168.1.20:3000). */
    API_PUBLIC_URL: z
      .url({ protocol: /^https?$/ })
      .optional()
      .transform((v) => v?.replace(/\/+$/, '')),
    S3_ENDPOINT: z.string().optional(),
    S3_REGION: z.string().default('us-east-1'),
    S3_BUCKET: z.string().optional(),
    S3_ACCESS_KEY: z.string().optional(),
    S3_SECRET_KEY: z.string().optional(),
    /** Phase 9 outbox dispatcher (in-process worker): poll interval; runs when jobsEnabled() (unset = on, test = off). */
    OUTBOX_POLL_MS: z.coerce.number().int().min(200).max(60_000).default(2000),
    /** Google Roads: mock (recorded line, contacts nobody) or google (key set by the Super Admin). */
    ROADS_PROVIDER: z.enum(['mock', 'google']).default('mock'),
    /** Seals the map keys in the database; required in production, else derived from JWT_ACCESS_SECRET. Changing it: enter the keys again. */
    MAP_KEYS_SECRET: secret.optional(),
    /**
     * Phase 10 (PHASE10_CONTRACT §7.5, D-2): push transport. mock (default; recording adapter), expo (Expo push API —
     * EXPO tokens), native (FCM for FCM tokens, APNs for APNS tokens). MOCK tokens always go to the mock adapter.
     */
    PUSH_PROVIDER: z.enum(['mock', 'expo', 'native']).default('mock'),
    EXPO_PUSH_URL: z.url().default('https://exp.host/--/api/v2/push'),
    /** optional Expo "enhanced push security" access token */
    EXPO_ACCESS_TOKEN: z.string().optional(),
    /** FCM HTTP v1: path of the service-account JSON (owner file, never committed) */
    FCM_SERVICE_ACCOUNT_FILE: z.string().optional(),
    FCM_BASE_URL: z.url().default('https://fcm.googleapis.com'),
    /** APNs token auth (.p8 key file path + key id + team id + bundle id topic) */
    APNS_KEY_FILE: z.string().optional(),
    APNS_KEY_ID: z.string().optional(),
    APNS_TEAM_ID: z.string().optional(),
    APNS_TOPIC: z.string().optional(),
    /** https://api.push.apple.com (production) | https://api.sandbox.push.apple.com (development builds) */
    APNS_HOST: z.url().default('https://api.push.apple.com'),
  })
  .superRefine((c, ctx) => {
    if (c.DATE_MIN_YEAR > c.DATE_MAX_YEAR)
      ctx.addIssue({ code: 'custom', path: ['DATE_MAX_YEAR'], message: 'must not be before DATE_MIN_YEAR' });
    if (c.PLATFORM_JWT_ACCESS_SECRET === c.JWT_ACCESS_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['PLATFORM_JWT_ACCESS_SECRET'],
        message: 'must differ from JWT_ACCESS_SECRET (separate platform boundary)',
      });
    }
    if (c.STORAGE_DRIVER === 's3') {
      for (const key of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const) {
        if (!c[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'required when STORAGE_DRIVER=s3' });
      }
    }
    // Phase 10: a selected real push transport needs its keys (FCM and / or APNs for native)
    if (c.PUSH_PROVIDER === 'native' && !c.FCM_SERVICE_ACCOUNT_FILE && !c.APNS_KEY_FILE)
      ctx.addIssue({
        code: 'custom',
        path: ['PUSH_PROVIDER'],
        message: 'native push needs FCM_SERVICE_ACCOUNT_FILE and / or APNS_KEY_FILE',
      });
    if (c.APNS_KEY_FILE)
      for (const key of ['APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_TOPIC'] as const)
        if (!c[key]) ctx.addIssue({ code: 'custom', path: [key], message: 'required with APNS_KEY_FILE' });
    if (c.NODE_ENV === 'production') {
      if (!c.MAP_KEYS_SECRET)
        ctx.addIssue({
          code: 'custom',
          path: ['MAP_KEYS_SECRET'],
          message: 'required in production (else a new JWT secret makes every stored map key unreadable)',
        });
      if (c.JOBS_ALLOW_FUTURE_AS_OF) {
        ctx.addIssue({ code: 'custom', path: ['JOBS_ALLOW_FUTURE_AS_OF'], message: 'forbidden in production' });
      }
      if (c.EMAIL_PROVIDER === 'console') {
        ctx.addIssue({ code: 'custom', path: ['EMAIL_PROVIDER'], message: 'console e-mail adapter is dev-only' });
      }
      if (c.OTP_DEV_FIXED_CODE) {
        ctx.addIssue({ code: 'custom', path: ['OTP_DEV_FIXED_CODE'], message: 'forbidden in production' });
      }
      // The console NotificationAdapter (renewal reminders, invitations) is e-mail: it is covered by EMAIL_PROVIDER.
      if (c.DOMAIN_VERIFIER !== 'dns') {
        ctx.addIssue({
          code: 'custom',
          path: ['DOMAIN_VERIFIER'],
          message: 'mock domain verifier is dev-only (set dns)',
        });
      }
      if (c.SMS_PROVIDER === 'console') {
        ctx.addIssue({ code: 'custom', path: ['SMS_PROVIDER'], message: 'console SMS adapter is dev-only' });
      }
      if (c.STORAGE_DRIVER === 'local' && c.FILES_PUBLIC_BASE_URL.startsWith('/') && !c.API_PUBLIC_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['API_PUBLIC_URL'],
          message:
            'required in production with STORAGE_DRIVER=local (absolute file links), or set an absolute FILES_PUBLIC_BASE_URL',
        });
      }
      if (c.CORS_ORIGINS.includes('*')) {
        ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'wildcard CORS forbidden in production' });
      }
      for (const key of [
        'JWT_ACCESS_SECRET',
        'PLATFORM_JWT_ACCESS_SECRET',
        'OTP_PEPPER',
        'SYNC_CURSOR_SECRET',
        'DATABASE_URL',
      ] as const) {
        if (isPlaceholder(c[key])) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'placeholder value from .env.example in production' });
        }
      }
      for (const key of [
        'MAP_KEYS_SECRET',
        'EXPO_ACCESS_TOKEN',
        'FCM_SERVICE_ACCOUNT_FILE',
        'APNS_KEY_FILE',
        'APNS_KEY_ID',
        'APNS_TEAM_ID',
        'APNS_TOPIC',
      ] as const) {
        const v = c[key];
        if (v && isPlaceholder(v))
          ctx.addIssue({ code: 'custom', path: [key], message: 'placeholder value from .env.example in production' });
      }
      // security audit L6: real push transports only, over https (bearer tokens / provider keys never in clear)
      if (c.PUSH_PROVIDER === 'mock')
        ctx.addIssue({
          code: 'custom',
          path: ['PUSH_PROVIDER'],
          message: 'mock push forbidden in production (pushes would be marked SENT but never leave): expo or native',
        });
      for (const key of ['EXPO_PUSH_URL', 'FCM_BASE_URL', 'APNS_HOST'] as const)
        if (!c[key].startsWith('https://'))
          ctx.addIssue({ code: 'custom', path: [key], message: 'must be https:// in production' });
      if (c.SWAGGER_ENABLED && !c.SWAGGER_ALLOW_IN_PRODUCTION) {
        ctx.addIssue({
          code: 'custom',
          path: ['SWAGGER_ENABLED'],
          message: 'Swagger UI in production requires SWAGGER_ALLOW_IN_PRODUCTION=true',
        });
      }
    }
  });

export type AppConfig = z.infer<typeof ConfigSchema>;

const SAFE_ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$|^https?:\/\/\[[0-9A-Fa-f:.]+\](:\d{1,5})?$/;

/**
 * Absolute prefix of local blob links (simulator H2). `requestOrigin` (scheme + Host of the current request) is used
 * only outside production and only when neither FILES_PUBLIC_BASE_URL nor API_PUBLIC_URL is absolute.
 */
export function filesPublicBase(
  c: Pick<AppConfig, 'FILES_PUBLIC_BASE_URL' | 'API_PUBLIC_URL' | 'NODE_ENV' | 'PORT'>,
  requestOrigin?: string,
): string {
  const base = c.FILES_PUBLIC_BASE_URL.replace(/\/+$/, '');
  if (/^https?:\/\//.test(base)) return base;
  const origin =
    c.API_PUBLIC_URL ??
    (c.NODE_ENV !== 'production' && requestOrigin && SAFE_ORIGIN.test(requestOrigin) ? requestOrigin : undefined) ??
    `http://localhost:${c.PORT}`;
  return `${origin}${base}`;
}

/**
 * Background workers (job scheduler, outbox dispatcher, import runner) on this instance: JOBS_ENABLED when set,
 * otherwise on — except NODE_ENV=test (tests drive jobs directly). One helper for every worker (simulator H1: the
 * dispatcher used to stay off with JOBS_ENABLED unset while the scheduler ran).
 */
export function jobsEnabled(c: Pick<AppConfig, 'JOBS_ENABLED' | 'NODE_ENV'>): boolean {
  return c.JOBS_ENABLED ?? c.NODE_ENV !== 'test';
}

/** Validates process.env once at boot; throws with every invalid key listed (values never printed). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return parsed.data;
}
