import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { CUSTOM_FIELD_TARGETS, type CustomFieldsPutRequest } from '../contracts/entities.js';
import { fieldIndex, type FormSchema } from '../form-engine/index.js';
import { FormRuntimeService } from '../forms-runtime/form-runtime.service.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';

export type CustomFieldTarget = (typeof CUSTOM_FIELD_TARGETS)[number];
/** Targets whose create / update paths already validate custom_data (others: their phase wires the hook). */
export const WIRED_TARGETS: ReadonlySet<CustomFieldTarget> = new Set([
  'customer',
  'user',
  'plan',
  'visit',
  'task',
  'claim',
]);

/**
 * Custom fields of core objects (PHASE6_CONTRACT §2): one form schema per target, versioned append-only
 * (custom_field_schemas). `prepare()` is the validation hook every target's write path calls (customers: sync push;
 * users: admin API; visits / tasks / claims / plans: Phases 7–9): cleaned values are what is stored in custom_data.
 */
@Injectable()
export class CustomFieldsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: FormRuntimeService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
  ) {}

  private async current(tx: Tx, target: CustomFieldTarget) {
    return tx.customFieldSchema.findFirst({ where: { target }, orderBy: { version: 'desc' } });
  }

  private view(target: CustomFieldTarget, row: { version: number; schema: unknown; publishedAt: Date } | null) {
    return {
      target,
      version: row?.version ?? 0,
      schema: row?.schema ?? { schemaVersion: 1, fields: [] },
      publishedAt: row?.publishedAt.toISOString() ?? null,
      wired: WIRED_TARGETS.has(target),
    };
  }

  async list(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) =>
      Promise.all(CUSTOM_FIELD_TARGETS.map(async (t) => this.view(t, await this.current(tx, t)))),
    );
  }

  async get(tenantId: string, target: CustomFieldTarget) {
    return this.prisma.withTenant(tenantId, async (tx) => this.view(target, await this.current(tx, target)));
  }

  /** Publishes a new version (version = the current one, 0 for the first). Removing fields keeps stored values. */
  async put(auth: AuthContext, target: CustomFieldTarget, input: z.output<typeof CustomFieldsPutRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`custom_fields:${auth.tenantId}:${target}`}))`;
      const cur = await this.current(tx, target);
      const curVersion = cur?.version ?? 0;
      if (curVersion !== input.version) {
        throw new AppError('CONFLICT', 'The custom fields were changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: curVersion,
        });
      }
      const schema = await this.runtime.checkOrThrow(tx, input.schema, 'schema');
      const row = await tx.customFieldSchema.create({
        data: {
          tenantId: auth.tenantId,
          target,
          version: curVersion + 1,
          schema: schema as unknown as Prisma.InputJsonValue,
          publishedBy: auth.userId,
          reason: input.reason,
        },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'custom_fields.published',
        entity: 'custom_field_schema',
        entityId: row.id,
        before: cur ? { version: cur.version } : null,
        after: { target, version: row.version, fields: schema.fields.map((f) => f.key) },
        reason: input.reason,
      });
      await this.config.bump(tx, auth.tenantId, {
        changeType: 'custom_fields.published',
        reason: input.reason,
        actor: { type: 'TENANT_USER', id: auth.userId },
      });
      return this.view(target, row);
    });
  }

  /**
   * Validation hook (inside the caller's tenant transaction): `values` merged over `existing` (null clears a key), then
   * cleaned + validated against the current schema (read-only fields keep their stored values; a deactivated master
   * code stays valid where it is already stored). Stored values of fields REMOVED from the schema are kept as they are
   * (M6: removing a field never deletes data; re-adding it brings the values back). No schema → `existing`. Throws 400
   * VALIDATION_FAILED with paths prefixed `customData.`.
   */
  async prepare(
    tx: Tx,
    tenantId: string,
    target: CustomFieldTarget,
    values: Record<string, unknown> | undefined,
    existing: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const cur = await this.current(tx, target);
    if (!cur) return existing;
    const merged: Record<string, unknown> = { ...existing };
    for (const [k, v] of Object.entries(values ?? {})) {
      if (v === null) delete merged[k];
      else merged[k] = v;
    }
    const schema = cur.schema as unknown as FormSchema;
    const known = fieldIndex(schema);
    try {
      const cleaned = await this.runtime.prepare(tx, tenantId, schema, merged, {
        readOnly: { changes: values ?? {}, stored: existing },
        previous: existing,
      });
      for (const [k, v] of Object.entries(existing)) if (!known.has(k) && !(k in cleaned)) cleaned[k] = v;
      return cleaned;
    } catch (e) {
      if (e instanceof AppError && e.code === 'VALIDATION_FAILED' && Array.isArray(e.details)) {
        throw new AppError(
          'VALIDATION_FAILED',
          e.message,
          (e.details as { path: string }[]).map((d) => ({ ...d, path: `customData.${d.path}` })),
        );
      }
      throw e;
    }
  }
}
