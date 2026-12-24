import { localTimeIn, todayIn } from '../../src/common/dates.js';

/**
 * Night run (`npm run test:night`): with BP_CLOCK=HH:MM the process clock reads that local time of today in
 * BP_CLOCK_TZ (default Asia/Kolkata) and keeps running from there — 00:30 IST is still the UTC day before, 23:30 IST
 * already the UTC day after 18:30Z. Only the JavaScript clock moves: the unit suite (no database) runs faithfully.
 * The database clock (now(), CURRENT_DATE, hierarchy_today()) cannot be moved, so the integration suites are not run
 * this way; their after-midnight cases are pinned by data in test/integration/phase10-night-dates.int-spec.ts.
 * Without BP_CLOCK this file does nothing.
 */
const hhmm = process.env.BP_CLOCK;
if (hhmm) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) throw new Error(`BP_CLOCK must be HH:MM, got ${hhmm}`);
  const tz = process.env.BP_CLOCK_TZ ?? 'Asia/Kolkata';
  const Real = Date;
  const delta = localTimeIn(todayIn(tz, new Real()), hhmm, tz).getTime() - Real.now();
  const now = () => Real.now() + delta;
  globalThis.Date = new Proxy(Real, {
    construct: (target, args: unknown[], newTarget) =>
      Reflect.construct(
        target,
        args.length ? args : [now()],
        newTarget === globalThis.Date ? target : newTarget,
      ) as object,
    apply: () => new Real(now()).toString(),
    get: (target, prop, receiver) => (prop === 'now' ? now : (Reflect.get(target, prop, receiver) as unknown)),
  });
}
