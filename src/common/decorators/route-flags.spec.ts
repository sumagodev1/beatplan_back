import { authAttemptTracker, orgLookupTracker } from './route-flags.js';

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
});
