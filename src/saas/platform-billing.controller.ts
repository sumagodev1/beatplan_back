import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  AddonAttachRequest,
  AddonCreateRequest,
  AddonUpdateRequest,
  FeatureCreateRequest,
  FeatureUpdateRequest,
  JobRunRequest,
  PaymentRecordRequest,
  PlanChangeRequest,
  PlanCreateRequest,
  PlanUpdateRequest,
  ReasonRequest,
  ReminderQuery,
  SubscriptionAssignRequest,
  SubscriptionExtendRequest,
  SubscriptionRenewRequest,
  SubscriptionUpdateRequest,
} from '../contracts/billing.js';
import { PageQuery } from '../contracts/common.js';
import { dateToDay, dayToDate } from '../common/dates.js';
import { PlatformRoles, PlatformRoute } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { JobScheduler } from '../jobs/scheduled-job.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { PlatformAuditService } from '../platform/platform-audit.service.js';
import { PlatformAuth, type PlatformAuthContext } from '../platform/platform-context.js';
import { PlatformRead, SUPER_ADMIN } from '../platform/platform-roles.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CatalogueService } from './catalogue.service.js';
import { SubscriptionsService } from './subscriptions.service.js';

const actor = (ctx: PlatformAuthContext) => ({ type: 'PLATFORM_USER' as const, id: ctx.platformUserId });
const PlanKeyQuery = z.object({ planKey: z.string().trim().min(1).max(64) });
const AddonRemoveRequest = ReasonRequest.extend({ force: z.boolean().default(false) });

/**
 * Super Admin commercial screens (SA-06 plans & billing, SA-04 step 2 / 3): entitlement catalogue, plans, prices,
 * add-ons, tenant subscriptions, manual payments, renewal reminders and the nightly jobs.
 * Reads: SUPER_ADMIN / PLATFORM_VIEWER / PLATFORM_SUPPORT. Changes: SUPER_ADMIN with a reason, audited.
 */
@ApiTags('platform-billing')
@ApiBearerAuth()
@Controller('platform')
@PlatformRoute()
@PlatformRoles(SUPER_ADMIN)
export class PlatformBillingController {
  constructor(
    private readonly catalogue: CatalogueService,
    private readonly subscriptions: SubscriptionsService,
    private readonly scheduler: JobScheduler,
    private readonly prisma: PrismaService,
    private readonly audit: PlatformAuditService,
  ) {}

  // ── entitlement catalogue ──
  @Get('features')
  @PlatformRead()
  @ApiOperation({ summary: 'Entitlement catalogue: modules, limits and features (keys are data)' })
  @ApiEnvelope('FeatureList')
  features() {
    return this.catalogue.listFeatures();
  }

  @Post('features')
  @HttpCode(200)
  @ApiOperation({ summary: 'Add an entitlement key (module / limit / feature)' })
  @ApiZodBody('FeatureCreateRequest')
  @ApiEnvelope('FeatureRow')
  createFeature(@Body() body: unknown) {
    return this.catalogue.createFeature(parseOrThrow(FeatureCreateRequest, body));
  }

  @Patch('features/:key')
  @ApiOperation({ summary: 'Edit labels / description / order, or deactivate an entitlement key' })
  @ApiZodBody('FeatureUpdateRequest')
  @ApiEnvelope('FeatureRow')
  updateFeature(@Param('key') key: string, @Body() body: unknown) {
    return this.catalogue.updateFeature(key, parseOrThrow(FeatureUpdateRequest, body));
  }

  // ── plans ──
  @Get('plans')
  @PlatformRead()
  @ApiOperation({ summary: 'Plans with entitlements, prices per cycle and depth band, active subscription counts' })
  @ApiEnvelope('PlanList')
  plans() {
    return this.catalogue.listPlans();
  }

