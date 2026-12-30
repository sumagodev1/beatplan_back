# beatplan_back — Sumago Beatplan API

NestJS 12 (ESM, TypeScript strict) + Prisma 7 + PostgreSQL 16 with **FORCE row-level security**.
Single source of truth for API contracts: `src/contracts/` (Zod) and `docs/openapi.json`.

Status: Phases 0–9 are done, merged to `main` and tagged. Phase 10 (the phone app and the server parts it needs) is built
and reviewed; the tag `phase-10` marks its final version. Next: Phase 11 (Insights). A new developer
starts with [docs/HANDOVER.md](docs/HANDOVER.md).
See `../PROGRESS.md`, `../docs/GAPS.md`, the plain-language field-work guide `../docs/generated/FIELD_EXECUTION_GUIDE.md`,
the document index
`../docs/generated/README.md`, the plain-language engine descriptions `../docs/generated/HIERARCHY_ENGINE.md`,
`../docs/generated/FORM_ENGINE.md` and `../docs/generated/ORG_SETUP_ENGINE.md`, and the contracts
`../docs/generated/PHASE2_CONTRACT.md` … `PHASE10_CONTRACT.md` (plan / target / issue / exception / visit / attendance /
leave / task / claim states: `../docs/generated/PLAN_AND_VISIT_STATE_MACHINES.md`).

## What Phase 10 added (in plain words)

The server parts of the phone app. Details: `../docs/generated/PHASE10_CONTRACT.md` (§11 = as built; later parts of §11
replace earlier ones).

- **Offline records and forms**: the phone sends custom records and form answers through the same sync as visits.
  An organization decides per record type if it works offline. Files in records belong to the record.
- **Own daily plan** (`/mobile/plans/day`): a person with `plan.own.create` plans a day. The request goes to the approval
  inbox (rule `plan_daily_own`). An approved weekly plan wins. Plans nobody decided close when their day has passed.
- **Manager on the phone**: team summary, one person's day, live positions, team tasks, replanning, bulk approval.
- **Field work rules**: optional "Start field work" step after check-in, phone clock required from a chosen build, issues
  that become visits, check-in without a position is flagged or refused, never silent.
- **Work forms** (`GET /mobile/work-forms/:key`): the form of a visit, task or claim opens with the right to do that work.
- **Push**: adapters for Expo, Firebase and Apple behind one port, `mock` by default. Pushes are sent outside database
  transactions, silent hints on their own worker. A message about a decision opens the person's own item.
- **Clear figures**: every "done / planned" pair now also says how many planned and how many unplanned visits were done.
- **Attendance on special days**: a check-in is accepted on a day of today that already says leave, absent, weekly off or
  holiday. Half-day leave expects only the other half. Every day counts once in the totals. Leave approved or cancelled
  after the work: the day is calculated again. One writer at a time per person and day (§11.13, §11.15, §11.16).
- **"Today" is the organization's day** everywhere, never the UTC date (§11.14).
- **Migrations**: `20270201100000_phase10_policy_labels` … `20270206800000_phase10_sim3_fixes` (24). Check them on a
  `phase-09` database with data with `npm run test:upgrade`.
- **New environment variables**: `PUSH_PROVIDER` and the keys of the real push services (see "Environment variables").

## What Phase 9 added (in plain words)

New modules (each with its own folder under `src/`): **files**, **notifications**, **attendance**, **leave**,
**tracking**, **visits** (execution rules on top of the Phase 7 visit), **tasks**, **expenses**, **monitoring**; the
**approvals**, **sync**, **jobs** and **policy** modules were extended. Details: `../docs/generated/PHASE9_CONTRACT.md`
(§11 = as built), plain words: `../docs/generated/FIELD_EXECUTION_GUIDE.md`.

- **Files** (`/files/*`): signed, short-lived upload / download links; local disk (`STORAGE_DRIVER=local`, default) or
  S3 / MinIO (`s3`); content, size and (mock) virus checks; a record may name a file before it is uploaded (offline
  phones); storage is metered against the plan.
- **Notifications**: one pipeline from the outbox (in-process dispatcher) to the in-app inbox, push, e-mail, SMS and
  WhatsApp (mock adapters); 61 templates in en / hi / mr that organizations can override, preferences, quiet hours,
  dedupe, retries → DEAD, delivery log, Socket.IO gateway at `/ws`. Texts never show codes or ISO dates.
