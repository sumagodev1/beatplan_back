import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  MobileVisitHandoverConflictsQuery,
  VisitHandoverConflictsQuery,
  VisitSummaryQuery,
  VisitsQuery,
} from '../contracts/visits.js';
import { ApiEnvelope, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld } from '../rbac/assert-permission.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { GatesService } from '../rbac/gates.service.js';
import { GATE, PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { VisitHandoverService } from './visit-handover.service.js';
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
  constructor(
    private readonly visits: VisitsAdminService,
    private readonly handover: VisitHandoverService,
  ) {}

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
  @ApiOperation({
    summary:
      'States of the published visit workflow (code, category, labels, colour) for filters, then those of older versions that visits still have',
  })
  @ApiEnvelope('VisitStateView', { array: true })
  states(@Auth() auth: AuthContext) {
    return this.visits.stateViews(auth);
  }

  @Get('handover-conflicts')
  @ApiOperation({
    summary: 'Work refused because the visit had been handed over, scope as for the visit (location access audited)',
  })
  @ApiZodQuery(VisitHandoverConflictsQuery)
  @ApiEnvelope('VisitHandoverConflict', { paginated: true, array: true })
  conflicts(@Auth() auth: AuthContext, @Query() q: unknown) {
    return this.handover.list(auth, parseOrThrow(VisitHandoverConflictsQuery, q));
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

/** P11-C49 — on the phone: the refused work I sent, and that someone else's work was refused on my visit. */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/visits')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(VISITS_MODULE)
export class MobileVisitsController {
  constructor(
    private readonly handover: VisitHandoverService,
    private readonly gates: GatesService,
  ) {}

  @Get('handover-conflicts')
  @ApiOperation({ summary: 'Refused work after a hand-over that I sent or that concerns my visit' })
  @ApiZodQuery(MobileVisitHandoverConflictsQuery)
  @ApiEnvelope('VisitHandoverConflict', { paginated: true, array: true })
  async mine(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    assertAnyHeld(req, await this.gates.anyOf(GATE.visits));
    return this.handover.mine(auth, parseOrThrow(MobileVisitHandoverConflictsQuery, q));
  }
}
