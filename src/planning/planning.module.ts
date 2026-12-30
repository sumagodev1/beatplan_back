import { Global, Module } from '@nestjs/common';
import { PeriodsService } from './periods.service.js';
import { PlanBuilderController } from './plan-builder.controller.js';
import { PlanBuilderService } from './plan-builder.service.js';
import { PlanChangesService } from './plan-changes.service.js';
import { PlanGenerationService } from './plan-generation.service.js';
import { PlanStore } from './plan-store.js';
import { PlanningMaintenanceJob } from './planning-job.js';
import {
  MobilePlansController,
  PeriodsController,
  PlanChangeRequestsController,
  PlansController,
} from './plans.controller.js';
import { PlansService } from './plans.service.js';
import { OwnDayPlansService } from './own-day-plans.service.js';
import { ExceptionsController, MobileExceptionsController } from './exceptions.controller.js';
import { ExceptionsService } from './exceptions.service.js';
import { IssuesService } from './issues.service.js';
import { KpiEngine } from './kpi-engine.js';
import {
  IssuesController,
  MobileIssuesController,
  MobileReplanningController,
  ReplanningController,
} from './replanning-issues.controller.js';
import { ReplanningService } from './replanning.service.js';
import { MobileWeekSummaryController, WeekClosureController } from './week-closure.controller.js';
import { WeekClosureService } from './week-closure.service.js';
import { MobileTargetsController, TargetsController } from './targets.controller.js';
import { TargetFigures } from './target-figures.js';
import { TargetsService } from './targets.service.js';

/** Phase 8 planning (PHASE8_CONTRACT): periods, plans, change requests, generation, targets, exceptions, closure. */
@Global()
@Module({
  controllers: [
    PeriodsController,
    PlanBuilderController,
    PlansController,
    PlanChangeRequestsController,
    MobilePlansController,
    TargetsController,
    MobileTargetsController,
    ExceptionsController,
    MobileExceptionsController,
    ReplanningController,
    MobileReplanningController,
    IssuesController,
    MobileIssuesController,
    WeekClosureController,
    MobileWeekSummaryController,
  ],
  providers: [
    PlanStore,
    PeriodsService,
    PlansService,
    PlanChangesService,
    PlanGenerationService,
    OwnDayPlansService,
    PlanBuilderService,
    PlanningMaintenanceJob,
    KpiEngine,
    TargetFigures,
    TargetsService,
    ExceptionsService,
    ReplanningService,
    IssuesService,
    WeekClosureService,
  ],
  exports: [
    PlanStore,
    PeriodsService,
    PlansService,
    PlanChangesService,
    PlanGenerationService,
    PlanBuilderService,
    PlanningMaintenanceJob,
    KpiEngine,
    TargetsService,
    ExceptionsService,
    ReplanningService,
    IssuesService,
    WeekClosureService,
  ],
})
export class PlanningModule {}
