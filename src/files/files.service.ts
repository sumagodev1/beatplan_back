import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { logger } from '../common/logging/logger.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import type { FileMeta, FileParentRef, FilePresignUploadRequest } from '../contracts/files.js';
import type { FileMetadata, FilePurpose } from '../generated/prisma/client.js';
import { distanceM } from '../geo/geo.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { SharedCache } from '../prisma/shared-cache.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { storedBytes } from '../saas/usage.js';
import { exifLocalToEpoch, mimeMatches, readJpegExif, sniffMime, type ExifInfo } from './content.js';
import { FileParents } from './file-parents.js';
import { stripPositions } from './position-strip.js';
import { fileMetaFor, PositionAccess, type PositionView } from '../rbac/position-access.js';
import { FileStorageAdapter, LocalDiskStorageAdapter, MalwareScanAdapter, verifyBlobToken } from './storage.adapter.js';
import type { Readable } from 'node:stream';

/** Upload link lifetime (seconds) and download link lifetime (contract: 5 min). */
/** SEC9-M4: upload links live 5 minutes (a fresh one is one presign call away: resume) */
export const UPLOAD_TTL_S = 5 * 60;
export const DOWNLOAD_TTL_S = 5 * 60;
/** EXIF checks only flag (never block): capture time / place further than this from what the record says. */
export const EXIF_TIME_TOLERANCE_MS = 15 * 60_000;
export const EXIF_DISTANCE_TOLERANCE_M = 500;
/** Statuses a reference can never point to */
const UNUSABLE = ['REJECTED', 'QUARANTINED', 'DELETED'];

const notFound = () => new AppError('NOT_FOUND', 'File not found');
const invalid = (path: string, code: string, params?: Record<string, unknown>) =>
  new AppError('VALIDATION_FAILED', 'Request validation failed', [{ path, code, ...(params ? { params } : {}) }]);

export const fileSecret = (c: Pick<AppConfig, 'FILES_SIGNING_SECRET' | 'JWT_ACCESS_SECRET'>) =>
  c.FILES_SIGNING_SECRET ?? createHash('sha256').update(`files-blob:${c.JWT_ACCESS_SECRET}`).digest('hex');

export function fileMeta(f: FileMetadata): FileMeta {
  const exif = (f.exif ?? null) as ExifInfo | null;
  return {
    id: f.id,
    purpose: f.purpose,
    mime: f.mime ?? '',
    sizeBytes: Number(f.sizeBytes ?? 0),
    sha256: f.sha256 ?? '',
    fileName: f.fileName,
    status: f.status as FileMeta['status'],
    ownerUserId: f.ownerUserId,
    parent: f.parentType && f.parentId ? { type: f.parentType as FileParentRef['type'], id: f.parentId } : null,
    capturedAt: f.capturedAt?.toISOString() ?? null,
    exif: exif ? { takenAt: exif.takenAt, lat: exif.lat, lng: exif.lng } : null,
    flags: f.flags,
    createdAt: f.createdAt.toISOString(),
    completedAt: f.completedAt?.toISOString() ?? null,
  };
}

/**
 * The id of a file whose client sent none: derived from the Idempotency-Key, so that a repeated request finds the row of
 * the first one. Tenant and user are part of it: the same key of someone else is another file.
 */
