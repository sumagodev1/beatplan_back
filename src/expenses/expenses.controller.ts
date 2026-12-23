import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  ExpenseClaimDraft,
  ExpenseClaimsQuery,
  ExpenseClaimTransition,
  ExpenseClaimUpdate,
  ExpenseDayQuery,
  ExpenseExportRequest,
  ExpenseExportsQuery,
  ExpensePoliciesQuery,
  ExpensePolicyInput,
  ExpensePolicyPatch,
  ExpensePolicyVersionRequest,
  MobileExpenseClaimsQuery,
} from '../contracts/expenses.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ExpenseAdminService } from './expense-admin.service.js';
import { EXPENSES_MODULE, ExpensesService } from './expenses.service.js';

const ERRORS =
  '409 INVALID_TRANSITION / CONFLICT (VERSION_CONFLICT, NOT_DRAFT, APPROVAL_PENDING); 403 NOT_OWNER / SELF_APPROVAL_FORBIDDEN; 400 comment REQUIRED, items EMPTY';

/** PHASE9_CONTRACT §8 — the phone's expense claims (also offline as sync entity expense_claim). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(EXPENSES_MODULE)
export class MobileExpensesController {
  constructor(
    private readonly s: ExpensesService,
    private readonly gates: GatesService,
  ) {}

  private async gate(req: Request, submit = false) {
    assertAnyHeld(req, await this.gates.anyOf(submit ? GATE.expenseSubmit : GATE.expenses));
  }

  @Get('expenses/policy')
  @ApiOperation({ summary: 'My effective expense caps / rates per expense type on a day (role + grade resolution)' })
  @ApiZodQuery(ExpenseDayQuery)
  @ApiEnvelope('MyExpensePolicy')
  async policy(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    await this.gate(req);
    return this.s.myPolicy(auth, parseOrThrow(ExpenseDayQuery, q).date);
  }

  @Get('expenses/distance')
  @ApiOperation({ summary: 'GPS distance of a day (summary, live, none) and the suggested TA amount' })
  @ApiZodQuery(ExpenseDayQuery)
  @ApiEnvelope('ExpenseDistance')
  async distance(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    await this.gate(req);
    return this.s.myDistance(auth, parseOrThrow(ExpenseDayQuery, q).date);
  }

  @Get('expense-claims')
  @ApiOperation({ summary: 'My expense claims' })
  @ApiZodQuery(MobileExpenseClaimsQuery)
  @ApiEnvelope('ExpenseClaim', { paginated: true, array: true })
  async list(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    await this.gate(req);
    return this.s.mineList(auth, parseOrThrow(MobileExpenseClaimsQuery, q));
  }

  @Get('expense-claims/:id')
  @ApiOperation({ summary: 'One of my expense claims' })
  @ApiEnvelope('ExpenseClaim')
  async one(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    await this.gate(req);
    return this.s.mineOne(auth, uuidParam(id));
  }

  @Post('expense-claims')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({ summary: 'Create a draft claim with items (client id optional: the same id again returns it)' })
  @ApiZodBody('ExpenseClaimDraft')
  @ApiEnvelope('ExpenseClaim')
  async create(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    await this.gate(req, true);
    return this.s.create(auth, parseOrThrow(ExpenseClaimDraft, body));
  }

  @Put('expense-claims/:id')
  @ApiOperation({ summary: 'Replace a draft (items replaced, ids kept). 409 NOT_DRAFT / VERSION_CONFLICT' })
  @ApiZodBody('ExpenseClaimUpdate')
  @ApiEnvelope('ExpenseClaim')
  async update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    await this.gate(req, true);
    return this.s.update(auth, uuidParam(id), parseOrThrow(ExpenseClaimUpdate, body));
  }

  @Post('expense-claims/:id/transitions')
  @HttpCode(200)
  @Idempotent()
  @ApiOperation({ summary: `Submit or withdraw my claim. ${ERRORS}` })
  @ApiZodBody('ExpenseClaimTransition')
  @ApiEnvelope('ExpenseClaim')
  async transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    await this.gate(req, true);
    return this.s.transitionMobile(auth, uuidParam(id), parseOrThrow(ExpenseClaimTransition, body), authzOf(req));
  }
}

/** PHASE9_CONTRACT §8 — web: claims, decisions, policies, exports. */
@ApiTags('expenses')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule(EXPENSES_MODULE)
export class ExpensesAdminController {
  constructor(
    private readonly s: ExpensesService,
    private readonly admin: ExpenseAdminService,
  ) {}

