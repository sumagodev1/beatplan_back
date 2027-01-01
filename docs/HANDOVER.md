# Sumago Beatplan — Project Handover

Last updated: 2026-12-29, 18:55 IST (in the middle of Phase 11; **work is paused** since 18:46, see 3.0).

Use this document to continue the work from **any Claude account, or as a new developer**, without any earlier
conversation. Read it once from top to bottom. After that, `PROGRESS.md` is the live status file. It is updated after
every task. Where the two disagree, `PROGRESS.md` wins.

Paths are relative to the workspace folder `/Users/sumagoinfotechpvtltd/Documents/BeatPlan/`. The master copy of this
file is `HANDOVER.md` in that folder. Each repository also holds a copy as `docs/HANDOVER.md`,
during Phase 11 on the branch `phase-11-insights` (`main` has the older copy from the end of Phase 10).

---

## 1. What the product is

Beatplan is one cloud system for companies that have field staff (sales, service, inspection). Many companies use the
same system. Each company sees only its own data.

A company sets up its own hierarchy, roles, permissions, customer types, forms, approval steps, words and rules. These
are data, not program code. The daily cycle is:

1. Set up the organization, its people, areas and customers.
2. Set targets and make monthly, weekly and daily plans. Get them approved.
3. Work in the field: attendance, visits, tasks, expenses. The phone works offline.
4. Handle missed work and absences. Open work is carried forward and never disappears.
5. Close the week, look at the results, plan again.

A Super Admin team at Sumago runs the platform: organizations, plans, subscriptions, app versions.

### The three repositories

| Folder | What it is | GitHub |
|---|---|---|
| `beatplan_back/` | Server (API). NestJS, Prisma, PostgreSQL. **It defines the contract** for both clients. | https://github.com/sumagodev1/beatplan_back.git |
| `beatplan_front/` | Web app. React and Vite. Super Admin, Organization, Manager and Employee portals; the Partner portal comes in Phase 12. | https://github.com/sumagodev1/beatplan_front.git |
| `beatplan_mobileapp/` | Phone app for Android and iOS. Expo React Native, encrypted database, offline first. | https://github.com/sumagodev1/beatplan_mobileapp.git |

The workspace folder itself (`CLAUDE.md`, `PROGRESS.md`, `HANDOVER.md`, `docs/`, `.claude/agents/`) is **not** a git
repository. These files exist only on this Mac. Back them up before you change machines.

---

## 2. Status

### What is built, phase by phase

Phases 0 to 10 are merged to `main` and tagged in all three repositories. (Phase 1 has no tag of its own; it was merged
with `phase-00`.)

| Phase | What it gives | State |
|---|---|---|
| 0 | Repositories, study of the existing web app, architecture papers, automatic checks (CI) | Done, `phase-00` |
| 1 | Server foundation: data of each organization kept apart in the database, standard answers, audit trail, safe repeats | Done, in `phase-00` |
| 2 | Sign-in with OTP or password, lockout, sessions, devices, maintenance mode, forced app update | Done, `phase-02` |
| 3 | Super Admin: organizations, plans, subscriptions, limits, branding, support access | Done, `phase-03` |
| 4 | Permissions, roles, data scope, policies, web / mobile sign-in rights | Done, `phase-04` |
| 5 | Hierarchy trees for reporting and territory, with history and safe restructuring | Done, `phase-05` |
| 6 | Studio: own record types, forms, workflows, approval rules, lists, words | Done, `phase-06` |
| 7 | Organization setup, employees, teams, territories, customers with duplicate check, beats, imports | Done, `phase-07` |
| 8 | Monthly, weekly and daily plans, targets, missed work, carry-forward, issues, week closure | Done, `phase-08` |
| 9 | Field work on the server and web: files, notifications, attendance, leave, GPS, visits, tasks, expenses | Done, `phase-09` |
| 10 | The complete phone app (see below) | Done, `phase-10` (merged 2026-12-24) |
| 11 | Insights: KPI engine, dashboards, reports, exports | **In progress** (section 3) |
| 12 | Integrations, single sign-on, partner portal | Not started |
| 13 | Industry blueprints | Not started |
| 14 | Hardening and production readiness | Not started |

The tasks and exit criteria of every phase are in `docs/BUILD_GUIDE.md`, Part K.

### Phase 10 — the phone app

What it contains:
- **Field work**: check-in with selfie, breaks, "Start field work", visits with purpose form, photos, signature,
  documents, QR and follow-up, tasks, expenses, leave, corrections, positions in the background.