  @Get('plans/:id')
  @PlatformRead()
  @ApiOperation({ summary: 'One plan' })
  @ApiEnvelope('PlanRow')
  plan(@Param('id') id: string) {
    return this.catalogue.getPlan(uuidParam(id));
  }

  @Post('plans')
  @HttpCode(200)
  @ApiOperation({ summary: 'Create a plan (entitlements + prices)' })
  @ApiZodBody('PlanCreateRequest')
  @ApiEnvelope('PlanRow')
  createPlan(@Body() body: unknown) {
    return this.catalogue.createPlan(parseOrThrow(PlanCreateRequest, body));
  }

  @Patch('plans/:id')
  @ApiOperation({
    summary:
      'Edit a plan. A new entitlement set applies at once to every organization on the plan (entitlement history, ' +
      'config_version bump); new prices apply from each renewal',
  })
  @ApiZodBody('PlanUpdateRequest')
  @ApiEnvelope('PlanRow')
  updatePlan(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.catalogue.updatePlan(uuidParam(id), parseOrThrow(PlanUpdateRequest, body), ctx.platformUserId);
  }

  // ── add-ons ──
  @Get('addons')
  @PlatformRead()
  @ApiOperation({ summary: 'Add-ons (extra users / storage, optional modules) with prices per cycle' })
  @ApiEnvelope('AddonList')
  addons() {
    return this.catalogue.listAddons();
  }

  @Post('addons')
  @HttpCode(200)
  @ApiOperation({ summary: 'Create an add-on' })
  @ApiZodBody('AddonCreateRequest')
  @ApiEnvelope('AddonRow')
  createAddon(@Body() body: unknown) {
    return this.catalogue.createAddon(parseOrThrow(AddonCreateRequest, body));
  }

  @Patch('addons/:id')
  @ApiOperation({ summary: 'Edit or deactivate an add-on' })
  @ApiZodBody('AddonUpdateRequest')
  @ApiEnvelope('AddonRow')
  updateAddon(@Param('id') id: string, @Body() body: unknown) {
    return this.catalogue.updateAddon(uuidParam(id), parseOrThrow(AddonUpdateRequest, body));
  }

  // ── tenant subscription ──
  @Get('tenants/:id/subscription')
  @PlatformRead()
  @ApiOperation({ summary: 'Current subscription, add-ons, reminder schedule' })
  @ApiEnvelope('TenantSubscriptionView')
  subscription(@Param('id') id: string) {
    return this.subscriptions.view(uuidParam(id));
  }

  @Post('tenants/:id/subscription')
  @HttpCode(200)
  @ApiOperation({ summary: 'Assign a plan to an organization without a current subscription (paid or trial)' })
  @ApiZodBody('SubscriptionAssignRequest')
  @ApiEnvelope('SubscriptionSummary')
  assign(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.assign(uuidParam(id), parseOrThrow(SubscriptionAssignRequest, body), actor(ctx));
  }

  @Patch('tenants/:id/subscription')
  @ApiOperation({ summary: 'Auto-renew and payment status of the current subscription' })
  @ApiZodBody('SubscriptionUpdateRequest')
  @ApiEnvelope('SubscriptionSummary')
  updateSubscription(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.update(uuidParam(id), parseOrThrow(SubscriptionUpdateRequest, body), actor(ctx));
  }

  @Get('tenants/:id/subscription/preflight')
  @PlatformRead()
  @ApiOperation({ summary: 'Plan-change preflight: limits usage would exceed, modules lost / gained (no change made)' })
  @ApiQuery({ name: 'planKey', required: true })
  @ApiEnvelope('PlanPreflight')
  preflight(@Param('id') id: string, @Query() query: unknown) {
    return this.subscriptions.preflight(uuidParam(id), parseOrThrow(PlanKeyQuery, query).planKey);
  }

