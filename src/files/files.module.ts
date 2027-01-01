import { Global, Module, type OnModuleInit } from '@nestjs/common';
import path from 'node:path';
import { APP_CONFIG } from '../config/config.module.js';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';
import { type AppConfig, filesPublicBase } from '../config/config.schema.js';
import { Prisma } from '../generated/prisma/client.js';
import { FieldMaintenanceJob, FilesMaintenanceJob } from '../jobs/field-jobs.js';
import type { Tx } from '../prisma/prisma.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService, seesAll } from '../rbac/scope.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { FileParents } from './file-parents.js';
import { FileBlobController, FilesController } from './files.controller.js';
import { fileSecret, FilesService } from './files.service.js';
import {
  FileStorageAdapter,
  LocalDiskStorageAdapter,
  MalwareScanAdapter,
  MockScanAdapter,
  S3StorageAdapter,
} from './storage.adapter.js';

/** The feature that every export needs */
const DATA_EXPORT = 'data_export';
/** An interrupted write this old belongs to nobody any more (the longest export job may run 24 hours). */
const PART_MAX_AGE_MS = 48 * 3_600_000;

/** Organization-only policy `files.pendingUploadHours` (fallback = the seeded default). */
export async function pendingUploadHours(tx: Tx, tenantId: string): Promise<number> {
  const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { policyDefaults: true } });
  const n = Number(((t?.policyDefaults ?? {}) as Record<string, Record<string, unknown>>).files?.pendingUploadHours);
  return Number.isInteger(n) && n > 0 ? n : 72;
}

/** Organization-only policy `files.orphanDays` (review L3; fallback = the seeded default). */
export async function orphanDays(tx: Tx, tenantId: string): Promise<number> {
  const t = await tx.tenant.findUnique({ where: { id: tenantId }, select: { policyDefaults: true } });
  const n = Number(((t?.policyDefaults ?? {}) as Record<string, Record<string, unknown>>).files?.orphanDays);
  return Number.isInteger(n) && n > 0 ? n : 7;
}

/** PHASE9_CONTRACT §1 — files service, storage + scan adapters, parent resolvers, maintenance steps. */
@Global()
@Module({
  controllers: [FilesController, FileBlobController],
  providers: [
    FileParents,
    FilesService,
    {
      provide: FileStorageAdapter,
      inject: [APP_CONFIG],
      useFactory: (c: AppConfig) =>
        c.STORAGE_DRIVER === 's3'
          ? new S3StorageAdapter({
              endpoint: c.S3_ENDPOINT!,
              region: c.S3_REGION,
              bucket: c.S3_BUCKET!,
              accessKey: c.S3_ACCESS_KEY!,
              secretKey: c.S3_SECRET_KEY!,
            })
          : new LocalDiskStorageAdapter(path.resolve(c.STORAGE_LOCAL_DIR), fileSecret(c), () =>
              filesPublicBase(c, RequestContext.get()?.origin),
            ),
    },
    // Mock scanner only (CLAUDE.md rule 5): a real scanner is a GAPS row (Phase 14).
    { provide: MalwareScanAdapter, useClass: MockScanAdapter },
  ],
  exports: [FileParents, FilesService, FileStorageAdapter, MalwareScanAdapter],
})
export class FilesModule implements OnModuleInit {
  constructor(
    private readonly files: FilesService,
    private readonly parents: FileParents,
    private readonly scope: ScopeService,
    private readonly field: FieldMaintenanceJob,
    private readonly maintenance: FilesMaintenanceJob,
    private readonly storage: FileStorageAdapter,
    private readonly entitlements: EntitlementService,
  ) {}

