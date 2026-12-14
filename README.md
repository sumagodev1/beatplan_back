# beatplan_back — Sumago Beatplan API

NestJS 12 (ESM, TypeScript strict) + Prisma 7 + PostgreSQL 16 with **FORCE row-level security**.
Single source of truth for API contracts: `src/contracts/` (Zod) and `docs/openapi.json`.

Status: Phases 0–3 done (tag `phase-03`, 2026-12-14): foundation, authentication / sessions / devices / app config,
and Phase 3 Super Admin, organizations, subscriptions, quotas and entitlements. Next: Phase 4 (RBAC, permissions, data
scopes, login channel). See `../PROGRESS.md`, `../docs/GAPS.md` and the contracts
`../docs/generated/PHASE2_CONTRACT.md`, `PHASE3_CONTRACT.md`, `PHASE3_CLOSEOUT_CONTRACT.md`.

## What Phase 3 added (in plain words)

* **Organizations**: a Super Admin creates an organization in one step (wizard: details, plan, first Org Admin,
  template settings). Its life cycle (Trial → Active → Suspended / Expired → Archived) follows rules stored as data, with
  a history and a reason for every change.
* **Subscriptions and billing**: plans, prices per billing cycle and hierarchy depth, add-ons, trials, manual payment
  records, renewal reminders (30 / 15 / 7 / 1 days), plan changes now or at the next cycle, and a check before a
  downgrade. Nightly jobs send reminders, expire or renew subscriptions and measure usage.
* **Entitlements and quotas**: which modules and limits an organization has (plan + add-ons + Super Admin overrides).
  Switched-off modules are blocked on the web, the phone and sync. User, hierarchy-depth, per-level and device limits
  are enforced; alerts are raised at 80 / 90 / 100 % of a limit.
* **Branding and custom domains**, **configuration snapshots with rollback**, **time-boxed read-only support access**.
* **Super Admin console data**: platform users and roles, system settings, dashboard, usage and licence report,
  organization users / devices / audit views (personal data masked), platform audit log and security events, CSV
  exports (row cap, audited).

## Requirements

* Node.js 22 (minimum 20.19, see `engines` in `package.json`) and npm (the repo uses `package-lock.json`).
* PostgreSQL 16: Docker (`docker compose up -d`) **or** the embedded PostgreSQL started by `npm run db:embedded`
  (no Docker needed; used on the build Mac and for the integration tests).

## Quick start

```bash
cp .env.example .env            # local placeholders only — no real secrets
npm install                     # also runs `prisma generate`

# Database — EITHER Docker (preferred: PostGIS + Redis + MinIO + Mailpit) ...
docker compose up -d
# ... OR, without Docker, an embedded PostgreSQL 16 (binaries from the embedded-postgres dev dependency):
npm run db:embedded             # keep running in its own terminal

npm run prisma:migrate          # migrations (incl. RLS) + creates the restricted API login role
npm run prisma:seed             # demo tenant DEMO, field employee 9876543210, masters, visits, app_versions
npm run dev                     # http://localhost:3000/api/v1  (Swagger UI: /api/v1/docs)
```

Dev logins (seed data, development only):

| Who | Channel | Login |
|---|---|---|
| Field employee | MOBILE | org `DEMO`, mobile `9876543210`, OTP `123456` or password `Demo@1234` |
| Manager | WEB + MOBILE | org `DEMO`, `9876543211` / `Demo@1234` |
| Org admin | WEB | org `DEMO` (or discover by e-mail domain `demo.local`), `admin@demo.local` / `Demo@1234` |
| Super Admin (platform) | WEB only | `superadmin@beatplan.local` / `ChangeMe!2026` (`SEED_SUPERADMIN_PASSWORD`) |

New platform users (Super Admin → Users) receive a set-password link; in development it is printed to the server log.

`NODE_ENV` is required (development | test | production). The fixed OTP, the console SMS and console e-mail adapters,
`.env.example` placeholder secrets and Swagger (unless `SWAGGER_ALLOW_IN_PRODUCTION=true`) are refused by config
validation when `NODE_ENV=production`; the seed runs only when `NODE_ENV` is development or test. Behind a reverse proxy
set `TRUST_PROXY` (default `false`: X-Forwarded-For is ignored). Password-reset e-mails (platform) are printed to the server log in dev.

