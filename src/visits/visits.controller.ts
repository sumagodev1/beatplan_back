import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { VisitSummaryQuery, VisitsQuery } from '../contracts/visits.js';
import { ApiEnvelope, ApiZodQuery } from '../openapi/api-docs.js';
import { RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { VisitsAdminService } from './visits-admin.service.js';

export const VISITS_MODULE = 'visits';

/** PHASE9_CONTRACT §6.4 — web reads of visit execution (visit.record.view; scope = owner or participant). */
@ApiTags('visits')
@ApiBearerAuth()
@Controller('admin/visits')
@SkipDevice()
@RequireChannel('WEB')
@RequiresModule(VISITS_MODULE)
@RequirePermissions(PERM.visitView)
export class VisitsAdminController {
  constructor(private readonly visits: VisitsAdminService) {}

  @Get()
  @ApiOperation({ summary: 'Visits of the people in my scope (date or from/to ≤ 31 days; mine=true = my own)' })
  @ApiZodQuery(VisitsQuery)
  @ApiEnvelope('VisitRow', { paginated: true, array: true })
  list(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.visits.list(auth, parseOrThrow(VisitsQuery, q));
  }

  @Get('summary')
  @ApiOperation({
    summary: 'Visit tiles of a day: planned, completed, in progress, missed, pending, unplanned, … per user',
  })
  @ApiZodQuery(VisitSummaryQuery)
  @ApiEnvelope('VisitSummary')
  summary(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.visits.summary(auth, parseOrThrow(VisitSummaryQuery, q));
  }

  @Get('states')
  @ApiOperation({ summary: 'States of the published visit workflow (code, category, labels, colour) for filters' })
  @ApiEnvelope('VisitStateView', { array: true })
  states(@Auth() auth: AuthContext) {
    return this.visits.stateViews(auth);
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'Visit detail: trail, outcomes, form, evidence, participants, follow-ups, plan history (location access audited)',
  })
  @ApiEnvelope('VisitDetail')
  detail(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.visits.detail(auth, uuidParam(id));
  }
}
