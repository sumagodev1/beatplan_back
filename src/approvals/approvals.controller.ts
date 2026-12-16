import { Body, Controller, Get, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { SkipDevice } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { paginated } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  ApprovalActionRequest,
  ApprovalBulkRequest,
  ApprovalInboxQuery,
  ApprovalRuleCreateRequest,
  ApprovalRulePublishRequest,
  ApprovalRuleStatusRequest,
  ApprovalRuleUpdateRequest,
  ApprovalSettingsUpdateRequest,
  DelegationCreateRequest,
  DelegationListQuery,
  DelegationRevokeRequest,
  RuleKey,
  RuleTestRequest,
} from '../contracts/approvals.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { authzOf } from '../rbac/assert-permission.js';
import { AuthenticatedOnly, RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ApprovalRulesService } from './approval-rules.service.js';
import { APPROVALS_MODULE } from './approvals.constants.js';
import { ApprovalsService } from './approvals.service.js';

export { APPROVALS_MODULE };
const ruleKey = (k: string) => {
  const r = RuleKey.safeParse(k);
  if (!r.success) throw new AppError('NOT_FOUND', 'Rule not found');
  return r.data;
};

/** PHASE6_CONTRACT §5 / §11.6 — approval rules studio (web, approval.rule.manage). */
@ApiTags('studio')
@ApiBearerAuth()
@Controller('admin/studio/approval-rules')
@SkipDevice()
@RequiresModule(APPROVALS_MODULE)
export class ApprovalRulesController {
  constructor(private readonly rules: ApprovalRulesService) {}

  @Get()
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({ summary: 'Approval rules with status, published version, draft state and pending requests' })
  @ApiEnvelope('ApprovalRuleSummaryList')
  list(@Auth() auth: AuthContext) {
    return this.rules.list(auth);
  }

  @Post()
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({ summary: 'Create a rule draft (checked: entity, condition JSONLogic, users, roles, tree)' })
  @ApiZodBody('ApprovalRuleCreateRequest')
  @ApiEnvelope('ApprovalRuleDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.rules.create(auth, parseOrThrow(ApprovalRuleCreateRequest, body));
  }

  @Post('test')
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({
    summary: 'Rule tester (no side effects): matched rule, every candidate with its reason, approvers per step and why',
  })
  @ApiZodBody('ApprovalRuleTestRequest')
  @ApiEnvelope('ApprovalRuleTestResult')
  test(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.rules.test(auth, parseOrThrow(RuleTestRequest, body));
  }

  @Get(':key')
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({ summary: 'Rule with draft, published definition and versions' })
  @ApiEnvelope('ApprovalRuleDetail')
  get(@Auth() auth: AuthContext, @Param('key') k: string) {
    return this.rules.get(auth, ruleKey(k));
  }

  @Patch(':key')
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({ summary: 'Save the draft (version = rule version)' })
  @ApiZodBody('ApprovalRuleUpdateRequest')
  @ApiEnvelope('ApprovalRuleDetail')
  update(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.rules.update(auth, ruleKey(k), parseOrThrow(ApprovalRuleUpdateRequest, body));
  }

  @Post(':key/publish')
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({
    summary: 'Publish the draft as a new version (first publish activates); pending requests keep theirs',
  })
  @ApiZodBody('ApprovalRulePublishRequest')
  @ApiEnvelope('ApprovalRuleDetail')
  publish(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.rules.publish(auth, ruleKey(k), parseOrThrow(ApprovalRulePublishRequest, body));
  }

  @Post(':key/activate')
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({ summary: 'Activate a published rule' })
  @ApiZodBody('ApprovalRuleStatusRequest')
  @ApiEnvelope('ApprovalRuleDetail')
  activate(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.rules.setStatus(auth, ruleKey(k), true, parseOrThrow(ApprovalRuleStatusRequest, body));
  }

  @Post(':key/deactivate')
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({ summary: 'Deactivate a rule (no new requests; pending requests continue)' })
  @ApiZodBody('ApprovalRuleStatusRequest')
  @ApiEnvelope('ApprovalRuleDetail')
  deactivate(@Auth() auth: AuthContext, @Param('key') k: string, @Body() body: unknown) {
    return this.rules.setStatus(auth, ruleKey(k), false, parseOrThrow(ApprovalRuleStatusRequest, body));
  }
}

