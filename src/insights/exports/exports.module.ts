import { Module, type OnModuleInit } from '@nestjs/common';
import { UserLifecycleHooks } from '../../common/lifecycle/user-lifecycle.js';
import { FilesMaintenanceJob } from '../../jobs/field-jobs.js';
import { ExportAccessService } from './export-access.js';
import { ExportEvents } from './export-events.js';
import { dropFilesOf, expireExports } from './export-job.js';
import { ExportQueue } from './export-queue.service.js';
import { ExportRunner } from './export-runner.js';
import { ExportsController } from './exports.controller.js';
import { ExportsService } from './exports.service.js';
import { ExportSources } from './source.js';

/**
 * Exports as background jobs (PHASE11_CONTRACT §6): queue, runner, writers (B7a), routes, audit and notifications (B7b).
 * The modules that own the data register their sources; without one nothing can be exported.
 */
@Module({
  controllers: [ExportsController],
  providers: [ExportSources, ExportAccessService, ExportEvents, ExportRunner, ExportQueue, ExportsService],
  exports: [ExportSources, ExportQueue],
})
export class ExportsModule implements OnModuleInit {
  constructor(
    private readonly maintenance: FilesMaintenanceJob,
    private readonly sources: ExportSources,
    private readonly events: ExportEvents,
    private readonly access: ExportAccessService,
    private readonly people: UserLifecycleHooks,
  ) {}

  onModuleInit(): void {
    // after `purge` (order 10) deleted the objects whose time is over
    this.maintenance.addStep({
      key: 'exports',
      order: 20,
      retention: true,
      run: async (tx, tenantId, _d, _h, now) => ({ exportsExpired: await expireExports(tx, tenantId, now) }),
    });
    this.sources.onClosed((tx, job) => this.events.closed(tx, job));
    // a deactivated person loses the files at once, somebody with other roles those the new roles do not allow (§6.6)
    this.people.on(async (tx, e) => {
      if (e.change === 'DEACTIVATED')
        for (const userId of e.userIds) await dropFilesOf(tx, e.tenantId, 'ACCESS_LOST', userId);
      if (e.change === 'ROLES_CHANGED') await this.access.dropRefused(tx, e.tenantId, e.userIds);
    });
  }
}
