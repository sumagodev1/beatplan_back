import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { attachmentHeader, LocalDiskStorageAdapter, S3StorageAdapter } from './storage.adapter.js';

/** Phase 11 B7a: objects written from a file and read as a stream; names in any script. */
describe('storage of large files', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'beatplan-storage-'));
  const file = path.join(dir, 'in.csv');
  const body = Buffer.alloc(3_000_000, 'नाव,1\r\n');
  let server: Server;
  let seen: { method: string; url: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  let answer = 200;

  beforeAll(async () => {
    writeFileSync(file, body);
    server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (c: Buffer) => parts.push(c));
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(parts) });
        res.writeHead(answer).end('<ok/>');
      });
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  });
  afterAll(() => new Promise((ok) => server.close(ok)));

  const s3 = () =>
    new S3StorageAdapter({
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      region: 'ap-south-1',
      bucket: 'exports',
      accessKey: 'test',
      secretKey: 'test',
    });

  it('S3: the whole file with its length (not chunked); a refusal is an error', async () => {
    await s3().putFile('t/a/2027/01/x', file, 'text/csv');
    expect(seen[0]).toMatchObject({ method: 'PUT', headers: { 'content-type': 'text/csv' } });
    expect(seen[0]!.headers['content-length']).toBe(String(body.length));
    expect(seen[0]!.headers['transfer-encoding']).toBeUndefined();
    expect(seen[0]!.url).toMatch(/^\/exports\/t\/a\/2027\/01\/x\?.*X-Amz-Signature=/);
    expect(seen[0]!.body.equals(body)).toBe(true);
    answer = 403;
    await expect(s3().putFile('t/a/2027/01/x', file, 'text/csv')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    answer = 200;
    seen = [];
  });

  it('S3: the download link carries the file name inside the signature', async () => {
    const { url } = await s3().presignGet({ key: 't/a/x', fileName: 'अहवाल.csv' }, 300);
    const u = new URL(url);
    expect(u.searchParams.get('response-content-disposition')).toBe(attachmentHeader('अहवाल.csv'));
    // SigV4: the canonical query is sorted by name
    const names = [...u.searchParams.keys()].filter((k) => k !== 'X-Amz-Signature');
    expect(names).toEqual([...names].sort());
  });

  it('local disk: copied into place, read back as a stream; the source file stays', async () => {
    const local = new LocalDiskStorageAdapter(path.join(dir, 'store'), 'secret', () => '');
    await local.putFile('t/a/2027/01/y', file);
    const o = (await local.open('t/a/2027/01/y'))!;
    expect(o.sizeBytes).toBe(body.length);
    const parts: Buffer[] = [];
    for await (const c of o.stream) parts.push(c as Buffer);
    expect(Buffer.concat(parts).equals(body)).toBe(true);
    expect(await local.open('t/a/2027/01/none')).toBeNull();
  });

  it('file names: ASCII as they are, others with a UTF-8 name, nothing that ends the header', () => {
    expect(attachmentHeader('visits 2027.csv')).toBe('attachment; filename="visits 2027.csv"');
    expect(attachmentHeader('भेट.csv')).toBe(
      `attachment; filename="___.csv"; filename*=UTF-8''%E0%A4%AD%E0%A5%87%E0%A4%9F.csv`,
    );
    expect(attachmentHeader('a"b\r\nX: 1')).toBe(`attachment; filename="a_b__X: 1"; filename*=UTF-8''a%22b__X%3A%201`);
  });
});
