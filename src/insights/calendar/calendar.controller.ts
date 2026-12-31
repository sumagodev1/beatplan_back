import { Controller, Get, Query, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { RequireChannel, SkipDevice } from '../../common/decorators/route-flags.js';
import type { GuardedRequest } from '../../common/guards/guard-utils.js';
import { parseOrThrow } from '../../common/validation/parse.js';
import { CalendarDayQuery, CalendarQuery } from '../../contracts/insights.js';
import { ApiEnvelope, ApiZodQuery } from '../../openapi/api-docs.js';
import { authzOf } from '../../rbac/assert-permission.js';
import { AuthenticatedOnly, RequireAnyPermission } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { EntitlementService } from '../../saas/entitlement.service.js';
import { ACTIVE_SUBSCRIPTION } from '../../saas/module-keys.js';
import { CardGate, personOf } from '../card-gate.js';
import { CalendarService } from './calendar.service.js';

const CALENDAR_SUMMARY =
  'Calendar of a person (mine=1 or userId) or a node (nodeId), at most 42 days: per day and layer the KPI of that day ' +
  '(§2.4 measures), for a person the items behind it, holidays and weekly offs always. Each layer needs its own view ' +
  'key and module (one left out is in `omitted`); my own calendar needs no key';
const DAY_SUMMARY = 'The people of one cell of a node’s calendar, by person, paged; access as for the calendar';

async function modulesOf(e: EntitlementService, req: GuardedRequest) {
  return new Set(await e.enabledModules(req.beatplan!.tenant!));
}

@ApiTags('insights')
@ApiBearerAuth()
@Controller('insights/calendar')
@SkipDevice()
@RequireChannel('WEB')
@AuthenticatedOnly()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class CalendarController {
  constructor(
    private readonly calendar: CalendarService,
    private readonly entitlements: EntitlementService,
    private readonly gate: CardGate,
  ) {}

  @Get()
  @ApiOperation({ summary: CALENDAR_SUMMARY })
  @ApiZodQuery(CalendarQuery)
  @ApiEnvelope('CalendarAnswer')
  async get(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(CalendarQuery, query);
    const modules = await modulesOf(this.entitlements, req);
    return this.gate.run(personOf(auth), () => this.calendar.calendar(auth, authzOf(req), modules, q));
  }

  @Get('day')
  @ApiOperation({ summary: DAY_SUMMARY })
  @ApiZodQuery(CalendarDayQuery)
  @ApiEnvelope('CalendarDayPeople')
  async day(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(CalendarDayQuery, query);
    const modules = await modulesOf(this.entitlements, req);
    return this.gate.run(personOf(auth), () => this.calendar.day(auth, authzOf(req), modules, q));
  }
}

/** The same calendar on the phone (§8.2): the rules of the web, unchanged. */
@ApiTags('mobile')
@ApiBearerAuth()
@Controller('mobile/calendar')
@RequireChannel('MOBILE')
@RequireAnyPermission(PERM.mobileAccess)
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class MobileCalendarController {
  constructor(
    private readonly calendar: CalendarService,
    private readonly entitlements: EntitlementService,
    private readonly gate: CardGate,
  ) {}

  @Get()
  @ApiOperation({ summary: 'As /insights/calendar, for the phone' })
  @ApiZodQuery(CalendarQuery)
  @ApiEnvelope('CalendarAnswer')
  async get(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(CalendarQuery, query);
    const modules = await modulesOf(this.entitlements, req);
    return this.gate.run(personOf(auth), () => this.calendar.calendar(auth, authzOf(req), modules, q));
  }

  @Get('day')
  @ApiOperation({ summary: 'As /insights/calendar/day, for the phone' })
  @ApiZodQuery(CalendarDayQuery)
  @ApiEnvelope('CalendarDayPeople')
  async day(@Auth() auth: AuthContext, @Req() req: GuardedRequest, @Query() query: unknown) {
    const q = parseOrThrow(CalendarDayQuery, query);
    const modules = await modulesOf(this.entitlements, req);
    return this.gate.run(personOf(auth), () => this.calendar.day(auth, authzOf(req), modules, q));
  }
}