- **Offline**: all of this can be done without a network. Work is sent once, later. Conflicts are shown and the person
  decides.
- **Own daily plan**: a person with the permission `plan.own.create` plans a day and sends it for approval.
- **Records and forms**: the organization's own record types and forms, all 22 field types, drafts, "My submissions".
- **Managers**: team today, one person's day, team map, joint visits, exceptions, replanning, team tasks, approvals one
  by one or in bulk, delegation.
- **Notifications** that open the right screen, settings, a permission centre, maps, English / Hindi / Marathi, dark mode.
- **Server and web additions** that the phone needs. They are listed in `docs/generated/PHASE10_CONTRACT.md` §11.

Where the code is (2026-12-24, all pushed):

| Repository | Branch | Commit |
|---|---|---|
| `beatplan_back` | `main`, tag `phase-10` | `db668e0`, then documents only |
| `beatplan_front` | `main`, tag `phase-10` | `63cdfe1`, then documents only |
| `beatplan_mobileapp` | `main`, tag `phase-10` | `a7d3bd0`, then documents only |

Test results:

| Repository | Result |
|---|---|
| Server | 875 unit tests, 1057 integration tests in 130 files, 17 end-to-end tests: all pass. The night run passes. No breaking change in the contract. The upgrade from `phase-09` passes with default and with customized data. The performance suite passes, 12 of 12. All of this is for `db668e0`. |
| Web | 2539 unit tests pass; 9 more run only on a build server (CI). Complete Playwright run: 856 passed, 0 failed. |
| Web at night (fixed clock, Sunday 00:30) | Last run on `d31165b`: 830 passed, 10 skipped, 2 failed. The 2 failures were a mistake in the test, fixed in `f39db52`. **This run was not repeated for the later web changes.** The 10 skipped tests need a plan for the next week, which the sample data does not have (`docs/GAPS.md`). |
| Phone | 3051 Jest tests in 147 suites pass, run twice, and again at 8 different dates and times. |
| Code review | Last word for server, web and phone: safe to merge (`docs/generated/PHASE10_CODE_REVIEW3.md`). |
| Security audit | Safe to merge. No critical, high or medium finding; three low ones, of which one is fixed (`docs/generated/PHASE10_SECURITY_AUDIT3.md`, "After audit 3"). It covers the server up to `db668e0` and the phone up to `d25308a`. |

Simulator rounds (iPhone simulator, real server):

| Round | Result |
|---|---|
| 1 | Not ready. The defects were fixed. |
| 2 | All exit steps of the phase passed. The findings were fixed. |
| 3 | No critical and no high defect. Three medium points about positions and conflicts were fixed. |
| 4 | Stopped early. Nobody could check in on a day that already had a leave or absent entry. Fixed on the server and the phone. |
| 5 | The defect of round 4 is gone. Two new high defects: a correction request that never reached the server, and an unplanned visit made offline that did not ask for its form. Both fixed. |
| 6 | No critical and no high defect. The fixes of round 5 work. Two medium points were fixed: the route of a day was lost after a rejected correction, and one card gave wrong advice. |
| 7 | Not ready. After a sign-out nobody could save a signature until the app was restarted (S1). The card of a break offered the wrong check-out time (S2). Both fixed. |
| 8 | S1 and S2 work. Not ready, because of T1: after a correction with only a check-in time was approved, the phone tracked a person who had already checked out. Fixed. The choice between two check-out times (see the rules below) was not tried in this round. |
| 9 | No critical and no high defect, ready to merge. Tracking stays off after a check-out (T1), and the choice between two check-out times works, also with a bad connection. Five small points are in `docs/GAPS.md`. |

The reports are `docs/generated/PHASE10_TEST_REPORT.md` (round 1) and `PHASE10_TEST_REPORT2.md` (round 2 in parts 1 and
2, then one part per round).

### Attendance rules that changed at the end of Phase 10

- **A person can check in today even if the day already has an entry** such as leave, absent, weekly off or holiday. The
  leave stays visible. A past day that is closed can only be changed by a correction.
- **Half-day leave:** only the working half is expected. Late and early are judged against that half. Work on a full
  leave day, weekly off or holiday is never late.
- **Every day counts once.** Worked + Absent + Leave + Off = all days. "Late", "half-day leave" and "worked on an off
  day" are details of those days, not extra days.
