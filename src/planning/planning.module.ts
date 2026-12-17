import { Global, Module } from '@nestjs/common';
import { PeriodsService } from './periods.service.js';
import { PlanChangesService } from './plan-changes.service.js';
import { PlanStore } from './plan-store.js';
import {
  MobilePlansController,
  PeriodsController,
  PlanChangeRequestsController,
  PlansController,
} from './plans.controller.js';
import { PlansService } from './plans.service.js';

/** Phase 8 planning (PHASE8_CONTRACT): periods, plans, change requests, generation, targets, exceptions, closure. */
@Global()
@Module({
  controllers: [PeriodsController, PlansController, PlanChangeRequestsController, MobilePlansController],
  providers: [PlanStore, PeriodsService, PlansService, PlanChangesService],
  exports: [PlanStore, PeriodsService, PlansService, PlanChangesService],
})
export class PlanningModule {}
