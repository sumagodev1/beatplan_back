import { localPartsIn } from './dates.js';

describe('night run clock (test/support/night-clock.ts)', () => {
  it('reads the local time the night run asks for (BP_CLOCK), else the real time', () => {
    const want = process.env.BP_CLOCK;
    const tz = process.env.BP_CLOCK_TZ ?? 'Asia/Kolkata';
    const at = new Date();
    expect(at).toBeInstanceOf(Date);
    expect(Math.abs(at.getTime() - Date.now())).toBeLessThan(1000);
    if (want) {
      // the suite runs well within the hour that starts at BP_CLOCK
      const [h, m] = want.split(':').map(Number) as [number, number];
      const [nh, nm] = localPartsIn(at, tz).hhmm.split(':').map(Number) as [number, number];
      const since = (((nh * 60 + nm - (h * 60 + m)) % 1440) + 1440) % 1440;
      expect(since).toBeLessThan(60);
    } else expect(Math.abs(Date.now() - performance.timeOrigin - performance.now())).toBeLessThan(5000);
  });
});
