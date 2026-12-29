import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { Public } from '../common/decorators/route-flags.js';
import { AppError } from '../common/errors/app-error.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { WriteTransactionAge } from './write-transaction-age.js';
import { ApiEnvelope } from '../openapi/api-docs.js';

const VERSION = process.env.npm_package_version ?? '0.1.0';

@ApiTags('health')
@Controller('health')
@Public()
@SkipThrottle()
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly writeAge: WriteTransactionAge,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Liveness probe (process is up)' })
  @ApiEnvelope('HealthResponse')
  live() {
    return { status: 'ok' as const, uptimeSeconds: Math.round(process.uptime()), version: VERSION };
  }

  @Get('ready')
  @ApiOperation({ summary: 'Readiness probe (database reachable)' })
  @ApiEnvelope('ReadinessResponse')
  async ready() {
    let db: 'up' | 'down' = 'up';
    try {
      await this.prisma.client.$queryRaw`SELECT 1`;
    } catch {
      db = 'down';
    }
    if (db === 'down') {
      throw new AppError('INTERNAL_ERROR', 'Service not ready', { checks: { database: db } }, { status: 503 });
    }
    return {
      status: 'ready' as const,
      checks: { database: db },
      oldestWriteTransactionSeconds: this.writeAge.seconds,
    };
  }
}