### Environment variables

`.env.example` is the single source (every variable is commented there). The groups are:

| Group | Variables |
|---|---|
| Runtime | `NODE_ENV` (required), `PORT`, `LOG_LEVEL` |
| Database | `DATABASE_URL` (restricted API role, RLS applies), `MIGRATION_DATABASE_URL` (owner, migrations + seed), `TEST_DATABASE_URL` |
| Tenant auth | `JWT_ACCESS_SECRET`, `JWT_ACCESS_TTL_SECONDS` (900 = 15 min), `REFRESH_TOKEN_TTL_DAYS`, `REFRESH_REUSE_GRACE_SECONDS`, `PASSWORD_RESET_MAX_PER_DAY` |
| OTP / SMS | `OTP_PEPPER`, `OTP_TTL_SECONDS`, `OTP_RESEND_SECONDS`, `OTP_MAX_ATTEMPTS`, `OTP_MAX_PER_WINDOW`, `OTP_DEV_FIXED_CODE` (dev only), `SMS_PROVIDER` (`console` in dev) |
| Platform (Super Admin) | `PLATFORM_JWT_ACCESS_SECRET` (must differ from the tenant secret), `PLATFORM_REFRESH_TOKEN_TTL_DAYS`, `PLATFORM_RESET_TOKEN_TTL_MINUTES`, `PLATFORM_INVITE_TTL_HOURS` (platform-user invitation link, default 72), `EXPORT_MAX_ROWS` (CSV export cap, default 10 000), `PLATFORM_WEB_URL`, `EMAIL_PROVIDER`, `EMAIL_FROM`, `SEED_SUPERADMIN_PASSWORD` (dev seed only) |
| Jobs (Phase 3) | `JOBS_ENABLED` (on one instance only until BullMQ), `JOBS_TIMEZONE`, `JOBS_TICK_SECONDS`, `JOBS_ALLOW_FUTURE_AS_OF` (test / demo only, refused in production) |
| Custom domains (Phase 3) | `DOMAIN_VERIFIER` = `mock` (dev / test default) or `dns` (TXT lookup; **production must set `dns`**) |
| Sync | `SYNC_CURSOR_SECRET`, `SYNC_CURSOR_TTL_DAYS`, `SYNC_PULL_PAGE_SIZE`, `SYNC_OFFLINE_THRESHOLD_SECONDS`, `SYNC_PULL_SAFETY_LAG_MS` |
| HTTP / security | `CORS_ORIGINS`, `RATE_LIMIT_*`, `AUTH_RATE_LIMIT_*`, `REFRESH_RATE_LIMIT_*`, `TRUST_PROXY`, `SWAGGER_ENABLED`, `SWAGGER_ALLOW_IN_PRODUCTION`, `APP_VERSION_CACHE_SECONDS` |
| Dev services (not used by code yet) | `REDIS_URL`, `S3_*`, `SMTP_HOST`, `SMTP_PORT` |

## Test, build and contract

```bash
npm run lint && npm run typecheck
npm test                        # unit tests (no database)
npm run test:int                # integration tests (needs PostgreSQL: Docker or `npm run db:embedded`)
npm run test:e2e                # mobile HTTP journey against real PostgreSQL
npm run build                   # compile to dist/
npm run openapi                 # regenerate docs/openapi.json, then run `npm run gen:api` in beatplan_front and beatplan_mobileapp
```

Status at the end of Phase 3 (2026-12-14): lint and typecheck clean; 186 unit, 218 integration and 2 e2e tests pass;
build passes. `docs/openapi.json` has 111 paths.

## Scripts

| Script | What it does |
|---|---|
| `dev` / `start` / `build` | watch mode / run `dist/main.js` / compile |
| `lint`, `typecheck` | ESLint (type-aware) + Prettier rules, `tsc --noEmit` |
| `test` | unit tests (Vitest, no database) |
| `test:int` | integration tests against real PostgreSQL (`TEST_DATABASE_URL`; schema is reset + migrated). Skipped with a clear message when the database is unreachable |
| `test:e2e` | full mobile HTTP journey against real PostgreSQL |
| `prisma:migrate`, `prisma:migrate:dev`, `prisma:seed` | migrations + API role, dev migrations, demo seed |
| `openapi` | writes `docs/openapi.json` (no database needed) |
| `db:embedded` | local PostgreSQL 16 without Docker |

