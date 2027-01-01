import { WORK_FORM_PURPOSES } from '../forms/work-forms.js';
import { Injectable, Optional } from '@nestjs/common';
import { TeamLiveService } from '../monitoring/team-live.service.js';
import { scopesView } from '../rbac/scope.js';
import { type BootstrapResponse, SERVER_CAPABILITIES } from '../contracts/bootstrap.js';
import type { Tx } from '../prisma/prisma.service.js';
import { purposeLimits } from '../visits/purpose-limits.js';
import { purposeRuleOf, visitPolicyOf } from '../visits/visit-rules.js';
import { olderVisitWorkflows } from '../visits/visit-states.js';
import { PolicyService } from '../policy/policy.service.js';
import { NavigationService } from '../rbac/navigation.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { attPolicy } from '../attendance/attendance-context.js';
import { deviceClockAudit } from '../common/device-moment.js';
import { AppError } from '../common/errors/app-error.js';
import { AuditService } from '../common/audit/audit.service.js';
import { lockUser } from '../people/employee-profile.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { enabledModules } from '../saas/entitlements.js';
import { readBranding } from '../tenants/branding.js';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';
import { loadPublishedWorkflow } from './workflow.js';
import { AuthzService } from '../rbac/authz.service.js';
import { DisclosureService } from '../rbac/disclosure.service.js';
import { legacyView } from '../policy/policy-engine.js';
import { HierarchyService } from '../hierarchy/hierarchy.service.js';
import { OrgSetupService } from '../org-setup/org-setup.service.js';
import { todayIn } from '../common/dates.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { entityPermissionKey } from '../entities/entity-permissions.js';
import { TrackingService } from '../tracking/tracking.service.js';
import { trackPolicyOf, policyHash } from '../tracking/tracking-policy.js';

