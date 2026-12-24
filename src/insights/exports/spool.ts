import { createHash } from 'node:crypto';
import { type FileHandle, mkdir, open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

/** Where a writer puts its bytes. `write` waits until they are on their way to the disk, so nothing piles up in memory. */
export interface ByteSink {
  write(chunk: Uint8Array | string): Promise<void>;
}

export class SinkFull extends Error {}

/**
 * Temporary file of one attempt (§6.2): `export-<job>-<attempt>.part` in EXPORT_SPOOL_DIR, readable by the server's own
 * user only. An attempt never touches the file of another one.
 */
export class SpoolFile implements ByteSink {
  private readonly hash = createHash('sha256');
  bytes = 0;

  private constructor(
    readonly path: string,
    private handle: FileHandle | null,
    private readonly maxBytes: number,
  ) {}

  static async create(dir: string, jobId: string, attempt: number, maxBytes: number): Promise<SpoolFile> {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `export-${jobId}-${attempt}.part`);
    await rm(file, { force: true });
    return new SpoolFile(file, await open(file, 'wx', 0o600), maxBytes);
  }

  async write(chunk: Uint8Array | string): Promise<void> {
    const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (!b.length) return;
    if (this.bytes + b.length > this.maxBytes) throw new SinkFull();
    this.bytes += b.length;
    this.hash.update(b);
    for (let at = 0; at < b.length;) at += (await this.handle!.write(b, at)).bytesWritten;
  }

  /** Closes the file and answers its hash. */
  async finish(): Promise<string> {
    await this.close();
    return this.hash.digest('hex');
  }

  async close(): Promise<void> {
    const h = this.handle;
    this.handle = null;
    await h?.close();
  }

  async remove(): Promise<void> {
    await this.close().catch(() => undefined);
    await rm(this.path, { force: true });
  }

  /** Temporary files in the directory: job and attempt they belong to. */
  static async leftovers(dir: string): Promise<{ file: string; jobId: string; attempt: number }[]> {
    const names = await readdir(dir).catch(() => []);
    return names.flatMap((n) => {
      const m = /^export-([0-9a-f-]{36})-(\d+)\.part$/.exec(n);
      return m ? [{ file: path.join(dir, n), jobId: m[1]!, attempt: Number(m[2]) }] : [];
    });
  }
}
