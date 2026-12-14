# beatplan_back — Sumago Beatplan API

NestJS 12 (ESM, TypeScript strict) + Prisma 7 + PostgreSQL 16 with **FORCE row-level security**.
Single source of truth for API contracts: `src/contracts/` (Zod) and `docs/openapi.json`.

Status: Phase 0 + Phase 1 + the Phase 2 auth / device / app-config slice (see `../PROGRESS.md`, `../docs/GAPS.md`).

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

Dev login: org code `DEMO`, mobile `9876543210`, OTP `123456` (console SMS adapter; the OTP is also printed in the server log).
The fixed OTP and the console SMS adapter are refused by config validation when `NODE_ENV=production`.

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
  app-config/    GET /app-config, AppVersionService, pure version decision
  auth/          discover, OTP request/verify, rotating refresh with reuse detection, logout, SMS adapter
  devices/       POST /mobile/devices/register
  mobile/        GET /mobile/bootstrap
  sync/          POST /mobile/sync/push, GET /mobile/sync/pull, opaque HMAC cursor
  openapi/       document builder (component schemas generated from Zod) + generator
prisma/          schema.prisma, migrations (init + raw SQL RLS/roles/composite FKs), seed
test/            support (harness, global setup, in-memory sync store), integration/, e2e/
```

### Request pipeline (BUILD_GUIDE F.1)
`requestContextMiddleware` → `ThrottlerGuard` → `AuthGuard` (JWT, 15 min) → `TenantGuard` (tenant **only** from the
token; session + user checked) → `OrgStatusGuard` → `AppVersionGuard` → `DeviceGuard` → controller → service
(tenant transaction: business change + audit + outbox) → `ResponseInterceptor` / `AllExceptionsFilter`.
Channel / permission / scope / entitlement guards come in Phases 3–4.

### Tenant isolation
* Every tenant table has `tenant_id`, composite `(tenant_id, id)` uniques and composite FKs.
* `ENABLE` + `FORCE ROW LEVEL SECURITY` with policy
  `tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`.
* The API connects as `beatplan_api` (member of `beatplan_app`: not owner, `NOSUPERUSER`, `NOBYPASSRLS`).
  Migrations / seed use the owner (`MIGRATION_DATABASE_URL`). `audit_logs` is append-only for the API role.

### Standard envelopes
* success `{ success: true, data, meta: { requestId, timestamp }, pagination? }`
* error `{ success: false, error: { code, message, details?, retryable }, meta: { requestId } }` — codes in
  `src/contracts/error-codes.ts` (H.1 list + `INTERNAL_ERROR`).

### Mobile contracts
`GET /app-config`, `POST /auth/discover|otp/request|otp/verify|refresh|logout`, `POST /mobile/devices/register`,
`GET /mobile/bootstrap`, `POST /mobile/sync/push`, `GET /mobile/sync/pull` — see `docs/openapi.json`.
Headers: `X-App-Platform`, `X-App-Version`, `X-App-Build` (integer), `X-Organization-Code`, `X-Device-Id`,
`Idempotency-Key`, `X-Request-Id`.