- **Attendance and corrections**: check-in / check-out through the phone's sync push with clock correction, geofence,
  fake-GPS, selfie and offline policies; status calculated from master data; automatic check-out and day close;
  corrections through the approval engine (also filed on someone's behalf); web register, today, day detail, export.
- **Leave**: types with accrual rules, balances with an append-only ledger, year end carry-forward / lapse, preview,
  calendar; approved leave writes Leave days and starts absence replanning.
- **GPS tracking**: versioned consent, batches stored only inside the work window (monthly partitions), live map,
  timeline, distance, stops, geofence events, offline / GPS-off alerts, location access audit, retention.
- **Visits**: attendance first, radius, evidence per purpose, outcomes, dynamic forms, follow-ups, joint and unplanned
  visits (optional approval), event trail; visit workflows accept evidence, state hooks and side effects.
- **Tasks** (workflow v2 with escalation), **expenses** (policies by role / grade, caps, distance from GPS, two-level
  approval, payroll export), **approvals** for every core entity with idempotent single / bulk decisions, **team live**.
- **Migrations**: `20270114100000_phase9_files` … `20270127120000_phase9_notification_hints` (17). Upgrade-safe on
  databases with earlier data (`npm run test:upgrade`). The DEMO seed adds a field day (attendance, GPS trail, visits,
  tasks, a claim and a leave request waiting for approval).
- **New environment variables**: `API_PUBLIC_URL`, `FILES_PUBLIC_BASE_URL`, `STORAGE_DRIVER`, `STORAGE_LOCAL_DIR`,
  `FILES_SIGNING_SECRET`, `OUTBOX_POLL_MS`; `JOBS_ENABLED` now also switches the outbox dispatcher and the import runner
  (see "Environment variables").

## What Phase 8 added (in plain words)

- **Planning periods and plans** (`src/planning/`): months, weeks and days generated within the organization's planning
  horizon (`org_settings.planning.daysAhead`, refused beyond it with `BEYOND_HORIZON`). Monthly plans at a node hold
  commitments (target measure + value, optional `targetRef`) and activities; weekly plans per person are generated from
  beats, visit frequency, the calendar, absences and capacity, or edited in one transaction (`POST /admin/plans/:id/edit`);
  daily plans are prepared from the approved week and published into visits. Templates, recurrences, copy, map
  candidates (bounding box + lasso), impact preview, versions.
- **Plan workflow on the approval engine**: the `plan` workflow is seed data; approvals start from the plan owner's
  node; approved plans are locked and changed through change requests (web and phone); lock time, same-day change and
  re-approval are organization policy. Field users may send their own weekly plan from the phone when their role holds
  `plan.record.submit`. Level settings `planningResponsibility` / `targetResponsibility` are enforced.
- **Targets**: target types are a master list; targets cascade by node and person (never above the parent,
  `EXCEEDS_PARENT`); the `target` workflow (draft → pending approval → published); achievement and gap from the KPI
  engine; managers see their own share and below.
- **Exceptions and carry-forward**: missed (reason list, remark for "Other"), pending, absence, present-no-visit and
  planned moves (`POST /admin/plans/:id/items/move`) are exceptions with actions that are data (`exception_action`):
  reschedule, reassign, carry forward, cancel, escalate. Every move writes an append-only carry-forward record; repeated
  carry-forward escalates; later-week moves and same-week reassignments can require approval. Work moved to someone with
  no weekly plan waits (`GET /admin/carry-forwards?waiting=true`) and joins their next plan.
- **Absence replanning, issues, week closure**: absence events list affected visits, free colleagues and suggestions;
  issues with SLA reminders and escalation up the tree; weekly closure freezes the figures and rolls open work into the
  next week. The `planning.maintenance` job (every 30 min) runs periods, week closure, daily plans, exceptions,
  present-no-visit, issue SLA and KPI steps, each isolated.
- **Phone**: `GET /mobile/plans`, the `plans` sync dataset (cursor v2, never skips rows written by long
  transactions), `/mobile/plans/week-summary`, `/mobile/plans/:id/change-requests`, `/mobile/plans/:id/transitions`,
  `/mobile/targets/me`, `/mobile/exceptions`, `/mobile/issues`.
- **Migrations**: `20270105100000_phase8_planning_core` … `20270113120000_phase8_requeue_moved_work` (12). The DEMO seed
  adds a full planning example (targets cascade, last week with carry-forward, this week approved, today published).

## What Phase 7 added (in plain words)

- **Organization setup** (`src/org-setup/`): settings (`GET|PATCH /admin/org-settings`, numbering patterns for
  employee / customer / beat codes, `GET /admin/org-settings/next-codes`), tenant profile (`/admin/org-profile`),
  calendars with shifts, dated weekly offs and holidays (`/admin/calendars`, `/admin/holidays`), a calendar per person
  (`/admin/employees/:userId/calendar`); the phone gets `orgSettings` + `calendar` in bootstrap. Organization **module
  switches** inside the subscription (`GET /admin/modules`, `PATCH /admin/modules/:key`, key `org.module.manage`;
  disabling deletes nothing).
- **Shared import framework** (`src/imports/`): versioned templates, raw CSV / XLSX upload (≤ 30 MB, parsed in a worker
  thread) → 202 → background validation → preview + `errors.csv` → commit; one savepoint per row, idempotent by key,
  runs with the uploader's current permissions and scope. Kinds `employee`, `customer`, `holiday`, `beat`. Runner is
  in-process (`ImportRunner`, chunks of 500, lease + recovery) until BullMQ.
- **People** (`src/people/`): employees (`/admin/employees`, auto ID, profiles, custom fields, territories, profile
  correction), teams (`/admin/teams`), transfer and deactivate / exit with preview and dependent hand-over
  (`/admin/employees/:id/transfer|exit[/preview]`, `/dependents`), history and `as-of` reads, **dated role history**
  (`role_assignment_history`, trigger on `user_roles`; `GET /admin/employees/:id/role-history`), batched names
  (`GET /admin/users/names`).
- **Territory and geo** (`src/geo/`): boundaries drawn or imported from GeoJSON / KML (`/admin/territories/*`, history,
  point lookup), geofences (`/admin/geofences`, circle 50–5000 m or polygon). No PostGIS yet: GeoJSON + bbox, checked
  in TypeScript; geocoding through a mock `Geocoder` adapter.
- **Customers** (`src/customers/`): full customer record, contacts, owner history, verification, **duplicate engine**
  (exact phone / tax ID / code, similar name within 200 m; out-of-scope candidates redacted; rate-limited check),
  bulk reassign with preview, scoped CSV / XLSX export, Customer 360 with notes, deactivation that cancels future
  planned visits the user may cancel.
- **Beats** (`src/beats/`): ordered customers, preferred days, frequency, priority, dated person / team assignments,
  impact preview + `confirmImpact`; mobile `GET /mobile/beats` and the `beats` sync dataset with assignment windows.
- Visit workflow v2 (Unplanned, Reschedule requested, Cancelled) applied on sync; entity record location and near-me.
- Migrations: `20261227100000_phase7_org_setup` … `20270104100000_role_history_definer` (12). The seed can be run
  again safely (DEMO customers, beats, teams, calendars).
- Plain-language description: `../docs/generated/ORG_SETUP_ENGINE.md`.

## What Phase 6 added (in plain words)

- **Shared form engine** (`packages/form-engine`, version 1.2.1): one dependency-free TypeScript file used by the
  server, the web and the phone — 22 field types, a safe JSONLogic subset for conditions and formulas, `$ctx` (user,
  state, record, role keys, channel), stable error codes, save-time checks, 17 shared fixture files. `npm run gen:engine`
  copies it into `src/form-engine/`; the clients copy it with their `npm run gen:api`. Field patterns run in **RE2**
  (native `re2`) on the server. Plain-language description: `../docs/generated/FORM_ENGINE.md`.
- **Masters and terminology**: configurable lists (`master_lists`, `master_values`; every D.2 list seeded) with import /
  export / reorder (`/admin/masters/*`), readable by any signed-in user for form filling (`GET /masters/:key/values`);
  terminology overrides (`/admin/terminology`) and effective terms for everyone (`GET /me/terminology?lang=`).
- **Entity Engine (Studio)**: tenants define entities (`/admin/studio/entities`, draft → publish with breaking-change
  checks, versions) and use their records (`/entities/:key/records`: JSONB + GIN, search, filters, keyset pages, unique
  fields, relations, CSV import ≤ 2,000 rows and export, auto-numbering). Publishing generates `entity.<key>.*`
  permissions. Custom fields on customers and people (`/admin/custom-fields`, `custom_data`).
- **Forms**: `/admin/studio/forms` (versions, publish), `GET /forms/:key/published`, submissions keep their form version.
- **Workflow engine**: `/admin/studio/workflows` (states, transitions, permissions per move, guards, evidence, side
  effects, state entry / exit actions, versions); `POST /entities/:key/records/:id/transitions`. Six default workflows
  seeded.
- **Approval & rule engine**: rules (`/admin/studio/approval-rules` + tester) routed through the reporting tree
  (LEVELS_UP, ROLE_AT_ANCESTOR, USERS), steps up to the plan limit `max_approval_levels`, ANY / ALL, SLA reminders and
  escalation (job `approvals.maintenance`), delegation, re-routing on deactivation / transfer / removed nodes, fallback
  roles (`/approvals/settings`); inbox, count, detail, actions and bulk under `/approvals/*`.
- `tenant.timezone` on `/auth/me` and mobile bootstrap; a switched-off module answers `MODULE_NOT_ENABLED`.
- Migrations: `20261220100000_phase6_masters` … `20261226110000_phase6_max_approval_levels` (8). The seed can be run
  again safely (natural-key upserts).

## What Phase 5 added (in plain words)

- **Trees**: every organization has a reporting tree (`ORG_REPORTING`) and a territory tree (`TERRITORY`), each with
  its own levels (names in English / Hindi / Marathi, depth limited by the plan) and nodes. A closure table answers
  "everything under / above this node" in one lookup and is kept correct in the same transaction as every change.
- **People placed on nodes with dates** (primary or secondary, from / to; back-dating needs `org.hierarchy.backdate`).
  Moves close the old placement and open a new one; nothing is deleted. `reports_to_user_id` is now derived from the
  reporting tree and read-only on `PATCH /admin/users/:id`; `POST /admin/users` can place the new person at once.
- **Data scope from the trees**: team scope = people placed under the person's nodes (depth from the role); territory
  scope uses the territory tree. Which keys open a tree is data (`permission_gates` `hierarchy.tree.<KEY>.view|manage`;
  the territory tree also opens with `territory.node.*`).
- **Quotas** (people per level / per node, child nodes, direct reports) on every write; `GET /admin/hierarchy/quotas/usage`.
- **Restructuring** with preview then apply (add bottom level, insert middle level, collapse middle level, remove level),
  single-use preview tokens, tree history and "as of a date" reads, integrity check / repair.
- **Hourly `hierarchy.maintenance` job**: dated placements take effect after each organization's local midnight (with
  catch-up), closure check and rebuild, derived reports-to.