- **Leave decided after the work:** the day is calculated again. The result is the same in either order. The recorded
  work stays.
- **A day marked present by a correction without times** takes no check-in from the phone. The person asks for a
  correction with the real times. The phone fills them in.
- **A correction with a check-out earlier than the check-in** means the next day (night shift). The screen says so.
- **On the phone, a visit waits for the check-in of its day.** Positions of that day also wait, until the check-in or a
  correction is accepted. After a rejected correction they wait as long as the person may ask again (7 days by default).
- **Checked out means checked out.** After the check-out the phone records no more positions, also when the server has not
  accepted the check-out yet. One exception: the server refuses a check-out that is earlier than something already
  recorded that day. Then the day stays open and the person checks out again.
- **Two different check-out times.** If the server has an earlier check-out than the phone, the phone shows both times.
  The person asks for a correction or keeps the server's time. Nothing is removed without a confirmation.
- **A visit the server refused to complete** can be completed again with everything already entered, or put back in
  progress.
- **"Today" is always the organization's day**, never the UTC date. This matters between 00:00 and 05:30 in India.

The exact rules are in `docs/generated/PHASE10_CONTRACT.md` §11.13 to §11.16 and in `docs/DECISIONS_LOG.md`, P10-MF74 to
P10-MF79.

### Date fields on the web: what happened and what is open

Date-time fields in web forms saved the time on the wrong clock (in India up to 5 and a half hours off). They now use the
organization's clock. A second fault: while a person types a year on the keyboard, the browser first reports year 0002,
0020 and so on. A change to the date field used on all screens caused new faults, so it was taken back. Now only the
fields in organization forms and the date filters kept in the page address have their own date control. **All other date
fields can still save an unfinished year** if the person does not notice. The planned solution is a rule on the server
(Phase 11). Details: `docs/DECISIONS_LOG.md`, P10-W46 to P10-W49.

### What is not proven

Say this openly when you report on Phase 10:
- The build guide asks for **Maestro** flows. Maestro is not installed. Flows 01–35 are written but have never been run.
- Nothing has been tested on a real phone or on Android. Real camera, QR scan, GPS while driving, push through Apple or
  Google, battery use, small phones and a full day of background tracking are not proven.
- The phone's last change (`a7d3bd0`, the check-out that is too early) was made after round 9 had started. It is proven
  by automated tests, not on the simulator.
- The security audit did not see the phone changes after `d25308a`, nor the web changes of the last night. The code
  reviewer checked those.
- The web was tested in Chromium only, not in Firefox or Safari. The web night run is older than the last web changes.
- In the last performance run every step stayed within its limit, but most were slower than the day before (day close for
  10,000 people: 30 seconds instead of 23). Steps that had not changed were slower too, so the Mac was probably busy.

---

## 3. What to do next, exactly

**Phase 10 is closed** (merged and tagged). **Phase 11 (Insights) is in progress, about a third is merged.** Do not start it
again and do not create its branches again: they exist. State of this section: 2026-12-29, 18:55 IST. For anything newer,
line 3 of `PROGRESS.md` wins.

### 3.0 Paused on 2026-12-29 at 18:46: how to go on

All builders, reviewers and test servers of this work are stopped. Every commit is on GitHub. Unfinished work is saved there
on branches that start with `wip/` and end with `2026-12-29`. It is **not tested and not reviewed**. On this Mac the same
changes are still open, uncommitted, in the work folders (`git worktree list`). Compare first, so nothing is applied twice.

| Saved branch | Repository | What is in it | Belongs to |
|---|---|---|---|
| `wip/p11-b3d-review-2026-12-29` | server | Security and code review points of the past-days part | `phase-11-back-b3d` |
| `wip/p11-b4a-long-2026-12-29` | server | Faster figures for long periods, with a speed test. `zz-` files are trials | `phase-11-back-b4a` |
| `wip/p11-b6a-reports-2026-12-29` | server | Report frame and the first seven reports, tests still missing | `phase-11-back-b6a` |
| `wip/p11-b9-review-2026-12-29` | server | Repairs of calendar and map after the reviews | `phase-11-back-b9` |
| `wip/p11-web-w2-review-2026-12-29` | web | Period picker (periods more than a year away) and small points | `phase-11-web-w2` |
| `wip/p11-mobile-after-2026-12-29` | phone | Points for after the owner's build, not part of it | `phase-11-mobile-after` |
| `wip/p11-rev-phone-2026-12-29`, `wip/p11-rev-web-2026-12-29` | phone, web | Test files of the reviewer. Trials, never merge them | - |
| `wip/handover-c50b`, `wip/handover-partb`, `wip/b3d-old` | server | Older states, only for comparison | - |

