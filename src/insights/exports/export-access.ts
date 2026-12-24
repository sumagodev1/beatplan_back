import { Injectable } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { AppError } from '../../common/errors/app-error.js';
import type { ErrorCode } from '../../contracts/error-codes.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { AuthzService } from '../../rbac/authz.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { enabledModules } from '../../saas/entitlements.js';
import type { ExportSource, ExportViewer } from './source.js';

export const DATA_EXPORT = 'data_export';
type Refused = { allowed: false; code: ErrorCode; details: Record<string, unknown> };
export type ExportCheck = { allowed: true; viewer: ExportViewer; grant: unknown } | Refused;

const refuse = (code: ErrorCode, details: Record<string, unknown> = {}): Refused => ({ allowed: false, code, details });
const TEXT: Partial<Record<ErrorCode, string>> = {
  MODULE_NOT_ENABLED: 'This module is not enabled for your organization',
  FEATURE_NOT_INCLUDED: 'Exports are not included in your plan',
  SUBSCRIPTION_EXPIRED: 'The subscription of your organization has expired',
};
export const refusal = (r: Refused): AppError =>
  new AppError(r.code, TEXT[r.code] ?? 'You are not allowed to export this', r.details);

/**
 * The part of the access rule every source shares (§6.6): asked at the request, at the start of a run, before every batch
 * and at every download, always from the database and inside the caller's transaction.
 */
@Injectable()
export class ExportAccessService {
  constructor(
    private readonly authz: AuthzService,
    private readonly entitlements: EntitlementService,
  ) {}

  async check(
    tx: Tx,
    userId: string,
    tenantId: string,
    source: ExportSource,
    definition: unknown,
  ): Promise<ExportCheck> {
    const v = await this.viewer(tx, tenantId, userId);
    if ('code' in v) return v;
    const modules = source.access.modules(definition);
    const keys = source.access.requires(definition);
    // a definition that names no key or no module is a mistake of the source: refused, never open to everybody
    if (!modules.length || !keys.length) return refuse('FORBIDDEN', { reason: 'NO_ACCESS_RULE' });
    const off = modules.filter((m) => !v.modules.has(m));
    if (off.length) return refuse('MODULE_NOT_ENABLED', { module: off[0] });
    const missing = [PERM.reportExport, ...keys].filter((k) => !v.authz.permissions.has(k));
    if (missing.length) return refuse('FORBIDDEN', { missing });
    const grant = await this.as(v, () => source.access.grant(tx, v, definition));
    return grant === null || grant === undefined
      ? refuse('FORBIDDEN', { reason: 'NO_SCOPE' })
      : { allowed: true, viewer: v, grant };
  }

  async viewer(tx: Tx, tenantId: string, userId: string): Promise<ExportViewer | Refused> {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId } });
    if (!tenant || !['ACTIVE', 'TRIAL'].includes(tenant.status))
      return refuse('TENANT_SUSPENDED', { status: tenant?.status ?? null });
    const user = await tx.user.findUnique({ where: { id: userId }, select: { status: true } });
    if (user?.status !== 'ACTIVE') return refuse('ACCOUNT_INACTIVE', { status: user?.status ?? null });
    const plan = await this.entitlements.snapshot(tenant);
    if (!plan.subscriptionActive) return refuse('SUBSCRIPTION_EXPIRED');
    if (!plan.entitlements.features[DATA_EXPORT]) return refuse('FEATURE_NOT_INCLUDED', { key: DATA_EXPORT });
    const authz = await this.authz.resolve(tx, tenant, userId);
    return {
      // no session: a job runs without one, and a source must not depend on who happens to be signed in
      auth: { tenantId, tenantCode: tenant.code, userId, sessionId: '' },
      authz,
      modules: new Set(enabledModules(plan.entitlements)),
    };
  }

  /** Runs code of a source with the person's current scopes, so ScopeService answers as it does for a request. */
  as<T>(v: ExportViewer, fn: () => Promise<T>): Promise<T> {
    return RequestContext.run(
      {
        ...(RequestContext.get() ?? { requestId: 'export' }),
        tenantId: v.auth.tenantId,
        tenantCode: v.auth.tenantCode,
        userId: v.auth.userId,
        sessionId: undefined,
        dataScope: v.authz.dataScope,
        scopes: v.authz.scopes,
        roleKeys: v.authz.roles.map((r) => r.key),
      },
      fn,
    );
  }
}