  @Get('expense-claims/states')
  @RequireAnyPermission(PERM.expClaimView, PERM.expClaimApprove, PERM.expClaimExport, PERM.expPolicyManage)
  @ApiOperation({ summary: 'States of the published expense claim workflow (filters / chips)' })
  @ApiEnvelope('WorkflowStateList')
  states(@Auth() auth: AuthContext) {
    return this.s.states(auth);
  }

  @Get('expense-claims')
  @RequireAnyPermission(PERM.expClaimView, PERM.expClaimApprove, PERM.expClaimExport)
  @ApiOperation({ summary: 'Claims of the people in my scope (and mine); others’ drafts are not shown' })
  @ApiZodQuery(ExpenseClaimsQuery)
  @ApiEnvelope('ExpenseClaimRow', { paginated: true, array: true })
  list(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.s.list(auth, parseOrThrow(ExpenseClaimsQuery, q));
  }

  @Get('expense-claims/:id')
  @RequireAnyPermission(PERM.expClaimView, PERM.expClaimApprove, PERM.expClaimExport)
  @ApiOperation({ summary: 'Claim with items, violations, receipts, allowed actions and history' })
  @ApiEnvelope('ExpenseClaimDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string, @Req() req: Request) {
    return this.s.detail(auth, authzOf(req), uuidParam(id));
  }

  @Post('expense-claims/:id/transitions')
  @HttpCode(200)
  @Idempotent()
  @RequireAnyPermission(PERM.expClaimApprove, PERM.expClaimExport)
  @ApiOperation({
    summary: `Approve (itemAdjustments) / reject / return / mark_paid without an engine request. ${ERRORS}`,
  })
  @ApiZodBody('ExpenseClaimTransition')
  @ApiEnvelope('ExpenseClaimDetail')
  transition(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    return this.s.transitionWeb(auth, authzOf(req), uuidParam(id), parseOrThrow(ExpenseClaimTransition, body));
  }

  @Get('expense-policies')
  @RequireAnyPermission(PERM.expPolicyManage, PERM.expClaimApprove)
  @ApiOperation({ summary: 'Expense policies (caps, rates, receipt rules per type, role and grade)' })
  @ApiZodQuery(ExpensePoliciesQuery)
  @ApiEnvelope('ExpensePolicyRow', { array: true })
  policies(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.policies(auth, parseOrThrow(ExpensePoliciesQuery, q));
  }

  @Post('expense-policies')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.expPolicyManage)
  @ApiZodBody('ExpensePolicyInput')
  @ApiEnvelope('ExpensePolicyRow')
  createPolicy(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.admin.createPolicy(auth, parseOrThrow(ExpensePolicyInput, body));
  }

  @Patch('expense-policies/:id')
  @RequirePermissions(PERM.expPolicyManage)
  @ApiZodBody('ExpensePolicyPatch')
  @ApiEnvelope('ExpensePolicyRow')
  updatePolicy(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.updatePolicy(auth, uuidParam(id), parseOrThrow(ExpensePolicyPatch, body));
  }

  @Post('expense-policies/:id/deactivate')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.expPolicyManage)
  @ApiZodBody('ExpensePolicyVersionRequest')
  @ApiEnvelope('ExpensePolicyRow')
  deactivatePolicy(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.deactivatePolicy(auth, uuidParam(id), parseOrThrow(ExpensePolicyVersionRequest, body));
  }

  @Post('expense-policies/:id/activate')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.expPolicyManage)
  @ApiOperation({ summary: 'Switch a deactivated expense policy back on (versioned, audited)' })
  @ApiZodBody('ExpensePolicyVersionRequest')
  @ApiEnvelope('ExpensePolicyRow')
  activatePolicy(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.admin.activatePolicy(auth, uuidParam(id), parseOrThrow(ExpensePolicyVersionRequest, body));
  }

  @Post('expense-exports')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.expClaimExport)
  @RequiresModule('data_export')
  @ApiOperation({ summary: 'Export claims (CSV) with an export profile; optionally mark them exported' })
  @ApiZodBody('ExpenseExportRequest')
  @ApiEnvelope('ExpenseExportRow')
  exportClaims(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.admin.exportClaims(auth, parseOrThrow(ExpenseExportRequest, body));
  }

  @Get('expense-exports')
  @RequirePermissions(PERM.expClaimExport)
  @ApiZodQuery(ExpenseExportsQuery)
  @ApiEnvelope('ExpenseExportRow', { paginated: true, array: true })
  exports(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.admin.exports(auth, parseOrThrow(ExpenseExportsQuery, q));
  }
}