**First steps after the pause, in this order:**

1. Database (5432) and server (3000) belong to another program of the owner (Codex) and were still running at the pause. Do not
   stop them. The admin web on port 5190 was stopped: start it from `.worktrees/web` in live mode (section 4.3).
2. **App for the owner's phone.** Version: `phase-11-mobile-background`, commit `44b442b`. Complete test run green: 204 suites,
   3,688 tests. Still needed, in this order:
   - The reviewer's yes for the rest of the branch (`30e9af2`, `8b3003d`, `2492f3c`, `631ae3e`, `7b8e2f3`, the merges, `44b442b`). It was running and has no result.
   - The Android build with the owner's map key. It was ordered but had not started, no file exists. Script:
     `docs/generated/phase11-resume/2026-12-29/rel-gmaps.sh`. The key is in `beatplan_mobileapp/.env.local`: never print, copy
     or commit it (P11-MAP9).
   - The short test on emulator-5580: install over a signed-in app with an unsent change, notification question, three ways to sign
     out, requests per minute in LIVE with the screen off, consent notice, one visit with photo and form.
   - Only then tell the owner that it can be installed. Nothing has been installed on the phone so far from this version.
3. **The Google map was empty in the emulator test** (build `230ef76` with the key): the map area and the Google logo show, but no
   streets. Google's own Maps app showed the map on the same emulator. No refusal of the key was found in the log. The
   cause is open. Pictures: `docs/generated/phase11-android/gmaps_04_stops.jpg` and `gmaps_05_control_google_app.jpg`.
4. The local server stays on `76a520a` until the owner's phone has the new app (P11-C59). After that: `e88650e`.
5. **Walk test with the owner's phone**: postponed by the owner, not failed. Do it before Phase 11 goes to `main`.
6. Why the Xiaomi phone stopped the app at 15:32 on 29 December (power use) is **not found**. The new version does less with the
   screen off. Read the phone's exit list again after a few hours of use.

Notes of the independent check of the figures are in
`docs/generated/phase11-resume/independent-figures-not-for-the-builder/`. Never give them to whoever builds the figures.

### 3.1 Phase 11: which branch holds what

The branch of the phase is `phase-11-insights` in all three repositories. Only finished and reviewed work is merged there.

| Repository | Branch | State |
|---|---|---|
| Server | `phase-11-insights` (`e88650e`, plus this document) | Merged and tested: 1,619 of 1,620 integration tests (the red one is green alone), 17 end-to-end, 1,025 unit, upgrade |
| Server | `phase-11-back-b4a` (`075e22f`) | Figures for dashboards. Code, figures and security approved. Open: speed for long periods with 5,000 people, then the complete run and the merge |
| Server | `phase-11-back-b3d` (`a1e8399`) | Past days and retention. Figures approved, code review **no** (one must-fix: days set aside stop the job). Repairs in the `wip/` branch, then second looks |
| Server | `phase-11-back-b3e` (`56a2874`) | Approved. Two small points and the speed test with 10,000 people open |
| Server | `phase-11-back-b9` (`e5ba368`) | Calendar and map. Four rules to repair, then second looks |
| Server | `phase-11-back-handover` (`56ee4c2`) | Handing over visits. The builder's last note says green throughout; not reviewed yet |
| Server | `phase-11-back-b5`, `-b6a`, `-b4b` | Dashboards, reports, closing of weeks. In work |
| Web | `phase-11-insights` (`cad80a3`, plus this document) | Merged |
| Web | `phase-11-web-w2` (`20887fd`) | Dashboards on the web. Review **no**, one must-fix (period picker). Merge only together with B4a. Calendar and map: `b5318a9`, not reviewed |
| Phone | `phase-11-insights` (`1bd29f0`, plus this document) | Merged |
| Phone | `phase-11-mobile-background` (`44b442b`) | The version for the owner's phone, see 3.0 |
| Phone | `phase-11-mobile-p1`, `-p3`, `-after` | Team figures (approved, one later commit not reviewed), calendar and map (in work), points after the build |

`RETENTION.deletes` is `true` (P11-C62, P11-B218): from 02:00 on, also right after an update in the daytime, old figures are deleted for good. Update only after a tested backup.

