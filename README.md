# beatplan_back — Sumago Beatplan API

NestJS 12 (ESM, TypeScript strict) + Prisma 7 + PostgreSQL 16 with **FORCE row-level security**.
Single source of truth for API contracts: `src/contracts/` (Zod) and `docs/openapi.json`.

Status: Phase 0 + Phase 1 + Phase 2 (authentication, sessions, devices, app config, platform boundary) — see
`../PROGRESS.md`, `../docs/GAPS.md`, contract `../docs/generated/PHASE2_CONTRACT.md`.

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
| Platform (Super Admin) | `PLATFORM_JWT_ACCESS_SECRET` (must differ from the tenant secret), `PLATFORM_REFRESH_TOKEN_TTL_DAYS`, `PLATFORM_RESET_TOKEN_TTL_MINUTES`, `PLATFORM_WEB_URL`, `EMAIL_PROVIDER`, `EMAIL_FROM`, `SEED_SUPERADMIN_PASSWORD` (dev seed only) |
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

Status at the end of Phase 2 (2026-12-14): 80 unit, 112 integration and 2 e2e tests pass.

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
  admin/         org-admin devices (revoke + wipe, reactivate), login history, sessions (ORG_ADMIN role until Phase 4)
  platform/      Super Admin boundary: platform auth (separate tables / audience / secret), app-version catalogue,
                 maintenance windows, minimal tenant status change, platform audit + settings, PlatformGuard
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
`RoleGuard` (interim, `@RequireRoles`) → controller → service (tenant transaction: business change + audit + outbox) →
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
  `GET /admin/sessions`, `POST /admin/sessions/:id/revoke`
* Platform (`SUPER_ADMIN`, web only): `POST /platform/auth/login | refresh | logout | password/forgot | password/reset`,
  `GET /platform/auth/me | sessions`, `DELETE /platform/auth/sessions/:id`, `GET|POST /platform/app-versions`,
  `PATCH /platform/app-versions/:id`, `GET /platform/maintenance`, `POST /platform/maintenance/enable | disable`,
  `POST /platform/tenants/:id/status`

Headers: `X-App-Platform`, `X-App-Version`, `X-App-Build` (integer), `X-Organization-Code`, `X-Device-Id`,
`Idempotency-Key`, `X-Request-Id`.
