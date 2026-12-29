import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import {
  hasOperationId,
  Idempotent,
  ProbeThrottle,
  RequireChannel,
  SkipDevice,
} from '../common/decorators/route-flags.js';
import { paged } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  CustomerCreateRequest,
  CustomerExportQuery,
  CustomerNoteCreateRequest,
  CustomerReassignRequest,
  CustomersQuery,
  CustomerStatusRequest,
  CustomerTimelineQuery,
  CustomerUpdateRequest,
  CustomerVerifyRequest,
  DuplicateCheckRequest,
  DuplicateResolveRequest,
  DuplicatesQuery,
} from '../contracts/customers.js';
import { ApiEnvelope, ApiZodBody, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { GatesService } from '../rbac/gates.service.js';
import { FilesService } from '../files/files.service.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { SYNC_ENTITY_MODULE } from '../saas/module-keys.js';
import { CustomersService, EXPORT_MAX } from './customers.service.js';

/** PHASE7_CONTRACT §4 / §11.5 — customers (module `customers`). Writes carry version + reason; scope per key. */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/customers')
@SkipDevice()
@RequiresModule(SYNC_ENTITY_MODULE.customer)
export class CustomersController {
  constructor(private readonly s: CustomersService) {}

  @Get()
  @RequirePermissions(PERM.customerView)
  @ApiOperation({ summary: 'Customers in the caller’s scope (assigned employee visible; TERRITORY_SUBTREE: node too)' })
  @ApiZodQuery(CustomersQuery)
  @ApiEnvelope('CustomerList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(CustomersQuery, query);
    const r = await this.s.list(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total, { exportMaxRows: EXPORT_MAX });
  }

  @Get('verification-states')
  @RequirePermissions(PERM.customerView)
  @ApiOperation({ summary: 'States of the published customer_verification workflow (for filters / badges)' })
  @ApiEnvelope('CustomerVerificationStates')
  verificationStates(@Auth() auth: AuthContext) {
    return this.s.verificationStates(auth);
  }

  @Get('export')
  @RequirePermissions(PERM.customerExport)
  @ApiOperation({ summary: 'CSV / XLSX export of the customers in scope (list filters; ≤ 100 000 rows); audited' })
  @ApiQuery({ name: 'format', required: false, enum: ['csv', 'xlsx'] })
  async export(@Auth() auth: AuthContext, @Query() query: unknown, @Res() res: Response) {
    const f = await this.s.export(auth, parseOrThrow(CustomerExportQuery, query));
    res.status(200);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(typeof f.body === 'string' ? f.body : Buffer.from(f.body));
  }

  @Get('export.csv')
  @RequirePermissions(PERM.customerExport)
  @ApiOperation({ summary: 'Alias of export?format=csv' })
  async exportCsv(@Auth() auth: AuthContext, @Query() query: unknown, @Res() res: Response) {
    return this.export(auth, { ...(query as object), format: 'csv' }, res);
  }

  @Post('duplicates/check')
  @HttpCode(200)
  // Security H1: a create / edit aid, not a search — create or edit permission, rate-limited per session
  @RequireAnyPermission(PERM.customerCreate, PERM.customerEdit)
  @ProbeThrottle()
  @ApiOperation({
    summary:
      'Duplicate candidates for a draft customer (same rules as create; nothing is stored). Candidates outside the ' +
      'caller’s customer scope are redacted (outOfScope: true, only matchedOn). Rate-limited (PROBE_RATE_LIMIT_*).',
  })
  @ApiZodBody('DuplicateCheckRequest')
  @ApiEnvelope('DuplicateCheckResult')
  check(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.checkDuplicates(auth, parseOrThrow(DuplicateCheckRequest, body));
  }

  @Get('duplicates')
  @RequirePermissions(PERM.customerDuplicateReview)
  @ApiOperation({ summary: 'Duplicate review queue (overridden warnings), newest first' })
  @ApiQuery({ name: 'status', required: false, enum: ['OPEN', 'NOT_DUPLICATE', 'RESOLVED', 'ALL'] })
  @ApiQuery({ name: 'customerId', required: false })
  @ApiEnvelope('DuplicateReviewList', { paginated: true })
  async duplicates(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(DuplicatesQuery, query);
    const r = await this.s.duplicates(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('duplicates/:id/resolve')
  @HttpCode(200)
  @RequirePermissions(PERM.customerDuplicateReview)
  @ApiOperation({ summary: 'Resolve: NOT_DUPLICATE (keep both) or DEACTIVATE one of the pair (merge is out of scope)' })
  @ApiZodBody('DuplicateResolveRequest')
  @ApiEnvelope('DuplicateReview')
  resolve(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.resolveDuplicate(auth, uuidParam(id), parseOrThrow(DuplicateResolveRequest, body));
  }

  @Post('reassign/preview')
  @HttpCode(200)
  @RequirePermissions(PERM.customerReassign)
  @ApiOperation({ summary: 'Impact of a bulk reassignment (future visits, beats, plan items; nothing changes)' })
  @ApiZodBody('CustomerReassignRequest')
  @ApiEnvelope('CustomerReassignPreview')
  reassignPreview(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.reassign(auth, parseOrThrow(CustomerReassignRequest, body), true);
  }

  @Post('reassign')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.customerReassign)
  @ApiOperation({
    summary: 'Bulk reassignment to an employee and / or territory node (scope-checked; reason required)',
  })
  @ApiZodBody('CustomerReassignRequest')
  @ApiEnvelope('CustomerReassignResult')
  reassign(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.reassign(auth, parseOrThrow(CustomerReassignRequest, body), false);
  }

  @Post()
  @HttpCode(200)
  @Idempotent({ repeatable: hasOperationId })
  @RequirePermissions(PERM.customerCreate)
  @ApiOperation({
    summary:
      'Create (code generated when empty). 409 DUPLICATE_SUSPECTED details.candidates → retry with duplicateOverride',
  })
  @ApiZodBody('CustomerCreateRequest')
  @ApiEnvelope('CustomerDetail')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.s.create(auth, parseOrThrow(CustomerCreateRequest, body));
  }

  @Get(':id')
  @RequirePermissions(PERM.customerView)
  @ApiEnvelope('CustomerDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.detail(auth, uuidParam(id));
  }

  @Patch(':id')
  @RequirePermissions(PERM.customerEdit)
  @ApiOperation({ summary: 'Update (partial; contacts replace the list; customData merges per key)' })
  @ApiZodBody('CustomerUpdateRequest')
  @ApiEnvelope('CustomerDetail')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.update(auth, uuidParam(id), parseOrThrow(CustomerUpdateRequest, body));
  }

  @Get(':id/360')
  @RequirePermissions(PERM.customerView)
  @ApiOperation({ summary: 'Customer 360: profile, visits (recent / upcoming), linked records, assignments, timeline' })
  @ApiEnvelope('Customer360')
  view360(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string) {
    return this.s.view360(auth, authzOf(req), uuidParam(id));
  }

  @Get(':id/history')
  @RequirePermissions(PERM.customerView)
  @ApiEnvelope('CustomerHistory')
  history(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.history(auth, uuidParam(id));
  }

  @Post(':id/deactivate/preview')
  @HttpCode(200)
  @RequirePermissions(PERM.customerDeactivate)
  @ApiOperation({ summary: 'Impact of deactivating (future visits, beats, plan items)' })
  @ApiEnvelope('CustomerImpact')
  deactivatePreview(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.setActive(auth, uuidParam(id), false, null, true);
  }

  @Get(':id/notes')
  @RequirePermissions(PERM.customerView)
  @ApiOperation({ summary: 'Customer notes (append-only), newest first' })
  @ApiEnvelope('CustomerNotes')
  notes(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.s.notes(auth, uuidParam(id));
  }

  @Post(':id/notes')
  @HttpCode(200)
  @RequireAnyPermission(PERM.customerNoteCreate, PERM.customerEdit)
  @ApiOperation({ summary: 'Add a note (customer.note.create or customer.record.edit, customer inside that scope)' })
  @ApiZodBody('CustomerNoteCreateRequest')
  @ApiEnvelope('CustomerNote')
  addNote(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.addNote(auth, uuidParam(id), parseOrThrow(CustomerNoteCreateRequest, body));
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  @RequirePermissions(PERM.customerDeactivate)
  @ApiOperation({
    summary:
      'Deactivate (history kept; open planned visits closed through the visit workflow cancel action; left out of ' +
      'beat records / plans / duplicate checks)',
  })
  @ApiZodBody('CustomerStatusRequest')
  @ApiEnvelope('CustomerStatusResult')
  deactivate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.setActive(auth, uuidParam(id), false, parseOrThrow(CustomerStatusRequest, body), false);
  }

  @Post(':id/activate')
  @HttpCode(200)
  @RequirePermissions(PERM.customerDeactivate)
  @ApiZodBody('CustomerStatusRequest')
  @ApiEnvelope('CustomerStatusResult')
  activate(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.setActive(auth, uuidParam(id), true, parseOrThrow(CustomerStatusRequest, body), false);
  }

  @Post(':id/verify')
  @HttpCode(200)
  @RequirePermissions(PERM.customerVerify)
  @ApiOperation({
    summary: 'Verification decision (customer_verification workflow: APPROVE → DONE, REJECT → CANCELLED)',
  })
  @ApiZodBody('CustomerVerifyRequest')
  @ApiEnvelope('CustomerDetail')
  verify(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.s.verify(auth, uuidParam(id), parseOrThrow(CustomerVerifyRequest, body));
  }
}

