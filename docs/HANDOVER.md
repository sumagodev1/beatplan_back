# Sumago Beatplan — Project Handover

Written 2026-12-22 (IST), during Phase 10. Last updated 2026-12-22 night, when the work was **paused by the owner** (all builders and local servers stopped; nothing uncommitted in any repository). Use it to continue the work from **any Claude account or by any developer**
with no earlier conversation. Read it top to bottom once. After that, `PROGRESS.md` is the live status file: it is
updated after every task, and it wins over this document where they disagree.

All paths are relative to the workspace folder
`/Users/sumagoinfotechpvtltd/Documents/BeatPlan/` unless shown as absolute paths. The original copy is `HANDOVER.md` in
the workspace root. The same text is committed as `docs/HANDOVER.md` in each of the three repositories.

---

## 1. What the product is

Sumago Beatplan is a multi-tenant SaaS platform for managing field and office staff. Every setting is data, so there
are no hard-coded business rules. One cloud backend and one mobile app (Android and iOS) serve many client
organizations. Each organization has its own data, kept separate from the others, and its own hierarchy, roles,
permissions, custom records, forms, workflows, terminology and policies. The business cycle runs from organization setup
to hierarchy, employees, territory, customers, targets and monthly, weekly and daily plans. Then come approvals, the
field day (attendance, visits, tasks, expenses), results and exceptions (missed or pending work, absences), carry-forward
and replanning, and finally dashboards and the next planning cycle. A Super Admin team at Sumago runs the platform:
organizations, plans, subscriptions and app versions.

### The three repositories

| Folder | What it is | GitHub remote | Current branch | Head at time of writing |
|---|---|---|---|---|
| `beatplan_back/` | Backend API: NestJS, Prisma, PostgreSQL (FORCE row-level security), in-process jobs. It is the **single source of truth** for contracts (OpenAPI, permission keys, error codes, form engine). | https://github.com/sumagodev1/beatplan_back.git | `phase-10-mobile` | `e2c6289` (main `c174066`) |
| `beatplan_front/` | Admin web app (React + Vite): Super Admin, Organization, Manager, Employee and Partner portals | https://github.com/sumagodev1/beatplan_front.git | `phase-10-mobile` | `134de66` (main `78c2843`) |
| `beatplan_mobileapp/` | Mobile app (Expo React Native, Expo Router, encrypted SQLite, offline-first) | https://github.com/sumagodev1/beatplan_mobileapp.git | `phase-10-mobile` | `af2522d` (main `d957ad7`) |

The workspace root (`CLAUDE.md`, `PROGRESS.md`, `HANDOVER.md`, `docs/`, `.claude/agents/`) is **not** a git
repository. Those files exist only on this Mac, so back them up if you move machines. Copies of the generated docs also
travel in each repository's `docs/` folder.

---

## 2. Status

### Phases 0–9: done

Phases 0 to 9 are complete, merged to `main` and tagged `phase-00` … `phase-09` in all three repositories. In every
phase all seven end-of-phase review agents ran, and every finding was fixed or logged.

| Phase | Content |
|---|---|
| 0 | Bootstrap, git, discovery of the existing web app, architecture docs, agents, CI |
| 1 | Backend foundation: FORCE RLS, response envelope, audit / outbox, idempotency |
| 2 | Auth (OTP, password, lockout), sessions, devices, app config, maintenance, force update |
| 3 | Super Admin, subscriptions, plans, quotas, entitlements, branding |
| 4 | RBAC: permission catalogue, roles, data scope, policy engine, login channel |
| 5 | Dynamic hierarchy trees (reporting, territory), restructure with history |
| 6 | Metadata engines: custom entities (Studio), form engine, workflows, approvals, masters, terminology |
| 7 | Org setup, people, territory, customers (duplicates), beats, imports |
| 8 | Planning (monthly / weekly / daily), targets, missed work, carry-forward, issues, week closure |
| 9 | Field execution: files, notifications, attendance, leave, GPS tracking, visits, tasks, expenses, approvals, web monitoring |

Phases 11 (Insights), 12 (Integrations, SSO, partner), 13 (Industry blueprints) and 14 (Hardening and production
readiness) have not started. Their tasks and exit criteria are in `docs/BUILD_GUIDE.md` Part K.