export function fileIdFromKey(tenantId: string, userId: string, key: string): string {
  const b = createHash('sha256')
    .update(JSON.stringify(['file', tenantId, userId, key]))
    .digest()
    .subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x80; // UUID version 8 (own derivation), RFC 9562
  b[8] = (b[8]! & 0x3f) | 0x80;
  return b.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** Result of referencing files from a record: `pending` = at least one is not READY yet (EVIDENCE_PENDING_UPLOAD). */
export type FileRefResult = { ids: string[]; pending: boolean };

/**
 * Files service (PHASE9_CONTRACT §1 / §11.1). Objects never pass through the JSON API: the client gets a short-lived
 * presigned PUT, then `complete` checks size, hash, content type, EXIF and the malware scan. Access to a file follows
 * its parent record (FileParents); the owner (uploader) always sees their own files. A record may reference a file id
 * before the upload (offline): the reference is a PENDING_UPLOAD row owned by the actor.
 */

/** The purpose of files answered in a dynamic form (forms.service references them with it). */
const FORM_FILE_PURPOSE = 'FORM_FILE';
const PURPOSES_TTL_MS = 5 * 60_000;
/** §4.2d: what a caller gets of a stored image; `strip`: a copy without the position is needed (made outside the transaction) */
type Delivery = {
  key: string;
  positionRemoved: boolean;
  strip?: { mime: string; tenantId: string; fileId: string };
};
/** What the store part gives: the key to deliver, null when the position can't be removed, GONE when the file was deleted meanwhile */
type Delivered = { key: string; positionRemoved: boolean } | null | 'GONE';
/** Copies of photos made at once for one list */
const COPIES_AT_ONCE = 4;
/** `fn` over `items`, `size` at a time, the results in the order of `items` */
async function inBatches<T, R>(items: readonly T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

@Injectable()
export class FilesService {
  private readonly purposes: SharedCache<'purposes', Map<string, FilePurpose>>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: FileStorageAdapter,
    private readonly scanner: MalwareScanAdapter,
    readonly parents: FileParents,
    private readonly audit: AuditService,
    private readonly entitlements: EntitlementService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly positions: PositionAccess,
  ) {
    this.purposes = new SharedCache(prisma, {
      ttlMs: PURPOSES_TTL_MS,
      load: async (db) => new Map((await db.filePurpose.findMany()).map((r) => [r.key, r])),
    });
  }

  async purpose(key: string): Promise<FilePurpose | null> {
    return (await this.purposes.get('purposes')).get(key) ?? null;
  }

  async listPurposes() {
    return [...(await this.purposes.get('purposes')).values()].map((p) => ({
      key: p.key,
      allowedMime: p.allowedMime,
      maxBytes: p.maxBytes,
      parentTypes: p.parentTypes,
      sensitive: p.sensitive,
      systemOnly: p.systemOnly,
    }));
  }

  static storageKey(tenantId: string, id: string, at = new Date()): string {
    const y = at.getUTCFullYear();
    const m = String(at.getUTCMonth() + 1).padStart(2, '0');
    return `t/${tenantId}/${y}/${m}/${id}`;
  }

  private async assertQuota(tx: Tx, tenantId: string, adding: number): Promise<void> {
    const r = await this.entitlements.checkEntitlement(tenantId, 'storage_gb');
    if (r.kind !== 'LIMIT' || r.limit === null || r.limit === undefined) return;
    const used = await storedBytes(tx);
    const limitBytes = r.limit * 1024 ** 3;
    if (used + adding > limitBytes)
      throw new AppError('STORAGE_LIMIT_EXCEEDED', 'The storage of your plan is full', {
        key: 'storage_gb',
        usedMb: Math.round(used / 1024 ** 2),
        limitMb: Math.round(limitBytes / 1024 ** 2),
        upgradeHint: true,
      });
  }

  private async parentAccess(tx: Tx, auth: AuthContext, p: FileParentRef, purpose: FilePurpose): Promise<void> {
    if (!purpose.parentTypes.includes(p.type)) throw invalid('parent.type', 'NOT_ALLOWED');
    const r = this.parents.get(p.type);
    if (!r) throw invalid('parent.type', 'NOT_SUPPORTED');
    await this.assertModule(auth.tenantId, r.module);
    const ok = r.canAttach ? await r.canAttach(tx, auth, p.id) : (await r.visible(tx, auth, [p.id])).has(p.id);
    if (!ok) throw new AppError('NOT_FOUND', 'Record not found', { path: 'parent.id' });
  }

  /**
   * Simulator run 2 C1: a file of a form answered inside a visit completion or a record transition is reserved for the
   * form submission, while the phone uploads it with the visit / record as parent. The upload is accepted (the file
   * keeps its submission parent) when the submission was made by the same person (this organization: RLS) and is bound
   * to exactly that visit / record.
   */
  private async submissionOf(tx: Tx, userId: string, f: FileMetadata, parent: FileParentRef): Promise<boolean> {
    if (f.parentType !== 'form_submission' || !f.parentId) return false;
    if (parent.type !== 'visit' && parent.type !== 'entity_record') return false;
    const s = await tx.formSubmission.findUnique({
      where: { id: f.parentId },
      select: { submittedBy: true, entityKey: true, recordId: true },
    });
    if (!s || s.submittedBy !== userId || s.recordId !== parent.id || !s.entityKey) return false;
    return parent.type === 'visit' ? s.entityKey === 'visit' : s.entityKey !== 'visit';
  }

  /** P11-C49: my own file, named by my refused work on `parent` and kept with it: I may still upload it. */
  private async keptFor(tx: Tx, auth: AuthContext, f: FileMetadata, parent: FileParentRef): Promise<boolean> {
    if (f.ownerUserId !== auth.userId || !f.parentType || !f.parentId) return false;
    const r = this.parents.get(f.parentType);
    if (!r?.keptFor || !(await r.keptFor(tx, f.parentId, parent))) return false;
    await this.assertModule(auth.tenantId, r.module);
    return true;
  }

  // ───────────────────────────── upload ─────────────────────────────

  async presignUpload(auth: AuthContext, input: FilePresignUploadRequest) {
    const purpose = await this.purpose(input.purpose);
    if (!purpose || purpose.systemOnly) throw invalid('purpose', 'NOT_ALLOWED');
    if (!purpose.allowedMime.includes(input.mime))
      throw invalid('mime', 'NOT_ALLOWED', { allowed: purpose.allowedMime });
    if (input.sizeBytes > purpose.maxBytes) throw invalid('sizeBytes', 'TOO_LARGE', { max: purpose.maxBytes });
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const id = input.fileId ?? randomUUID();
      let f = await tx.fileMetadata.findUnique({ where: { id } });
      const kept = !!f && !!input.parent && (await this.keptFor(tx, auth, f, input.parent));
      if (input.parent && !kept) await this.parentAccess(tx, auth, input.parent, purpose);
      if (f) {
        if (f.ownerUserId !== auth.userId)
          throw new AppError('FORBIDDEN', 'This file belongs to someone else', { reason: 'FILE_NOT_OWNED' });
        if (f.status === 'READY' || f.status === 'QUARANTINED') {
          if (f.sha256 !== input.sha256)
            throw new AppError('CONFLICT', 'This file id is already used by another file', { reason: 'FILE_EXISTS' });
          return this.ticket(auth.tenantId, f, purpose);
        }
        if (f.status !== 'PENDING_UPLOAD' && f.status !== 'MISSING')
          throw new AppError('CONFLICT', 'This file can no longer be uploaded', {
            reason: 'FILE_EXISTS',
            status: f.status,
          });
        if (f.purpose !== purpose.key) throw invalid('purpose', 'MISMATCH', { expected: f.purpose });
        if (
          input.parent &&
          f.parentId &&
          (f.parentType !== input.parent.type || f.parentId !== input.parent.id) &&
          !kept &&
          !(await this.submissionOf(tx, auth.userId, f, input.parent))
        )
          throw invalid('parent', 'MISMATCH');
        await this.assertQuota(tx, auth.tenantId, Math.max(0, input.sizeBytes - Number(f.sizeBytes ?? 0)));
        f = await tx.fileMetadata.update({
          where: { id },
          data: {
            status: 'PENDING_UPLOAD',
            mime: input.mime,
            sizeBytes: BigInt(input.sizeBytes),
            sha256: input.sha256,
            fileName: input.fileName ?? f.fileName,
            capturedAt: input.capturedAt ? new Date(input.capturedAt) : f.capturedAt,
            captureLat: input.lat ?? f.captureLat,
            captureLng: input.lng ?? f.captureLng,
            ...(input.parent && !f.parentId ? { parentType: input.parent.type, parentId: input.parent.id } : {}),
          },
        });
      } else {
        await this.assertQuota(tx, auth.tenantId, input.sizeBytes);
        // An id taken by another organization is invisible under RLS: the insert does nothing → FILE_NOT_OWNED.
        const n = await tx.$executeRaw`
          INSERT INTO file_metadata (id, tenant_id, purpose, owner_user_id, storage_key, status)
          VALUES (${id}::uuid, ${auth.tenantId}::uuid, ${purpose.key}, ${auth.userId}::uuid,
                  ${FilesService.storageKey(auth.tenantId, id)}, 'PENDING_UPLOAD')
          ON CONFLICT DO NOTHING`;
        if (!n) throw new AppError('FORBIDDEN', 'This file belongs to someone else', { reason: 'FILE_NOT_OWNED' });
        f = await tx.fileMetadata.update({
          where: { id },
          data: {
            parentType: input.parent?.type ?? null,
            parentId: input.parent?.id ?? null,
            mime: input.mime,
            sizeBytes: BigInt(input.sizeBytes),
            sha256: input.sha256,
            fileName: input.fileName ?? null,
            capturedAt: input.capturedAt ? new Date(input.capturedAt) : null,
            captureLat: input.lat ?? null,
            captureLng: input.lng ?? null,
            retainUntil: purpose.retentionDays ? new Date(Date.now() + purpose.retentionDays * 86_400_000) : null,
          },
        });
      }
      return this.ticket(auth.tenantId, f, purpose);
    });
  }

  private async ticket(tenantId: string, f: FileMetadata, purpose: FilePurpose) {
    const s = await this.storage.presignPut(
      {
        tenantId,
        key: f.storageKey,
        mime: f.mime ?? 'application/octet-stream',
        maxBytes: purpose.maxBytes,
        fileId: f.id,
      },
      UPLOAD_TTL_S,
    );
    return {
      fileId: f.id,
      method: 'PUT' as const,
      url: s.url,
      headers: s.headers,
      expiresAt: s.expiresAt.toISOString(),
      maxBytes: purpose.maxBytes,
      status: f.status as FileMeta['status'],
    };
  }

  /**
   * Upload finished: size, hash, content type (magic bytes), EXIF (flags only), duplicate hash, malware scan →
   * READY | QUARANTINED | REJECTED. Repeatable by the file's id: a finished file with the same hash answers its meta
   * again.
   *
   * The uploaded object is the only copy until the row says otherwise, so it is removed after the commit. When the
   * transaction rolls back or nobody knows how it ended, it stays: the repetition reads it, or removes it.
   */
  async complete(auth: AuthContext, id: string, sha256: string): Promise<FileMeta> {
    const done = await this.prisma.withTenant(auth.tenantId, (tx) => this.finishUpload(tx, auth, id, sha256));
    if (done.obsolete) await this.removeObsolete(done.obsolete);
    return done.meta;
  }

  /** `obsolete`: the uploaded object is no longer needed once this transaction is saved. */
  private async finishUpload(
    tx: Tx,
    auth: AuthContext,
    id: string,
    sha256: string,
  ): Promise<{ meta: FileMeta; obsolete?: string }> {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM file_metadata WHERE id = ${id}::uuid FOR UPDATE`;
    const f = locked ? await tx.fileMetadata.findUnique({ where: { id } }) : null;
    if (!f || f.ownerUserId !== auth.userId || f.deletedAt) throw notFound();
    const staging = this.storage.uploadKey(f.storageKey);
    // without a staging key (local disk) the uploaded object is the file itself: only a refused one goes
    const obsolete = (status: string) => (staging !== f.storageKey || status === 'REJECTED' ? staging : undefined);
    if (f.status !== 'PENDING_UPLOAD') {
      if (f.sha256 === sha256 && f.status !== 'MISSING') return { meta: fileMeta(f), obsolete: obsolete(f.status) };
      throw new AppError('CONFLICT', 'This file is not waiting for an upload', {
        reason: 'NOT_PENDING',
        status: f.status,
      });
    }
    if (f.sha256 && f.sha256 !== sha256)
      throw new AppError('CONFLICT', 'The hash differs from the one announced', { reason: 'HASH_MISMATCH' });
    const purpose = (await this.purpose(f.purpose))!;
    // SEC9-M4: size first (head), so an oversized object is never read into memory
    const head = await this.storage.head(staging);
    if (!head) throw new AppError('CONFLICT', 'Nothing was uploaded yet', { reason: 'NOT_UPLOADED' });
    if (head.sizeBytes > purpose.maxBytes) {
      const rejected = await tx.fileMetadata.update({
        where: { id },
        data: { status: 'REJECTED', completedAt: new Date() },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'file.rejected',
        entity: 'file',
        entityId: id,
        after: { purpose: f.purpose, reason: 'TOO_LARGE', sizeBytes: head.sizeBytes, max: purpose.maxBytes },
      });
      return { meta: fileMeta(rejected), obsolete: staging };
    }
    const body = await this.storage.read(staging);
    if (!body) throw new AppError('CONFLICT', 'Nothing was uploaded yet', { reason: 'NOT_UPLOADED' });
    const actual = createHash('sha256').update(body).digest('hex');
    if (actual !== sha256 || (f.sizeBytes !== null && Number(f.sizeBytes) !== body.length))
      throw new AppError('CONFLICT', 'The uploaded content does not match the announced file', {
        reason: 'HASH_MISMATCH',
      });
    const mime = f.mime ?? '';
    const detected = sniffMime(body);
    const flags = new Set(f.flags);
    let status = 'READY';
    let exif: ExifInfo | null = null;
    let scanStatus = 'PENDING';
    if (!mimeMatches(mime, detected) || !purpose.allowedMime.includes(mime) || body.length > purpose.maxBytes) {
      status = 'REJECTED';
    } else {
      if (detected === 'image/jpeg') exif = readJpegExif(body);
      if (exif) await this.exifFlags(tx, f, exif, flags);
      const dup = await tx.fileMetadata.findFirst({
        where: {
          sha256: actual,
          id: { not: f.id },
          status: 'READY',
          NOT: f.parentId ? { parentId: f.parentId } : undefined,
        },
        select: { id: true },
      });
      if (dup) flags.add('DUPLICATE_HASH');
      const scan = await this.scanner.scan(body, mime);
      scanStatus = scan;
      if (scan === 'INFECTED') status = 'QUARANTINED';
      if (scan === 'ERROR') status = 'QUARANTINED';
    }
    // SEC9-M4: only the checked bytes reach the final key (the same bytes again when this is a repetition)
    if (staging !== f.storageKey && status !== 'REJECTED')
      await this.storage.put(f.storageKey, body, mime || 'application/octet-stream');
    const saved = await tx.fileMetadata.update({
      where: { id },
      data: {
        status,
        scanStatus: status === 'REJECTED' ? 'PENDING' : scanStatus,
        sha256: actual,
        sizeBytes: BigInt(body.length),
        exif: exif ? (exif as never) : undefined,
        flags: [...flags],
        completedAt: new Date(),
      },
    });
    if (status === 'READY' && saved.parentType && saved.parentId)
      await this.parents.get(saved.parentType)?.onReady?.(tx, saved.parentId);
    if (status !== 'READY')
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: status === 'QUARANTINED' ? 'file.quarantined' : 'file.rejected',
        entity: 'file',
        entityId: id,
        after: { purpose: f.purpose, declared: mime, detected, scan: scanStatus },
      });
    return { meta: fileMeta(saved), obsolete: obsolete(status) };
  }

  /** The file is saved already: a store that does not answer now is no failure (`purge` removes this object too). */
  private async removeObsolete(key: string): Promise<void> {
    try {
      await this.storage.delete(key);
    } catch (e) {
      logger.warn({ err: e, key }, 'uploaded object not removed');
    }
  }

  private async exifFlags(tx: Tx, f: FileMetadata, exif: ExifInfo, flags: Set<string>): Promise<void> {
    if (exif.takenAt && f.capturedAt) {
      const t = await tx.tenant.findUnique({ where: { id: f.tenantId }, select: { timezone: true } });
      const taken = exifLocalToEpoch(exif.takenAt, t?.timezone ?? 'UTC');
      if (Math.abs(taken - f.capturedAt.getTime()) > EXIF_TIME_TOLERANCE_MS) flags.add('EXIF_TIME_MISMATCH');
    }
    if (exif.lat !== null && exif.lng !== null) {
      let ref: { lat: number; lng: number } | null =
        f.captureLat !== null && f.captureLng !== null ? { lat: f.captureLat, lng: f.captureLng } : null;
      if (!ref && f.parentType && f.parentId)
        ref = (await this.parents.get(f.parentType)?.position?.(tx, f.parentId)) ?? null;
      if (ref && distanceM(exif.lat, exif.lng, ref.lat, ref.lng) > EXIF_DISTANCE_TOLERANCE_M)
        flags.add('EXIF_LOCATION_MISMATCH');
    }
  }

  // ───────────────────────────── read / download ─────────────────────────────

  /** The file when the caller owns it or sees its parent record; NOT_FOUND otherwise (no existence leak). */
  private async loadVisible(tx: Tx, auth: AuthContext, id: string): Promise<FileMetadata> {
    const f = await tx.fileMetadata.findUnique({ where: { id } });
    if (!f || f.deletedAt) throw notFound();
    // the uploader keeps access to their own file even when its module is off (SEC9-L9, DECISIONS 2026-12-22)
    if (f.ownerUserId === auth.userId) return f;
    if (f.parentType && f.parentId) {
      const r = this.parents.get(f.parentType);
      if (r && (await r.visible(tx, auth, [f.parentId])).has(f.parentId)) {
        await this.assertModule(auth.tenantId, r.module);
        return f;
      }
    }
    throw notFound();
  }

  /** SEC9-L9: the parent record's module must be on (403 MODULE_NOT_ENABLED). */
  private async assertModule(tenantId: string, module: string | undefined): Promise<void> {
    if (!module) return;
    if (!(await this.entitlements.enabledModules(tenantId)).includes(module))
      throw new AppError('MODULE_NOT_ENABLED', 'This module is not enabled for your organization', { module });
  }

  get(auth: AuthContext, id: string): Promise<FileMeta> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const m = fileMeta(await this.loadVisible(tx, auth, id));
      // §4.2d: the position in the EXIF of somebody else's photo
      return fileMetaFor(m, await this.positions.view(tx, auth, [m.ownerUserId])).meta;
    });
  }

  /**
   * §4.2d (B6d): what a caller gets of a stored image. The uploader, and whoever sees the uploader's positions, get the
   * original. Everybody else gets a copy without the position (made beside the original at the first such request, never
   * counted as storage), or the original when it holds none; `null` when its metadata can't be read for sure: the
   * caller never gets the original then. The original is evidence and never changes.
   *
   * Two steps (review of B6d): `deliverable` decides inside the transaction (who may see what); `delivered` reads and
   * writes the store outside it, so a slow store never holds a database connection.
   */
  private async deliverable(tx: Tx, auth: AuthContext, f: FileMetadata, view?: PositionView): Promise<Delivery> {
    const original: Delivery = { key: f.storageKey, positionRemoved: false };
    if (!f.mime?.startsWith('image/') || (f.ownerUserId && f.ownerUserId === auth.userId)) return original;
    const pos = view ?? (await this.positions.view(tx, auth, [f.ownerUserId]));
    if (pos.exact(f.ownerUserId)) return original;
    if (this.withoutPosition.has(f.storageKey)) return original;
    return { key: f.storageKey, positionRemoved: false, strip: { mime: f.mime, tenantId: f.tenantId, fileId: f.id } };
  }

  /** The store's part of `deliverable`: the copy without the position, made when it is not there yet. */
  private async delivered(d: Delivery): Promise<Delivered> {
    if (!d.strip) return { key: d.key, positionRemoved: d.positionRemoved };
    const copy = FilesService.positionFreeKey(d.key);
    if (await this.storage.head(copy)) return { key: copy, positionRemoved: true };
    const body = await this.storage.read(d.key);
    if (!body) return null;
    const r = stripPositions(body);
    if (r.kind === 'UNREADABLE') return null;
    if (r.kind === 'NONE') {
      this.withoutPosition.add(d.key);
      // a bounded memory: the oldest go first
      if (this.withoutPosition.size > 10_000) this.withoutPosition.delete(this.withoutPosition.values().next().value!);
      return { key: d.key, positionRemoved: false };
    }
    await this.storage.put(copy, r.body, d.strip.mime);
    // deleted (and perhaps purged) while the copy was made: the copy goes too, and nothing is delivered (review of B6d)
    const { tenantId, fileId } = d.strip;
    const still = await this.prisma.withTenant(tenantId, (tx) =>
      tx.fileMetadata.findUnique({ where: { id: fileId }, select: { deletedAt: true, purgedAt: true, status: true } }),
    );
    if (!still || still.deletedAt || still.purgedAt || still.status !== 'READY') {
      await this.storage.delete(copy);
      return 'GONE';
    }
    return { key: copy, positionRemoved: true };
  }

  /** Stored images that hold no position (no copy needed) */
  private readonly withoutPosition = new Set<string>();
  /** The key of the copy of an image without its position: beside the original, deleted with it */
  static positionFreeKey(key: string): string {
    return `${key}.noposition`;
  }

  async presignDownload(auth: AuthContext, id: string) {
    const r = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const f = await this.loadVisible(tx, auth, id);
      if (f.status !== 'READY')
        throw new AppError('CONFLICT', 'The file is not available', { reason: 'NOT_READY', status: f.status });
      const parent = f.parentType && f.parentId ? this.parents.get(f.parentType) : undefined;
      if (parent?.stillOpen && !(await parent.stillOpen(tx, auth, f.parentId!))) {
        await this.drop(tx, auth, f);
        // answered after the commit: the file stays deleted
        return new AppError('EXPORT_SCOPE_CHANGED', 'Your access has changed. Please create the file again');
      }
      return { f, decided: await this.deliverable(tx, auth, f) };
    });
    if (r instanceof AppError) throw r;
    const { f, decided } = r;
    // the copy is made outside the transaction (store reads and writes)
    const shown = await this.delivered(decided);
    if (shown === 'GONE') throw new AppError('NOT_FOUND', 'File not found');
    if (!shown)
      throw new AppError('CONFLICT', 'Only people who may see locations can open this photo.', {
        reason: 'POSITION_NOT_REMOVABLE',
      });
    const purpose = await this.purpose(f.purpose);
    if (purpose?.sensitive)
      await this.prisma.withTenant(auth.tenantId, (tx) =>
        this.audit.record(tx, {
          tenantId: auth.tenantId,
          actorUserId: auth.userId,
          action: 'file.download',
          entity: 'file',
          entityId: f.id,
          metadata: { purpose: f.purpose, parent: f.parentType ? { type: f.parentType, id: f.parentId } : null },
        }),
      );
    const s = await this.storage.presignGet(
      {
        tenantId: auth.tenantId,
        key: shown.key,
        mime: f.mime ?? 'application/octet-stream',
        fileName: f.fileName,
      },
      DOWNLOAD_TTL_S,
    );
    return {
      url: s.url,
      expiresAt: s.expiresAt.toISOString(),
      ...(shown.positionRemoved ? { positionRemoved: true as const } : {}),
    };
  }

  /** The file of an export that the person may not have any more; `purge` removes the object. */
  private async drop(tx: Tx, auth: AuthContext, f: FileMetadata): Promise<void> {
    await tx.fileMetadata.update({ where: { id: f.id }, data: { status: 'DELETED', deletedAt: new Date() } });
    await tx.exportJobSubject.deleteMany({ where: { jobId: f.parentId! } });
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action: 'file.download_denied',
      entity: 'file',
      entityId: f.id,
      metadata: { purpose: f.purpose, parent: { type: f.parentType, id: f.parentId }, code: 'EXPORT_SCOPE_CHANGED' },
    });
  }

  /**
   * Phase 10 (PHASE10_CONTRACT §11.9.2): the READY images of one parent the caller may see (the parent's visibility rule;
   * otherwise 404 `notFound`), newest first, each with a 5-minute download link (sensitive purposes audited as on
   * POST /files/:id/presign-download).
   */
  async parentImages(auth: AuthContext, parentType: string, parentId: string, notFound: string, limit = 50) {
    const rows = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const resolver = this.parents.get(parentType);
      if (!resolver || !(await resolver.visible(tx, auth, [parentId])).has(parentId))
        throw new AppError('NOT_FOUND', notFound);
      const files = await tx.fileMetadata.findMany({
        where: {
          parentType,
          parentId,
          deletedAt: null,
          status: 'READY',
          mime: { startsWith: 'image/' },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
      });
      // one decision about the places of all uploaders (review of B6d)
      const view = await this.positions.view(
        tx,
        auth,
        files.map((f) => f.ownerUserId),
      );
      const out: { f: FileMetadata; decided: Delivery }[] = [];
      for (const f of files) out.push({ f, decided: await this.deliverable(tx, auth, f, view) });
      return out;
    });
    // copies outside the transaction, a few at a time (review of B6d: 50 photos and a slow store)
    const shown = await inBatches(rows, COPIES_AT_ONCE, ({ decided }) => this.delivered(decided));
    const sensitive: FileMetadata[] = [];
    for (const [i, { f }] of rows.entries())
      if (shown[i] !== 'GONE' && (await this.purpose(f.purpose))?.sensitive) sensitive.push(f);
    if (sensitive.length)
      await this.prisma.withTenant(auth.tenantId, async (tx) => {
        for (const f of sensitive)
          await this.audit.record(tx, {
            tenantId: auth.tenantId,
            actorUserId: auth.userId,
            action: 'file.download',
            entity: 'file',
            entityId: f.id,
            metadata: { purpose: f.purpose, parent: { type: parentType, id: parentId } },
          });
      });
    const items = [];
    for (const [i, { f }] of rows.entries()) {
      const entry = {
        fileId: f.id,
        purpose: f.purpose,
        contentType: f.mime ?? 'image/jpeg',
        sizeBytes: f.sizeBytes == null ? null : Number(f.sizeBytes),
        createdAt: f.createdAt.toISOString(),
      };
      // §4.2d: one photo whose position can't be removed never fails the list: no link, and why
      const one = shown[i];
      if (one === 'GONE') continue; // deleted while the list was made
      if (!one) {
        items.push({ ...entry, downloadUrl: null, expiresAt: null, reason: 'POSITION_NOT_REMOVABLE' as const });
        continue;
      }
      const s = await this.storage.presignGet(
        { tenantId: auth.tenantId, key: one.key, mime: f.mime ?? 'image/jpeg', fileName: f.fileName },
        DOWNLOAD_TTL_S,
      );
      items.push({
        ...entry,
        downloadUrl: s.url,
        expiresAt: s.expiresAt.toISOString(),
        ...(one.positionRemoved ? { positionRemoved: true as const } : {}),
      });
    }
    return { items };
  }

  /** §4.2d: file descriptions as this caller may see them: the EXIF position of somebody else's photo is null */
  async describedFor(tx: Tx, auth: AuthContext, metas: FileMeta[]): Promise<FileMeta[]> {
    if (!metas.some((m) => m.exif && (m.exif.lat !== null || m.exif.lng !== null))) return metas;
    const pos = await this.positions.view(
      tx,
      auth,
      metas.map((m) => m.ownerUserId),
    );
    return metas.map((m) => fileMetaFor(m, pos).meta);
  }

  /** Files of one parent the caller may see (detail screens: evidence, receipts, attachments). */
  async ofParent(tx: Tx, type: string, parentId: string): Promise<FileMeta[]> {
    const rows = await tx.fileMetadata.findMany({
      where: { parentType: type, parentId, deletedAt: null, status: { not: 'DELETED' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map(fileMeta);
  }

  async ofParents(tx: Tx, type: string, parentIds: string[]): Promise<Map<string, FileMeta[]>> {
    const out = new Map<string, FileMeta[]>();
    if (!parentIds.length) return out;
    const rows = await tx.fileMetadata.findMany({
      where: { parentType: type, parentId: { in: parentIds }, deletedAt: null, status: { not: 'DELETED' } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    for (const r of rows) {
      const list = out.get(r.parentId!) ?? [];
      list.push(fileMeta(r));
      out.set(r.parentId!, list);
    }
    return out;
  }

  // ───────────────────────────── references from records (offline) ─────────────────────────────

  /**
   * A record names file ids (evidence, receipts, selfie, attachments). Each id must be a file of this organization owned
   * by the actor (or already on the same parent) and not rejected / quarantined / deleted; an unknown id becomes a
   * PENDING_UPLOAD reference owned by the actor (the phone uploads after the data). `parent` null = attach later.
   * Throws FORBIDDEN { reason: FILE_NOT_OWNED } / CONFLICT { reason: FILE_NOT_USABLE | FILE_ATTACHED_ELSEWHERE }.
   */
  async reference(
    tx: Tx,
    tenantId: string,
    actorId: string,
    ids: readonly string[],
    purposeKey: string,
    parent: FileParentRef | null,
  ): Promise<FileRefResult> {
    const unique = [...new Set(ids)];
    if (!unique.length) return { ids: [], pending: false };
    const purpose = await this.purpose(purposeKey);
    if (!purpose) throw new AppError('INTERNAL_ERROR', 'Unknown file purpose', { purpose: purposeKey });
    // review L4: the parent type is checked before anything is inserted (new references included)
    if (parent && !purpose.parentTypes.includes(parent.type))
      throw new AppError('VALIDATION_FAILED', 'This file cannot be attached here', [
        { path: 'fileIds', code: 'NOT_ALLOWED', params: { parentType: parent.type } },
      ]);
    const rows = await tx.fileMetadata.findMany({ where: { id: { in: unique } } });
    const by = new Map(rows.map((r) => [r.id, r]));
    let pending = false;
    for (const id of unique) {
      const f = by.get(id);
      if (!f) {
        // Another organization's id is invisible under RLS: the insert hits its primary key and does nothing, so
        // the row stays invisible → FILE_NOT_OWNED, revealing nothing.
        await tx.$executeRaw`
          INSERT INTO file_metadata (id, tenant_id, purpose, owner_user_id, parent_type, parent_id, storage_key, status)
          VALUES (${id}::uuid, ${tenantId}::uuid, ${purpose.key}, ${actorId}::uuid, ${parent?.type ?? null},
                  ${parent?.id ?? null}::uuid, ${FilesService.storageKey(tenantId, id)}, 'PENDING_UPLOAD')
          ON CONFLICT DO NOTHING`;
        const made = await tx.fileMetadata.findUnique({ where: { id }, select: { id: true } });
        if (!made) throw new AppError('FORBIDDEN', 'This file belongs to someone else', { reason: 'FILE_NOT_OWNED' });
        pending = true;
        continue;
      }
      const sameParent = !!parent && f.parentType === parent.type && f.parentId === parent.id;
      if (f.ownerUserId !== actorId && !sameParent)
        throw new AppError('FORBIDDEN', 'This file belongs to someone else', { reason: 'FILE_NOT_OWNED', fileId: id });
      if (UNUSABLE.includes(f.status) || f.deletedAt)
        throw new AppError('CONFLICT', 'This file cannot be used', {
          reason: 'FILE_NOT_USABLE',
          fileId: id,
          status: f.status,
        });
      if (parent && f.parentId && !sameParent)
        throw new AppError('CONFLICT', 'This file belongs to another record', {
          reason: 'FILE_ATTACHED_ELSEWHERE',
          fileId: id,
        });
      if (parent && !f.parentId)
        await tx.fileMetadata.update({ where: { id }, data: { parentType: parent.type, parentId: parent.id } });
      if (f.status !== 'READY') pending = true;
    }
    return { ids: unique, pending };
  }

  /** Attaches already-checked references (parent null) to the record created after the check. */
  async attach(tx: Tx, ids: readonly string[], parent: FileParentRef, from?: FileParentRef): Promise<void> {
    if (!ids.length) return;
    await tx.fileMetadata.updateMany({
      where: {
        id: { in: [...ids] },
        OR: [
          { parentId: null },
          // C1: a form file the phone uploaded earlier with the visit as parent moves to the submission.
          // Security audit 3 F3: only a FORM_FILE — the visit's evidence photo stays where it is (the form refers to it).
          ...(from ? [{ parentType: from.type, parentId: from.id, purpose: FORM_FILE_PURPOSE }] : []),
        ],
      },
      data: { parentType: parent.type, parentId: parent.id },
    });
  }

  /**
   * P11-C49: the files named by refused work go with the record that keeps it (never refuses): the owner's own files
   * that belong to nothing yet or to `from`, and a reference for each file still on the phone.
   */
  async keepWith(
    tx: Tx,
    tenantId: string,
    ownerId: string,
    refs: readonly { ids: readonly string[]; purposeKey: string }[],
    parent: FileParentRef,
    from: FileParentRef,
  ): Promise<void> {
    for (const { ids: named, purposeKey } of refs) {
      const ids = [...new Set(named)];
      if (!ids.length) continue;
      await tx.$executeRaw`
        INSERT INTO file_metadata (id, tenant_id, purpose, owner_user_id, parent_type, parent_id, storage_key, status)
        SELECT x.id, ${tenantId}::uuid, ${purposeKey}, ${ownerId}::uuid, ${parent.type}, ${parent.id}::uuid, x.key,
               'PENDING_UPLOAD'
          FROM unnest(${ids}::uuid[], ${ids.map((id) => FilesService.storageKey(tenantId, id))}::text[]) AS x(id, key)
        ON CONFLICT DO NOTHING`;
      await tx.fileMetadata.updateMany({
        where: {
          id: { in: ids },
          ownerUserId: ownerId,
          deletedAt: null,
          OR: [{ parentId: null }, { parentType: from.type, parentId: from.id }],
        },
        data: { parentType: parent.type, parentId: parent.id, detachedAt: null },
      });
    }
  }

  /** Any referenced file of the parent still waiting for its upload? */
  async parentPending(tx: Tx, type: string, parentId: string): Promise<boolean> {
    const n = await tx.fileMetadata.count({
      where: { parentType: type, parentId, status: 'PENDING_UPLOAD', deletedAt: null },
    });
    return n > 0;
  }

  /** Some file of the parent is still not uploaded (PENDING_UPLOAD) or was given up (MISSING). Review L2. */
  async parentIncomplete(tx: Tx, type: string, parentId: string): Promise<boolean> {
    const n = await tx.fileMetadata.count({
      where: { parentType: type, parentId, status: { in: ['PENDING_UPLOAD', 'MISSING'] }, deletedAt: null },
    });
    return n > 0;
  }

  /** Server-produced file (exports): stored at once as READY, owned by the actor, parent = the export job. */
  async storeSystemFile(
    tx: Tx,
    tenantId: string,
    actorId: string,
    o: { purpose: string; parent: FileParentRef; fileName: string; mime: string; body: Buffer },
  ): Promise<FileMeta> {
    const purpose = await this.purpose(o.purpose);
    if (!purpose) throw new AppError('INTERNAL_ERROR', 'Unknown file purpose', { purpose: o.purpose });
    const id = randomUUID();
    const key = FilesService.storageKey(tenantId, id);
    await this.storage.put(key, o.body, o.mime);
    const f = await tx.fileMetadata.create({
      data: {
        id,
        tenantId,
        purpose: purpose.key,
        ownerUserId: actorId,
        parentType: o.parent.type,
        parentId: o.parent.id,
        storageKey: key,
        mime: o.mime,
        sizeBytes: BigInt(o.body.length),
        sha256: createHash('sha256').update(o.body).digest('hex'),
        fileName: o.fileName,
        status: 'READY',
        scanStatus: 'CLEAN',
        completedAt: new Date(),
        retainUntil: purpose.retentionDays ? new Date(Date.now() + purpose.retentionDays * 86_400_000) : null,
      },
    });
    return fileMeta(f);
  }

  // ───────────────────────────── local blob route ─────────────────────────────

  private get secret(): string {
    return fileSecret(this.config);
  }

  /** PUT /files/blob/:token (local driver): writes the body when the token is valid and the file still waits. */
  /**
   * PUT /files/blob/:token (local driver). SEC9-M3: token and PENDING_UPLOAD row are checked BEFORE the body is read,
   * `Content-Length` above the token's limit is refused at once, the body streams to a part file with a byte limit.
   * SEC9-L8: the part file is renamed into place only while the row is locked and still PENDING_UPLOAD.
   */
  async blobPut(token: string, body: Readable, contentLength: number | null): Promise<void> {
    if (!(this.storage instanceof LocalDiskStorageAdapter)) throw notFound();
    const t = verifyBlobToken(this.secret, token, 'PUT');
    const max = t.x ?? 0;
    const tooLarge = () =>
      new AppError('VALIDATION_FAILED', 'The file is too large', [
        { path: 'body', code: 'TOO_LARGE', params: { max } },
      ]);
    if (contentLength !== null && contentLength > max) throw tooLarge();
    const pending = () =>
      this.prisma.withTenant(t.t, async (tx) => {
        const [row] = await tx.$queryRaw<{ status: string }[]>`
          SELECT status FROM file_metadata WHERE storage_key = ${t.k} FOR UPDATE`;
        return row?.status === 'PENDING_UPLOAD';
      });
    const notPending = () =>
      new AppError('CONFLICT', 'This file is not waiting for an upload', { reason: 'NOT_PENDING' });
    if (!(await pending())) throw notPending();
    const local = this.storage;
    const part = await local.putPart(t.k, body, max);
    try {
      await this.prisma.withTenant(t.t, async (tx) => {
        const [row] = await tx.$queryRaw<{ status: string }[]>`
          SELECT status FROM file_metadata WHERE storage_key = ${t.k} FOR UPDATE`;
        if (row?.status !== 'PENDING_UPLOAD') throw notPending();
        await local.commitPart(part, t.k);
      });
    } finally {
      await local.discardPart(part);
    }
  }

  /** GET /files/blob/:token (local driver). */
  async blobGet(
    token: string,
  ): Promise<{ stream: Readable; sizeBytes: number; mime: string; fileName: string | null }> {
    const t = verifyBlobToken(this.secret, token, 'GET');
    // §4.2d: the copy without a position belongs to the file of its original (`positionFreeKey`)
    const copy = FilesService.positionFreeKey('');
    const key = t.k.endsWith(copy) ? t.k.slice(0, -copy.length) : t.k;
    const f = await this.prisma.withTenant(t.t, (tx) => tx.fileMetadata.findFirst({ where: { storageKey: key } }));
    if (!f || f.status !== 'READY' || f.deletedAt || !(this.storage instanceof LocalDiskStorageAdapter))
      throw notFound();
    const o = await this.storage.open(t.k);
    if (!o) throw notFound();
    return { ...o, mime: t.c ?? f.mime ?? 'application/octet-stream', fileName: t.n ?? f.fileName };
  }

  // ───────────────────────────── jobs ─────────────────────────────

  /**
   * filesPending (field.maintenance, hourly): references still PENDING_UPLOAD after `files.pendingUploadHours` become
   * MISSING and their parent is flagged EVIDENCE_MISSING (kept, visible in monitoring; never deleted).
   */
  async markMissing(tx: Tx, hours: number, now = new Date()): Promise<number> {
    const cut = new Date(now.getTime() - hours * 3_600_000);
    const rows = await tx.fileMetadata.findMany({
      where: { status: 'PENDING_UPLOAD', createdAt: { lt: cut }, deletedAt: null },
      select: { id: true, parentType: true, parentId: true },
      take: 5000,
    });
    if (!rows.length) return 0;
    await tx.fileMetadata.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { status: 'MISSING' } });
    const seen = new Set<string>();
    for (const r of rows) {
      if (!r.parentType || !r.parentId || seen.has(`${r.parentType}:${r.parentId}`)) continue;
      seen.add(`${r.parentType}:${r.parentId}`);
      await this.parents.get(r.parentType)?.onMissing?.(tx, r.parentId);
    }
    return rows.length;
  }

  /** P10-BF65: every parent type's repair of EVIDENCE_PENDING_UPLOAD left behind (code review 3 C). */
  async repairPendingFlags(tx: Tx): Promise<number> {
    let n = 0;
    for (const p of this.parents.all()) if (p.repairPending) n += await p.repairPending(tx);
    return n;
  }

  /**
   * Review L3: files of purposes that belong to a record, still attached to none after `days` days, are soft-deleted
   * (status DELETED; `purge` removes the object). System files (exports) and purposes without parent types are kept.
   * The days start again when the organization comes back after it did not operate: the phones send their records then.
   */
  async removeOrphans(tx: Tx, days: number, now = new Date()): Promise<number> {
    const cut = new Date(now.getTime() - days * 86_400_000);
    return tx.$executeRaw`
      UPDATE file_metadata f SET deleted_at = ${now}, status = 'DELETED'
       WHERE f.id IN (
         SELECT m.id FROM file_metadata m JOIN file_purposes p ON p.key = m.purpose
          WHERE m.parent_id IS NULL AND m.deleted_at IS NULL
            -- review M5: the age counts from the detach (a photo removed from an old record), else from the upload
            AND COALESCE(m.detached_at, m.created_at) < ${cut}
            AND NOT EXISTS (SELECT 1 FROM tenant_status_history b
                             WHERE b.tenant_id = m.tenant_id AND b.created_at >= ${cut}
                               AND b.to_status IN ('ACTIVE', 'TRIAL') AND b.from_status NOT IN ('ACTIVE', 'TRIAL'))
            AND cardinality(p.parent_types) > 0 AND NOT p.system_only
            -- review M5: never a file a live custom record still names (ambiguous / former owner's files)
            AND NOT EXISTS (SELECT 1 FROM entity_record_files rf JOIN entity_records r ON r.id = rf.record_id
                             WHERE rf.tenant_id = m.tenant_id AND rf.file_id = m.id AND r.deleted_at IS NULL)
          LIMIT 5000)`;
  }

  /**
   * files.maintenance (daily): deletes the objects of soft-deleted, expired (retain_until passed), rejected and
   * quarantined-for-30-days rows; the metadata row stays (purged_at) for history.
   */
  async purge(tx: Tx, now = new Date()): Promise<number> {
    const rows = await tx.fileMetadata.findMany({
      where: {
        purgedAt: null,
        OR: [
          { deletedAt: { not: null } },
          { retainUntil: { lt: now } },
          { status: 'REJECTED' },
          { status: 'QUARANTINED', completedAt: { lt: new Date(now.getTime() - 30 * 86_400_000) } },
        ],
      },
      select: { id: true, storageKey: true, status: true },
      take: 2000,
    });
    // and what an upload left under its own key (interrupted, or never completed)
    for (const r of rows)
      for (const key of new Set([
        r.storageKey,
        this.storage.uploadKey(r.storageKey),
        // the copy of an image without its position (§4.2d)
        FilesService.positionFreeKey(r.storageKey),
      ]))
        await this.storage.delete(key);
    if (rows.length)
      await tx.fileMetadata.updateMany({
        where: { id: { in: rows.map((r) => r.id) } },
        data: { purgedAt: now },
      });
    await tx.fileMetadata.updateMany({
      where: { id: { in: rows.map((r) => r.id) }, status: { in: ['READY', 'PENDING_UPLOAD', 'MISSING'] } },
      data: { status: 'DELETED' },
    });
    return rows.length;
  }
}
