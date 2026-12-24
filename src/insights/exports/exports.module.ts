import { Module, type OnModuleInit } from '@nestjs/common';
import { FilesMaintenanceJob } from '../../jobs/field-jobs.js';
import { ExportAccessService } from './export-access.js';
import { expireExports } from './export-job.js';
import { ExportQueue } from './export-queue.service.js';
import { ExportRunner } from './export-runner.js';
import { ExportSources } from './source.js';

/**
 * Exports as background jobs (PHASE11_CONTRACT §6, module B7a): queue, runner, writers. Without a registered source
 * nothing can be exported; the routes and the reports as sources come with B7b.
 */
@Module({
  providers: [ExportSources, ExportAccessService, ExportRunner, ExportQueue],
  exports: [ExportSources, ExportQueue],
})
export class ExportsModule implements OnModuleInit {
  constructor(private readonly maintenance: FilesMaintenanceJob) {}

  onModuleInit(): void {
    // after `purge` (order 10) deleted the objects whose time is over
    this.maintenance.addStep({
      key: 'exports',
      order: 20,
      run: async (tx, _t, _d, _h, now) => ({ exportsExpired: await expireExports(tx, now) }),
    });
  }
}