## Architecture (what exists now)

```
src/
  main.ts, app.module.ts, app.factory.ts   bootstrap, global guard chain, helmet/CORS/body limits
  config/        zod-validated env (fails fast; production refuses dev-only adapters)
  contracts/     Zod schemas: envelopes, error codes, app-config, auth, sync, records, bootstrap
  common/        request context (AsyncLocalStorage), pino logging (requestId + tenantId, no PII),
                 error filter + response interceptor (standard envelopes), guards, idempotency, audit, outbox
  prisma/        PrismaService + withTenant() (transaction + SET LOCAL app.current_tenant_id)
  tenancy/       tenant lookup + lifecycle gate
  security/      Argon2id passwords + policy check, lockout, channel calculation, client info, tenant security policy
  app-config/    GET /app-config, AppVersionService (release policy + forced releases + maintenance windows)
  auth/          discover (org code / e-mail domain), OTP + resend, password login / forgot / reset / change,
                 /auth/me, own sessions, rotating refresh with reuse detection, logout, SMS adapter, token service
  devices/       register (binding policy), heartbeat, profile confirmation
  admin/         org-admin devices (revoke + wipe, reactivate), login history, sessions, minimal users / roles /
                 entitlements (ORG_ADMIN role until Phase 4)
  platform/      Super Admin boundary: platform auth (separate tables / audience / secret), app-version catalogue,
                 maintenance windows, platform users + roles, system settings, CSV exports, platform audit, PlatformGuard
  tenants/       onboarding wizard, lifecycle state machine (data), templates, branding, custom domains (DomainVerifier),
                 config snapshots + rollback, organization detail views for the platform
  saas/          plans / features / add-ons catalogue, subscriptions, payments (PaymentGateway: MANUAL), renewal
                 reminders, entitlements (cached by version) + EntitlementGuard, quotas, usage metering, quota alerts,
                 dashboard and usage report
  support/       time-boxed read-only support access, platform audit log and security events
  jobs/          in-process scheduler (JobScheduler; BullMQ later — GAPS)
  mobile/        GET /mobile/bootstrap
  sync/          POST /mobile/sync/push, GET /mobile/sync/pull, opaque HMAC cursor
  openapi/       document builder (component schemas generated from Zod) + generator
prisma/          schema.prisma, migrations (init + raw SQL RLS/roles/composite FKs), seed
test/            support (harness, global setup, in-memory sync store), integration/, e2e/
```

### Request pipeline (BUILD_GUIDE F.1)
`requestContextMiddleware` → `ThrottlerGuard` → `PlatformGuard` (platform routes only) → `AuthGuard` (JWT, 15 min) →
`TenantGuard` (tenant **only** from the token; org status, session, user status, roles) → `OrgStatusGuard`
(SUSPENDED/EXPIRED blocked, ARCHIVED read-only) → `AppVersionGuard` (force update, maintenance windows) →
`DeviceGuard` (revoked → DEVICE_REVOKED + wipe) → `ChannelGuard` (request channel = session channel ∈ role channels) →
`RoleGuard` (interim, `@RequireRoles`) → `EntitlementGuard` (module enabled + active subscription) → controller → service (tenant transaction: business change + audit + outbox) →
`ResponseInterceptor` / `AllExceptionsFilter`. Permission / scope / entitlement guards replace `RoleGuard` in Phase 4.

### Two authentication boundaries
* **Tenant**: audience `beatplan:tenant`, `JWT_ACCESS_SECRET`, refresh `<tenantId>.<id>.<secret>`, tables `users`,
  `user_credentials`, `sessions`, `refresh_tokens`, `login_history` (all FORCE RLS).