### 3.2 The order of the remaining work

1. The app for the owner's phone (3.0).
2. Server, one after the other, each with reviews and a complete run: B4a, B3d, B3e, B9, handing over visits, B5, B4b, B6a to B6c,
   B7b, B8, B10. The list is in `docs/generated/PHASE11_CONTRACT.md`, section 12.1.
3. Web W2 together with B4a, then W3 to W7. Phone P1 (own figures and Home cards after B5) and P3. After every server
   merge: regenerate the API clients (section 6).
4. The iPhone release build on the simulator, after Android.
5. End of the phase: the review agents in the order of `CLAUDE.md`, language check, simulator round, the owner's walk test, then
   merge with `--no-ff` into `main` and tag `phase-11`. Server and web go to `main` together; the server is installed before the
   phone app.

Phase 11 is finished when KPI values match hand-calculated examples, exports never show data outside a person's scope, and an
export of 1 million rows completes as a job (the last one is measured: CSV 17 s, Excel 30 s).

### 3.3 Rules that were decided during Phase 11

- **Independent check of figures:** a second agent calculates the expected values from the contract before it sees the
  builder's numbers. The values for B3c are ready in
  `docs/generated/phase11-resume/independent-figures-not-for-the-builder/` and must not be shown to the builder.
- **Write transactions stay short** (target 0.5 s, limit 2 s). While a long one runs, no phone receives new entries.
- **Only one complete test suite at a time on this Mac.** More than one uses up its network ports and gives false failures.
- **Every review gets fixed before the merge,** with a test that fails on the old code.

### 3.4 Fixes for the released version (Phase 10)

Phase 10 has faults that Phase 11 fixes. Tested packages exist, in case people already work with Phase 10 every day. The
recommendation is to wait for Phase 11; nothing goes to `main` before that without the owner's word.

| Part | Branch | State |
|---|---|---|
| Server | `fix/phase-10-idempotency-review` (`9d621c8`) | 1,114 of 1,114 tests, approved. No database change. Restart all servers together; read its README on database connections |
| Phone | `fix/phase-10-gate-order` (`cbcd85b`) | 3,054 of 3,054 tests, approved |
| Web | not built | About 60 files. List in decisions P11-W34 to W41 |
| Planning (new organizations) | `fix-new-org-planning` | First part is in `main`; the second part (server `49c16b5`, web `886f67a`) is in `phase-11-insights` |

Until then: do not switch on maintenance or a forced update for organizations whose people use the app lock. The phone would
jump between two screens without end.

---

## 4. Run it on this Mac

### 4.1 Facts

- **Node 22.23.3**: `source ~/.nvm/nvm.sh && nvm use 22.23.3`. The server and phone repositories have an `.nvmrc`. The
  web repository has none, so name the version there.
- After changing the Node version, run `npm rebuild re2` in `beatplan_back`.
- Use **npm**. `CLAUDE.md` writes `pnpm`, but all three repositories have a `package-lock.json`.
- Docker is not installed. The server uses an **embedded PostgreSQL 16**, without PostGIS and Redis.
- iOS simulator: "iPhone 16 Pro" (iOS 18.0). App id `com.sumago.beatplan.development`.
- Maestro and an Android emulator are not installed.

| Port | Used by |
|---|---|
| 5432 | PostgreSQL |
| 3000 | Server (API) |
| 5190 | Web, connected to the local server |
| 5197 and 5198 | Playwright tests (`E2E_PORT=5197`; the next port serves the production build) |
| 8082 | Metro for the phone app |
| 8081 | **Another project. Do not use it and do not stop it.** |

### 4.2 Server

```bash
cd beatplan_back
cp -n .env.example .env    # first time only, keeps an existing file; local placeholder values, never real keys, never commit .env
npm install
npm run db:embedded        # terminal 1, keep it open; makes the databases beatplan and beatplan_test
npm run prisma:migrate     # terminal 2; creates the tables AND the restricted database role the API uses
npm run prisma:seed        # demo data; safe to run again
npm run build && npm start # http://localhost:3000/api/v1, API pages at /api/v1/docs
```

`npm run dev` starts the server in watch mode instead. After you pull new code, run `prisma:migrate`, `prisma:seed`,
`build` and `start` again.

### 4.3 Web

