import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { AppError } from '../../src/common/errors/app-error.js';
import { isSerializationFailure } from '../../src/common/prisma-errors.js';
import { PlanGenerationService } from '../../src/planning/plan-generation.service.js';
import { WeekClosureService } from '../../src/planning/week-closure.service.js';
import { PrismaService, type Tx } from '../../src/prisma/prisma.service.js';
import { VisitEventsHub } from '../../src/sync/visit-events.js';
import { day, type HandoverFixture, handoverFixture, shift } from '../support/handover.js';
import { createHarness, describeDb, type Harness, webLogin } from '../support/harness.js';
const rng = (a: number) => () => {
  a |= 0;
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
/**
 * A chain: the seed, `n` = the weekly plan is never cancelled, `c` = often two actions at the same moment. The fixed ones
 * found an error once; more by hand: CHAIN_SEEDS=1-100,7n,5001-5020c [CHAIN_STEPS=26] [CHAIN_LOG=file].
 */
const SEEDS = (process.env.CHAIN_SEEDS ?? '1071n,218n,2,16,32,43,65,120,5011c,5021c,5037c,5145c')
  .split(',')
  .flatMap((x) => {
    const m = /^(\d+)(?:-(\d+))?([nc]*)$/.exec(x.trim())!;
    const [from, to] = [Number(m[1]), Number(m[2] ?? m[1])];
    return Array.from({ length: to - from + 1 }, (_, k) => ({
      seed: from + k,
      noCancel: m[3]!.includes('n'),
      twoAtOnce: m[3]!.includes('c'),
    }));
  });
const STEPS = Number(process.env.CHAIN_STEPS ?? 26);
type R = { status: number; body: { data?: unknown; error?: { code: string; details?: unknown; message?: string } } };
/**
 * Review of 3032474: random chains of everything that can happen to handed-over work (hand-over, exit, absence, moves,
 * approvals, week and day plans, check-in, completion, closing a week, cancelling a plan). After every action each piece
 * of work is in exactly one place, has at most one open visit, and that visit agrees with its item or record.
 */
describeDb('Phase 11 — P11-C48: random hand-over chains', () => {
  let h: Harness;
  let gen: PlanGenerationService;
  let wc: WeekClosureService;
  let hub: VisitEventsHub;
  beforeAll(async () => {
    h = await createHarness();
    gen = h.app.get(PlanGenerationService);
    wc = h.app.get(WeekClosureService);
    hub = h.app.get(VisitEventsHub);
  });
  afterAll(async () => h.close());
  const chain = async ({ seed, noCancel, twoAtOnce }: (typeof SEEDS)[number]): Promise<string[]> => {
    const r = rng(seed);
    const pick = <X>(a: readonly X[]): X | undefined => a[Math.floor(r() * a.length)];
    const f: HandoverFixture = await handoverFixture(h, `RC${seed}${noCancel ? 'N' : ''}${twoAtOnce ? 'C' : ''}`, {
      customers: 5,
    });
    const T = f.tenantId;
    const o = h.owner;
    const inT = <X>(fn: (tx: Tx) => Promise<X>) => h.app.get(PrismaService).withTenant(T, fn, { timeoutMs: 60_000 });
    const people = [f.first, f.taker, f.third];
    const nm = (id: string | null) => ['first', 'taker', 'third'][people.indexOf(id ?? '')] ?? '?';
    const cn = (id: string | null) => `c${f.customers.indexOf(id ?? '')}`;
    const iso = (d: Date | null) => d?.toISOString().slice(0, 10) ?? '-';
    const mmdd = (d: Date | null) => iso(d).slice(5);
    const wdef = (
      await o.workflowDefinition.findFirstOrThrow({ where: { tenantId: T, key: 'visit', isPublished: true } })
    ).definition as {
      states: { code: string; category: string }[];
      transitions: { from: string; to: string; action: string }[];
    };
    const cat = (x: string) => wdef.states.find((s) => s.code === x)!.category;
    const web = await webLogin(h, f.A.code, '9876543211');
    const DAYS = [0, 1, 7, 8].map((n) => shift(f.mon, n));
    const planLive = async (u: string, kind: 'WEEK' | 'DAY', start: string) => {
      const ps = await o.plan.findMany({
        where: { tenantId: T, ownerUserId: u, kind, deletedAt: null, status: { not: f.planEnded.status } },
      });
      const pp = await o.planningPeriod.findMany({
        where: { id: { in: ps.map((p) => p.periodId) }, startDate: day(start) },
      });
      return ps.find((p) => pp.some((x) => x.id === p.periodId));
    };
    // the first pieces of work: weekly items without a visit, as planning makes them
    const roots = new Map<string, string>();
    const ended = new Map<string, string>();
    const seen = new Map<string, string>();
    for (const [k, u] of [f.first, f.first, f.first, f.taker].entries()) {
      const d = DAYS[k % 2]!;
      const w = (await planLive(u, 'WEEK', f.mon))?.id ?? (await f.plan(u, 'WEEK', f.mon));
      const i = await o.planItem.create({
        data: {
          tenantId: T,
          planId: w,
          userId: u,
          date: day(d),
          itemType: 'VISIT',
          state: 'PLANNED',
          customerId: f.customers[k]!,
          sequence: k + 1,
        },
      });
      roots.set(i.id, `c${k}`);
    }
    if (r() < 0.35) {
      await f
        .post('/studio/approval-rules', {
          key: 'mv',
          labels: { en: 'R', hi: 'R', mr: 'R' },
          entityKey: 'carry_forward',
          definition: {
            triggerActions: ['reassign', 'carry_forward'],
            steps: [{ route: { type: 'USERS', userIds: [f.A.managerId] }, mode: 'ANY', slaHours: 2 }],
          },
          reason: 't',
        })
        .expect(201);
      await f.post('/studio/approval-rules/mv/publish', { version: 1, reason: 'go' }).expect(201);
    }
    if (r() < 0.85)
      for (const u of [f.first, f.taker])
        for (const d of DAYS.slice(0, 2))
          if (r() < 0.8)
            await inT(async (tx) => {
              await gen.generateDailyIn(tx, T, d, [u], null);
              await gen.publishDailyIn(tx, T, d, { ownerIds: [u] }, null);
            });
    let gone = '';
    const load = async () => {
      const [visits, items, recs, exs, plans] = await Promise.all([
        o.visit.findMany({ where: { tenantId: T, deletedAt: null } }),
        o.planItem.findMany({ where: { tenantId: T, deletedAt: null } }),
        o.carryForwardRecord.findMany({ where: { tenantId: T } }),
        o.exceptionEvent.findMany({ where: { tenantId: T } }),
        o.plan.findMany({ where: { tenantId: T, deletedAt: null } }),
      ]);
      const key = (c: string | null, u: string | null, d: Date | null, x: string) => `${cn(c)}|${nm(u)}|${iso(d)}|${x}`;
      visits.sort((a, b) =>
        key(a.customerId, a.userId, a.plannedDate, a.status).localeCompare(
          key(b.customerId, b.userId, b.plannedDate, b.status),
        ),
      );
      const pk = new Map(plans.map((p) => [p.id, p.kind]));
      items.sort((a, b) =>
        key(a.customerId, a.userId, a.date, a.state + pk.get(a.planId)).localeCompare(
          key(b.customerId, b.userId, b.date, b.state + pk.get(b.planId)),
        ),
      );
      recs.sort((a, b) =>
        key(a.customerId, a.newUserId, a.newDate, String(a.chainCount)).localeCompare(
          key(b.customerId, b.newUserId, b.newDate, String(b.chainCount)),
        ),
      );
      exs.sort((a, b) =>
        key(a.customerId, a.userId, a.date, a.kind + a.status).localeCompare(
          key(b.customerId, b.userId, b.date, b.kind + b.status),
        ),
      );
      return { visits, items: items.filter((i) => pk.has(i.planId)), recs, exs, plans, pk };
    };
    type S = Awaited<ReturnType<typeof load>>;
    const show = (s: S) => ({
      visits: s.visits.map((v) => `${cn(v.customerId)} ${nm(v.userId)} ${mmdd(v.plannedDate)} ${v.status}`),
      items: s.items
        .filter((i) => i.customerId)
        .map(
          (i) =>
            `${s.pk.get(i.planId)} ${cn(i.customerId)} ${nm(i.userId)} ${mmdd(i.date)} ${i.state}${i.visitId ? '+v' : ''}`,
        ),
      records: s.recs.map(
        (x) =>
          `${cn(x.customerId)} ${x.decision}→${nm(x.newUserId)} ${mmdd(x.newDate)} ${x.closedAt ? 'closed' : x.toItemId ? 'planned' : 'WAITS'}`,
      ),
      exceptions: s.exs.map(
        (e) =>
          `${cn(e.customerId)} ${e.kind} ${nm(e.userId)} ${mmdd(e.date)} ${e.status}${e.approvalRequestId ? '+appr' : ''}`,
      ),
      ended: [...ended].map(([k, v]) => `${roots.get(k)}:${v}`),
    });
    const rootOfItem = (s: S, id: string | null): string | null => {
      const i = s.items.find((x) => x.id === id);
      if (!i) return null;
      if (i.originItemId) return i.originItemId;
      if (i.sourceItemId) return rootOfItem(s, i.sourceItemId);
      return i.id;
    };
    const check = (s: S): string[] => {
      const bad: string[] = [];
      for (const v of s.visits) {
        const it = s.items.find((i) => i.visitId === v.id);
        const rc = s.recs.find((x) => x.fromVisitId === v.id);
        const root = (it && rootOfItem(s, it.id)) ?? rc?.originItemId ?? seen.get(v.id);
        if (root) seen.set(v.id, root);
        else bad.push(`visit without work ${cn(v.customerId)}`);
      }
      for (const [root, name] of roots) {
        const vs = s.visits.filter((v) => seen.get(v.id) === root);
        const left = vs.filter(
          (v) =>
            cat(v.status) === 'IN_PROGRESS' &&
            !s.items.some((i) => i.visitId === v.id && ['PLANNED', 'PENDING', 'MISSED'].includes(i.state)) &&
            !s.recs.some((x) => x.fromVisitId === v.id && !x.closedAt && !x.toItemId),
        );
        const open = vs.filter((v) => ['OPEN', 'IN_PROGRESS'].includes(cat(v.status)) && !left.includes(v));
        const done = vs.filter((v) => cat(v.status) === 'DONE');
        const mine = s.items.filter((i) => rootOfItem(s, i.id) === root);
        const live = mine.filter((i) => ['PLANNED', 'PENDING', 'MISSED'].includes(i.state));
        const weekly = live.filter((i) => s.pk.get(i.planId) === 'WEEK');
        const dayl = live.filter((i) => s.pk.get(i.planId) === 'DAY');
        const waits = s.recs.filter((x) => x.originItemId === root && !x.closedAt && !x.toItemId);
        const missedNoItem = s.exs.filter(
          (e) =>
            e.kind === 'MISSED' && !e.planItemId && e.status === 'OPEN' && e.visitId && seen.get(e.visitId) === root,
        );
        const closedMissed = s.exs.some(
          (e) =>
            e.kind === 'MISSED' && !e.planItemId && e.visitId && seen.get(e.visitId) === root && e.status !== 'OPEN',
        );
        if (open.length > 1) bad.push(`${name}: ${open.length} open visits`);
        if (done.length > 1) bad.push(`${name}: done twice`);
        if (done.length && open.length) bad.push(`${name}: done, and open again`);
        if (done.length && (live.length || waits.length)) bad.push(`${name}: done, but still planned or waiting`);
        const alone = !weekly.length && dayl.some((i) => !live.some((w) => w.id === i.sourceItemId)) ? 1 : 0;
        const places = weekly.length + waits.length + missedNoItem.length + alone;
        if (places > 1) bad.push(`${name}: in ${places} places${alone ? ' (day of a cancelled week)' : ''}`);
        if (places && ended.has(root) && ended.get(root) !== 'plan cancelled')
          bad.push(`${name}: ${ended.get(root)}, but planned again`);
        if (dayl.length > 1) bad.push(`${name}: ${dayl.length} daily items`);
        if (!places && !done.length && !left.length && !ended.has(root) && !(closedMissed && !waits.length))
          bad.push(`${name}: disappeared`);
        if (ended.has(root) && !done.length && open.length && !places)
          bad.push(`${name}: ended (${ended.get(root)}), visit still open`);
        for (const v of open) {
          const byItem = live.filter((i) => i.visitId === v.id);
          const byRec = waits.filter((x) => x.fromVisitId === v.id);
          if (!byItem.length && !byRec.length && !ended.has(root))
            bad.push(`${name}: open visit without item or record`);
          for (const i of byItem)
            if (i.userId !== v.userId || iso(i.date) !== iso(v.plannedDate))
              bad.push(`${name}: item ${nm(i.userId)} ${mmdd(i.date)} ≠ visit ${nm(v.userId)} ${mmdd(v.plannedDate)}`);
          for (const x of byRec)
            // also after its week was cancelled: it waits under the day it was planned for last (review K4)
            if (x.newUserId !== v.userId || iso(x.newDate) !== iso(v.plannedDate))
              bad.push(
                `${name}: record ${nm(x.newUserId)} ${mmdd(x.newDate)} ≠ visit ${nm(v.userId)} ${mmdd(v.plannedDate)}`,
              );
        }
        for (const i of dayl)
          if (i.sourceItemId) {
            const w = mine.find((x) => x.id === i.sourceItemId);
            if (w && (w.userId !== i.userId || iso(w.date) !== iso(i.date)))
              bad.push(`${name}: weekly ${nm(w.userId)} ${mmdd(w.date)} ≠ daily ${nm(i.userId)} ${mmdd(i.date)}`);
          }
      }
      return bad;
    };
    const transition = (id: string, path: (s: string) => { to: string; action: string } | undefined, twice = false) =>
      inT(async (tx) => {
        for (let k = 0; k < (twice ? 2 : 1); k++) {
          await tx.$queryRaw`SELECT 1 FROM visits WHERE id=${id}::uuid FOR UPDATE`;
          const v = await tx.visit.findUniqueOrThrow({ where: { id } });
          const t = path(v.status);
          if (!t) return { status: 409, body: { error: { code: 'NO_TRANSITION' } } };
          await tx.visit.update({
            where: { id },
            data: {
              status: t.to,
              version: { increment: 1 },
              updatedAt: new Date(),
              ...(cat(t.to) === 'IN_PROGRESS' ? { checkInAt: new Date() } : {}),
            },
          });
          await hub.transitioned(tx, {
            tenantId: T,
            actorUserId: v.userId,
            visitId: id,
            userId: v.userId,
            customerId: v.customerId,
            plannedDate: iso(v.plannedDate),
            from: v.status,
            to: t.to,
            category: cat(t.to),
            action: t.action,
            missedReason: null,
            notes: null,
          });
        }
        return { status: 200, body: {} };
      });
    const svcR = async (fn: () => Promise<R>): Promise<R> => {
      try {
        return await fn();
      } catch (e) {
        const x = e as { code?: string; message: string };
        const message = x.message.replace(/\s+/g, ' ').slice(-200);
        // the fixture's own race: both of two actions create the period
        const mine = x.code === 'P2002' && message.includes('planning_periods');
        return {
          // a deadlock is rolled back and answered as a retryable 409 (common/prisma-errors)
          status: e instanceof AppError || mine || isSerializationFailure(e) ? 409 : 500,
          body: { error: { code: x.code ?? 'ERR', message } },
        };
      }
    };
    const svc = (fn: () => Promise<unknown>) =>
      svcR(async () => {
        await fn();
        return { status: 200, body: {} };
      });
    let closed = false;
    const afterEnd: (() => Promise<void>)[] = [];
    type Op = { name: string; run: () => Promise<R> };
    const other = (u: string) => pick(people.filter((x) => x !== u))!;
    const choose = (s: S): Op | null => {
      const open = s.visits.filter((v) => ['OPEN', 'IN_PROGRESS'].includes(cat(v.status)));
      const waits = s.recs.filter((x) => !x.closedAt && !x.toItemId);
      const exs = s.exs.filter((e) => e.status === 'OPEN');
      const n = r();
      if (n < 0.17) {
        const busy = [...new Set(open.map((v) => v.userId))];
        const u = (r() < 0.85 ? pick(busy) : undefined) ?? pick(people)!;
        const t = other(u);
        if (!gone && r() < 0.06)
          return {
            name: `EXIT ${nm(u)}, visits→${nm(t)}`,
            run: async () => {
              const x = (await f.post(`/employees/${u}/exit`, {
                kind: 'EXIT',
                reassignments: [{ group: 'visits', mode: 'REASSIGN', toUserId: t }],
                reason: 'Left',
              })) as unknown as R;
              if (x.status < 300) gone = u;
              return x;
            },
          };
        return { name: `hand-over ${nm(u)}→${nm(t)}`, run: () => f.handOver(u, t) };
      }
      if (n < 0.25) {
        const u = pick(people)!;
        const d = pick(DAYS)!;
        return {
          name: `absence ${nm(u)} ${d.slice(5)}`,
          run: () => f.post('/replanning-events', { userId: u, fromDate: d, toDate: d, reason: 'Ill' }),
        };
      }
      if (n < 0.37) {
        const e = pick(exs);
        if (!e) return null;
        const a = pick(['REASSIGN', 'RESCHEDULE', 'CARRY_FORWARD', 'CANCEL'])!;
        const t = a === 'REASSIGN' ? other(e.userId) : undefined;
        const d = a === 'CANCEL' ? undefined : a === 'CARRY_FORWARD' ? pick(DAYS.slice(2)) : pick(DAYS);
        const wasRoot = rootOfItem(s, e.planItemId) ?? seen.get(e.visitId ?? '');
        return {
          name: `${a} ${cn(e.customerId)} ${e.kind} of ${nm(e.userId)}${t ? `→${nm(t)}` : ''} ${d?.slice(5) ?? ''}`,
          run: async () => {
            const x = (await f.post(`/exceptions/${e.id}/actions`, {
              version: e.version,
              action: a,
              reason: 'Trial',
              ...(d ? { date: d } : {}),
              ...(t ? { userId: t } : {}),
            })) as unknown as R;
            if (a === 'CANCEL' && x.status < 300 && wasRoot) ended.set(wasRoot, 'cancelled by exception');
            return x;
          },
        };
      }
      if (n < 0.45) {
        const it = pick(s.items.filter((i) => i.customerId && i.state === 'PLANNED'));
        if (!it) return null;
        const p = s.plans.find((x) => x.id === it.planId)!;
        const a = pick(['REASSIGN', 'RESCHEDULE'])!;
        const t = a === 'REASSIGN' ? other(it.userId!) : undefined;
        const d = pick(DAYS)!;
        return {
          name: `move ${a} ${cn(it.customerId)} (${p.kind}) of ${nm(it.userId)}${t ? `→${nm(t)}` : ''} ${d.slice(5)}`,
          run: () =>
            f.post(`/plans/${p.id}/items/move`, {
              version: p.version,
              action: a,
              itemIds: [it.id],
              date: d,
              ...(t ? { userId: t } : {}),
              reason: 'Trial',
            }),
        };
      }
      if (n < 0.53) {
        const w = pick(waits);
        if (!w) return null;
        const t = other(w.newUserId);
        const d = pick(DAYS)!;
        return {
          name: `reassign waiting ${cn(w.customerId)} ${nm(w.newUserId)}→${nm(t)} ${d.slice(5)}`,
          run: () =>
            f.post(`/carry-forwards/${w.id}/reassign`, {
              userId: t,
              date: d,
              reason: 'Trial',
            }),
        };
      }
      if (n < 0.58)
        return {
          name: 'decide an approval',
          run: async () => {
            const q = await o.approvalRequest.findMany({
              where: { tenantId: T, status: 'PENDING' },
              orderBy: { createdAt: 'asc' },
            });
            const x = q[0];
            if (!x) return { status: 204, body: {} };
            const p = `/api/v1/approvals/requests/${x.id}`;
            const g = await h.http().get(p).set(web.headers);
            return await h
              .http()
              .post(`${p}/actions`)
              .set({ ...web.headers, 'Idempotency-Key': randomUUID() })
              .send({
                action: x.id && seed % 5 === 0 ? 'REJECT' : 'APPROVE',
                comment: 'Trial',
                operationId: randomUUID(),
                version: g.body.data?.version ?? 1,
              });
          },
        };
      if (n < 0.67) {
        const u = pick(people)!;
        const w = pick([f.mon, shift(f.mon, 7)])!;
        const draft = r() < 0.2;
        return {
          name: `week plan ${nm(u)} ${w.slice(5)}${draft ? ' draft' : ''}`,
          run: () =>
            svc(async () => {
              if (!(await planLive(u, 'WEEK', w)) && !(closed && w === f.mon))
                await f.plan(u, 'WEEK', w, draft ? f.planDraft : f.planLive);
              await inT((tx) => gen.absorbWaitingIn(tx, T, null, null, null));
            }),
        };
      }
      if (n < 0.79) {
        const u = pick(people)!;
        const d = pick(DAYS)!;
        const pub = r() < 0.75;
        return {
          name: `day ${nm(u)} ${d.slice(5)}${pub ? ' published' : ' draft'}`,
          run: () =>
            svc(() =>
              inT(async (tx) => {
                await gen.generateDailyIn(tx, T, d, [u], null);
                if (pub) await gen.publishDailyIn(tx, T, d, { ownerIds: [u] }, null);
              }),
            ),
        };
      }
      if (n < 0.84) {
        const it = pick(s.items.filter((i) => i.customerId && i.state === 'PLANNED' && s.pk.get(i.planId) === 'WEEK'));
        if (!it) return null;
        const p = s.plans.find((x) => x.id === it.planId)!;
        const d = pick(DAYS)!;
        return {
          name: `edit ${cn(it.customerId)} of ${nm(it.userId)} to ${d.slice(5)}`,
          run: () =>
            f.post(`/plans/${p.id}/edit`, {
              version: p.version,
              reason: 'Trial',
              update: [{ id: it.id, patch: { date: d } }],
            }),
        };
      }
      if (n < 0.95) {
        const v = pick(open);
        if (!v) return null;
        const k = pick(['begin', 'complete', 'complete', 'miss', 'cancel'])!;
        const to = (c: string, not?: string) => (st: string) =>
          wdef.transitions.find(
            (t) =>
              t.from === st &&
              (c === 'miss'
                ? t.action !== 'cancel' && cat(t.to) === 'CANCELLED'
                : c === 'cancel'
                  ? t.action === 'cancel'
                  : cat(t.to) === c) &&
              t.action !== not,
          );
        const root = seen.get(v.id);
        return {
          name: `${k} ${cn(v.customerId)} by ${nm(v.userId)}`,
          run: async () => {
            const x = await svcR(() =>
              k === 'complete'
                ? transition(
                    v.id,
                    (st) =>
                      cat(st) === 'OPEN'
                        ? to('IN_PROGRESS')(st)
                        : cat(st) === 'IN_PROGRESS'
                          ? to('DONE')(st)
                          : undefined,
                    cat(v.status) === 'OPEN',
                  )
                : transition(
                    v.id,
                    k === 'begin' ? (st) => (cat(st) === 'OPEN' ? to('IN_PROGRESS')(st) : undefined) : to(k),
                  ),
            );
            if (k === 'cancel' && x.status === 200 && root)
              afterEnd.push(async () => {
                const z = await load();
                const alive =
                  z.items.some(
                    (i) => rootOfItem(z, i.id) === root && ['PLANNED', 'PENDING', 'MISSED'].includes(i.state),
                  ) || z.recs.some((q) => q.originItemId === root && !q.closedAt && !q.toItemId);
                if (!alive) ended.set(root, 'visit cancelled');
              });
            return x;
          },
        };
      }
      if (n < 0.98) {
        if (closed) return null;
        return {
          name: 'close the first week',
          run: () =>
            svc(async () => {
              const pp = await o.planningPeriod.findFirstOrThrow({
                where: { tenantId: T, kind: 'WEEK', startDate: day(f.mon) },
              });
              await inT((tx) => wc.closeIn(tx, T, pp.id, null, shift(f.mon, 7)));
              closed = true;
            }),
        };
      }
      if (noCancel) return null;
      const p = pick(
        s.plans.filter((x) => x.kind === 'WEEK').sort((a, b) => nm(a.ownerUserId).localeCompare(nm(b.ownerUserId))),
      );
      if (!p) return null;
      const own = s.items.filter(
        (i) => i.planId === p.id && i.customerId && i.state === 'PLANNED' && !s.recs.some((x) => x.toItemId === i.id),
      );
      return {
        name: `cancel week plan of ${nm(p.ownerUserId)}`,
        run: async () => {
          const x = (await f.post(`/plans/${p.id}/transitions`, {
            version: p.version,
            action: 'cancel',
            comment: 'Trial',
          })) as unknown as R;
          if (x.status < 300)
            afterEnd.push(async () => {
              const z = await load();
              for (const i of own) {
                const root = rootOfItem(s, i.id)!;
                if (
                  !z.items.some(
                    (q) => rootOfItem(z, q.id) === root && ['PLANNED', 'PENDING', 'MISSED'].includes(q.state),
                  ) &&
                  !z.recs.some((q) => q.originItemId === root && !q.closedAt && !q.toItemId)
                )
                  ended.set(root, 'plan cancelled');
              }
            });
          return x;
        },
      };
    };
    const log: string[] = [];
    const note = (op: Op, x: R) => {
      const { code, details, message } = x.body.error ?? {};
      const reason = (details as { reason?: string } | undefined)?.reason ?? '';
      log.push(x.status < 300 ? op.name : `${op.name} [${x.status} ${code} ${x.status >= 500 ? message : reason}]`);
      return x.status >= 500 ? [`${op.name}: ${code} ${message}`] : [];
    };
    let before = await load();
    check(before);
    for (let k = 0; k < STEPS; k++) {
      const a = choose(before);
      const b = twoAtOnce && r() < 0.6 ? choose(before) : null;
      const ops = [a, b].filter((x): x is Op => !!x);
      if (!ops.length) continue;
      const rs = await Promise.all(ops.map((x) => svcR(x.run)));
      const broken = ops.flatMap((x, i) => note(x, rs[i]!));
      if (ops.length > 1) log.push('(the last two at the same moment)');
      for (const x of afterEnd.splice(0)) await x();
      const s = await load();
      const bad = [...broken, ...check(s)];
      if (bad.length)
        return [
          `step ${k}: ${bad.join(' | ')}`,
          `chain: ${log.join(' ; ')}`,
          `before: ${JSON.stringify(show(before))}`,
          `after: ${JSON.stringify(show(s))}`,
        ];
      before = s;
    }
    return [];
  };

  it.each(SEEDS)(
    'seed $seed (no plan cancelled: $noCancel, two at once: $twoAtOnce)',
    async (x) => {
      const bad = await chain(x);
      if (process.env.CHAIN_LOG)
        appendFileSync(process.env.CHAIN_LOG, `${JSON.stringify(x)} ${bad.join('\n  ') || 'ok'}\n`);
      expect(bad).toEqual([]);
    },
    180_000,
  );
});
