import { Module } from '@nestjs/common';
import { ExportsModule } from './exports/exports.module.js';
import { FactsReader } from './facts/facts-reader.js';
import { FactsService } from './facts/facts.service.js';
import { PeriodFactsService } from './facts/period-facts.service.js';
import { KpiDefinitionsController, KpisController } from './kpi/kpi.controller.js';
import { KpiDefinitionsService } from './kpi/kpi-definitions.service.js';

/** Phase 11 — Insights (PHASE11_CONTRACT). B3a: KPI definitions and the measure catalogue; B3b: daily and period facts (marks, job steps); B7a: export frame. */
@Module({
  imports: [ExportsModule],
  controllers: [KpiDefinitionsController, KpisController],
  providers: [KpiDefinitionsService, FactsService, PeriodFactsService, FactsReader],
  exports: [KpiDefinitionsService, FactsService, PeriodFactsService, FactsReader],
})
export class InsightsModule {}
