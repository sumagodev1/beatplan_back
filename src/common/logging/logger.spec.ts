import { Writable } from 'node:stream';
import { buildLogger, maskMobile } from './logger.js';

function capture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  const prev = process.env.LOG_LEVEL;
  process.env.LOG_LEVEL = 'info';
  const log = buildLogger(stream);
  process.env.LOG_LEVEL = prev;
  return { log, out: () => lines.join('') };
}

describe('logger redaction (no PII / secrets in logs)', () => {
  it('redacts tokens, passwords, OTPs, mobiles and e-mails in headers and bodies', () => {
    const { log, out } = capture();
    log.info(
      {
        req: { headers: { authorization: 'Bearer eyJhbGciOi.secret.sig', cookie: 'sid=abc', 'x-device-id': 'dev-1' } },
        body: {
          orgCode: 'DEMO',
          mobile: '9876543210',
          otp: '654321',
          password: 'Demo@1234',
          newPassword: 'N3w@Passw0rd',
          refreshToken: 'tid.tok.SECRETSECRET',
          email: 'person@example.com',
        },
        tokens: { accessToken: 'eyJaccess', nested: { refreshToken: 'deep-refresh' } },
        mobile: '9123456789',
      },
      'auth attempt',
    );
    const text = out();
    for (const leaked of [
      'eyJhbGciOi',
      'sid=abc',
      'dev-1',
      '9876543210',
      '9123456789',
      '654321',
      'Demo@1234',
      'N3w@Passw0rd',
      'SECRETSECRET',
      'person@example.com',
      'eyJaccess',
      'deep-refresh',
    ]) {
      expect(text).not.toContain(leaked);
    }
    expect(text).toContain('[REDACTED]');
    expect(text).toContain('DEMO'); // non-sensitive fields stay
  });

  it('maskMobile keeps only the last four digits', () => {
    expect(maskMobile('9876543210')).toBe('******3210');
  });
});