  onModuleInit(): void {
    const ids = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
    // Customers: owner (assigned) or inside the caller's customer scope (customer.record.view).
    this.parents.register({
      type: 'customer',
      visible: async (tx, auth, list) =>
        ids(
          await tx.$queryRaw<{ id: string }[]>`
            SELECT c.id::text FROM customers c WHERE c.id = ANY(${list}::uuid[]) AND c.deleted_at IS NULL
               AND (c.assigned_user_id = ${auth.userId}::uuid
                 OR ${this.scope.customerSql(this.scope.visible(auth, [PERM.customerView, PERM.customerEdit], 'any'), 'c')})`,
        ),
      position: async (tx, id) => {
        const c = await tx.customer.findUnique({ where: { id }, select: { lat: true, lng: true } });
        return c?.lat != null && c.lng != null ? { lat: c.lat, lng: c.lng } : null;
      },
    });
    // Form submissions: the submitter, or form.submission.view in scope of the submitter; the form of a visit also for
    // whoever sees that visit (visit.record.view in scope of its owner — simulator run 2 C1: the web visit's files).
    this.parents.register({
      type: 'form_submission',
      visible: async (tx, auth, list) =>
        ids(
          await tx.$queryRaw<{ id: string }[]>`
            SELECT s.id::text FROM form_submissions s WHERE s.id = ANY(${list}::uuid[])
               AND (s.submitted_by = ${auth.userId}::uuid
                 OR ${this.scope.sql(this.scope.visible(auth, PERM.formSubmissionView), Prisma.sql`s.submitted_by`)}
                 OR (s.entity_key = 'visit' AND EXISTS (
                      SELECT 1 FROM visits x WHERE x.id = s.record_id AND x.deleted_at IS NULL
                         AND ${this.scope.sql(this.scope.visible(auth, PERM.visitView), Prisma.sql`x.user_id`)})))`,
        ),
    });
    // Dynamic entity records: registered by EntityRecordsService (record view permission + scope, Phase 10).
    // Synchronous exports: the person who asked for them. The file of an export job (`source`) has its own download,
    // which asks for the current access again; it is not reachable here.
    this.parents.register({
      type: 'export_job',
      visible: async (tx, auth, list) =>
        ids(
          await tx.$queryRaw<{ id: string }[]>`
            SELECT e.id::text FROM export_jobs e WHERE e.id = ANY(${list}::uuid[]) AND e.created_by = ${auth.userId}::uuid AND e.source IS NULL`,
        ),
      canAttach: () => Promise.resolve(false),
      // the rule of the files of the export center (§6.6), P11-B215: right, modules and scope as they are now. That the
      // organization operates and the person may sign in on this channel was asked by the guards of this request
      stillOpen: async (tx, auth, id) => {
        const job = await tx.exportJob.findFirst({
          where: { id, createdBy: auth.userId, source: { equals: Prisma.DbNull } },
          select: { kind: true },
        });
        const rule = job && this.parents.exports.get(job.kind);
        const c = RequestContext.get();
        // asked for and delivered on the web only, as the routes that make these files
        if (c?.channel === 'MOBILE')
          throw new AppError('CHANNEL_NOT_ALLOWED', 'This function is available on WEB only', {
            channel: c.channel,
            required: 'WEB',
          });
        if (!rule || !c?.scopes?.has(rule.permission)) return false;
        for (const key of [DATA_EXPORT, rule.module])
          if (!(await this.entitlements.checkEntitlement(auth.tenantId, key)).allowed) return false;
        const v = this.scope.visible(auth, rule.permission);
        return seesAll(v) || rule.covers(tx, v, id);
      },
    });

    this.field.addStep({
      key: 'filesPending',
      order: 90,
      everyMinutes: 60,
      run: async (tx, tenantId, _d, _h, now) => ({
        filesMissing: await this.files.markMissing(tx, await pendingUploadHours(tx, tenantId), now),
        evidenceFlagsRepaired: await this.files.repairPendingFlags(tx),
      }),
    });
    this.maintenance.addStep({
      key: 'purge',
      order: 10,
      retention: true,
      run: async (tx, _t, _d, _h, now) => ({ filesPurged: await this.files.purge(tx, now) }),
    });
    this.maintenance.addStep({
      key: 'parts',
      order: 20,
      retention: true,
      // reads folders only: no transaction meanwhile
      runChunked: async (_inTx, tenantId) => ({
        partsDeleted: await this.storage.sweepParts(tenantId, PART_MAX_AGE_MS),
      }),
    });
    // review L3: files attached to no record (detached receipts, uploads never referenced) are removed after
    // `files.orphanDays`; the purge step deletes their objects on its next run. Not a retention step: while the
    // organization does not operate nobody can send the record that names the file.
    this.maintenance.addStep({
      key: 'orphans',
      order: 5,
      run: async (tx, tenantId, _d, _h, now) => ({
        filesOrphaned: await this.files.removeOrphans(tx, await orphanDays(tx, tenantId), now),
      }),
    });
  }
}
