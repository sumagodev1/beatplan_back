import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { TeamLiveQuery, TeamLiveSummaryQuery, TeamMemberDayQuery } from '../contracts/monitoring.js';
import { ApiEnvelope, ApiZodQuery } from '../openapi/api-docs.js';
import { assertAnyHeld, authzOf } from '../rbac/assert-permission.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequireAnyPermission } from '../rbac/decorators.js';
import { TEAM_LIVE_KEYS, TeamLiveService } from './team-live.service.js';

const SUMMARY =
  'Reporting tree below a root (default me, ≤ 6 levels) with today’s attendance / tracking / visits / tasks / exceptions blocks — each only with its permission + module';

/** PHASE9_CONTRACT §10.1 — team live tree (MG-02). */
@ApiTags('monitoring')
@ApiBearerAuth()
@Controller('admin/team')
@SkipDevice()
@RequireChannel('WEB')
export class TeamLiveAdminController {
  constructor(private readonly s: TeamLiveService) {}

  @Get('live')
  @RequireAnyPermission(...TEAM_LIVE_KEYS)
  @ApiOperation({ summary: SUMMARY })
  @ApiZodQuery(TeamLiveQuery)
  @ApiEnvelope('TeamLiveTree')
  live(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    return this.s.tree(auth, authzOf(req), parseOrThrow(TeamLiveQuery, q));
  }
}

/** Same tree for the phone (Phase 10 team screens). */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/team')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
export class TeamLiveMobileController {
  constructor(private readonly s: TeamLiveService) {}

  @Get('live')
  @ApiOperation({ summary: SUMMARY })
  @ApiZodQuery(TeamLiveQuery)
  @ApiEnvelope('TeamLiveTree')
  live(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    assertAnyHeld(req, TEAM_LIVE_KEYS);
    return this.s.tree(auth, authzOf(req), parseOrThrow(TeamLiveQuery, q));
  }

  /** Phase 10 (PHASE10_CONTRACT §11.9.2): Home card counts of the whole team below me. */
  @Get('summary')
  @ApiOperation({
    summary:
      'Counts of my whole team (people of the live tree, no paging): attendance, tracking, visits, tasks, exceptions — each block with its permission + module + scope',
  })
  @ApiZodQuery(TeamLiveSummaryQuery)
  @ApiEnvelope('TeamLiveSummary')
  summary(@Auth() auth: AuthContext, @Query() q: unknown, @Req() req: Request) {
    assertAnyHeld(req, TEAM_LIVE_KEYS);
    return this.s.summary(auth, authzOf(req), parseOrThrow(TeamLiveSummaryQuery, q));
  }

  /** Phase 10 (PHASE10_CONTRACT §7.2): member day (screen 36). */
  @Get('members/:userId/day')
  @ApiOperation({
    summary:
      "One team member's day: attendance, visits (joinable), tasks due, open exceptions — each block with its permission + module + scope; out of scope → 404",
  })
  @ApiZodQuery(TeamMemberDayQuery)
  @ApiEnvelope('TeamMemberDay')
  memberDay(@Auth() auth: AuthContext, @Param('userId') userId: string, @Query() q: unknown, @Req() req: Request) {
    assertAnyHeld(req, [PERM.attendanceView, PERM.visitView, PERM.taskView, PERM.exceptionView]);
    return this.s.memberDay(auth, authzOf(req), uuidParam(userId), parseOrThrow(TeamMemberDayQuery, q));
  }
}
