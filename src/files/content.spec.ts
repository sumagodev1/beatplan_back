import { describe, expect, it } from 'vitest';
import { jpegWithExif, plainJpeg } from '../../test/support/files.js';
import { exifLocalToEpoch, fileIdsInValues, mimeMatches, readJpegExif, sniffMime } from './content.js';
import { presignS3, signBlobToken, verifyBlobToken } from './storage.adapter.js';

describe('files content checks (PHASE9_CONTRACT §1)', () => {
  it('sniffs types by magic bytes, never by the declared type', () => {
    expect(sniffMime(plainJpeg())).toBe('image/jpeg');
    expect(sniffMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(sniffMime(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffMime(Buffer.from('\0\0\0\x18ftypheic\0\0'))).toBe('image/heic');
    expect(sniffMime(Buffer.from('%PDF-1.7\n'))).toBe('application/pdf');
    expect(sniffMime(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1]))).toContain('spreadsheetml');
    expect(sniffMime(Buffer.from('code,name\nA,नाशिक\n'))).toBe('text/plain');
    expect(sniffMime(Buffer.from([0xc3, 0x28, 0x00, 0x01]))).toBeNull();
    expect(mimeMatches('text/csv', 'text/plain')).toBe(true);
    expect(mimeMatches('image/png', 'image/jpeg')).toBe(false);
    expect(mimeMatches('image/jpeg', null)).toBe(false);
  });

  it('reads EXIF capture time and GPS of a JPEG', () => {
    const e = readJpegExif(jpegWithExif({ takenAt: '2026-12-21T09:15:30', lat: 18.5204, lng: -73.8567 }));
    expect(e?.takenAt).toBe('2026-12-21T09:15:30');
    expect(e?.lat).toBeCloseTo(18.5204, 3);
    expect(e?.lng).toBeCloseTo(-73.8567, 3);
    expect(readJpegExif(plainJpeg())).toBeNull();
    expect(readJpegExif(Buffer.from('%PDF-'))).toBeNull();
  });

  it('reads a camera local time in the organization time zone', () => {
    expect(new Date(exifLocalToEpoch('2026-12-21T10:00:00', 'Asia/Kolkata')).toISOString()).toBe(
      '2026-12-21T04:30:00.000Z',
    );
    expect(new Date(exifLocalToEpoch('2026-07-01T12:00:00', 'UTC')).toISOString()).toBe('2026-07-01T12:00:00.000Z');
  });

  it('finds file ids in photo / file / signature fields, repeats included', () => {
    const a = '11111111-1111-4111-8111-111111111111';
    const b = '22222222-2222-4222-8222-222222222222';
    const fields = [
      { key: 'p', type: 'photo' },
      { key: 'sig', type: 'signature' },
      { key: 'n', type: 'text' },
      { key: 'rows', type: 'repeat', fields: [{ key: 'f', type: 'file' }] },
    ];
    expect(
      fileIdsInValues(fields, {
        p: [a, 'local/path.jpg'],
        sig: 'data:image/png;base64,xx',
        n: b,
        rows: [{ f: b }, { f: a }],
      }).sort(),
    ).toEqual([a, b]);
    expect(fileIdsInValues(fields, null)).toEqual([]);
  });

  it('signs local blob links: tampering, method and expiry are refused', () => {
    const secret = 'x'.repeat(40);
    const tok = signBlobToken(secret, {
      t: 'tenant',
      k: 't/a/2026/12/f',
      m: 'PUT',
      e: Math.floor(Date.now() / 1000) + 60,
      x: 10,
    });
    expect(verifyBlobToken(secret, tok, 'PUT').k).toBe('t/a/2026/12/f');
    expect(() => verifyBlobToken(secret, tok, 'GET')).toThrow();
    expect(() => verifyBlobToken('y'.repeat(40), tok, 'PUT')).toThrow();
    const [p, s] = tok.split('.');
    const forged = `${Buffer.from(JSON.stringify({ t: 'other', k: 'x', m: 'PUT', e: 9e9 })).toString('base64url')}.${s}`;
    expect(() => verifyBlobToken(secret, forged, 'PUT')).toThrow();
    expect(() => verifyBlobToken(secret, `${p}.`, 'PUT')).toThrow();
    expect(() => verifyBlobToken(secret, tok, 'PUT', Date.now() + 120_000)).toThrow();
  });

  it('presigns S3 / MinIO URLs with SigV4 query parameters', () => {
    const u = new URL(
      presignS3(
        { endpoint: 'http://localhost:9000', region: 'us-east-1', bucket: 'b', accessKey: 'AK', secretKey: 'SK' },
        'PUT',
        't/x/2026/12/abc',
        300,
        new Date('2026-12-21T10:00:00Z'),
      ),
    );
    expect(u.pathname).toBe('/b/t/x/2026/12/abc');
    expect(u.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(u.searchParams.get('X-Amz-Credential')).toBe('AK/20261221/us-east-1/s3/aws4_request');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });
});
