import { Controller, Get, Headers } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { ApiEnvelope } from '../openapi/api-docs.js';
import { AppVersionService } from './app-version.service.js';

@ApiTags('public')
@Controller('app-config')
export class AppConfigController {
  constructor(private readonly versions: AppVersionService) {}

  @Get()
  @Public()
  @ApiOperation({
    summary:
      'Mobile release policy for the calling platform (public). Values come from app_versions (Super Admin data).',
  })
  @ApiHeader({ name: 'X-App-Platform', required: true, enum: ['android', 'ios'] })
  @ApiHeader({ name: 'X-App-Version', required: false })
  @ApiHeader({ name: 'X-App-Build', required: false, description: 'Integer build (versionCode / CFBundleVersion)' })
  @ApiHeader({ name: 'X-Organization-Code', required: false })
  @ApiEnvelope('AppConfigResponse')
  async get(@Headers('x-app-platform') platform?: string, @Headers('x-app-build') build?: string) {
    if (!platform) {
      throw new AppError('VALIDATION_FAILED', 'X-App-Platform header is required', [
        { path: 'X-App-Platform', message: 'required' },
      ]);
    }
    // Build is optional here (the client decides force/recommended itself); validated only if present.
    const client = this.versions.parseClient(platform, build ?? '0');
    return this.versions.getAppConfig(client!.platform);
  }
}
