import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module.js';
import { TrackingModule } from '../tracking/tracking.module.js';
import { ExportsModule } from './exports/exports.module.js';
import { TrackingFacts } from './facts/sources/tracking-facts.js';
import { AttendanceFacts } from './facts/sources/attendance-facts.js';
import { FactsReader } from './facts/facts-reader.js';
import { FactsBackfill } from './facts/backfill.js';
import { FactsService } from './facts/facts.service.js';
import { FactsRetention } from './facts/retention.js';
import { PeriodFactsService } from './facts/period-facts.service.js';
import { KpiDefinitionsController, KpisController } from './kpi/kpi.controller.js';
import { KpiDefinitionsService } from './kpi/kpi-definitions.service.js';

/** Phase 11 — Insights (PHASE11_CONTRACT). B3a: KPI definitions and the measure catalogue; B3b: daily and period facts (marks, job steps); B7a: export frame. */
@Module({
  imports: [ExportsModule, AttendanceModule, TrackingModule],
  controllers: [KpiDefinitionsController, KpisController],
  providers: [
    KpiDefinitionsService,
    FactsService,
    PeriodFactsService,
    FactsReader,
    AttendanceFacts,
    TrackingFacts,
    FactsBackfill,
    FactsRetention,
  ],
  exports: [KpiDefinitionsService, FactsService, PeriodFactsService, FactsReader],
})
export class InsightsModule {}