/** PHASE6_CONTRACT §5 / §11.6 — approvals inbox, requests, decisions, delegations (web + mobile). */
@ApiTags('approvals')
@ApiBearerAuth()
@Controller('approvals')
@RequiresModule(APPROVALS_MODULE)
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get('inbox')
  @AuthenticatedOnly()
  @ApiOperation({
    summary:
      'Inbox, newest first (keyset cursor). box = mine (default: waiting for my decision, incl. delegated) | ' +
      'delegated | requested (own requests, any user) | decided; mine / delegated / decided need approval.inbox.view',
  })
  @ApiQuery({ name: 'box', required: false, enum: ['mine', 'delegated', 'requested', 'decided'] })
  @ApiQuery({ name: 'entityKey', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED'] })
  @ApiQuery({ name: 'overdue', required: false, enum: ['true', 'false'] })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiEnvelope('ApprovalInboxList', { paginated: true })
  async inbox(@Auth() auth: AuthContext, @Req() req: Request, @Query() query: unknown) {
    const r = await this.approvals.inbox(auth, authzOf(req), parseOrThrow(ApprovalInboxQuery, query));
    return paginated(r.data, r.nextCursor, r.hasMore);
  }

  @Get('inbox/count')
  @RequirePermissions(PERM.approvalInbox)
  @ApiOperation({
    summary:
      'Badge counts { mine, delegated, overdue } — the rows of box=mine, box=delegated and box=mine&overdue=true ' +
      '(approval.inbox.view; approvals module)',
  })
  @ApiEnvelope('ApprovalInboxCount')
  inboxCount(@Auth() auth: AuthContext) {
    return this.approvals.inboxCount(auth);
  }

  @Get('requests/:id')
  @AuthenticatedOnly()
  @ApiOperation({
    summary: 'Request detail: record summary + form key / version / schema, steps with approvers and why, history, can',
  })
  @ApiEnvelope('ApprovalRequestDetail')
  detail(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string) {
    return this.approvals.detail(auth, authzOf(req), uuidParam(id));
  }

  @Post('requests/:id/actions')
  @AuthenticatedOnly()
  @ApiOperation({
    summary:
      'APPROVE / REJECT / RETURN / DELEGATE (approval.request.act, approver of the current step, record in scope) · ' +
      'COMMENT (participants) · CANCEL (requester). Idempotent on operationId; version = request version',
  })
  @ApiZodBody('ApprovalActionRequest')
  @ApiEnvelope('ApprovalActionResult')
  act(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.approvals.act(auth, authzOf(req), uuidParam(id), parseOrThrow(ApprovalActionRequest, body));
  }

  @Post('bulk')
  @RequirePermissions(PERM.approvalAct, PERM.approvalBulkAct)
  @ApiOperation({ summary: 'Approve / reject up to 100 requests; one result per item (never all-or-nothing)' })
  @ApiZodBody('ApprovalBulkRequest')
  @ApiEnvelope('ApprovalBulkResult')
  bulk(@Auth() auth: AuthContext, @Req() req: Request, @Body() body: unknown) {
    return this.approvals.bulk(auth, authzOf(req), parseOrThrow(ApprovalBulkRequest, body));
  }

  @Get('settings')
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({ summary: 'Approval settings: fallback / escalation approver roles (default ORG_ADMIN)' })
  @ApiEnvelope('ApprovalSettings')
  settings(@Auth() auth: AuthContext) {
    return this.approvals.settings(auth);
  }

  @Put('settings')
  @RequirePermissions(PERM.approvalRuleManage)
  @ApiOperation({
    summary: 'Change the fallback approver roles (existing role keys; version = settings version; audited, reason)',
  })
  @ApiZodBody('ApprovalSettingsUpdateRequest')
  @ApiEnvelope('ApprovalSettings')
  updateSettings(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.approvals.updateSettings(auth, parseOrThrow(ApprovalSettingsUpdateRequest, body));
  }

  @Get('delegations')
  @RequirePermissions(PERM.approvalDelegate)
  @ApiOperation({ summary: 'Delegations from / to me (who=mine), or all (who=all, approval.rule.manage)' })
  @ApiQuery({ name: 'who', required: false, enum: ['mine', 'all'] })
  @ApiEnvelope('ApprovalDelegationList')
  delegations(@Auth() auth: AuthContext, @Req() req: Request, @Query() query: unknown) {
    return this.approvals.delegations(auth, authzOf(req), parseOrThrow(DelegationListQuery, query).who);
  }

  @Post('delegations')
  @RequirePermissions(PERM.approvalDelegate)
  @ApiOperation({
    summary: 'Delegate my approvals for a period (fromUserId for someone else: approval.rule.manage); no overlaps',
  })
  @ApiZodBody('ApprovalDelegationCreateRequest')
  @ApiEnvelope('ApprovalDelegation')
  createDelegation(@Auth() auth: AuthContext, @Req() req: Request, @Body() body: unknown) {
    return this.approvals.createDelegation(auth, authzOf(req), parseOrThrow(DelegationCreateRequest, body));
  }

  @Post('delegations/:id/revoke')
  @RequirePermissions(PERM.approvalDelegate)
  @ApiOperation({ summary: 'Revoke a delegation (pending delegate rows are removed)' })
  @ApiZodBody('ApprovalDelegationRevokeRequest')
  @ApiEnvelope('ApprovalDelegation')
  revokeDelegation(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.approvals.revokeDelegation(
      auth,
      authzOf(req),
      uuidParam(id),
      parseOrThrow(DelegationRevokeRequest, body),
    );
  }
}