- `/auth/me` and mobile bootstrap carry the person's position (`hierarchy.reporting` / `hierarchy.territory`).
- `PATCH /admin/users/:id` now requires `reason` and `version`. A deactivated person's phone gets 401
  `ACCOUNT_INACTIVE`.
- Migrations: `20261217100000_phase5_hierarchy` (builds the trees from Phase 4 reporting lines),
  `20261218100000_phase5_review_fixes`, `20261219100000_phase5_territory_tree_gates`. Re-seed to get the DEMO trees
  (India → West Zone → Maharashtra → Nashik Area → Nashik Team 1).

## What Phase 4 added (in plain words)

- **Permission catalogue**: 89 permissions (`module.entity.action`, e.g. `customer.record.view`), each marked Web,
  Mobile, Both or Platform, some marked sensitive. Kept by Sumago as data (`permission_catalogue`), read with
  `GET /admin/permissions`.
- **Roles** built by each organization from permissions: 10 templates (Org Admin, Business Head, Regional Manager,
  Manager, Team Leader, Field Employee, Dealer, Auditor, plus platform-only Super Admin and Partner Admin), create from a
  template, clone, edit, deactivate (move holders to another role), delete only if never used, full version history,
  list of holders (`GET /admin/users?roleId=`). Eight A2.4 example roles (National Head … HR Administrator) are seeded
  as demo data in the `DEMO` organization.
- **Login channel calculated, then confirmed**: the system works out Web / Mobile / Both from a role's permissions; a new
  or widened role works only after the Org Admin confirms (`POST /admin/roles/:id/confirm-channel`). Narrowing applies
  at once and ends sessions on the lost channel. A plan or module change recalculates every role.
- **Several roles per person** (`PUT /admin/users/:id/roles`): permissions and channels are the union. No role
  switching. Nobody can give more than they hold, and the organization can never lose its last role manager.
- **Data scope per permission** (Own, Reporting subtree with optional depth such as "direct reports only", Territory
  subtree — read from the territory tree since Phase 5 — and Org). A wide scope from one role never applies to another role's
  permissions. Rules: `../docs/generated/DATA_SCOPE_RULES.md`. Applied to users, devices, sessions, login history,
  exports, policies, audit trail and mobile sync pull.
- **Policies** Organization → Role → Employee (attendance, visits, GPS / tracking, devices, beat plans, customer
  onboarding, override layers) with `GET /admin/users/:id/effective-policy`; the organization can switch the role or
  employee override layer off. Policy fields are data (`policy_fields`).
- **Menus from the server**: `GET /me/navigation?surface=` and inside mobile bootstrap, filtered by permission and the
  plan's modules (`navigation_items`, `navigation_surfaces`, `permission_gates`).
- **Tenant audit log**: `GET /admin/audit-logs` (`audit.log.view`) and `GET /admin/audit-logs/export.csv` (also needs
  `audit.log.export`; the export itself is audited).
- **Location disclosure** acceptance from the phone (`POST /mobile/me/location-disclosure`, text version from the server).
- **Security**: every route must declare its permission (default deny); every API answer is sent with
  `Cache-Control: no-store`; the sign-in limit counts per person (IP + organization + identifier) under a higher
  per-IP ceiling.
- **Published for the clients**: `npm run openapi` also writes `docs/authz-seed.json` (catalogue, templates, system and
  demo roles, gates, menus, policy fields) and `docs/ROLE_PERMISSION_CHANNEL_MATRIX.md` (readable matrix, copied to
  `../docs/generated/`). Unit tests fail if either file is stale.

## What Phase 3 added (in plain words)

- **Organizations**: a Super Admin creates an organization in one step (wizard: details, plan, first Org Admin,
  template settings). Its life cycle (Trial → Active → Suspended / Expired → Archived) follows rules stored as data, with
  a history and a reason for every change.
- **Subscriptions and billing**: plans, prices per billing cycle and hierarchy depth, add-ons, trials, manual payment
  records, renewal reminders (30 / 15 / 7 / 1 days), plan changes now or at the next cycle, and a check before a
  downgrade. Nightly jobs send reminders, expire or renew subscriptions and measure usage.
- **Entitlements and quotas**: which modules and limits an organization has (plan + add-ons + Super Admin overrides).
  Switched-off modules are blocked on the web, the phone and sync. User, hierarchy-depth, per-level and device limits
  are enforced; alerts are raised at 80 / 90 / 100 % of a limit.
- **Branding and custom domains**, **configuration snapshots with rollback**, **time-boxed read-only support access**.
- **Super Admin console data**: platform users and roles, system settings, dashboard, usage and licence report,
  organization users / devices / audit views (personal data masked), platform audit log and security events, CSV
  exports (row cap, audited).

## Requirements

- Node.js 22 (minimum 20.19, see `engines` in `package.json`) and npm (the repo uses `package-lock.json`). The repo pins
  **22.23.3** in `.nvmrc` — run `nvm use` in this folder. The native `re2` module (RE2 patterns of the form engine) is
  built for the Node version that ran `npm install`: after switching Node versions (e.g. a Node 20 default shell)
  `re2.node … NODE_MODULE_VERSION` errors are fixed with **`npm rebuild re2`** (or `npm ci`).
- PostgreSQL 16: Docker (`docker compose up -d`) **or** the embedded PostgreSQL started by `npm run db:embedded`
  (no Docker needed; used on the build Mac and for the integration tests).

## Quick start