/** Phase 10 (PHASE10_CONTRACT §7.2) — the customer's history on the phone (online; customer.record.view + scope). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/customers')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(SYNC_ENTITY_MODULE.customer)
export class MobileCustomersController {
  constructor(
    private readonly s: CustomersService,
    private readonly files: FilesService,
    private readonly gates: GatesService,
  ) {}

  /** Phase 10 (PHASE10_CONTRACT §11.9.2): customer photos with download links (customer page). */
  @Get(':id/photos')
  @ApiOperation({
    summary:
      'READY images of a customer assigned to me or in my customer.record.view / edit scope, newest first (≤ 50), each with a 5-minute download link; otherwise 404',
  })
  @ApiEnvelope('CustomerPhotoList')
  async photos(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.customers));
    return this.files.parentImages(auth, 'customer', uuidParam(id), 'Customer not found');
  }

  @Get(':id/timeline')
  @RequirePermissions(PERM.customerView)
  @ApiOperation({
    summary:
      'Visits, tasks, notes, issues and verification decisions of a customer in my scope, newest first (keyset cursor; out of scope → 404)',
  })
  @ApiZodQuery(CustomerTimelineQuery)
  @ApiEnvelope('CustomerTimelinePage')
  timeline(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string, @Query() q: unknown) {
    return this.s.timeline(auth, authzOf(req), uuidParam(id), parseOrThrow(CustomerTimelineQuery, q));
  }
}
