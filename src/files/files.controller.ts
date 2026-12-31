import { pipeline } from 'node:stream';
import { Body, Controller, Get, HttpCode, Param, Post, Put, Req, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { RequestContext } from '../common/context/request-context.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, Public } from '../common/decorators/route-flags.js';
import { ForOwnPerson } from '../common/guards/own-person.guard.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { FileCompleteRequest, FilePresignUploadRequest } from '../contracts/files.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { AuthenticatedOnly } from '../rbac/decorators.js';
import { fileIdFromKey, FilesService } from './files.service.js';
import { attachmentHeader } from './storage.adapter.js';

/**
 * PHASE9_CONTRACT §1 / §11.1 — files (WEB + MOBILE). No permission of their own: access follows the parent record
 * (owner, or the parent visible with its view permission + scope).
 */
@ApiTags('files')
@ApiBearerAuth()
@Controller('files')
@AuthenticatedOnly()
export class FilesController {
  constructor(private readonly files: FilesService) {}

  @Get('purposes')
  @ApiOperation({ summary: 'Upload purposes (allowed types, size limit, parent record types)' })
  // the server answers a list (Phase 10 review: the document described one object)
  @ApiEnvelope('FilePurposeView', { array: true })
  purposes() {
    return this.files.listPurposes();
  }

  @Post('presign-upload')
  @HttpCode(200)
  @ForOwnPerson()
  @Idempotent({ repeatable: true, volatile: ['forUserId'] })
  @ApiOperation({
    summary:
      'Short-lived upload link for a new file (or a fresh link for a file still waiting: resume). 400 mime NOT_ALLOWED, ' +
      'sizeBytes TOO_LARGE { max }; 409 STORAGE_LIMIT_EXCEEDED { usedMb, limitMb }; 409 CONFLICT FILE_EXISTS; 409 PERSON_MISMATCH',
  })
  @ApiZodBody('FilePresignUploadRequest')
  @ApiEnvelope('FileUploadTicket')
  presign(@Auth() auth: AuthContext, @Body() body: unknown, @Req() req: Request) {
    const input = parseOrThrow(FilePresignUploadRequest, body);
    const key = req.header('idempotency-key');
    if (!input.fileId && key) input.fileId = fileIdFromKey(auth.tenantId, auth.userId, key);
    // neither id nor key: a repetition would be a second file, so nothing invites to it
    if (!input.fileId) RequestContext.set({ repeatable: false });
    return this.files.presignUpload(auth, input);
  }

  @Post(':id/complete')
  @HttpCode(200)
  @Idempotent({ repeatable: true })
  @ApiOperation({
    summary:
      'Upload finished: size, hash, content type, EXIF (flags), duplicate hash, malware scan → READY | QUARANTINED | ' +
      'REJECTED. Repeatable: a finished file answers its state again. 409 CONFLICT HASH_MISMATCH / NOT_UPLOADED',
  })
  @ApiZodBody('FileCompleteRequest')
  @ApiEnvelope('FileMeta')
  complete(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.files.complete(auth, uuidParam(id), parseOrThrow(FileCompleteRequest, body).sha256);
  }

  @Get(':id')
  @ApiOperation({ summary: 'File metadata (owner, or parent record visible)' })
  @ApiEnvelope('FileMeta')
  get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.files.get(auth, uuidParam(id));
  }

  @Post(':id/presign-download')
  @HttpCode(200)
  @ApiOperation({ summary: 'Download link valid 5 minutes (READY files; sensitive purposes are audited)' })
  @ApiEnvelope('FileDownloadTicket')
  download(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.files.presignDownload(auth, uuidParam(id));
  }
}

/** Local-disk driver only: the signed link targets (no auth header — the HMAC token is the authorization). */
@ApiTags('files')
@Controller('files/blob')
@Public()
export class FileBlobController {
  constructor(private readonly files: FilesService) {}

  @Put(':token')
  @ApiOperation({ summary: 'Upload target of a local presigned link (raw body, streamed; limit = the token purpose)' })
  async put(@Param('token') token: string, @Req() req: Request, @Res() res: Response) {
    const declared = Number(req.headers['content-length'] ?? NaN);
    // SEC9-M3: token + pending row are checked before a byte of the body is read; the body streams to disk
    await this.files.blobPut(token, req, Number.isFinite(declared) ? declared : null);
    res.status(200).end();
  }

  @Get(':token')
  @ApiOperation({ summary: 'Download target of a local presigned link' })
  async get(@Param('token') token: string, @Res() res: Response) {
    const f = await this.files.blobGet(token);
    res.setHeader('Content-Type', f.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Phase 10: the admin web shows images with <img src=signed link> from its own origin; access here is the signed
    // token, so this route alone allows cross-origin reads (helmet keeps same-origin on every other response)
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (f.fileName) res.setHeader('Content-Disposition', attachmentHeader(f.fileName));
    res.setHeader('Content-Length', f.sizeBytes);
    res.status(200);
    // streamed: an export may be far larger than the memory of the server; a client that leaves ends the read
    pipeline(f.stream, res, () => undefined);
  }
}