  @Post('tenants/:id/subscription/change-plan')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Upgrade / downgrade. Default NEXT_CYCLE (C.1 #7). Downgrade below usage → 409 QUOTA_EXCEEDED with ' +
      'details.preflight unless force + remediationPlan. Never deletes data',
  })
  @ApiZodBody('PlanChangeRequest')
  @ApiEnvelope('PlanChangeResponse')
  changePlan(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.changePlan(uuidParam(id), parseOrThrow(PlanChangeRequest, body), actor(ctx));
  }

  @Post('tenants/:id/subscription/cancel-scheduled-change')
  @HttpCode(200)
  @ApiOperation({ summary: 'Cancel a plan change scheduled for the next cycle' })
  @ApiZodBody('ReasonRequest')
  @ApiEnvelope('SubscriptionSummary')
  cancelScheduled(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.cancelScheduledChange(
      uuidParam(id),
      parseOrThrow(ReasonRequest, body).reason,
      actor(ctx),
    );
  }

  @Post('tenants/:id/subscription/renew')
  @HttpCode(200)
  @ApiOperation({ summary: 'Start the next period now (trial → paid conversion, or restart after expiry)' })
  @ApiZodBody('SubscriptionRenewRequest')
  @ApiEnvelope('SubscriptionSummary')
  renew(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.renew(uuidParam(id), parseOrThrow(SubscriptionRenewRequest, body), actor(ctx));
  }

  @Post('tenants/:id/subscription/extend')
  @HttpCode(200)
  @ApiOperation({ summary: 'Extend the current period or trial to a later end date' })
  @ApiZodBody('SubscriptionExtendRequest')
  @ApiEnvelope('SubscriptionSummary')
  extend(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.extend(uuidParam(id), parseOrThrow(SubscriptionExtendRequest, body), actor(ctx));
  }

  @Get('tenants/:id/subscription/history')
  @PlatformRead()
  @ApiOperation({ summary: 'Subscription history (assign, plan changes, renewals, add-ons, payments, expiry)' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('SubscriptionHistoryList', { paginated: true })
  async history(@Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.subscriptions.history(uuidParam(id), q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('tenants/:id/subscription/addons')
  @HttpCode(200)
  @ApiOperation({ summary: 'Attach an add-on (quantity adds up when already attached)' })
  @ApiZodBody('AddonAttachRequest')
  @ApiEnvelope('TenantSubscriptionView')
  attachAddon(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.attachAddon(uuidParam(id), parseOrThrow(AddonAttachRequest, body), actor(ctx));
  }

  @Post('tenants/:id/subscription/addons/:addonRowId/remove')
  @HttpCode(200)
  @ApiOperation({ summary: 'Remove an add-on (preflight like a downgrade; force to override)' })
  @ApiZodBody('ReasonRequest')
  @ApiEnvelope('TenantSubscriptionView')
  removeAddon(
    @PlatformAuth() ctx: PlatformAuthContext,
    @Param('id') id: string,
    @Param('addonRowId') rowId: string,
    @Body() body: unknown,
  ) {
    return this.subscriptions.removeAddon(
      uuidParam(id),
      uuidParam(rowId),
      parseOrThrow(AddonRemoveRequest, body),
      actor(ctx),
    );
  }

  // ── payments ──
  @Get('tenants/:id/payments')
  @PlatformRead()
  @ApiOperation({ summary: 'Manual payment records, newest first' })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('PaymentList', { paginated: true })
  async payments(@Param('id') id: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.subscriptions.payments(uuidParam(id), q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('tenants/:id/payments')
  @HttpCode(200)
  @ApiOperation({ summary: 'Record a manual / offline payment (no gateway; append-only)' })
  @ApiZodBody('PaymentRecordRequest')
  @ApiEnvelope('PaymentRow')
  recordPayment(@PlatformAuth() ctx: PlatformAuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.recordPayment(uuidParam(id), parseOrThrow(PaymentRecordRequest, body), actor(ctx));
  }

  // ── reminders ──
  @Get('renewal-reminders')
  @PlatformRead()
  @ApiOperation({
    summary: 'Renewal reminders sent / failed / skipped, newest first (filters: tenant, due date range)',
  })
  @ApiQuery({ name: 'tenantId', required: false })
  @ApiQuery({ name: 'from', required: false })
  @ApiQuery({ name: 'to', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('ReminderList', { paginated: true })
  async reminders(@Query() query: unknown) {
    const q = parseOrThrow(ReminderQuery, query);
    const where = {
      ...(q.tenantId ? { tenantId: q.tenantId } : {}),
      ...(q.from || q.to
        ? { dueOn: { ...(q.from ? { gte: dayToDate(q.from) } : {}), ...(q.to ? { lte: dayToDate(q.to) } : {}) } }
        : {}),
    };
    const [rows, total] = await this.prisma.withPlatform((tx) =>
      Promise.all([
        tx.renewalReminder.findMany({
          where,
          orderBy: [{ dueOn: 'desc' }, { sentAt: 'desc' }],
          skip: (q.page - 1) * q.pageSize,
          take: q.pageSize,
        }),
        tx.renewalReminder.count({ where }),
      ]),
    );
    const tenants = new Map(
      (
        await this.prisma.client.tenant.findMany({
          where: { id: { in: [...new Set(rows.map((r) => r.tenantId))] } },
          select: { id: true, code: true, name: true },
        })
      ).map((t) => [t.id, t]),
    );
    return paged(
      rows.map((r) => ({
        id: r.id,
        tenantId: r.tenantId,
        tenantCode: tenants.get(r.tenantId)?.code ?? '',
        tenantName: tenants.get(r.tenantId)?.name ?? '',
        subscriptionId: r.subscriptionId,
        periodEnd: dateToDay(r.periodEnd),
        daysBefore: r.daysBefore,
        dueOn: dateToDay(r.dueOn),
        status: r.status as 'SENT' | 'FAILED' | 'SKIPPED',
        sentAt: r.sentAt.toISOString(),
      })),
      q.page,
      q.pageSize,
      total,
    );
  }

  // ── jobs ──
  @Get('jobs')
  @PlatformRead()
  @ApiOperation({ summary: 'Nightly jobs with their last run' })
  @ApiEnvelope('JobList')
  async jobs() {
    const out = [];
    for (const j of this.scheduler.jobs()) {
      const last = await this.prisma.client.platformJobRun.findFirst({
        where: { jobKey: j.key },
        orderBy: { startedAt: 'desc' },
      });
      out.push({
        key: j.key,
        description: j.description,
        schedule: `daily after ${j.runAt}`,
        lastRun: last
          ? {
              id: last.id,
              runFor: dateToDay(last.runFor),
              trigger: last.trigger,
              status: last.status,
              summary: last.summary ?? null,
              error: last.error,
              startedAt: last.startedAt.toISOString(),
              finishedAt: last.finishedAt?.toISOString() ?? null,
            }
          : null,
      });
    }
    return out;
  }

  @Post('jobs/:key/run')
  @HttpCode(200)
  @ApiOperation({ summary: 'Run a job now (optionally for a given business date); idempotent per date; audited' })
  @ApiZodBody('JobRunRequest')
  @ApiEnvelope('JobRunResponse')
  async runJob(@PlatformAuth() ctx: PlatformAuthContext, @Param('key') key: string, @Body() body: unknown) {
    const { asOf, reason } = parseOrThrow(JobRunRequest, body);
    if (!this.scheduler.jobs().some((j) => j.key === key)) throw new AppError('NOT_FOUND', 'Unknown job');
    const r = await this.scheduler.runNow(key, { asOf, trigger: 'MANUAL', triggeredBy: ctx.platformUserId });
    await this.audit.record(this.prisma.client, {
      actorPlatformUserId: ctx.platformUserId,
      action: 'platform.job.run',
      entity: 'platform_job',
      entityId: key,
      reason,
      after: { runId: r.id, runFor: r.runFor, status: r.status },
    });
    return r;
  }
}