```bash
cd beatplan_front
npm install
npm run dev                # sample data in the browser, no server needed: http://localhost:5173
# with the local server:
VITE_API_MODE=live VITE_API_BASE_URL=http://localhost:3000/api/v1 npx vite --port 5190
```

### 4.4 Phone (iOS simulator)

```bash
cd beatplan_mobileapp
npm install
npm run ios -- --port 8082 # builds and installs the development app; needed after a change of native packages
EXPO_PUBLIC_API_MODE=live EXPO_PUBLIC_API_BASE_URL=http://localhost:3000/api/v1 \
  npx expo start --dev-client --port 8082
```

- Without the two variables the app uses its built-in sample server.
- Always give the port. Without it, Expo takes 8081.
- Use `localhost`, not the Mac's network address, if you want to test photos on the simulator. The app refuses test
  photos and test positions for any other server (`beatplan_mobileapp/README.md`).
- A development app built before Phase 10 cannot start this code. Build it again.
- A real phone needs the Mac's network address, and `API_PUBLIC_URL` in the server's `.env` must have the same address.
  Upload links come from the server.

### 4.5 Demo logins — LOCAL TEST VALUES ONLY

The seed creates these accounts in a local database. They are not real accounts. The server refuses the fixed OTP in
production. The reference is "Dev logins" in `beatplan_back/README.md`.

Organization code `DEMO`, password `Demo@1234`, OTP `123456`.

| Who | Where | Sign in with |
|---|---|---|
| Org Admin | Web | `admin@demo.local` |
| Rahul, field employee | Phone | `9876543210` |
| Sneha, manager | Web and phone | `9876543211` |
| Priya, field employee in Sneha's team | Phone | `9876543213` (new database only; the long-used local database on this Mac does not have her) |
| Amit, field employee in Sneha's team | Phone | `9876543214` |
| Super Admin | Web, `/sa` | `superadmin@beatplan.local`; the password is in the same "Dev logins" table, unless you set `SEED_SUPERADMIN_PASSWORD` in `.env` before the first seed (the `.env` on this Mac does not set it) |

The local database also holds test data from the simulator rounds. It is listed in the test reports ("left behind").

---

## 5. Tests

### 5.1 Commands

| Repository | Command | What it checks |
|---|---|---|
| Server | `npm run lint && npm run typecheck` | Code rules and types |
| | `npm test` | Unit tests, no database |
| | `npm run test:int` | Integration tests with the database `beatplan_test` |
| | `npm run test:e2e` | Complete journeys through the API |
| | `npm run test:night` | Unit tests with the clock at 00:30 and 23:30 India time, then the database tests for the hours after midnight |
| | `npm run test:perf` | Speed with 10,000 employees and more |
| | `npm run test:upgrade` | An older release with data is upgraded to the current code |
| | `npm run openapi:breaking` | The contract still works for older clients |
| Web | `npm run lint && npm run typecheck` | Code rules and types |
| | `CI=true npm test` | Unit and component tests, with the contract tests switched on |
| | `E2E_PORT=5197 npm run test:e2e` | Browser tests and accessibility (first time: `npx playwright install chromium`) |
| | `E2E_PORT=5197 npm run test:e2e:night` | The same browser tests with the browser clock at Sunday 27 December 2026, 00:30 India time. `E2E_CLOCK=<date and time>` sets another moment, `E2E_TZ` another time zone. 10 planning tests skip on a Sunday. |
| | `npm run gen:api:check` | The generated API code is current |
| Phone | `npm run typecheck && npm run lint` | Code rules and types |
| | `npm test` | Jest, with contract tests. Run it twice at the end of a phase. |
| | `npm run test:dates` | The whole Jest run at 8 moments: weekday, Sunday, holidays, year change, 00:30 and 23:30. About 8 minutes. For one moment: `BEATPLAN_FAKE_NOW=2027-01-17T06:30:00Z npm test` |
| | `npm run doctor` | Expo setup, expected 20 of 20 |
| | `npm run test:e2e` | Maestro flows. **Cannot run until Maestro is installed.** |

The web tests against a running server are opt-in (`E2E_LIVE=1` and accounts from the environment). Examples are in
`beatplan_front/README.md`.

### 5.2 Pitfalls

- **One database suite at a time.** `test:int`, `test:e2e`, `test:perf` and the last part of `test:night` all
  empty `beatplan_test` when they start. Two runs at once destroy each other. This also holds for a second working copy with the same `.env`.
- **Database tests are skipped when the database is off.** The run then looks green. Check that the number of passed
  tests is right.
