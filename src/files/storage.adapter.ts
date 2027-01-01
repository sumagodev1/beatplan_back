import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline, type Readable } from 'node:stream';
import path from 'node:path';
import { AppError } from '../common/errors/app-error.js';

/**
 * `attachment` header for a name in any script: an ASCII fallback and the UTF-8 name (RFC 6266 / 5987). A raw Hindi name
 * is not allowed in a header.
 */
export function attachmentHeader(fileName: string): string {
  const name = fileName.replace(/[\p{Cc}\p{Surrogate}]/gu, '_');
  const ascii = name.replace(/[^ -~]|["\\%]/gu, '_');
  return `attachment; filename="${ascii}"${ascii === name ? '' : `; filename*=UTF-8''${rfc3986(name)}`}`;
}

/** A short-lived signed request the client sends straight to the object store (or the local blob route). */
export type SignedUrl = { url: string; headers: Record<string, string>; expiresAt: Date };

/**
 * Object storage port (PHASE9_CONTRACT §1). Keys are random (`t/<tenant>/<yyyy>/<mm>/<uuid>`); URLs are short-lived and
 * never public. `read` returns the whole object (≤ the purpose's max size) for hashing, MIME sniffing and EXIF.
 */
export abstract class FileStorageAdapter {
  abstract readonly driver: 'local' | 's3';
  abstract presignPut(
    o: { tenantId: string; key: string; mime: string; maxBytes: number; fileId: string },
    ttlSeconds: number,
  ): Promise<SignedUrl>;
  abstract presignGet(
    o: { tenantId: string; key: string; mime: string; fileName: string | null },
    ttlSeconds: number,
  ): Promise<SignedUrl>;
  abstract head(key: string): Promise<{ sizeBytes: number } | null>;
  abstract read(key: string): Promise<Buffer | null>;
  abstract delete(key: string): Promise<void>;
  /** Server-side write (exports): the server produces the object itself. */
  abstract put(key: string, body: Buffer, mime: string): Promise<void>;
  /** As `put`, from a file on the server's disk, without reading it into memory (large exports). */
  abstract putFile(key: string, file: string, mime: string): Promise<void>;
  /** Deletes what interrupted writes of the organization left behind; an object store keeps nothing of them. */
  sweepParts(_tenantId: string, _olderThanMs: number): Promise<number> {
    return Promise.resolve(0);
  }
  /**
   * Where the client's presigned PUT writes (SEC9-M4). S3: a staging key `<key>.upload`; `complete` checks its size,
   * hashes and scans it, then copies it to the final key (the only key `presignGet` signs) and deletes the staging
   * object, so a re-used upload link can never replace a checked file. Local: the key itself (the blob route refuses a
   * PUT once the file is no longer PENDING_UPLOAD, atomically — SEC9-L8).
   */
  uploadKey(key: string): string {
    return key;
  }
}

// ───────────────────────────── local disk (dev / tests) ─────────────────────────────

export type BlobToken = {
  /** tenant id */
  t: string;
  /** object key */
  k: string;
  /** PUT | GET */
  m: 'PUT' | 'GET';
  /** expiry, epoch seconds */
  e: number;
  /** PUT: largest accepted body */
  x?: number;
  /** GET: content type + file name */
  c?: string;
  n?: string | null;
};

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** HMAC-signed blob token: `<payload>.<sig>` (payload = base64url JSON). */
export function signBlobToken(secret: string, t: BlobToken): string {
  const payload = b64(JSON.stringify(t));
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

/** Verifies signature + expiry + method; throws 403 FORBIDDEN (no detail about which part failed). */
export function verifyBlobToken(secret: string, token: string, method: 'PUT' | 'GET', now = Date.now()): BlobToken {
  const bad = () => new AppError('FORBIDDEN', 'This link is not valid or has expired', { reason: 'INVALID_LINK' });
  const [payload, sig] = token.split('.');
  if (!payload || !sig || token.length > 4096) throw bad();
  const want = createHmac('sha256', secret).update(payload).digest();
  const got = Buffer.from(sig, 'base64url');
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw bad();
  let t: BlobToken;
  try {
    t = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as BlobToken;
  } catch {
    throw bad();
  }
  if (t.m !== method || typeof t.e !== 'number' || t.e * 1000 < now) throw bad();
  return t;
}

/**
 * Local-disk adapter (default; STORAGE_DRIVER=local): objects under STORAGE_LOCAL_DIR, URLs point to the backend's
 * own `PUT|GET /api/v1/files/blob/:token` (no auth header; the HMAC token binds tenant + key + method + expiry).
 */
export class LocalDiskStorageAdapter extends FileStorageAdapter {
  readonly driver = 'local' as const;
  constructor(
    private readonly dir: string,
    private readonly secret: string,
    /** absolute prefix, resolved per link (request origin in development) */
    private readonly base: () => string,
  ) {
    super();
  }

  private get baseUrl(): string {
    return this.base();
  }

  private file(key: string): string {
    if (!/^[A-Za-z0-9/_.-]+$/.test(key) || key.includes('..')) throw new AppError('INTERNAL_ERROR', 'Bad object key');
    return path.join(this.dir, key);
  }

  presignPut(o: { tenantId: string; key: string; mime: string; maxBytes: number }, ttl: number): Promise<SignedUrl> {
    const e = Math.floor(Date.now() / 1000) + ttl;
    const token = signBlobToken(this.secret, { t: o.tenantId, k: o.key, m: 'PUT', e, x: o.maxBytes });
    return Promise.resolve({
      url: `${this.baseUrl}/files/blob/${token}`,
      headers: { 'Content-Type': o.mime },
      expiresAt: new Date(e * 1000),
    });
  }

  presignGet(o: { tenantId: string; key: string; mime: string; fileName: string | null }, ttl: number) {
    const e = Math.floor(Date.now() / 1000) + ttl;
    const token = signBlobToken(this.secret, { t: o.tenantId, k: o.key, m: 'GET', e, c: o.mime, n: o.fileName });
    return Promise.resolve({ url: `${this.baseUrl}/files/blob/${token}`, headers: {}, expiresAt: new Date(e * 1000) });
  }

  async head(key: string) {
    try {
      const s = await stat(this.file(key));
      return { sizeBytes: s.size };
    } catch {
      return null;
    }
  }

  async read(key: string) {
    try {
      return await readFile(this.file(key));
    } catch {
      return null;
    }
  }

  async put(key: string, body: Buffer): Promise<void> {
    const f = this.file(key);
    await mkdir(path.dirname(f), { recursive: true });
    // written beside it and renamed: a crash never leaves half an object under the final name, and two writers of the
    // same key each write their own part (review of B6d)
    const part = `${f}.${randomBytes(6).toString('hex')}.part`;
    try {
      await writeFile(part, body);
      await rename(part, f);
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
  }

  async putFile(key: string, file: string): Promise<void> {
    const f = this.file(key);
    await mkdir(path.dirname(f), { recursive: true });
    const part = `${f}.${randomBytes(6).toString('hex')}.part`;
    try {
      await copyFile(file, part);
      await rename(part, f);
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
  }

  /** The object as a stream for the blob route, null when it does not exist. */
  async open(key: string): Promise<{ stream: Readable; sizeBytes: number } | null> {
    try {
      const h = await open(this.file(key), 'r');
      return { stream: h.createReadStream(), sizeBytes: (await h.stat()).size };
    } catch {
      return null;
    }
  }

  /**
   * SEC9-M3: stream a request body to `<key>.<rnd>.part`, counting bytes and aborting past `maxBytes` (nothing is
   * buffered in memory). Returns the part path; `commitPart` renames it into place, `discardPart` removes it.
   */
  async putPart(key: string, body: Readable, maxBytes: number): Promise<string> {
    const f = this.file(key);
    await mkdir(path.dirname(f), { recursive: true });
    const part = `${f}.${randomBytes(6).toString('hex')}.part`;
    const out = createWriteStream(part, { flags: 'wx' });
    let n = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (e: unknown) => {
          body.unpipe(out);
          body.resume();
          out.destroy();
          reject(e instanceof Error ? e : new Error(String(e)));
        };
        body.on('data', (c: Buffer) => {
          n += c.length;
          if (n > maxBytes)
            fail(
              new AppError('VALIDATION_FAILED', 'The file is too large', [
                { path: 'body', code: 'TOO_LARGE', params: { max: maxBytes } },
              ]),
            );
        });
        body.on('error', fail);
        out.on('error', fail);
        out.on('finish', () => resolve());
        body.pipe(out);
      });
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
    return part;
  }

  /** `<key>.<random>.part` whose process was killed. The age keeps the ones that are being written now. */
  override async sweepParts(tenantId: string, olderThanMs: number): Promise<number> {
    const dir = this.file(`t/${tenantId}`);
    const names = await readdir(dir, { recursive: true }).catch(() => []);
    let n = 0;
    for (const name of names) {
      if (!/\.[0-9a-f]{12}\.part$/.test(name)) continue;
      const f = path.join(dir, name);
      const s = await stat(f).catch(() => null);
      if (!s || Date.now() - s.mtimeMs < olderThanMs) continue;
      await rm(f, { force: true });
      n++;
    }
    return n;
  }

  async commitPart(part: string, key: string): Promise<void> {
    await rename(part, this.file(key));
  }

  async discardPart(part: string): Promise<void> {
    await rm(part, { force: true });
  }

  async delete(key: string) {
    await rm(this.file(key), { force: true });
  }
}

// ───────────────────────────── S3 / MinIO (STORAGE_DRIVER=s3) ─────────────────────────────

const sha256hex = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
const rfc3986 = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export type S3Config = { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string };

/**
 * AWS Signature V4 query-string presigning (path-style URLs, works with MinIO and S3). No SDK dependency: every call —
 * the client's PUT / GET and the server's HEAD / GET / DELETE / PUT — goes through a presigned URL.
 */
export function presignS3(
  c: S3Config,
  method: string,
  key: string,
  ttlSeconds: number,
  now = new Date(),
  /** further signed query parameters, e.g. response-content-disposition */
  extra: Record<string, string> = {},
): string {
  const u = new URL(c.endpoint);
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${c.region}/s3/aws4_request`;
  const canonicalUri = `${u.pathname.replace(/\/$/, '')}/${rfc3986(c.bucket)}/${key.split('/').map(rfc3986).join('/')}`;
  const q: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${c.accessKey}/${scope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(ttlSeconds)],
    ['X-Amz-SignedHeaders', 'host'],
    ...Object.entries(extra),
  ];
  const canonicalQuery = q
    .map(([k, v]) => `${rfc3986(k)}=${rfc3986(v)}`)
    .sort()
    .join('&');
  const canonical = [method, canonicalUri, canonicalQuery, `host:${u.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const kDate = hmac(`AWS4${c.secretKey}`, date);
  const kSigning = hmac(hmac(hmac(kDate, c.region), 's3'), 'aws4_request');
  const sig = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return `${u.protocol}//${u.host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${sig}`;
}

export class S3StorageAdapter extends FileStorageAdapter {
  readonly driver = 's3' as const;
  constructor(private readonly c: S3Config) {
    super();
  }

  override uploadKey(key: string): string {
    return `${key}.upload`;
  }

  presignPut(o: { key: string; mime: string }, ttl: number) {
    return Promise.resolve({
      url: presignS3(this.c, 'PUT', this.uploadKey(o.key), ttl),
      headers: { 'Content-Type': o.mime },
      expiresAt: new Date(Date.now() + ttl * 1000),
    });
  }
  presignGet(o: { key: string; fileName: string | null }, ttl: number) {
    return Promise.resolve({
      url: presignS3(
        this.c,
        'GET',
        o.key,
        ttl,
        new Date(),
        o.fileName ? { 'response-content-disposition': attachmentHeader(o.fileName) } : {},
      ),
      headers: {},
      expiresAt: new Date(Date.now() + ttl * 1000),
    });
  }
  async head(key: string) {
    const r = await fetch(presignS3(this.c, 'HEAD', key, 60), { method: 'HEAD' });
    if (!r.ok) return null;
    return { sizeBytes: Number(r.headers.get('content-length') ?? 0) };
  }
  async read(key: string) {
    const r = await fetch(presignS3(this.c, 'GET', key, 60));
    return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  }
  async put(key: string, body: Buffer, mime: string) {
    const r = await fetch(presignS3(this.c, 'PUT', key, 60), {
      method: 'PUT',
      body: new Uint8Array(body),
      headers: { 'Content-Type': mime },
    });
    if (!r.ok) throw new AppError('INTERNAL_ERROR', 'Object store write failed', { status: r.status });
  }
  /** `fetch` sends a stream without its length, which S3 refuses: node's own client with Content-Length does it. */
  async putFile(key: string, file: string, mime: string) {
    const url = new URL(presignS3(this.c, 'PUT', key, 900));
    const { size } = await stat(file);
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const status = await new Promise<number>((resolve, reject) => {
      const req = send(url, { method: 'PUT', headers: { 'Content-Type': mime, 'Content-Length': size } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
        res.on('error', reject);
      });
      // no byte moved for two minutes: the attempt fails and is tried again
      req.setTimeout(120_000, () => req.destroy(new Error('Object store does not answer')));
      req.on('error', reject);
      pipeline(createReadStream(file), req, (e) => e && reject(e));
    });
    if (status < 200 || status > 299) throw new AppError('INTERNAL_ERROR', 'Object store write failed', { status });
  }
  async delete(key: string) {
    await fetch(presignS3(this.c, 'DELETE', key, 60), { method: 'DELETE' });
  }
}

// ───────────────────────────── malware scan ─────────────────────────────

export type ScanResult = 'CLEAN' | 'INFECTED' | 'ERROR';

/** Malware scan port (PHASE9_CONTRACT §1). A real scanner is a GAPS row (Phase 14). */
export abstract class MalwareScanAdapter {
  abstract scan(body: Buffer, mime: string): Promise<ScanResult>;
}

/** Always CLEAN, except bodies that carry the EICAR test signature (so tests can exercise quarantine). */
export class MockScanAdapter extends MalwareScanAdapter {
  scan(body: Buffer): Promise<ScanResult> {
    return Promise.resolve(body.includes('EICAR-STANDARD-ANTIVIRUS-TEST-FILE') ? 'INFECTED' : 'CLEAN');
  }
}
