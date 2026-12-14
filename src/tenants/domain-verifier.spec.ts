import { DnsDomainVerifier, domainVerifierFor, MockDomainVerifier } from './domain-verifier.js';

describe('DomainVerifier selection and DNS TXT check (S-M5)', () => {
  it('picks dns in production and mock elsewhere unless configured', () => {
    expect(domainVerifierFor({ NODE_ENV: 'production' })).toBeInstanceOf(DnsDomainVerifier);
    expect(domainVerifierFor({ NODE_ENV: 'development' })).toBeInstanceOf(MockDomainVerifier);
    expect(domainVerifierFor({ NODE_ENV: 'test', DOMAIN_VERIFIER: 'dns' })).toBeInstanceOf(DnsDomainVerifier);
  });

  it('accepts only a TXT record of _beatplan-verify.<domain> that equals the token (chunks joined)', async () => {
    const names: string[] = [];
    const v = new DnsDomainVerifier((name) => {
      names.push(name);
      return Promise.resolve([['other'], ['beatplan-verify=', 'abc']]);
    });
    expect(await v.verify('example.com', 'beatplan-verify=abc')).toEqual({ ok: true });
    expect(names).toEqual(['_beatplan-verify.example.com']);
    expect((await v.verify('example.com', 'beatplan-verify=zzz')).ok).toBe(false);
    expect((await v.verify('example.com', '')).ok).toBe(false);
  });

  it('a missing record is a FAILED verification, never an exception', async () => {
    const v = new DnsDomainVerifier(() => Promise.reject(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })));
    expect(await v.verify('example.com', 't')).toEqual({ ok: false, error: 'TXT record not found' });
  });
});