- **Performance tests need quiet time.** Stop other test runs, builds and simulators first. On a busy Mac the time
  limits fail without a real fault.
- **The upgrade check needs its test database.** `TEST_DATABASE_URL` and `DATABASE_URL` must be set and PostgreSQL must
  run. The check makes its own database, `beatplan_test_upgrade`, and a temporary git working copy of the base tag. After
  an aborted run, `git worktree prune` cleans up.
- **One Vite test server per project.** Do not start two Playwright runs in the same web folder. They share one Vite
  cache, and Playwright reuses a server that already answers on the port. An old server then tests old code.
- **Without `CI=true`** the web contract tests are skipped when the server repository is missing.
- **Contract tests read the server folder next to the client.** If that folder is on another commit, they fail or prove
  nothing. Point them to the right copy:
  - Web: `OPENAPI_SPEC=/path/to/openapi.json`
  - Phone: `BEATPLAN_BACK_DIR=/path/to/beatplan_back`. The test of the notification list runs only when this is set.
- **Do not use `git stash` when a repository has several working copies (worktrees).** All of them share one stash, so
  you can apply or lose another person's changes. Make a commit on your own branch instead.
- **Tests must not depend on the date or the hour.** Many failed only at night or on a Sunday; they were fixed. In tests
  and in code, use the organization's day, never the UTC date. Run the night and date commands above before a merge.

---

## 6. How the contract sync works

The server decides the shape of all data. The clients never guess it.

1. Change the server. The shapes are in `beatplan_back/src/contracts/`.
2. In `beatplan_back` run `npm run openapi`. It writes `docs/openapi.json`, `docs/authz-seed.json` (permissions, menus,
   policy fields) and the role matrix.
3. Run `npm run openapi:breaking`. It must show 0 findings. Phones in the field stay on old versions, so add new fields
   and do not remove or rename old ones.
4. **Commit the server.** Generate the clients only from a committed state.
5. Run `npm run gen:api` in **both** clients. It writes the types, the permission data and a copy of the form engine.
   Never edit generated files by hand.
6. Check: `npm run gen:api:check` in the web, `npm test` in the phone (`contractDrift.test.ts`).
7. Write the final shape into §11 of the phase contract in `docs/generated/`.

The contract has 451 paths at the end of Phase 10 (432 after Phase 9) and 131 permission keys. Both clients were
generated from the contract of server `db668e0` (checked on 2026-12-24).

---

## 7. How work is done

The full rules are in `CLAUDE.md`. In short:

1. Do not ask the owner questions. Use the defaults in BUILD_GUIDE Part C and write each new assumption into
   `docs/DECISIONS_LOG.md`.
2. Work phase by phase. Do not start a phase before the one before it is finished.
3. Write the phase contract first. Then build the modules in order, server first.
4. Use one branch per phase and repository, for example `phase-11-insights`. Make small commits. **Commit and push each
   module as soon as it is green.** Never force-push, never rewrite `main`, never commit secrets or `.env` files.
5. At the end of the phase, run these agents in this order and fix what they report (`.claude/agents/`):
   test-engineer, tenant-security-auditor, code-reviewer, ui-reviewer, mobile-tester, requirements-auditor, docs-keeper.
   Each finding is fixed, or logged in `docs/GAPS.md` with a phase or an owner.
6. When everything is green: merge to `main`, tag `phase-XX`, push.
7. If only the owner can provide something, build an adapter with a stand-in, log it in `docs/GAPS.md` and go on.
8. Never change `docs/source/`. Never touch anything outside the workspace folder.
9. Update `PROGRESS.md` after every task.

Rules that must never be broken: the organization always comes from the sign-in token; every request is checked for
permission and data scope; attendance and visits are separate; open work never disappears; the phone never loses work;
every text comes from the language files and the organization's own words.

---

## 8. Where to find things

| File | What it is for |
|---|---|
| `PROGRESS.md` | Live status. Read it first. |
| `docs/BUILD_GUIDE.md` | The full specification |
| `docs/source/` | The original requirements. Read only. |
| `docs/DECISIONS_LOG.md` | Every decision, with date |
| `docs/GAPS.md` | What is open, who must act, what was closed |
| `docs/TRACEABILITY.md` | Requirement → code and test. Section (m) is Phase 10. |
| `docs/generated/README.md` | Index of all generated documents |
| `docs/generated/PHASE10_CONTRACT.md` | Rules and API of Phase 10. §11 says how it was really built; later parts replace earlier ones. |

