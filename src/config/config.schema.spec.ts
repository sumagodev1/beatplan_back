import { filesPublicBase, loadConfig } from './config.schema.js';

const base = {
  NODE_ENV: 'development',
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  PLATFORM_JWT_ACCESS_SECRET: 'p'.repeat(32),
  OTP_PEPPER: 'b'.repeat(32),
  SYNC_CURSOR_SECRET: 'c'.repeat(32),
};

describe('config validation', () => {
  it('applies defaults (15-minute access token)', () => {
    const c = loadConfig({ ...base });
    expect(c.JWT_ACCESS_TTL_SECONDS).toBe(900);
    expect(c.CORS_ORIGINS).toEqual([]);
  });
  it('KPI chunk sizes stay at most 5 000 person-days (review should: a chunk is one short transaction)', () => {
    expect(loadConfig({ ...base, FACTS_CHUNK_MAX: '5000' }).FACTS_CHUNK_MAX).toBe(5_000);
    expect(() => loadConfig({ ...base, FACTS_CHUNK_MAX: '5001' })).toThrow(/FACTS_CHUNK_MAX/);
    expect(() => loadConfig({ ...base, FACTS_CHUNK_MIN: '5001' })).toThrow(/FACTS_CHUNK_MIN/);
  });
  it('rejects short secrets and lists the key (never the value)', () => {
    expect(() => loadConfig({ ...base, JWT_ACCESS_SECRET: 'short' })).toThrow(/JWT_ACCESS_SECRET/);
  });
  it('forbids the fixed dev OTP and console SMS in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', OTP_DEV_FIXED_CODE: '123456' })).toThrow(
      /OTP_DEV_FIXED_CODE/,
    );
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/SMS_PROVIDER/);
  });
  it('requires a separate platform signing secret and forbids console e-mail in production', () => {
    expect(() => loadConfig({ ...base, PLATFORM_JWT_ACCESS_SECRET: 'a'.repeat(32) })).toThrow(
      /PLATFORM_JWT_ACCESS_SECRET/,
    );
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/EMAIL_PROVIDER/);
  });
  it('parses the CORS allowlist', () => {
    expect(loadConfig({ ...base, CORS_ORIGINS: 'http://a, http://b' }).CORS_ORIGINS).toEqual(['http://a', 'http://b']);
  });
  it('requires NODE_ENV explicitly (no silent development default)', () => {
    const { NODE_ENV: _omit, ...noEnv } = base;
    expect(() => loadConfig(noEnv)).toThrow(/NODE_ENV/);
  });

  describe('production refusals', () => {
    const prod = {
      ...base,
      NODE_ENV: 'production',
      SMS_PROVIDER: 'console',
      EMAIL_PROVIDER: 'console',
    };
    // Console adapters are the only ones that exist today, so a "production" config always lists them; the
    // assertions below check that each additional refusal is reported by key.
    it('refuses .env.example placeholder secrets', () => {
      expect(() =>
        loadConfig({ ...prod, JWT_ACCESS_SECRET: 'replace-with-at-least-32-random-characters-xxxx' }),
      ).toThrow(/JWT_ACCESS_SECRET: placeholder/);
      expect(() =>
        loadConfig({ ...prod, DATABASE_URL: 'postgresql://beatplan_api:change-me-local-only@db:5432/beatplan' }),
      ).toThrow(/DATABASE_URL: placeholder/);
    });
    it('needs its own secret for the map keys', () => {
      expect(() => loadConfig(prod)).toThrow(/MAP_KEYS_SECRET/);
      expect(() => loadConfig({ ...prod, MAP_KEYS_SECRET: 'm'.repeat(32) })).not.toThrow(/MAP_KEYS_SECRET/);
      expect(() => loadConfig({ ...prod, MAP_KEYS_SECRET: 'replace-with-at-least-32-random-characters' })).toThrow(
        /MAP_KEYS_SECRET/,
      );
      expect(loadConfig(base).MAP_KEYS_SECRET).toBeUndefined(); // local development starts without it
    });
    it('the same placeholders are fine in development', () => {
      expect(() =>
        loadConfig({ ...base, JWT_ACCESS_SECRET: 'replace-with-at-least-32-random-characters-xxxx' }),
      ).not.toThrow();
    });
    it('refuses Swagger in production unless explicitly allowed', () => {
      expect(() => loadConfig({ ...prod, SWAGGER_ENABLED: 'true' })).toThrow(/SWAGGER_ENABLED/);
      expect(() => loadConfig({ ...prod, SWAGGER_ENABLED: 'true', SWAGGER_ALLOW_IN_PRODUCTION: 'true' })).not.toThrow(
        /SWAGGER_ENABLED/,
      );
    });
  });

  describe('TRUST_PROXY', () => {
    it('defaults to false (X-Forwarded-For ignored)', () => {
      expect(loadConfig({ ...base }).TRUST_PROXY).toBe(false);
      expect(loadConfig({ ...base, TRUST_PROXY: 'false' }).TRUST_PROXY).toBe(false);
    });
    it('accepts a hop count or a list of addresses / CIDRs / keywords', () => {
      expect(loadConfig({ ...base, TRUST_PROXY: '1' }).TRUST_PROXY).toBe(1);
      expect(loadConfig({ ...base, TRUST_PROXY: 'loopback, 10.0.0.0/8, ::1' }).TRUST_PROXY).toEqual([
        'loopback',
        '10.0.0.0/8',
        '::1',
      ]);
    });
    it('rejects anything else', () => {
      expect(() => loadConfig({ ...base, TRUST_PROXY: 'true' })).toThrow(/TRUST_PROXY/);
      expect(() => loadConfig({ ...base, TRUST_PROXY: 'example.com' })).toThrow(/TRUST_PROXY/);
    });
  });

  it('auth / refresh rate limits and the refresh grace window are validated config', () => {
    const c = loadConfig({ ...base });
    expect(c.AUTH_RATE_LIMIT_MAX).toBe(20);
    expect(c.ORG_LOOKUP_RATE_LIMIT_MAX).toBe(10);
    expect(c.ORG_LOOKUP_RATE_LIMIT_TTL_SECONDS).toBe(60);
    expect(c.REFRESH_RATE_LIMIT_MAX).toBeGreaterThan(c.AUTH_RATE_LIMIT_MAX);
    expect(c.REFRESH_REUSE_GRACE_SECONDS).toBe(30);
    expect(() => loadConfig({ ...base, REFRESH_RATE_LIMIT_MAX: '0' })).toThrow(/REFRESH_RATE_LIMIT_MAX/);
  });

  it('S-M5: production refuses the mock domain verifier (explicit or defaulted); dns is accepted', () => {
    const prod = { ...base, NODE_ENV: 'production' };
    expect(() => loadConfig({ ...prod, DOMAIN_VERIFIER: 'mock' })).toThrow(/DOMAIN_VERIFIER/);
    expect(() => loadConfig(prod)).toThrow(/DOMAIN_VERIFIER/);
    let msg = '';
    try {
      loadConfig({ ...prod, DOMAIN_VERIFIER: 'dns' });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toMatch(/DOMAIN_VERIFIER/);
    expect(loadConfig({ ...base, DOMAIN_VERIFIER: 'mock' }).DOMAIN_VERIFIER).toBe('mock');
    expect(() => loadConfig({ ...base, DOMAIN_VERIFIER: 'whois' })).toThrow(/DOMAIN_VERIFIER/);
  });
});