@Injectable()
export class BootstrapService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenants: TenantDirectoryService,
    private readonly entitlements: EntitlementService,
    private readonly authz: AuthzService,
    private readonly policy: PolicyService,
    private readonly navigation: NavigationService,
    private readonly disclosure: DisclosureService,
    private readonly hierarchy: HierarchyService,
    private readonly orgSetup: OrgSetupService,
    private readonly tracking: TrackingService,
    private readonly gates: GatesService,
    @Optional() private readonly team?: TeamLiveService,
  ) {}

  async get(auth: AuthContext): Promise<BootstrapResponse> {
    const tenant = await this.tenants.findById(auth.tenantId);
    if (!tenant) throw new AppError('UNAUTHENTICATED', 'Unknown organization');
    // Inactive subscription (expired / cancelled / missing / past end + grace) → no modules; the flag lets the phone
    // show "subscription expired" instead of "module not enabled" (Phase 3 review Da / D7).
    const snapshot = await this.entitlements.snapshot(tenant);
    const subscriptionActive = snapshot.subscriptionActive;
    const modules = subscriptionActive ? enabledModules(snapshot.entitlements) : [];

    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw new AppError('UNAUTHENTICATED', 'User not found');
      // Effective authorization from the database (granting roles only, plan modules only — never the token).
      const authz = await this.authz.resolve(tx, tenant, user.id);
      // Effective policy of this user (Organization → Role → Employee, §6); the flat Phase 1–3 `policies` derive from it.
      const { effective } = await this.policy.effectiveFor(tx, tenant.id, user.id);
      const fields = await this.policy.fields();
      const visit = await loadPublishedWorkflow(tx, 'visit');
      if (!visit) throw new AppError('INTERNAL_ERROR', 'Visit workflow is not configured');
      const task = modules.includes('tasks') ? await loadPublishedWorkflow(tx, 'task') : null;
      const claim = modules.includes('expenses') ? await loadPublishedWorkflow(tx, 'expense_claim') : null;
      return {
        user: { id: user.id, name: user.name, mobile: user.mobile, employeeCode: user.employeeCode },
        tenant: {
          id: tenant.id,
          name: tenant.name,
          code: tenant.code,
          timezone: tenant.timezone,
          branding: readBranding(tenant.branding),
          configVersion: tenant.configVersion,
          subscriptionActive,
        },
        modules,
        permissions: [...authz.permissions].sort(),
        channels: authz.channels,
        dataScope: authz.dataScope,
        scopesByPermission: scopesView(authz.scopes),
        roles: authz.roles.map((r) => ({ key: r.key, name: r.name })),
        authzVersion: authz.authzVersion,
        // A new disclosure text version (platform setting) forces re-acceptance (audit L-7).
        mustAcceptLocationDisclosure: !(await this.disclosure.accepted(user)),
        // The text version to send with POST /mobile/me/location-disclosure (null = any version is accepted).
        locationDisclosure: { currentVersion: await this.disclosure.currentVersion() },
        // Menu as data, so it works offline (max 4 tabs; extra → drawer)
        navigation: await this.navigation.mobile(tenant.id, authz),
        policy: effective as BootstrapResponse['policy'],
        // Flat Phase 1–3 keys derived from policy_fields.legacy_key (one mapping, review M11).
        policies: legacyView(fields, effective) as BootstrapResponse['policies'],
        // Phase 9: task + expense-claim workflows for offline status labels / actions (module on and published only)
        workflows: {
          visit: visit.definition,
          ...(task ? { task: task.definition } : {}),
          ...(claim ? { expense_claim: claim.definition } : {}),
        },
        workflowVersions: { visit: visit.version },
        olderWorkflows: { visit: await olderVisitWorkflows(tx, user.id, visit.version) },
        visitRules: await this.visitRules(tx, effective),
        // Position in the reporting and territory trees (stored offline; Profile screen), PHASE5 §7.
        hierarchy: await this.hierarchy.summary(tx, user.id),
        ...(await this.orgSetup.bootstrapFor(tx, tenant.id, user.id, todayIn(tenant.timezone))),
        ...(this.team ? { team: await this.team.teamOf(tx, user.id) } : {}),
        tracking:
          modules.includes('gps_tracking') &&
          (await this.gates.anyOf(GATE.tracking)).some((k) => authz.permissions.has(k))
            ? await this.tracking.configIn(tx, tenant.id, user.id)
            : null,
        forms: await this.formsFor(tx, modules, authz.permissions),
        capabilities: [...SERVER_CAPABILITIES],
      };
    });
  }

  /** Phase 10 (§7.3): published forms this user may fill on the phone (prefetched for offline use). */
  private async formsFor(
    tx: Tx,
    modules: readonly string[],
    held: ReadonlySet<string>,
  ): Promise<NonNullable<BootstrapResponse['forms']>> {
    // purpose → the module that uses it (data: form_definitions.purpose; FORM_PURPOSES contract enum)
    const purposeModule: Record<string, string> = Object.fromEntries(
      Object.entries(WORK_FORM_PURPOSES).map(([p, w]) => [p, w.module]),
    );
    const rows = await tx.formDefinition.findMany({
      where: { status: 'ACTIVE', publishedVersion: { not: null } },
      select: { key: true, purpose: true, entityKey: true, publishedVersion: true, updatedAt: true },
      orderBy: { key: 'asc' },
    });
    const entitiesOn = modules.includes('dynamic_entities');
    return rows
      .filter((f) =>
        f.purpose === 'custom'
          ? entitiesOn && held.has(PERM.formSubmissionCreate)
          : f.purpose === 'entity'
            ? entitiesOn && !!f.entityKey && held.has(entityPermissionKey(f.entityKey, 'view'))
            : !!purposeModule[f.purpose] && modules.includes(purposeModule[f.purpose]!),
      )
      .map((f) => ({
        key: f.key,
        version: f.publishedVersion!,
        purpose: f.purpose,
        updatedAt: f.updatedAt.toISOString(),
      }));
  }

  /** Simulator H3: Complete requirements (policy + active visit purposes), same rules as visit execution. */
  private async visitRules(
    tx: Tx,
    effective: Record<string, unknown>,
  ): Promise<NonNullable<BootstrapResponse['visitRules']>> {
    const pol = visitPolicyOf(effective);
    const rows = await tx.$queryRaw<{ code: string; metadata: unknown }[]>`
      SELECT mv.code, mv.metadata FROM master_values mv JOIN master_lists ml ON ml.id = mv.list_id
       WHERE ml.key = 'visit_purpose' AND mv.active ORDER BY mv.sort_order, mv.code`;
    const limits = await purposeLimits(tx);
    return {
      minDurationMin: pol.minDurationMin,
      shortDurationAction: pol.shortDurationAction,
      photoRequired: pol.photoRequired,
      signatureRequired: pol.signatureRequired,
      evidenceMissingAction: pol.evidenceMissingAction,
      purposes: rows.map((r) => ({
        code: r.code,
        ...purposeRuleOf(
          r.metadata && typeof r.metadata === 'object' ? (r.metadata as Record<string, unknown>) : {},
          limits,
        ),
      })),
    };
  }
}