* **Platform (Super Admin)**: audience `platform`, `PLATFORM_JWT_ACCESS_SECRET` (must differ), refresh `plt.<id>.<secret>`,
  tables `platform_users`, `platform_sessions`, `platform_refresh_tokens`, `platform_login_history`,
  `platform_security_events`, `platform_audit_logs`, `platform_settings`. Web only: `X-App-Platform: android|ios` → 403.
* Security policy is data: tenant `policy_settings.auth` (`loginMethods`, `password`, `lockout`) and `device.maxPerUser`;
  platform `platform_settings` (`security.lockout`, `security.password`, `platform.mfa`).

### Tenant isolation
* Every tenant table has `tenant_id`, composite `(tenant_id, id)` uniques and composite FKs.
* `ENABLE` + `FORCE ROW LEVEL SECURITY` with policy `tenant_isolation_policy`:
  `tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`.
* The API connects as `beatplan_api` (member of `beatplan_app`: not owner, `NOSUPERUSER`, `NOBYPASSRLS`).
  Migrations / seed use the owner (`MIGRATION_DATABASE_URL`). `audit_logs`, `platform_audit_logs`, `login_history` and
  `platform_login_history` are append-only for the API role. Audit rows carry ip, user agent, device id, channel, reason.
* Column names follow BUILD_GUIDE A2.9 where the concept exists (`tenants.tenant_code / branding_settings /
  policy_settings`, `users.full_name`, `roles.is_system_role`, `tenant_terminology.term_key`, index
  `idx_users_active_mobile`) — Prisma field names are unchanged via `@map`.

### Standard envelopes
* success `{ success: true, data, meta: { requestId, timestamp }, pagination? }`
* error `{ success: false, error: { code, message, details?, retryable }, meta: { requestId } }` — codes in
  `src/contracts/error-codes.ts` (H.1 list + `INTERNAL_ERROR`).

### Endpoints (all under `/api/v1`, see `docs/openapi.json`)
* Public: `GET /health`, `GET /health/ready`, `GET /app-config`
* Tenant auth: `POST /auth/discover | otp/request | otp/resend | otp/verify | password/login | password/forgot |
  password/reset | refresh | logout`, `POST /auth/password/change`, `GET /auth/me`, `GET /auth/sessions`,
  `DELETE /auth/sessions/:id`
* Mobile: `POST /mobile/devices/register | devices/heartbeat` (heartbeat returns device status, wipe order,
  `configurationVersion` and `tenantConfigVersion` so the app knows when to reload release policy or tenant settings), `PATCH /mobile/profile/confirm`, `GET /mobile/bootstrap`,
  `POST /mobile/sync/push`, `GET /mobile/sync/pull`
* Org admin (`ORG_ADMIN`): `GET /admin/devices`, `POST /admin/devices/:id/revoke`,
  `POST /admin/devices/:id/reactivate`, `GET /admin/users/:id/login-history`,
  `GET /admin/sessions`, `POST /admin/sessions/:id/revoke`, `GET|POST /admin/users` (quota-checked), `GET /admin/roles`,
  `GET /admin/entitlements` (modules, limits, open quota alerts), `GET /admin/support-access` + revoke
* Platform (web only; writes `SUPER_ADMIN`, reads also `PLATFORM_VIEWER`, aggregates for `PLATFORM_SUPPORT`):
  auth (`/platform/auth/*`), organizations (`/platform/tenants` incl. wizard, status + history, export.csv, users /
  devices / audit / hierarchy-summary views, branding, domains, config versions + rollback, support access,
  entitlements, quotas, usage, subscription, payments), catalogue (`/platform/plans | features | addons | templates`),
  `/platform/renewal-reminders`, `/platform/jobs`, `/platform/dashboard`, `/platform/usage` (+ export.csv),
  `/platform/quota-alerts`, `/platform/users`, `/platform/roles`, `/platform/settings` (+ history), app versions and
  maintenance (+ history), `/platform/audit-logs`, `/platform/audit/export.csv`, `/platform/security-events`.
  Every platform write needs a `reason` and is audited. Full list: `docs/openapi.json` / Swagger UI.

Headers: `X-App-Platform`, `X-App-Version`, `X-App-Build` (integer), `X-Organization-Code`, `X-Device-Id`,
`Idempotency-Key`, `X-Request-Id`.