describe('absolute file links (simulator H2)', () => {
  it('boot validation: production + local storage needs API_PUBLIC_URL (or an absolute prefix); bad values refused', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' })).toThrow(/API_PUBLIC_URL/);
    expect(() => loadConfig({ ...base, API_PUBLIC_URL: 'ftp://x' })).toThrow(/API_PUBLIC_URL/);
    expect(() => loadConfig({ ...base, FILES_PUBLIC_BASE_URL: 'api/v1' })).toThrow(/FILES_PUBLIC_BASE_URL/);
    expect(loadConfig({ ...base, API_PUBLIC_URL: 'http://192.168.1.20:3000/' }).API_PUBLIC_URL).toBe(
      'http://192.168.1.20:3000',
    );
  });
  const cfg = {
    FILES_PUBLIC_BASE_URL: '/api/v1',
    API_PUBLIC_URL: undefined,
    NODE_ENV: 'development',
    PORT: 3000,
  } as const;
  it('absolute FILES_PUBLIC_BASE_URL wins; API_PUBLIC_URL next; request origin in dev; localhost fallback', () => {
    expect(filesPublicBase({ ...cfg, FILES_PUBLIC_BASE_URL: 'https://cdn.example.com/api/v1/' })).toBe(
      'https://cdn.example.com/api/v1',
    );
    expect(filesPublicBase({ ...cfg, API_PUBLIC_URL: 'http://192.168.1.20:3000' }, 'http://evil.test')).toBe(
      'http://192.168.1.20:3000/api/v1',
    );
    expect(filesPublicBase(cfg, 'http://10.0.2.2:3000')).toBe('http://10.0.2.2:3000/api/v1');
    expect(filesPublicBase(cfg, 'http://bad host/x')).toBe('http://localhost:3000/api/v1');
    expect(filesPublicBase(cfg)).toBe('http://localhost:3000/api/v1');
    expect(filesPublicBase({ ...cfg, NODE_ENV: 'production' }, 'http://10.0.2.2:3000')).toBe(
      'http://localhost:3000/api/v1',
    );
  });

  it('security audit L6: production refuses mock push and plain-http push addresses', () => {
    const prod = { ...base, NODE_ENV: 'production' };
    const issues = (env: Record<string, string>) => {
      try {
        loadConfig(env);
        return '';
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(issues(prod)).toMatch(/PUSH_PROVIDER/);
    expect(issues({ ...prod, PUSH_PROVIDER: 'expo' })).not.toMatch(/PUSH_PROVIDER/);
    expect(issues({ ...prod, PUSH_PROVIDER: 'expo', EXPO_PUSH_URL: 'http://exp.host/x' })).toMatch(/EXPO_PUSH_URL/);
    expect(issues({ ...prod, PUSH_PROVIDER: 'native', FCM_BASE_URL: 'http://fcm' })).toMatch(/FCM_BASE_URL/);
    expect(issues({ ...prod, PUSH_PROVIDER: 'native', APNS_HOST: 'http://apns' })).toMatch(/APNS_HOST/);
    // outside production the local stubs (http) and the mock stay allowed
    expect(loadConfig({ ...base, EXPO_PUSH_URL: 'http://127.0.0.1:1' }).PUSH_PROVIDER).toBe('mock');
  });
});