| Repository | Main folders |
|---|---|
| Server | `src/<module>/` (auth, rbac, hierarchy, entities, forms, workflows, approvals, planning, visits, attendance, tracking, sync …), `src/contracts/`, `prisma/` (tables, migrations, seeds), `packages/form-engine/`, `test/`, `scripts/` |
| Web | `src/portals/` (portals), `src/features/<area>/` (screens, API calls, sample server), `src/api/generated/`, `src/i18n/`, `e2e/` |
| Phone | `src/app/` (screens), `src/core/` (sync, database, device functions, tracking, push), `src/ui/`, `src/i18n/locales/`, `e2e/flows/` (Maestro) |

---

## 9. Open gaps and owner items

`docs/GAPS.md` is the complete list. For each item a stand-in works today.

**Only the owner can provide:**
- **Test tools**: Maestro on the build Mac, an Android emulator, one iPhone and one Android phone for a real device round.
  Optional: Docker Desktop.
- **Store and build accounts**: Apple Developer, Google Play, Expo / EAS with project id, signing, store texts (drafts are
  in `beatplan_mobileapp/docs/STORE_DISCLOSURES.md`).
- **Push**: Firebase project and Apple push key.
- **Location and maps**: licence for a background-location SDK, a maps key (Android shows no map without one), a
  geocoding provider.
- **Messages**: accounts for SMS, WhatsApp and e-mail.
- **Operations**: cloud hosting, domain and certificates, file scanner, payment gateway, a second sign-in step for the
  Super Admin.
- **Decisions and reviews**: legal review of location data, real prices, a Hindi and a Marathi speaker to read the app,
  whether the web needs Hindi and Marathi.
- **A question to customers**: did anyone save date-time fields in web forms before 24 December 2026? Those times may be
  wrong and cannot be repaired automatically (`docs/GAPS.md`).

**Release rules for the phone app (every release):**
- Never change the Apple signing team, the bundle id (`com.sumago.beatplan`), the Android package name, the Android
  signing key, the keychain access group or the key store names (`keychainService`, among them `beatplan.dbKeyCopy` of the
  second copy of the database key) of an installed app. The key of the
  phone's encrypted storage lives in the key store; after such a change the new build cannot reach it, and every phone
  loses its unsent work (it can only reset the storage). Decision P11-M49.

**Known limits of the phone app:**
- An iPhone records a position when the person moves about 50 metres, not every few minutes. The licensed SDK solves this.
- Android can delay background sending to save battery.
- The app uses its own date picker on purpose (decision P10-MF51).

**For later phases:** dashboards, performance, reports and the report builder on the web still say "This area is being
connected" (Phase 11). Integrations and the partner portal come in Phase 12, blueprints in Phase 13. Background jobs run
inside one server process until Redis is available (Phase 14).

---

## 10. More pitfalls

- **Migrations must work on databases that already hold data.** Run `npm run test:upgrade` after every new migration.
  Never edit a migration that was pushed. Add a new one.
- **The demo seed runs again on used databases.** Never assume that a code or phone number is free.
- **Port busy?** Find the program with `lsof -nP -iTCP:<port> -sTCP:LISTEN`. Stop only programs you started.
- **After a restart of the Mac**, the database, server, web and Metro are all off. Start them as in section 4.
- **Several agents or people may work in one repository.** Add and commit only your own files. Do not reset other
  people's work.
- **Temporary working copies** from this session are in `/private/tmp`. They can vanish. The commits named in section 2
  are on GitHub. `git worktree prune` removes the dead entries.
- **CocoaPods text error**: run `export LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8`.
- **Long unattended runs**: run `caffeinate -dimsu` in a spare terminal so that the Mac stays awake.

---

## 11. First ten minutes

1. Open a terminal in the workspace folder and start `claude` there, so that `CLAUDE.md` and the agents load.
2. Read `CLAUDE.md`, `PROGRESS.md` and this file.
3. Check access: `git -C beatplan_back fetch`. You need write access to github.com/sumagodev1.
4. In each repository run `git status --short`, `git branch --show-current` and `git log --oneline -3`. Compare with
   section 2. If there is unfinished work, finish it. Do not throw it away.
5. Start the server, the web and the phone (section 4) and sign in.
6. Run the unit tests of all three repositories. They must be green before you change anything.
7. Continue with the first open step in section 3.
