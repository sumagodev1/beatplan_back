import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Auth, type AuthContext } from '../../common/decorators/auth-context.js';
import { Idempotent, RequireChannel, SkipDevice } from '../../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../../common/validation/parse.js';
import { ExportQueryRequest } from '../../contracts/builder.js';
import {
  ExportCreateRequest,
  ExportListQuery,
  ExportReportRequest,
  ExportViewRequest,
} from '../../contracts/insights.js';
import { ApiEnvelope, ApiZodBodyOneOf, ApiZodQuery } from '../../openapi/api-docs.js';
import { RequirePermissions } from '../../rbac/decorators.js';
import { PERM } from '../../rbac/permission-keys.js';
import { RequiresModule } from '../../saas/entitlement.guard.js';
import { ExportsService } from './exports.service.js';

/** PHASE11_CONTRACT §6 / §13.B7b — exports as background jobs; everybody sees their own jobs only. */
@ApiTags('insights')
@ApiBearerAuth()
@Controller('reports/exports')
@SkipDevice()
@RequireChannel('WEB')
@RequirePermissions(PERM.reportExport)
@RequiresModule('reports')
export class ExportsController {
  constructor(private readonly exports: ExportsService) {}

  @Get('options')
  @ApiOperation({ summary: 'What I may export now, formats, limits and the export rows of this month' })
  @ApiEnvelope('ExportOptions')
  options(@Auth() auth: AuthContext) {
    return this.exports.options(auth);
  }

  @Post()
  @HttpCode(202)
  @Idempotent()
  @ApiOperation({ summary: 'Ask for a file: made in the background, with a notification when it is ready; audited' })
  @ApiZodBodyOneOf('ExportRequestBody', 'ExportViewRequest', 'ExportQueryRequest')
  @ApiEnvelope('ExportJob')
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    // told apart by the source first, so that a refusal names the field of the one that was meant
    const source = (body as { source?: unknown } | null)?.source;
    const has = (k: string) => typeof source === 'object' && source !== null && k in source;
    if (has('report')) return this.exports.report(auth, parseOrThrow(ExportReportRequest, body));
    if (has('view')) return this.exports.builder(auth, parseOrThrow(ExportViewRequest, body));
    if (has('query')) return this.exports.builder(auth, parseOrThrow(ExportQueryRequest, body));
    return this.exports.create(auth, parseOrThrow(ExportCreateRequest, body));
  }

  @Get()
  @ApiOperation({ summary: 'My export jobs, newest first' })
  @ApiZodQuery(ExportListQuery)
  @ApiEnvelope('ExportJobList', { paginated: true })
  list(@Auth() auth: AuthContext, @Query() query: unknown) {
    return this.exports.list(auth, parseOrThrow(ExportListQuery, query));
  }

  @Get(':id')
  @ApiOperation({ summary: 'One of my export jobs' })
  @ApiEnvelope('ExportJob')
  get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.exports.get(auth, uuidParam(id));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @ApiOperation({ summary: 'Stop a waiting or running job; 409 FINISHED when it has ended' })
  @ApiEnvelope('ExportJob')
  cancel(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.exports.cancel(auth, uuidParam(id));
  }

  @Post(':id/download')
  @HttpCode(200)
  @ApiOperation({ summary: 'Link to the file, valid for 5 minutes; access is checked again, audited' })
  @ApiEnvelope('ExportDownload')
  download(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.exports.download(auth, uuidParam(id));
  }

  @Post(':id/repeat')
  @HttpCode(202)
  @Idempotent()
  @ApiOperation({ summary: 'Create it again: a new job from the same request with today’s access, scope and quota' })
  @ApiEnvelope('ExportJob')
  repeat(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.exports.repeat(auth, uuidParam(id));
  }
}
