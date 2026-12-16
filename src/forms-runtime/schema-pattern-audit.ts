import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { logger } from '../common/logging/logger.js';
import { APP_CONFIG } from '../config/config.module.js';
import type { AppConfig } from '../config/config.schema.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { FormRuntimeService } from './form-runtime.service.js';

export interface PatternFinding {
  tenantId: string;
  kind: 'form' | 'entity' | 'customFields';
  key: string;
  version: number;
  path: string;
  code: string;
}

/**
 * Startup re-check of stored schemas (review 2026-12-16, ReDoS): schemas saved before the safe-pattern checker existed
 * may hold patterns the engine now refuses. Each current form version, published entity definition and current
 * custom-field schema of every organization is re-checked; findings are logged (warn) so the organization can fix them
 * in the studio. Nothing is changed: at runtime the server evaluates patterns with RE2 only (linear time), and a
 * pattern RE2 refuses fails the field with PATTERN, so a stored unsafe pattern can never block the event loop.
 */
@Injectable()
export class SchemaPatternAudit implements OnApplicationBootstrap {
  constructor(
    private readonly prisma: PrismaService,
    private readonly runtime: FormRuntimeService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.NODE_ENV === 'test') return;
    void this.run().catch((err: unknown) => logger.error({ err }, 'schema pattern re-check failed'));
  }

  async run(tenantId?: string): Promise<PatternFinding[]> {
    const tenants = await this.prisma.client.tenant.findMany({
      where: { status: { not: 'ARCHIVED' }, ...(tenantId ? { id: tenantId } : {}) },
      select: { id: true },
    });
    const findings: PatternFinding[] = [];
    for (const t of tenants) {
      const rows = await this.prisma.withTenant(
        t.id,
        (tx) => tx.$queryRaw<{ kind: PatternFinding['kind']; key: string; version: number; schema: unknown }[]>`
          SELECT 'form' AS kind, f.key, v.version, v.schema FROM form_definitions f
            JOIN form_versions v ON v.form_key = f.key AND v.version = f.published_version
          UNION ALL
          SELECT 'entity', e.key, v.version, v.definition -> 'schema' FROM dynamic_entities e
            JOIN dynamic_entity_versions v ON v.entity_key = e.key AND v.version = e.published_version
          UNION ALL
          SELECT 'customFields', c.target, c.version, c.schema FROM custom_field_schemas c
           WHERE c.version = (SELECT max(c2.version) FROM custom_field_schemas c2 WHERE c2.target = c.target)`,
      );
      for (const r of rows) {
        for (const i of this.runtime.patternIssues(r.schema)) {
          findings.push({ tenantId: t.id, kind: r.kind, key: r.key, version: r.version, path: i.path, code: i.code });
        }
      }
    }
    for (const f of findings) logger.warn(f, 'stored schema holds a pattern the engine refuses; fix it in the studio');
    return findings;
  }
}
