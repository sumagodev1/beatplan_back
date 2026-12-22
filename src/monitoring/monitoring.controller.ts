import { Controller, Get, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { RequireChannel, SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow } from '../common/validation/parse.js';
import { TeamLiveQuery } from '../contracts/monitoring.js';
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
}
