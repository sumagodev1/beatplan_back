import { readFileSync } from 'node:fs';
import { loggedPath } from './http-logger.js';

describe('path in the access log', () => {
  it('without the query string and without the link of a file', () => {
    expect(loggedPath('/api/v1/reports/exports?cursor=abc')).toBe('/api/v1/reports/exports');
    expect(loggedPath('/api/v1/files/blob/eyJ0Ijoi.c2ln?x=1')).toBe('/api/v1/files/blob/:token');
    expect(loggedPath('/API/V1/FILES/BLOB/eyJ0Ijoi.c2ln')).toBe('/API/V1/FILES/BLOB/:token');
  });
  it('every route with a secret in its path is covered', () => {
    const { paths } = JSON.parse(readFileSync('docs/openapi.json', 'utf8')) as { paths: Record<string, unknown> };
    const secret = Object.keys(paths).filter((p) => /\{[^}]*(token|secret|signature|otp)[^}]*\}/i.test(p));
    expect(secret).toContain('/api/v1/files/blob/{token}');
    for (const p of secret) expect(loggedPath(p.replace(/\{[^}]+\}/g, 'S3CRET')), p).not.toContain('S3CRET');
  });
});