### Phase 10: mobile application (in progress)

Work is on branch `phase-10-mobile` in all three repositories. The plan is `docs/generated/PHASE10_CONTRACT.md` §10:
steps N.1–N.18. The backend records the final API shapes in §11.1–§11.6.

| Step | Repo | What | Status (2026-12-22) | Commits |
|---|---|---|---|---|
| N.1 | back | Mobile navigation seed and gates, `attendance.startFieldWorkStep` policy, `deviceTimeRequiredFromBuild` setting, hi / mr policy labels | **Done** | `a0e5dc7`, `36e1942` |
| N.2 | mobile | gen:api, navigation registry, hi / mr number and time formatting | **Done** | `ed131f4` |
| N.3 | back | Offline custom records + form submissions sync, records sort, M.2-#23 test block, Asset e2e | **Done** | `13734a6`, `ffe1fa9` |
| N.4 | back | Manager / field read mirrors for the phone | **Done** | `447baf3` |
| N.5 | back | Start field work, deviceTime by build, plannable issues to plans, tracking batch meta | **Done** | `fbe719f` |
| N.6 | back | Push transport (mock / Expo / FCM / APNs), hints, notification open | **Done** | `978d789` |
| N.7 | mobile | Native layer: adapters and mocks, app config permissions, privacy manifest, build number 2 | **Done** | `37fc6a3` |
| N.8 | mobile | Permission centre, device-permission gate, battery guidance | **Done** | `7e68c7d` |
| N.9 | mobile | Media: check-in selfie, visit photo / signature / documents, upload pipeline | **Mostly done.** Check the customer-add photo and the sync-centre media rows (contract §1.2 and §2.3) before closing. | `ae0c8ed`, `af2522d` |
| N.10 | mobile | Form renderer (all 22 field types), drafts, Records hub, Forms, Asset exit test | **Done** | `8d6a461`, `96216fd` |
| N.11 | mobile | Tasks, expenses, leave, attendance corrections, day summary, activity | **Done** | `5a429f4` |
| N.12 | mobile | Start field work screen, background tracker, GPS buffer and batches, own day positions (list; a real map needs the owner's map key) | **Done** (Jest 1614/1614 twice) | `cd1fc57` |
| N.13 | mobile | Manager: team live, member day, join / leave joint visit, team map, exceptions + replanning, team tasks, full approvals | **Next.** The builder was stopped just as it started; nothing of N.13 is committed. Start it fresh. | — |
| N.14 | mobile | Push + deep links + hints + badge; settings (theme, notification preferences, quiet hours, privacy, device info) | Pending | — |
| N.15 | front | Web §8: form uploads (done), records sort and offline toggle (done), new badges and FIELD_WORK_STARTED (done), Policy Center label (done), Super Admin app-version field `deviceTimeRequiredFromBuild` (done, `802fa21`), gen:api (done from back `36e1942`). Notification open + record deep links committed (`f8c86c3`). The builder was stopped before its final gates: re-run tsc, lint, Vitest, build, `gen:api:check` and full Playwright, and check the `?record=` deep link in the records workspace works. | **Mostly done** | `af0825d`, `18962a3`, `59a3869`, `9ab7433`, `134de66`, `802fa21`, `f8c86c3` |
| N.16 | back | DEMO seed: evidence BLOCK, latest build 2, Asset + offline shelf check, manager team day; re-runnable | **Done** | `880d710`, `d20f581`, `e2c6289` |
| N.17 | mobile | EAS profiles, `app.config` env handling, Maestro flows 02–04 / 08 updated and 22–35 written, README, `STORE_DISCLOSURES.md` | Pending | — |
| N.18 | all | End-of-phase agents, fix all, merge `phase-10-mobile` → `main`, tag `phase-10` | Pending | — |

To see the live state, run `git -C <repo> log --oneline main..phase-10-mobile` and `git -C <repo> status --short` in
each repository.

**Phase 10 exit criteria (Part K).** Maestro flows must pass for:
- login → check-in → visit offline → app killed → reopen → sync with no duplicates
- conflict shown and resolved
- revoked device wiped
- force update screen

Maestro is not installed. Until it is, the flows are written, and the same steps are proven on the iOS simulator (the
method is in contract §9.4), by the backend M.2-#23 integration block and by Jest. The Phase 6 "Asset" exit test must
also run on mobile.

---

## 3. How work is done (standing rules)

The full rules are in `CLAUDE.md` (workspace root) and `docs/BUILD_GUIDE.md`. In short:

1. **Do not ask the owner questions.** Use the defaults in BUILD_GUIDE Part C. Log every new assumption in
   `docs/DECISIONS_LOG.md`.
2. **Work phase by phase** (Part K, Phase 0 → 14). Do not start a phase until the previous one meets its exit criteria.
   Each phase has a contract in `docs/generated/PHASEnn_CONTRACT.md`, which is written first and lists modules in order.
   The backend lands each step first and appends its final shapes (§11.x). The clients follow.
3. **At the end of each phase, run these 7 agents in this order** (definitions in `.claude/agents/`) and fix everything
   they report:
   1. test-engineer
   2. tenant-security-auditor
   3. code-reviewer
   4. ui-reviewer
   5. mobile-tester
   6. requirements-auditor
   7. docs-keeper

   `.claude/agents/i18n-reviewer.md` also exists as an optional extra.
4. **Git rules.**
   - Create a branch `phase-XX-name` in each repository the phase changes (now: `phase-10-mobile`).
   - Make small, clear commits ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
   - **Commit and push each module as soon as it is green.** Do not wait for the end of the phase.
   - When the phase is green: `git checkout main && git merge --no-ff phase-XX-name`, then `git tag phase-XX`, then
     `git push origin main phase-XX-name --tags`.
   - **Never force-push**, never rewrite `main` history, never commit secrets or `.env` files.
5. **No real secrets.** Use `.env.example` placeholders and mock adapters for maps, SMS, WhatsApp, push, payments,
   e-mail, malware scanning and background location.
6. **When blocked by the owner** (licence, store account, cloud account): build the adapter and a mock, record it in
   `docs/GAPS.md`, and continue.
7. **Never delete or edit anything in `docs/source/`** (the original requirement documents). Never touch anything
   outside the workspace folder.
8. **Update `PROGRESS.md` after every task**: phase, done, in progress, test status, gaps.
9. **Workspace docs are not committed.** `PROGRESS.md`, `docs/*.md` and `docs/generated/*` live in the workspace root.
   Each repository's `docs/` folder holds only its own committed files, for example `beatplan_back/docs/openapi.json`.
10. **Engineering rules that must never be broken.**
    - Every request goes through these steps in order: auth → tenant (from the token) → org status → app version →
      device → channel → permission → data scope → entitlement / quota → validation → transaction with RLS tenant →
      audit / outbox → standard response.
    - Never trust tenant, owner or manager IDs sent by the client.
    - Attendance and visits are separate records.
    - Pending work never disappears.
    - Mobile is offline-first: the outbox carries operation IDs, the server is idempotent, the server wins, and
      conflicts are visible to the user.
    - Every screen has loading, empty, error, offline (mobile) and permission-denied states.
    - All text goes through i18n (en / hi / mr) and tenant terminology.
    - A feature counts as done only when it has backend validation, authorization, scope, audit, the web and mobile UI
      (where relevant) and automated tests.

---

## 4. Local setup and commands

### 4.1 Machine facts (this build Mac)

- **Node 22.23.3** through nvm. Every repository has `.nvmrc` = `22.23.3`. Switch with
  `source ~/.nvm/nvm.sh && nvm use`, or prefix commands with `PATH=$HOME/.nvm/versions/node/v22.23.3/bin:$PATH`.
- After switching Node versions, run `npm rebuild re2` in `beatplan_back`.
- The package manager is **npm** (`package-lock.json`), not pnpm.
- **Docker is not installed**, so the backend uses an **embedded PostgreSQL 16** with no PostGIS and no Redis.
- **Ports in use**:

  | Port | Used by |
  |---|---|
  | 5432 | PostgreSQL (embedded) |
  | 3000 | Backend API |
  | 5190 | Web dev server against the live backend |
  | 5197 | Playwright mock server (`E2E_PORT`) |
  | **8082** | Beatplan Metro |
  | 8081 | **Belongs to another project.** Do not use it and do not stop it. |

- **iOS simulator**: "iPhone 16 Pro" (iOS 18.0), UDID `9F6B4F31-922A-4159-B4EF-75B8EA111823`, with the Beatplan
  development app installed. Bundle id `com.sumago.beatplan.development` (production `com.sumago.beatplan`), URL scheme
  `beatplan`. A second booted simulator (iPhone 17 Pro, iOS 26.4) does not have the app.
- **Not installed**: Maestro, Android emulator / `adb`, Docker. Watchman is broken and disabled in the Metro and Jest
  config.

### 4.2 Backend (`beatplan_back`)

Copy `.env.example` to `.env` once. It holds local placeholders only: `NODE_ENV`, `PORT`, `DATABASE_URL` (restricted
API role), `MIGRATION_DATABASE_URL` (owner role), `TEST_DATABASE_URL` (database `beatplan_test`), the JWT secrets, OTP
settings including a dev-only fixed OTP, provider switches (`EMAIL_PROVIDER`, `SMS_PROVIDER`, `PUSH_PROVIDER`,
`STORAGE_DRIVER`), job switches and others. Never put real keys there, and never commit `.env`.

```bash
cd beatplan_back
npm install
npm run db:embedded          # terminal 1, keep running. PostgreSQL 16 on 5432, databases beatplan + beatplan_test,
                             # data in .local/pgdata (git-ignored)
npm run prisma:migrate       # = prisma migrate deploy + node scripts/db-roles.mjs (creates the restricted API login role)
npm run prisma:seed          # platform catalogue + DEMO organization; safe to run again
npm run build
npm start                    # http://localhost:3000/api/v1 (Swagger at /api/v1/docs); or `npm run dev` for watch mode
```

Tests and contract checks:

| Command | What |
|---|---|
| `npm run lint && npm run typecheck` | Static checks |
| `npm test` | Unit tests (no database) |
| `npm run test:int` | Integration tests against `TEST_DATABASE_URL` |
| `npm run test:e2e` | HTTP journeys against real PostgreSQL |
| `npm run test:perf` | 10 000-employee performance specs |
| `npm run test:upgrade` | Builds the `phase-09` release with its DEMO data in a temporary database, applies the current migrations and seeds twice (default and customized scenarios) |
| `npm run openapi` | Regenerates `docs/openapi.json`, `docs/authz-seed.json` and the role matrix. **Then run `gen:api` in both clients.** |
| `npm run openapi:breaking` | Must show 0 breaking changes against tag `phase-09` |

**Rule: integration, e2e, perf and upgrade suites must never run at the same time.** They share the test database and
will break each other. Run them one after another.

### 4.3 Web (`beatplan_front`)

```bash
cd beatplan_front
npm install
npm run dev                                      # mock mode, http://localhost:5173 (no backend needed)
VITE_API_MODE=live VITE_API_BASE_URL=http://localhost:3000/api/v1 npx vite --port 5190   # against the local backend
npm run lint && npm run typecheck && npm test    # Vitest
E2E_PORT=5197 npm run test:e2e                   # Playwright mock journeys + axe (first time: npx playwright install chromium)
npm run gen:api                                  # regenerate API types from ../beatplan_back/docs/openapi.json
npm run gen:api:check                            # fails if the generated code is stale
```

The live Playwright specs are opt-in. They need `E2E_LIVE=1` plus `E2E_API_URL`, `E2E_ORG_CODE`,
`E2E_ORG_IDENTIFIER`, `E2E_ORG_PASSWORD` and `E2E_SA_EMAIL` / `E2E_SA_PASSWORD`, all taken from the environment and
never from the repository. Ready-made examples are in `beatplan_front/README.md`. The Phase 9 live spec is
`e2e/live/fieldwork.live.spec.ts`.

### 4.4 Mobile (`beatplan_mobileapp`)

```bash
cd beatplan_mobileapp
npm install
npm run ios        # builds and installs the DEVELOPMENT CLIENT on the simulator (needed after native module changes)
EXPO_PUBLIC_API_MODE=live EXPO_PUBLIC_API_BASE_URL=http://localhost:3000/api/v1 \
  npx expo start --dev-client --port 8082        # Metro for Beatplan on 8082 (never 8081)
xcrun simctl openurl 9F6B4F31-922A-4159-B4EF-75B8EA111823 "beatplan://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8082"
```

The last command points the dev client at Metro on port 8082. You can also enter `http://localhost:8082` in the dev
client launcher.

**Rebuild the development client** (`npm run ios`) whenever native modules change. Phase 10 step N.7 added camera,
image picker, notifications, task manager, svg, maps, the date-time picker and others, so a client built before
`37fc6a3` cannot load the current JavaScript. Metro alone is not enough.

`.env.example` (copy it to `.env.local`) lists only `APP_ENV`, `EXPO_PUBLIC_API_MODE` (`mock` or `live`) and
`EXPO_PUBLIC_API_BASE_URL`. A real phone needs the Mac's network address and the backend's `API_PUBLIC_URL`, because
upload links come from the server.

| Command | What |
|---|---|
| `npm run typecheck && npm run lint` | Static checks |
| `npm test` (run **twice** at phase end), `npm run test:coverage` | Jest. Includes `src/__tests__/contractDrift.test.ts`, which fails when the app drifts from the backend contract. |
| `npm run gen:api` | Types, authz seed and the copied form engine from `../beatplan_back/docs` and `packages/form-engine` |
| `npm run doctor` | expo-doctor (expected 20/20) |
| `npm run test:e2e` (`maestro test e2e/`) | Maestro flows in `e2e/flows/`. **Maestro is not installed**, so these cannot run yet. |
| `npm run bump:build` | Raises `version.json` buildNumber (currently 2) |

Simulator testing without Maestro (contract §9.4):
- Drive the app through Metro's Hermes inspector (`http://localhost:8082/json`).
- Use `xcrun simctl` for screenshots, terminate / launch, `push`, `location` and `privacy grant|revoke`.

---

## 5. Demo logins (LOCAL TEST VALUES ONLY)

> These accounts exist **only in a local development database** created by the seed. They are not real credentials
> and must never be used anywhere else. The seed data is in `beatplan_back/prisma/seed-demo.ts` and
> `prisma/seed-demo-phase10.ts`. The table "Dev logins" in `beatplan_back/README.md` is the reference.

Organization code: `DEMO`. Seeded password for DEMO users: `Demo@1234`. The development OTP is the fixed dev code from
`OTP_DEV_FIXED_CODE` in `.env.example` (`123456`). The backend refuses it in production.

| Who | Where they sign in | Identifier |
|---|---|---|
| Super Admin (platform) | Web `/sa` | `superadmin@beatplan.local`. The password is the value of `SEED_SUPERADMIN_PASSWORD` in your local `.env` (see the backend README). |
| Org Admin of DEMO | Web (organization portal) | `admin@demo.local` or mobile `9876543212` |
| Rahul Patil, field employee | Mobile app | mobile `9876543210` (OTP or password) |
| Sneha Kulkarni, manager (Rahul's manager) | Web manager portal + mobile | mobile `9876543211` |
| Priya Deshmukh, field employee in Sneha's team (checked in today with visits) | Mobile | mobile `9876543213` (fresh database only; skipped on the existing local dev database) |
| Amit Shinde, field employee in Sneha's team (not checked in, one planned visit) | Mobile | mobile `9876543214` |

---

## 6. Where everything lives

### 6.1 Documents (workspace root, not committed)

| File | What it is for |
|---|---|
| `CLAUDE.md` | Standing instructions (read every session) |
| `PROGRESS.md` | **Live status.** The "RESUME HERE" section and the phase table. Read first every session. |
| `HANDOVER.md` | This document |
| `docs/BUILD_GUIDE.md` | Full specification. Part C defaults, Part K phases, Part M testing, Part O docs, Part Q release gates, Appendix 2 checklists. |
| `docs/source/` | Original requirement documents. **Read only; never edit or delete.** |
| `docs/DECISIONS_LOG.md` | Every assumption and decision, dated |
| `docs/GAPS.md` | Open items: owner actions, infrastructure waits, items planned for later phases, closed history |
| `docs/TRACEABILITY.md` | Requirement → code / test mapping, with a close-out per phase |
| `docs/generated/README.md` | Index of every generated document |
| `docs/generated/PHASEnn_CONTRACT.md` | Phase contracts (scope, screens, API, tests, module order, final shapes §11) |
| `docs/generated/PHASEnn_*REVIEW*`, `*_SECURITY_AUDIT*`, `*_TEST_REPORT*` | End-of-phase agent reports |
| `docs/generated/SYSTEM_ARCHITECTURE.md`, `SOFTWARE_ARCHITECTURE.md`, `MOBILE_ARCHITECTURE.md` | Architecture |
| `docs/generated/HIERARCHY_ENGINE.md`, `FORM_ENGINE.md`, `ORG_SETUP_ENGINE.md`, `FIELD_EXECUTION_GUIDE.md` | Plain-language guides to each engine (with runbooks) |
| `docs/generated/PLAN_AND_VISIT_STATE_MACHINES.md`, `DATA_SCOPE_RULES.md`, `ROLE_PERMISSION_CHANNEL_MATRIX.md`, `PRD_TRACEABILITY_MATRIX.md`, `CONFLICT_RESOLUTIONS.md` | State machines, scope rules, matrices, source conflicts |
| `OWNER_README.md`, `START_PROMPT.md` | How the owner originally started the automated build |

### 6.2 Key code areas

**beatplan_back**
- `src/` holds one folder per module: `auth`, `security`, `platform`, `rbac`, `hierarchy`, `entities` / `forms` /
  `workflows` / approvals, `org`, `customers`, `planning`, `fieldwork` areas (attendance, visits, tracking, tasks,
  expenses), `files`, `notifications`, `push`, `sync`, `mobile` (the `/mobile/*` mirrors).
- `src/contracts` holds the Zod contracts.
- `prisma/schema.prisma` and `prisma/migrations/` (each migration must be upgrade-safe).
- `prisma/seed*.ts` are the seeds (`seed-demo-phase10.ts` is the latest).
- `packages/form-engine/` is the shared form engine; the clients copy it with `gen:api`.
- `scripts/` holds `dev-db.mjs`, `db-roles.mjs`, `upgrade-check.mjs`, `openapi-breaking.mjs`.
- `test/integration/phaseN-*.int-spec.ts`, `test/e2e/`, `test/perf/` are the test suites.
- `docs/openapi.json` and `docs/authz-seed.json` are the contracts both clients generate from.

**beatplan_front**
- `src/portals/` holds the portals: `sa` (Super Admin), organization, manager, employee, partner.
- `src/features/<area>/` holds the screens, API calls, schemas and mocks of each area.
- `src/features/forms/FormRenderer.tsx` is the web form renderer.
- `src/api/generated/` is generated; do not edit it by hand.
- `src/i18n/` holds the translations.
- `e2e/` holds the Playwright tests (`e2e/live/` for the live specs).

**beatplan_mobileapp**
- `src/app/` holds the Expo Router screens (`(app)/(tabs)`, drawer screens).
- `src/core/api/` holds the live API, the mock server, the generated types and the contracts.
- `src/core/db/` holds the encrypted SQLite stores.
- `src/core/sync/` holds the outbox, push / pull and conflicts.
- `src/core/native/` holds the device adapters and their mocks (location, camera, push, permissions).
- `src/core/tracking/` holds the GPS buffer and tracker (N.12).
- `src/ui/forms/` is the form renderer.
- `src/generated/form-engine/` is copied by `gen:api`; never edit it.
- `src/i18n/locales/{en,hi,mr}.json` hold the translations.
- `e2e/flows/` holds the Maestro flows 01–21.
- `app.config.ts`, `eas.json` and `version.json` are the build configuration.

---

## 7. How to resume Phase 10 exactly

1. **Read** `CLAUDE.md`, `PROGRESS.md` (RESUME HERE), this file, and `docs/generated/PHASE10_CONTRACT.md` (§1 screens,
   §2 native, §3 forms, §4 manager, §5 push, §6 EAS, §9 tests, §10 order, §11 final backend shapes, §12 decisions D-1 …
   D-22).
2. **Check each repository**: run `git status --short` and `git log --oneline -5` on `phase-10-mobile`.
   - At the pause on 2026-12-22 every repository was clean (nothing uncommitted, nothing unpushed). Heads:
     back `phase-10-mobile` (handover commit on top of `e2c6289`), front `f8c86c3`, mobile `cd1fc57`.
   - If you find uncommitted work anyway, finish it, test it and commit it. Do not throw it away.
3. **Start the stack** (section 4): database, migrate, seed, backend, web on 5190, Metro on 8082. Rebuild the dev client
   if it is older than N.7.
4. **Finish the remaining steps in this order:**
   1. **N.12 (mobile)** is done (`cd1fc57`). Prove the tracker on the simulator later with a location route
      (`xcrun simctl location`) during the mobile-tester run.
   2. **N.9 leftovers (mobile).** Customer-add photo and the sync-centre media rows, if they are missing.
   3. **N.15 leftovers (web).** Finish any uncommitted web work. Run `gen:api:check`, Vitest and Playwright.
   4. **N.13 (mobile).** Manager screens. They are online-only and use only the `/mobile/*` mirrors (§11.3, D-22), with
      a 60-second poll and push hints (D-10). Test with the manager login `9876543211`. On a fresh database the team is Rahul, Priya (`9876543213`) and Amit (`9876543214`); on the existing local dev database Priya is skipped (her employee code was already used by an app-made person), so the team there is Rahul and Amit.
   5. **N.14 (mobile).** Push, deep links (catalogue links from §11.5; re-check auth and scope; same-user rule D-18),
      badge, and settings.
   6. **N.17 (mobile).**
      - `eas.json` profiles and `app.config.ts` env handling (§6; no secrets, owner placeholders).
      - Update Maestro flows 02–04 and 08; write flows 22–35.
      - Update the README; write `STORE_DISCLOSURES.md`.
      - Make `appConfig.test.ts` pass.
   7. **N.18 (all).** Run the end-of-phase sequence below.
5. **After any backend contract change**:
   1. Run `npm run openapi` in the backend, then `openapi:breaking` (0 findings).
   2. Run `npm run gen:api` in **both** clients.
   3. The web `gen:api:check` and the mobile `contractDrift` test must both be green.
6. **Before each commit**, run lint, typecheck and the relevant tests. Then commit and push the phase branch (one module
   at a time). Then update `PROGRESS.md`.
7. **End-of-phase sequence (N.18).**
   1. Run the 7 agents in order: test-engineer → tenant-security-auditor → code-reviewer → ui-reviewer → mobile-tester →
      requirements-auditor → docs-keeper.
   2. Each agent writes its report into `docs/generated/PHASE10_*`. Fix every finding, or log it in GAPS /
      DECISIONS_LOG with a phase or an owner.
   3. Back: unit, integration (run twice, never in parallel), e2e, perf, `test:upgrade`, `openapi:breaking`.
   4. Web: Vitest, Playwright, live spec.
   5. Mobile: Jest twice, expo-doctor 20/20, contractDrift, simulator proof of the exit flows recorded in
      `PHASE10_TEST_REPORT.md`.
   6. Then, in each repository: `git checkout main && git pull && git merge --no-ff phase-10-mobile`, then
      `git tag phase-10`, then `git push origin main phase-10-mobile --tags`.
   7. In the backend, move the `test:upgrade` and `openapi:breaking` base tag from `phase-09` to `phase-10` in
      `package.json` as the first commit of Phase 11.
   8. Update PROGRESS.md (phase table, RESUME HERE).
8. **Then start Phase 11 (Insights).** Write `docs/generated/PHASE11_CONTRACT.md` first, then create branch
   `phase-11-insights`.

---

## 8. Owner items still needed

The team cannot supply these. Mocks or placeholders are in place, and each item is listed in `docs/GAPS.md` ("Owner
action needed").

- Apple Developer and Google Play accounts, store listing ids, signing, and store declarations (Play
  background-location declaration, App Store notes, privacy labels).
- Expo / EAS account and `projectId` for cloud builds.
- Firebase project (`google-services.json`) and the APNs key for real push.
- Licence for a background-location SDK (production background GPS).
- Maps provider key (Google or another provider) and a geocoding provider.
- SMS (MSG91-style, with DLT templates), WhatsApp and e-mail (SMTP / SES / SendGrid) provider accounts.
- Malware-scanning service for uploads.
- DPDP legal review of location processing (consent text, retention).
- Online payment gateway and real plan / add-on prices.
- Platform MFA method.
- Custom-domain DNS / TLS / CDN.
- Cloud hosting.
- Tooling on the build Mac:
  - **Install Maestro**, so the mobile E2E flows can run.
  - **Install an Android emulator.**
  - Optionally install Docker Desktop (gives PostGIS and Redis) and fix Watchman.
- An owner decision on whether the admin web needs Hindi / Marathi.

---

## 9. Known pitfalls (learned the hard way)

- **Migrations must be safe on databases that already hold data.** Run `npm run test:upgrade` after every migration.
  A migration that works on an empty database can still fail on a real one.
- **The DEMO seed must be idempotent on a used database.** It runs again on databases where people were added through
  the app. Phase 10 hit a unique-key error on an employee code (fixed in `e2c6289`). Never assume seeded ids or codes
  are free. Reuse existing people and never take over core DEMO people.
- **Client contract drift.** After any backend change to DTOs, routes, permissions or the form engine, run
  `npm run openapi` in the backend and then `npm run gen:api` in both clients. Otherwise the web `gen:api:check` and the
  mobile `contractDrift` test fail. Generate from the backend's **committed** state.
- **Development database vs test database.**
  - `beatplan` is the development database (seeded, used by the running app).
  - `beatplan_test` is used by the integration and e2e tests, which reset it.
  - `test:upgrade` uses its own temporary database.
  - Do not point tests at the development database, and re-seed the development database after migrations.
- **Never run integration, e2e, perf or upgrade suites in parallel.** They share the test database.
- **Rebuild the dev client** after native module changes. A stale client fails at start with "missing native module".
- **Port clashes.** 8081 belongs to another project, so use 8082 for Beatplan Metro. Web live is on 5190 and Playwright
  on 5197. If a port is busy, find the owner with `lsof -nP -iTCP:<port> -sTCP:LISTEN` and stop **only processes you
  started**.
- **Restart after a reboot.** After a Mac restart the embedded database, the backend, the web server and Metro are all
  stopped. Start them again as in section 4.
- **Usage limits pause work.** When the Claude account reaches its usage limit, the session stops. Open Claude Code
  again in the workspace folder and say "Read PROGRESS.md and HANDOVER.md and continue" (or just "continue").
  Temporary instructions such as "pause at 50 % usage tonight" apply only to the night they were given; by default work
  continues.
- **Keep the Mac awake** during long unattended runs: run `caffeinate -dimsu` in a spare terminal, or use the Energy
  settings. A sleeping Mac stops the servers and the session.
- **Shared working trees.** Several agents may work in the same repository. Commit only your own files
  (`git add <your files>`, then `git commit -- <paths>`), pull with rebase before pushing, and never reset, stash or
  delete someone else's changes.
- **Environment.** Use Node 22, and run `npm rebuild re2` after switching Node versions. If CocoaPods fails with an
  encoding error, run `export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8`.

---

## 10. First 10 minutes on a new account

1. Open a terminal in `/Users/sumagoinfotechpvtltd/Documents/BeatPlan` and start `claude` there, so that `CLAUDE.md`
   and `.claude/agents/` load.
2. Read `CLAUDE.md`, `PROGRESS.md` (RESUME HERE) and this `HANDOVER.md`.
3. Check git access with `gh auth status`, or with `git -C beatplan_back fetch` (the account needs write access to
   github.com/sumagodev1).
4. In each repository, run `git status --short` and `git log --oneline -3`. Confirm the branch is `phase-10-mobile`, and
   note any uncommitted work.
5. Run `source ~/.nvm/nvm.sh && nvm use` (Node 22.23.3).
6. Backend: start `npm run db:embedded` (its own terminal), then run `npm run prisma:migrate && npm run prisma:seed &&
   npm run build && npm start`. Check `http://localhost:3000/api/v1/docs`.
7. Web: start the live dev server on 5190 and sign in as the DEMO Org Admin.
8. Mobile: start Metro on **8082** and open the dev client on the iPhone 16 Pro simulator. Rebuild with `npm run ios` if
   it fails to start. Sign in as Rahul (`9876543210`).
9. Run quick checks: backend `npm test`, web `npm test`, mobile `npm test`. All three should be green before you change
   anything.
10. Continue at section 7 with the first step that is not done, and update `PROGRESS.md` after every task.