/** POST /mobile/me/location-disclosure — records the acceptance (audited); repeating it keeps the first acceptance. */
@Injectable()
export class LocationDisclosureService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly disclosure: DisclosureService,
    private readonly policy: PolicyService,
  ) {}

  async accept(auth: AuthContext, textVersion: string, deviceAcceptedAt?: string) {
    const current = await this.disclosure.currentVersion();
    if (current !== null && textVersion !== current) {
      throw new AppError('VALIDATION_FAILED', 'This is not the current disclosure text', [
        { path: 'textVersion', message: `current version is ${current}` },
      ]);
    }
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await lockUser(tx, auth.userId);
      const user = await tx.user.findUnique({ where: { id: auth.userId } });
      if (!user) throw new AppError('UNAUTHENTICATED', 'User not found');
      // Phase 9 §5.1: the alias writes the same consent log as POST /mobile/tracking/consent (current policy hash).
      // The same text under another policy is a new consent (as TrackingService.consentState sees it).
      const { effective } = await this.policy.effectiveFor(tx, auth.tenantId, user.id);
      const hash = policyHash(trackPolicyOf(effective));
      const last = await tx.locationDisclosureAcceptance.findFirst({
        where: { userId: user.id },
        orderBy: { acceptedAt: 'desc' },
      });
      if (
        user.locationDisclosureAcceptedAt &&
        user.locationDisclosureVersion === textVersion &&
        last?.disclosureVersion === textVersion &&
        last.policyHash === hash
      )
        return {
          acceptedAt: last.acceptedAt.toISOString(),
          textVersion,
          deviceAcceptedAt: last.deviceAcceptedAt?.toISOString() ?? null,
        };
      const acceptedAt = new Date();
      const device = await this.disclosure.consentMoment(tx, {
        sent: deviceAcceptedAt,
        version: textVersion,
        accountSince: user.createdAt,
        toleranceMin: attPolicy(effective).clockSkewToleranceMin,
        now: acceptedAt,
      });
      await tx.locationDisclosureAcceptance.create({
        data: {
          tenantId: auth.tenantId,
          userId: user.id,
          disclosureVersion: textVersion,
          policyHash: hash,
          acceptedAt,
          deviceAcceptedAt: device.at,
          deviceId: auth.devicePk ?? null,
        },
      });
      // The user row version is part of the authorization cache key: field actions are allowed from the next request.
      await tx.user.update({
        where: { id: user.id },
        data: {
          locationDisclosureAcceptedAt: acceptedAt,
          locationDisclosureVersion: textVersion,
          version: { increment: 1 },
        },
      });
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'user.location_disclosure_accepted',
        entity: 'user',
        entityId: user.id,
        before: {
          acceptedAt: user.locationDisclosureAcceptedAt?.toISOString() ?? null,
          textVersion: user.locationDisclosureVersion,
        },
        after: {
          acceptedAt: acceptedAt.toISOString(),
          textVersion,
          deviceAcceptedAt: device.at?.toISOString() ?? null,
        },
        reason: 'Accepted the background-location disclosure in the app',
        metadata: { sensitive: true, deviceId: auth.devicePk ?? null, ...deviceClockAudit(device) },
      });
      return {
        acceptedAt: acceptedAt.toISOString(),
        textVersion,
        deviceAcceptedAt: device.at?.toISOString() ?? null,
      };
    });
  }
}
