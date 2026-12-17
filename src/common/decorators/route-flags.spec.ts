import { authAttemptTracker, orgLookupTracker, probeTracker, TRACKER_PART_MAX } from './route-flags.js';

describe('throttle trackers', () => {
  it('org lookup: per IP + normalized org code, or the e-mail domain', () => {
    expect(orgLookupTracker({ ip: '1.2.3.4', body: { orgCode: ' demo ' } })).toBe('1.2.3.4|DEMO');
    expect(orgLookupTracker({ ip: '1.2.3.4', body: { email: 'A@Demo.Local' } })).toBe('1.2.3.4|@demo.local');
    expect(orgLookupTracker({ ip: '5.6.7.8', body: { orgCode: 'DEMO' } })).not.toBe(
      orgLookupTracker({ ip: '1.2.3.4', body: { orgCode: 'DEMO' } }),
    );
    expect(orgLookupTracker({ body: null })).toBe('unknown|@');
  });

  it('org lookup never shares a key with a sign-in attempt for the same org code', () => {
    const req = { ip: '1.2.3.4', body: { orgCode: 'DEMO' } };
    expect(orgLookupTracker(req)).not.toBe(authAttemptTracker(req));
  });

  it('SEC2-M3: one IPv6 /64 shares a bucket (no address rotation); IPv4-mapped IPv6 is the IPv4 address', () => {
    const a = orgLookupTracker({ ip: '2001:db8:1:2:aaaa::1', body: { orgCode: 'DEMO' } });
    expect(a).toBe(orgLookupTracker({ ip: '2001:db8:1:2:ffff:1:2:3', body: { orgCode: 'DEMO' } }));
    expect(a).not.toBe(orgLookupTracker({ ip: '2001:db8:1:3::1', body: { orgCode: 'DEMO' } }));
    expect(orgLookupTracker({ ip: '::ffff:1.2.3.4', body: { orgCode: 'DEMO' } })).toBe('1.2.3.4|DEMO');
    expect(authAttemptTracker({ ip: '2001:db8:1:2::9', body: {} })).toBe(
      authAttemptTracker({ ip: '2001:db8:1:2::8', body: {} }),
    );
    expect(probeTracker({ ip: '2001:db8:1:2::9' })).toBe(probeTracker({ ip: '2001:db8:1:2::8' }));
  });

  it('SEC2-M3: the code / domain part of the key is bounded', () => {
    const long = 'X'.repeat(5000);
    expect(orgLookupTracker({ ip: '1.2.3.4', body: { orgCode: long } })).toBe(
      `1.2.3.4|${'X'.repeat(TRACKER_PART_MAX)}`,
    );
    expect(orgLookupTracker({ ip: '1.2.3.4', body: { email: `a@${'d'.repeat(5000)}` } })).toBe(
      `1.2.3.4|@${'d'.repeat(TRACKER_PART_MAX)}`,
    );
  });
});
