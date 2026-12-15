import { Global, Module } from '@nestjs/common';
import { HierarchyController } from './hierarchy.controller.js';
import { HierarchyMaintenanceJob } from './hierarchy-jobs.js';
import { HierarchyService } from './hierarchy.service.js';
import { RestructureService } from './restructure.service.js';

/** Dynamic hierarchy (Phase 5): trees, levels, nodes + closure, assignments, quotas, restructure, summary. */
@Global()
@Module({
  controllers: [HierarchyController],
  providers: [HierarchyService, RestructureService, HierarchyMaintenanceJob],
  exports: [HierarchyService, HierarchyMaintenanceJob],
})
export class HierarchyModule {}