```bash
cp .env.example .env            # local placeholders only — no real secrets
npm install                     # also runs `prisma generate`

# Database — EITHER Docker (preferred: PostGIS + Redis + MinIO + Mailpit) ...
docker compose up -d
# ... OR, without Docker, an embedded PostgreSQL 16 (binaries from the embedded-postgres dev dependency):
npm run db:embedded             # keep running in its own terminal

npm run prisma:migrate          # migrations (incl. RLS) + API login role + closure-history fill (short blocks)
npm run prisma:seed             # demo tenant DEMO, field employee 9876543210, masters, visits, app_versions
npm run dev                     # http://localhost:3000/api/v1  (Swagger UI: /api/v1/docs)
                                # or, as in production: npm run build && npm start
```

**Deployment: stop the API during `npm run prisma:migrate`.** Since Phase 11 B2 the command also fills the per-day
closure history of every tree (`scripts/closure-history-fill.mjs`, short transactions, resumable). An API of the
version before B2 that keeps running meanwhile moves nodes without writing closure history; the hourly
`hierarchy.maintenance` job of the new version finds such nodes (open closure-history rows ≠ live closure) and rebuilds
their history from the structure history, but until then per-day figures of those nodes can be wrong. Start the new
API after the command has finished.

Dev logins (seed data, development only):

| Who                                                       | Channel                                                             | Login                                                                                                                                          |
| --------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Field employee                                            | MOBILE                                                              | org `DEMO`, mobile `9876543210`, OTP `123456` or password `Demo@1234`                                                                          |
| Manager                                                   | WEB + MOBILE                                                        | org `DEMO`, `9876543211` / `Demo@1234`                                                                                                         |
| Two more field employees of the manager's team (Phase 10) | MOBILE                                                              | org `DEMO`, `9876543213` and `9876543214` / `Demo@1234` (a person the organization already added with the same code or number is kept instead) |
| Org admin                                                 | WEB + MOBILE (no mobile menu until `portal.mobile.access` is added) | org `DEMO` (or discover by e-mail domain `demo.local`), `admin@demo.local` / `Demo@1234`                                                       |
| Super Admin (platform)                                    | WEB only                                                            | `superadmin@beatplan.local` / `ChangeMe!2026` (`SEED_SUPERADMIN_PASSWORD`)                                                                     |

New platform users (Super Admin → Users) receive a set-password link; in development it is printed to the server log.

`NODE_ENV` is required (development | test | production). The fixed OTP, the console SMS and console e-mail adapters,
`.env.example` placeholder secrets and Swagger (unless `SWAGGER_ALLOW_IN_PRODUCTION=true`) are refused by config
validation when `NODE_ENV=production`; the seed runs only when `NODE_ENV` is development or test. Behind a reverse proxy
set `TRUST_PROXY` (default `false`: X-Forwarded-For is ignored). Password-reset e-mails (platform) are printed to the server log in dev.

### Environment variables

`.env.example` is the single source (every variable is commented there). The groups are:

