import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { SkipDevice } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { sendCsv } from '../common/export/csv.js';
import { paged, paginated } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import {
  ImportCommitRequest,
  ImportJobsQuery,
  ImportKind,
  ImportRowsQuery,
  ImportUploadQuery,
} from '../contracts/org-setup.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { assertHeld, authzOf } from '../rbac/assert-permission.js';
import { RequireAnyPermission } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { RequiresModule } from '../saas/entitlement.guard.js';
import { ACTIVE_SUBSCRIPTION } from '../saas/module-keys.js';
import { ImportsService } from './imports.service.js';

/** Every permission that opens an import kind (the kind's own key is checked in the handler). */
export const IMPORT_PERMS = [PERM.employeeImport, PERM.customerImport, PERM.calendarManage, PERM.beatManage] as const;

const kindOf = (k: string): ImportKind => {
  const r = ImportKind.safeParse(k.toUpperCase());
  if (!r.success) throw new AppError('NOT_FOUND', 'Unknown import kind');
  return r.data;
};
const heldOf = (req: Request) => {
  const p = authzOf(req).permissions;
  return (k: string) => p.has(k);
};

/**
 * PHASE7_CONTRACT §2 / §11.1 — shared bulk import centre (employees, customers, holidays, beats): versioned templates,
 * upload (raw CSV / XLSX body) → background validation → preview → import → error report. Jobs are visible to
 * holders of the kind's permission.
 */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/imports')
@SkipDevice()
@RequiresModule(ACTIVE_SUBSCRIPTION)
export class ImportsController {
  constructor(private readonly imports: ImportsService) {}

  @Get('templates')
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({ summary: 'Import templates the caller may use (columns, key column, version, max rows)' })
  @ApiEnvelope('ImportTemplateList')
  templates(@Req() req: Request) {
    return this.imports.templates(heldOf(req));
  }

  @Get('templates/:kind')
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiEnvelope('ImportTemplate')
  template(@Req() req: Request, @Param('kind') k: string) {
    const h = this.imports.handler(kindOf(k));
    assertHeld(req, h.permission);
    return this.imports.template(h);
  }

  @Get('templates/:kind/file')
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({ summary: 'Template file (header = column keys + one example row); format=csv (default) | xlsx' })
  @ApiQuery({ name: 'format', required: false, enum: ['csv', 'xlsx'] })
  templateFile(@Req() req: Request, @Param('kind') k: string, @Query('format') format: string, @Res() res: Response) {
    const h = this.imports.handler(kindOf(k));
    assertHeld(req, h.permission);
    const f = this.imports.templateFile(h, format === 'xlsx' ? 'xlsx' : 'csv');
    if (typeof f.body === 'string') return sendCsv(res, f.fileName, f.body);
    res.status(200);
    res.setHeader('Content-Type', f.type);
    res.setHeader('Content-Disposition', `attachment; filename="${f.fileName}"`);
    res.send(f.body);
  }

  @Post(':kind')
  @HttpCode(202)
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({
    summary:
      'Upload a file as the raw body (Content-Type text/csv or the .xlsx type; ≤ 30 MB). The header must match the ' +
      'template (400 IMPORT_TEMPLATE_MISMATCH). Returns the QUEUED job (202); poll GET /admin/imports/{id}.',
  })
  @ApiConsumes('text/csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  @ApiBody({ schema: { type: 'string', format: 'binary' } })
  @ApiQuery({ name: 'fileName', required: true })
  @ApiQuery({ name: 'mode', required: false, enum: ['PREVIEW', 'COMMIT'] })
  @ApiQuery({ name: 'partial', required: false, enum: ['true', 'false'] })
  @ApiEnvelope('ImportJob')
  upload(
    @Auth() auth: AuthContext,
    @Req() req: Request,
    @Param('kind') k: string,
    @Query() q: unknown,
    @Body() body: unknown,
  ) {
    const kind = kindOf(k);
    assertHeld(req, this.imports.handler(kind).permission);
    return this.imports.upload(auth, kind, body, parseOrThrow(ImportUploadQuery, q));
  }

  @Get()
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({ summary: 'Import job history (kinds the caller may import), newest first' })
  @ApiQuery({ name: 'kind', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('ImportJobList', { paginated: true })
  async list(@Auth() auth: AuthContext, @Req() req: Request, @Query() query: unknown) {
    const q = parseOrThrow(ImportJobsQuery, query);
    const r = await this.imports.list(auth, heldOf(req), q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get(':id')
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({ summary: 'Job status + counts + progress (processedRows)' })
  @ApiEnvelope('ImportJob')
  get(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string) {
    return this.imports.get(auth, heldOf(req), uuidParam(id));
  }

  @Get(':id/rows')
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({ summary: 'Rows (preview / outcome) by row number; status filter; cursor = last rowNo' })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiEnvelope('ImportRowList', { paginated: true })
  async rows(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string, @Query() query: unknown) {
    const r = await this.imports.rows(auth, heldOf(req), uuidParam(id), parseOrThrow(ImportRowsQuery, query));
    return paginated(r.items, r.nextCursor, r.nextCursor !== null);
  }

  @Get(':id/errors.csv')
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({ summary: 'Error report CSV: row, key, column, code, message, then the original cells (audited)' })
  async errors(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string, @Res() res: Response) {
    const r = await this.imports.errorReport(auth, heldOf(req), uuidParam(id));
    sendCsv(res, r.fileName, r.body);
  }

  @Post(':id/commit')
  @HttpCode(202)
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({ summary: 'PREVIEW_READY → import valid rows (re-validated); partial=false = all-or-nothing' })
  @ApiZodBody('ImportCommitRequest')
  @ApiEnvelope('ImportJob')
  commit(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string, @Body() body: unknown) {
    return this.imports.commit(auth, heldOf(req), uuidParam(id), parseOrThrow(ImportCommitRequest, body ?? {}).partial);
  }

  @Post(':id/cancel')
  @RequireAnyPermission(...IMPORT_PERMS)
  @ApiOperation({ summary: 'Cancel a QUEUED or PREVIEW_READY job (409 INVALID_TRANSITION otherwise)' })
  @ApiEnvelope('ImportJob')
  cancel(@Auth() auth: AuthContext, @Req() req: Request, @Param('id') id: string) {
    return this.imports.cancel(auth, heldOf(req), uuidParam(id));
  }
}
