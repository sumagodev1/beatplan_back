import { loadConfig } from './config.schema.js';

const base = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  OTP_PEPPER: 'b'.repeat(32),
  SYNC_CURSOR_SECRET: 'c'.repeat(32),
};

describe('config validation', () => {
  it('applies defaults (15-minute access token)', () => {
    const c = loadConfig({ ...base });
    expect(c.JWT_ACCESS_TTL_SECONDS).toBe(900);
    expect(c.CORS_ORIGINS).toEqual([]);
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
  it('parses the CORS allowlist', () => {
    expect(loadConfig({ ...base, CORS_ORIGINS: 'http://a, http://b' }).CORS_ORIGINS).toEqual(['http://a', 'http://b']);
  });
});