| Group                           | Variables                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime                         | `NODE_ENV` (required), `PORT`, `LOG_LEVEL`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Database                        | `DATABASE_URL` (restricted API role, RLS applies), `MIGRATION_DATABASE_URL` (owner, migrations + seed), `TEST_DATABASE_URL`; `DB_POOL_MAX` (connections per instance, 20), `DB_POOL_TIMEOUT_MS` (wait for a free one before 503, 3000), `DB_TX_GUARD` (`strict` = a second connection inside a transaction is an error, default in tests; `warn` = logged, default elsewhere)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Tenant auth                     | `JWT_ACCESS_SECRET`, `JWT_ACCESS_TTL_SECONDS` (900 = 15 min), `REFRESH_TOKEN_TTL_DAYS`, `REFRESH_REUSE_GRACE_SECONDS`, `PASSWORD_RESET_MAX_PER_DAY`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| OTP / SMS                       | `OTP_PEPPER`, `OTP_TTL_SECONDS`, `OTP_RESEND_SECONDS`, `OTP_MAX_ATTEMPTS`, `OTP_MAX_PER_WINDOW`, `OTP_DEV_FIXED_CODE` (dev only), `SMS_PROVIDER` (`console` in dev)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Platform (Super Admin)          | `PLATFORM_JWT_ACCESS_SECRET` (must differ from the tenant secret), `PLATFORM_REFRESH_TOKEN_TTL_DAYS`, `PLATFORM_RESET_TOKEN_TTL_MINUTES`, `PLATFORM_INVITE_TTL_HOURS` (platform-user invitation link, default 72), `EXPORT_MAX_ROWS` (CSV export cap, default 10 000), `REPORT_TIMEOUT_MS` (longest single query of a standard report, default 10 000), `REPORT_RUNS_PER_PERSON` and `REPORT_RUNS_MAX` (standard reports at once per person and per instance, default 2 and 8; keep the second well below `DB_POOL_MAX`), `PLATFORM_WEB_URL`, `EMAIL_PROVIDER`, `EMAIL_FROM`, `SEED_SUPERADMIN_PASSWORD` (dev seed only)                                                                                                                                                                                                                                                                                                              |
| Jobs (Phase 3, widened Phase 9) | `JOBS_ENABLED` switches every background worker of this instance — the job scheduler, the outbox dispatcher (notifications, workflow side effects) and the import runner; unset = on, except `NODE_ENV=test` (off); set it on **one** instance only until BullMQ. `OUTBOX_POLL_MS` (dispatcher poll, default 2000), `JOBS_TIMEZONE`, `JOBS_TICK_SECONDS`, `JOBS_ALLOW_FUTURE_AS_OF` (test / demo only, refused in production)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Exports (Phase 11)              | `EXPORT_JOB_MAX_ROWS` (2 000 000), `EXPORT_PDF_MAX_ROWS` (10 000 rows of one PDF; the fonts are in `assets/fonts`), `EXPORT_JOB_MAX_BYTES` (1 GB), `EXPORT_JOB_MAX_MINUTES` (60), `EXPORT_JOB_MAX_SUBJECTS` (100 000 people, customers or nodes one file stores by id; above it the file is held against a hash of the person's scope): limits of one export job; `EXPORT_WORKERS` (2) = jobs at once in this instance, 0 = none; several instances share the work through the database; `EXPORT_SPOOL_DIR` (`.local/export-spool`) = temporary files, needs free space of `EXPORT_WORKERS` × the largest file. **In production** set `EXPORT_WORKERS=0` on every server that answers requests and run exports on one server of its own (the one with `JOBS_ENABLED=true`, `EXPORT_WORKERS=2`): packing a large file takes processor time and memory that requests would miss. That server looks for waiting exports every 15 seconds |
| Files (Phase 9)                 | `STORAGE_DRIVER` = `local` (default; objects in `STORAGE_LOCAL_DIR`, links served by the API) or `s3` (needs `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_REGION`); `FILES_SIGNING_SECRET` (optional, derived from the JWT secret when unset); `FILES_PUBLIC_BASE_URL` (absolute URL used as is, or a path — default `/api/v1` — joined to `API_PUBLIC_URL`); `API_PUBLIC_URL` (the address phones and browsers use to reach the API, e.g. a LAN IP for a real phone or `http://10.0.2.2:3000` for the Android emulator; unset outside production = the request's origin; **required in production with `STORAGE_DRIVER=local`**). Upload / download links handed to clients are always absolute                                                                                                                                                                                                                 |
| Push (Phase 10)                 | `PUSH_PROVIDER` = `mock` (default; nothing leaves the server; refused in production), `expo` or `native` (Firebase and Apple). Settings of the real services: `EXPO_ACCESS_TOKEN` (Expo), or `FCM_SERVICE_ACCOUNT_FILE` and `APNS_KEY_FILE`, `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_TOPIC`, `APNS_HOST`. The owner provides them; never commit them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Custom domains (Phase 3)        | `DOMAIN_VERIFIER` = `mock` (dev / test default) or `dns` (TXT lookup; **production must set `dns`**)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Maps                            | `MAP_KEYS_SECRET` (seals the map keys the Super Admin enters; required in production, optional locally, where it is derived from `JWT_ACCESS_SECRET`; when it is lost or changed the stored keys can no longer be read: screens show the simulated map and Google Roads stops until the Super Admin enters the keys again), `ROADS_PROVIDER` = `mock` (default; contacts nobody) or `google`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Sync                            | `SYNC_CURSOR_SECRET`, `SYNC_CURSOR_TTL_DAYS`, `SYNC_PULL_PAGE_SIZE`, `SYNC_OFFLINE_THRESHOLD_SECONDS`, `SYNC_PULL_SAFETY_LAG_MS`, `SYNC_RESHAPE_SPREAD_HOURS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| HTTP / security                 | `CORS_ORIGINS`, `RATE_LIMIT_*`, `AUTH_RATE_LIMIT_TTL_SECONDS` + `AUTH_RATE_LIMIT_MAX` (per IP + organization + identifier, default 20) + `AUTH_IP_RATE_LIMIT_MAX` (per-IP ceiling, default 200; new in Phase 4), `REFRESH_RATE_LIMIT_*`, `TRUST_PROXY`, `SWAGGER_ENABLED`, `SWAGGER_ALLOW_IN_PRODUCTION`, `APP_VERSION_CACHE_SECONDS`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Organization look-up (Phase 7)  | `ORG_LOOKUP_RATE_LIMIT_TTL_SECONDS` (default 60) + `ORG_LOOKUP_RATE_LIMIT_MAX` (per IP + org code or e-mail domain, default 10) + `ORG_LOOKUP_IP_RATE_LIMIT_MAX` (per-IP ceiling over all look-ups, default 60) — `/auth/discover` has its own buckets, separate from sign-in                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Duplicate check (Phase 7)       | `PROBE_RATE_LIMIT_TTL_SECONDS` (default 60) + `PROBE_RATE_LIMIT_MAX` (per session + IP, default 30) — limits `POST /admin/customers/duplicates/check` so it cannot be used to list customers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Dev services                    | `REDIS_URL`, `SMTP_HOST`, `SMTP_PORT` (not used by code yet); `S3_*` (used with `STORAGE_DRIVER=s3`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

## Test, build and contract

```bash
npm run lint && npm run typecheck
npm test                        # unit tests (no database)
npm run test:int                # integration tests (needs PostgreSQL: Docker or `npm run db:embedded`)
npm run test:e2e                # HTTP journeys against real PostgreSQL (mobile journey, Asset approval, Phase 7 org, P.2 business example, Phase 9 field day, Asset record from the phone)
npm run test:night              # unit tests at 00:30 and 23:30 India time, then the after-midnight database tests (needs PostgreSQL)
npm run test:perf               # 50k-node hierarchy, 100k records / approval routing, 10k employee + 50k customer imports, Phase 8 planning and Phase 9 field work at 10k employees (needs PostgreSQL)
npm run test:upgrade            # upgrade regression: the phase-09 release + its DEMO data → current migrations → seed twice (default and customized scenarios; needs git + PostgreSQL)
npm run openapi:breaking        # fails when docs/openapi.json breaks the previous phase tag (removed paths / enum values, new required request fields)
npm run test:cov                # unit tests with coverage
npm run gen:engine              # copy packages/form-engine/src/index.ts into src/form-engine/ (also run by `npm run openapi`)
npm run build                   # compile to dist/
npm run openapi                 # regenerate docs/openapi.json, docs/authz-seed.json and docs/ROLE_PERMISSION_CHANNEL_MATRIX.md,
                                # then run `npm run gen:api` in beatplan_front and beatplan_mobileapp
```

Before you run them:

- Run **one database suite at a time**. `test:int`, `test:e2e`, `test:perf` and the last part of `test:night`
  empty the same test database at the start.
- If PostgreSQL is off, database tests are **skipped**, not failed. Check the number of passed tests.
- `test:perf` needs quiet time on the computer. Stop other test runs and builds first.
- `test:upgrade` needs `TEST_DATABASE_URL` and `DATABASE_URL` in `.env` and a running PostgreSQL. It uses its own database
  (`<test db>_upgrade`) and a temporary git working copy; after an aborted run use `git worktree prune`.

Status at the end of Phase 10 (2026-12-24, `db668e0`): **875 unit**, **1057 integration** (130 files) and **17 e2e** tests
pass, and `test:night` passes; `test:upgrade` from `phase-09` OK in both scenarios; `openapi:breaking` vs `phase-09`:
0 findings. The performance suite passed 12 of 12. `docs/openapi.json` has 451 paths and
`docs/authz-seed.json` 131 permission keys. Phase 10 suites: `test/integration/phase10-*.int-spec.ts` and
`test/e2e/asset-entity-mobile.e2e-spec.ts`. The integration test app also checks every JSON answer against its documented
shape (`test/support/contract-check.ts`).

End of Phase 9 (2026-12-22, `f013158`; full report `../docs/generated/PHASE9_TEST_REPORT.md`): lint and
typecheck clean; **817 unit** (69 files), **761 integration** (98 files, run twice), **16 e2e** (incl.
`test/e2e/field-day.e2e-spec.ts`: attendance → GPS → visit with photo → task → claim → leave → manager approvals →
team live → check-out) and **perf 12/12** (`test/perf/phase9-field.perf-spec.ts` at 10,000 employees: GPS ingest of
200,000 samples 25.7 s, live map 113 ms, team live 285 ms, register page 24 ms, offline alerts 4.6 s, day summaries
1.4 s, automatic check-out 5.2 s, day close 18.3 s, accrual 3.2 s); `test:upgrade` OK in both scenarios;
`openapi:breaking` vs `phase-08`: 0 findings. Every Phase 9 service folder has ≥ 80 % line coverage (unit + integration).
`docs/openapi.json` has 432 paths. Phase 9 suites: `test/integration/phase9-*.int-spec.ts` (files, notifications,
attendance, leave, tracking, visits, visit workflow, tasks, expenses, approvals, approval idempotency, monitoring,
producers, demo, security audit, attack).

End of Phase 8 (2026-12-21, `2c5ce05`): lint and typecheck clean; **568 unit**, **648 integration**
(82 files), **14 e2e** (incl. `test/e2e/p2-business-example.e2e-spec.ts`, the BUILD_GUIDE P.2 example: monthly target →
weekly plans → daily visits → misses → absence → reassign → carry forward → week closure → next week) and **perf 5/5**
(`test/perf/phase8-planning.perf-spec.ts`, 10,000 employees × 20 visits: week closure 45.6 s, KPI step 15.2 s, daily
generation 10.3 s, open-week summary 0.7 s); `src/planning` coverage 90.8 % lines / 75.1 % branches / 94.4 %
functions. `docs/openapi.json` has 347 paths. Phase 8 suites: `test/integration/phase8-*.int-spec.ts` (plans,
generation, targets, exceptions, replanning / issues, week closure, plans sync, job, review fixes, security audit,
attack, close-out, simulator fixes, waiting work) and the `M.2-#24` block in `authz-m2.int-spec.ts`.

End of Phase 7 (2026-12-17, `d7a8cff`): **541 unit**, **554 integration**
(68 files, run twice), **7 e2e** (incl. `test/e2e/phase7-org.e2e-spec.ts`: duplicates at 199 / 201 m, transfer history,
M.2 rows) and **4 perf** tests pass; build passes. `docs/openapi.json` has 282 paths. Phase 7 suites are
`test/integration/phase7-*.int-spec.ts` (org setup, people, transfer, geo, customers, beats, carried gaps, review fixes,
attack regressions, security audit 2, RLS of every Phase 7 table, route auth matrix); perf
`test/perf/phase7-imports.perf-spec.ts`: 10,000 employees ~92–101 s, 50,000 customers ~45–73 s, re-imports 6–16 s,
50k customer list ~60 ms. (End of Phase 6: 457 unit, 455 integration, 4 e2e, 209 paths. End of Phase 5: 340 unit,
365 integration, 2 e2e, 154 paths.)

## Scripts

| Script                                                                                            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dev` / `start` / `build`                                                                         | watch mode / run `dist/main.js` / compile                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `lint`, `typecheck`                                                                               | ESLint (type-aware) + Prettier rules, `tsc --noEmit`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `test`                                                                                            | unit tests (Vitest, no database)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `test:int`                                                                                        | integration tests against real PostgreSQL (`TEST_DATABASE_URL`; schema is reset + migrated). Skipped with a clear message when the database is unreachable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `test:e2e`                                                                                        | HTTP journeys against real PostgreSQL (mobile journey, Asset approval, Phase 7 org, P.2 business example, Phase 9 field day)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `test:night`                                                                                      | the unit suite with the clock at 00:30 and at 23:30 (`BP_CLOCK=HH:MM`, zone `BP_CLOCK_TZ`, default Asia/Kolkata), then `phase10-night-dates.int-spec.ts`. The database clock cannot be moved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `test:upgrade`                                                                                    | upgrade regression (`scripts/upgrade-check.mjs`): builds the `phase-09` release with its own DEMO data in a temporary database (`<test db>_upgrade`), applies the current migrations and seeds twice; checks one published workflow version each, customized workflows kept, row counts stable. Never touches the test or dev database                                                                                                                                                                                                                                                                                                                                                                 |
| `openapi:breaking`                                                                                | `scripts/openapi-breaking.mjs`: compares `docs/openapi.json` with the previous phase tag (`phase-09`); deliberate breaks need `docs/openapi-breaking-allow.json` + a DECISIONS row. Move the base tag in `package.json` with the first commit of the next phase, for `test:upgrade` too. Moving it to `phase-10` also needs a change in `scripts/upgrade-check.mjs`: its test people and its rule `plan_daily_own` already exist in the Phase 10 demo data                                                                                                                                                                                                                                             |
| `test:perf`                                                                                       | stress tests: 50,000-node hierarchy restructures (`hierarchy-50k.perf-spec.ts`, fails above 30 s), Phase 6 records / approval routing (`phase6-records-approvals.perf-spec.ts`), Phase 7 imports (`phase7-imports.perf-spec.ts`: 10,000 employees, 50,000 customers, re-imports, error reports, 50k list) Phase 8 planning (`phase8-planning.perf-spec.ts`: daily generation and publish, week closure, KPI, reads at scale) and Phase 9 field work (`phase9-field.perf-spec.ts`: GPS ingest, live map, team live, register, offline alerts, summaries, automatic check-out, day close, accrual; ceilings overridable with `PERF_<NAME>_CEILING_MS`); `PERF_N` sets the employee count, default 10,000 |
| `gen:engine`                                                                                      | copies the shared form engine (`packages/form-engine/src/index.ts`) into `src/form-engine/index.ts`; a unit test fails when the copy is stale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `prisma:migrate`, `prisma:migrate:dev`, `prisma:seed`                                             | migrations + API role, dev migrations, demo seed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `openapi`                                                                                         | runs `gen:engine`, then writes `docs/openapi.json`, `docs/authz-seed.json` and `docs/ROLE_PERMISSION_CHANNEL_MATRIX.md` (no database needed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `db:embedded`                                                                                     | local PostgreSQL 16 without Docker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `npx tsx scripts/gen-catalogue-delta-sql.ts --tag <t> --keys k1,k2 --lists l1,l2` (tool, Phase 7) | prints the idempotent SQL of a catalogue delta (new permission keys, gates, navigation, master lists + back-fill of existing organizations) for a migration; the seed stays the single source                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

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
  admin/         org-admin users (list / detail / edit / roles / export, scoped), devices (revoke + wipe, reactivate),
                 login history, sessions, entitlements, tenant audit log + export
  rbac/          permission catalogue, roles (state machine, versions, templates, channel confirmation), AuthzService
                 (effective permissions, channels, scope per permission, cached by version), ScopeService (SQL subtree),
                 PermissionGuard (default deny), navigation (`/me/navigation`)
  hierarchy/     trees, levels, nodes, closure table, dated assignments, scope SQL, quotas, restructure preview / apply,
                 history and "as of", integrity check, hourly maintenance job (see ../docs/generated/HIERARCHY_ENGINE.md)
  form-engine/   vendored copy of packages/form-engine (do not edit here; `npm run gen:engine`)
  forms-runtime/ engine host: `$ctx` from the verified session, RE2 patterns, master option resolution
  masters/       master lists / values, terminology (admin + read for every signed-in user)
  entities/      Studio entities, records, relations, import / export, auto-numbering, custom fields, generated permissions
  forms/         Studio forms, published forms, submissions
  workflows/     Studio workflows, transitions runtime, side effects / state actions to the outbox
  approvals/     rules + tester, routing through the closure table, inbox / actions / bulk, delegation, SLA job
  org-setup/     org settings + profile, calendars, shifts, weekly offs, holidays, module switches, next codes
  imports/       shared import framework (templates, upload, worker-thread parsers, ImportRunner, error report)
  people/        employees, teams, territories, transfer / exit + dependents, history, as-of, role history
  geo/           shared geo module (GeoJSON / KML, validation, point-in-polygon, haversine), boundaries, geofences,
                 Geocoder adapter (mock)
  customers/     customers, contacts, assignments, history, duplicates, verification, reassign, export, 360, notes
  beats/         beats, ordered customers, dated assignments + windows, impact, history, mobile beats
  planning/      Phase 8: periods, plans (month / week / day), builder, change requests, targets + KPI, exceptions,
                 carry-forward, absence replanning, issues, week closure, planning.maintenance job
  files/         Phase 9: presign / blob / complete / download, purposes, storage adapters (local, S3), mock scanner
  notifications/ Phase 9: catalogue, templates, preferences, quiet hours, outbox dispatcher, channel adapters, /ws gateway
  attendance/    Phase 9: check-in / out (sync handler), status from masters, corrections, register, exports, jobs
  leave/         Phase 9: leave requests, balances + ledger, accrual, year end, absence triggers, preview, calendar
  tracking/      Phase 9: consent, GPS batches (partitioned), live map, timeline, distance, geofence events, alerts
  visits/        Phase 9: execution rules (attendance first, radius, evidence, outcomes, forms, follow-ups), web reads
  tasks/         Phase 9: tasks, workflow v2 (incl. escalation), comments, reassign, overdue job, phone sync
  expenses/      Phase 9: claims, items, policies by role / grade, distance, exports, phone sync
  monitoring/    Phase 9: team live view (web + mobile)
  policy/        policy engine Organization → Role → Employee, policy fields as data, effective policy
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
packages/form-engine/  shared form / condition engine (one file) + fixtures 01–17, copied by both clients
prisma/          schema.prisma, migrations (init + raw SQL RLS/roles/composite FKs), seed
test/            support (harness, global setup, in-memory sync store), integration/, e2e/
```

### Request pipeline (BUILD_GUIDE F.1)

`requestContextMiddleware` → `ThrottlerGuard` → `PlatformGuard` (platform routes only) → `AuthGuard` (JWT, 15 min) →
`TenantGuard` (tenant **only** from the token; org status, session, user status, roles) → `OrgStatusGuard`
(SUSPENDED/EXPIRED blocked, ARCHIVED read-only) → `AppVersionGuard` (force update, maintenance windows) →
`DeviceGuard` (revoked → DEVICE_REVOKED + wipe) → `ChannelGuard` (request channel = session channel ∈ the user's
granted channels) → `PermissionGuard` (`@RequirePermissions` / `@RequireAnyPermission`; a route without a declaration is
refused) → `EntitlementGuard` (module enabled + active subscription) → controller → service (data scope per permission,
validation, tenant transaction: business change + audit + outbox) → `ResponseInterceptor` / `AllExceptionsFilter`.

### Two authentication boundaries

- **Tenant**: audience `beatplan:tenant`, `JWT_ACCESS_SECRET`, refresh `<tenantId>.<id>.<secret>`, tables `users`,
  `user_credentials`, `sessions`, `refresh_tokens`, `login_history` (all FORCE RLS).
- **Platform (Super Admin)**: audience `platform`, `PLATFORM_JWT_ACCESS_SECRET` (must differ), refresh `plt.<id>.<secret>`,
  tables `platform_users`, `platform_sessions`, `platform_refresh_tokens`, `platform_login_history`,
  `platform_security_events`, `platform_audit_logs`, `platform_settings`. Web only: `X-App-Platform: android|ios` → 403.
- Security policy is data: tenant `policy_settings.auth` (`loginMethods`, `password`, `lockout`) and `device.maxPerUser`;
  platform `platform_settings` (`security.lockout`, `security.password`, `platform.mfa`).

### Tenant isolation

- Every tenant table has `tenant_id`, composite `(tenant_id, id)` uniques and composite FKs.
- `ENABLE` + `FORCE ROW LEVEL SECURITY` with policy `tenant_isolation_policy`:
  `tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid`.
- The API connects as `beatplan_api` (member of `beatplan_app`: not owner, `NOSUPERUSER`, `NOBYPASSRLS`).
  Migrations / seed use the owner (`MIGRATION_DATABASE_URL`). `audit_logs`, `platform_audit_logs`, `login_history` and
  `platform_login_history` are append-only for the API role. Audit rows carry ip, user agent, device id, channel, reason.
- Column names follow BUILD_GUIDE A2.9 where the concept exists (`tenants.tenant_code / branding_settings /
policy_settings`, `users.full_name`, `roles.is_system_role`, `tenant_terminology.term_key`, index
  `idx_users_active_mobile`) — Prisma field names are unchanged via `@map`.

### Standard envelopes

- success `{ success: true, data, meta: { requestId, timestamp }, pagination? }`
- error `{ success: false, error: { code, message, details?, retryable }, meta: { requestId } }` — codes in
  `src/contracts/error-codes.ts` (H.1 list + `INTERNAL_ERROR`).

### Endpoints (all under `/api/v1`, see `docs/openapi.json`)

- Public: `GET /health`, `GET /health/ready`, `GET /app-config`
- Tenant auth: `POST /auth/discover | otp/request | otp/resend | otp/verify | password/login | password/forgot |
password/reset | refresh | logout`, `POST /auth/password/change`, `GET /auth/me`, `GET /auth/sessions`,
  `DELETE /auth/sessions/:id`
- Mobile: `POST /mobile/devices/register | devices/heartbeat` (heartbeat returns device status, wipe order,
  `configurationVersion` and `tenantConfigVersion` so the app knows when to reload release policy or tenant settings), `PATCH /mobile/profile/confirm`, `POST /mobile/me/location-disclosure`, `GET /mobile/bootstrap`
  (permissions, channels, scope per permission, effective policy, navigation),
  `POST /mobile/sync/push`, `GET /mobile/sync/pull`
- Organization (each route needs its permission key, data scope applies): users `GET|POST /admin/users` (quota-checked,
  `?roleId=` lists holders), `GET|PATCH /admin/users/:id`, `PUT /admin/users/:id/roles`, `GET /admin/users/export.csv`,
  `GET /admin/users/:id/login-history`; roles `GET|POST /admin/roles`, `GET|PATCH|DELETE /admin/roles/:id`,
  `/admin/roles/from-template`, `/:id/clone | confirm-channel | activate | deactivate | history`, `GET /admin/roles/matrix`,
  `GET /admin/role-templates`, `GET /admin/permissions`; policies `GET|PUT /admin/policies`,
  `/admin/roles/:id/policy-overrides`, `/admin/users/:id/policy-overrides`, `GET /admin/users/:id/effective-policy`;
  `GET /admin/audit-logs` (+ `export.csv`); hierarchy `/admin/hierarchy/*`: `GET /trees`, `GET|POST|PATCH
/trees/:tree/levels[/:id]`, `GET /trees/:tree/nodes | full | history`, `GET|POST|PATCH|DELETE /nodes[/:id]`,
  `POST /nodes/:id/move`, `GET /nodes/:id/descendants | ancestors | assignments` (`?asOf=`), `POST /assignments`,
  `POST /assignments/:id/end`, `POST /users/:id/transfer`, `GET /users/:id/assignments`, `GET /unplaced`,
  `GET /quotas/usage`, `POST /trees/:tree/restructure/preview | apply`, `GET /restructure-operations/:id`,
  `POST /trees/:tree/integrity-check`; devices `GET /admin/devices`, `POST /admin/devices/:id/revoke | reactivate`;
  `GET /admin/sessions`, `POST /admin/sessions/:id/revoke`; `GET /admin/entitlements`; `GET /admin/support-access` + revoke
- Phase 6 (metadata engines): Studio `/admin/studio/entities | forms | workflows | approval-rules` (+ `publish`,
  `activate`, `deactivate`, rule `test`), `/admin/masters/*`, `/admin/terminology`, `/admin/custom-fields[/:target]`;
  runtime `GET /masters/:key/values`, `GET /me/terminology`, `GET /entities[/:key]`, `/entities/:key/records[/:id]`
  (+ `export.csv`, `imports`, `relations`, `workflow`, `transitions`), `GET /forms`, `GET /forms/:key/published`,
  `/forms/:key/submissions`, `GET /custom-fields/:target`, `/approvals/inbox` (+ `count`), `/approvals/requests/:id`
  (+ `actions`), `POST /approvals/bulk`, `/approvals/delegations`, `GET|PUT /approvals/settings`
- Phase 7 (organization setup, people, territory, customers, beats): `/admin/org-settings` (+ `next-codes`),
  `/admin/org-profile`, `/admin/modules[/:key]`, `/admin/calendars[/:id]` (+ `weekly-offs`, `days`, `shifts`),
  `/admin/holidays`, `/admin/imports` (`templates`, `/:kind` upload, `/:id`, `rows`, `errors.csv`, `commit`, `cancel`),
  `/admin/employees` (+ `next-code`, `/:id`, `territories`, `calendar`, `correction/resolve`, `dependents`,
  `transfer[/preview]`, `exit[/preview]`, `history`, `as-of`, `role-history`), `/admin/teams` (+ `members`),
  `GET /admin/users/names`, `/admin/territories` (`boundaries`, `boundaries/import`, `locate`, `/:nodeId/boundary`
  - `history`), `/admin/geofences`, `/admin/customers` (+ `verification-states`, `export`, `duplicates[/check]`,
    `duplicates/:id/resolve`, `reassign[/preview]`, `/:id`, `360`, `history`, `notes`, `deactivate[/preview]`,
    `activate`, `verify`), `/admin/beats` (+ `/:id`, `history`, `impact`, `customers`, `assignments`,
    `assignments/:assignmentId/end`), `GET /mobile/beats`
- Phase 8 (planning, targets, exceptions): `/admin/planning/periods` (+ `generate`), `/admin/plans` (+ `states`, `/:id`,
  `edit`, `items`, `items/remove`, `items/move`, `sequence`, `generate`, `copy`, `apply-template`, `candidates`,
  `impact`, `transitions`, `change-requests`, `versions[/:version]`), `/admin/plan-templates`, `/admin/plan-recurrences`,
  `/admin/plan-change-requests` (+ `decision`, `cancel`), `/admin/planning/daily/generate|publish`,
  `/admin/targets` (+ `achievement`, `/:id`, `allocations`, `history`, `transitions`), `GET /admin/kpi-definitions`,
  `/admin/exceptions` (+ `counts`, `bulk-actions`, `/:id`, `actions`), `GET /admin/carry-forwards`,
  `/admin/replanning-events` (+ `/:id`, `transitions`), `/admin/issues` (+ `comments`, `escalate`, `transitions`),
  `/admin/planning/week-closures`, `/admin/planning/weeks/close|summary`; phone `/mobile/plans` (+ `week-summary`,
  `change-requests`, `transitions`), `/mobile/targets/me`, `/mobile/exceptions`, `/mobile/issues`
- Phase 9 (field execution): files `/files/purposes`, `/files/presign-upload`, `/files/blob/:token`, `/files/:id`
  (+ `complete`, `presign-download`); me `/me/notifications` (+ `count`, `read`), `/me/notification-preferences`,
  `/me/preferences`, `/me/push-tokens`, `/me/attendance` (+ `days/:id`); admin `/admin/attendance/{register,today,
days/:id,corrections,exports}`, `/admin/leave/{requests,balances,ledger,calendar,preview}`,
  `/admin/tracking/{live,timeline,distance,geofence-events,alerts,compliance,access-audit}`, `/admin/team/live`,
  `/admin/visits` (+ `states`, `summary`, `/:id`), `/admin/tasks` (+ `states`, `/:id`, `comments`, `reassign`,
  `transitions`), `/admin/expense-claims`, `/admin/expense-policies` (+ `activate`, `deactivate`),
  `/admin/expense-exports`, `/admin/notifications/{events,templates,channels,deliveries,test}`,
  `POST /admin/carry-forwards/:id/reassign`; phone `/mobile/attendance/*`, `/mobile/leave*`, `/mobile/tracking/*`,
  `/mobile/expense-claims*`, `/mobile/expenses/{policy,distance}`, `/mobile/team/live`; WebSocket `/ws`
- Phase 10 (phone): `/mobile/plans/day`, `/mobile/plans/:id/edit`, `/mobile/work-forms/:key`, `/mobile/forms/submissions`,
  `/mobile/customers/:id/{photos,timeline}`, `/mobile/team/summary`, `/mobile/team/members/:userId/day`,
  `/mobile/tracking/{live,timeline}`, `/mobile/tasks` (+ `/:id`, `comments`, `reassign`, `transitions`),
  `/mobile/replanning-events` (+ `/:id`, `transitions`), `GET /me/notifications/:id`
- Menus: `GET /me/navigation?surface=`
- Platform (web only; writes `SUPER_ADMIN`, reads also `PLATFORM_VIEWER`, aggregates for `PLATFORM_SUPPORT`):
  auth (`/platform/auth/*`), organizations (`/platform/tenants` incl. wizard, status + history, export.csv, users /
  devices / audit / hierarchy-summary views, branding, domains, config versions + rollback, support access,
  entitlements, quotas, usage, subscription, payments), catalogue (`/platform/plans | features | addons | templates`),
  `/platform/renewal-reminders`, `/platform/jobs`, `/platform/dashboard`, `/platform/usage` (+ export.csv),
  `/platform/quota-alerts`, `/platform/users`, `/platform/roles`, `/platform/settings` (+ history), app versions and
  maintenance (+ history), `/platform/audit-logs`, `/platform/audit/export.csv`, `/platform/security-events`.
  Every platform write needs a `reason` and is audited. Full list: `docs/openapi.json` / Swagger UI.

Headers: `X-App-Platform`, `X-App-Version`, `X-App-Build` (integer), `X-Organization-Code`, `X-Device-Id`,
`Idempotency-Key`, `X-Request-Id`.
