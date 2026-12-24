import { Module } from '@nestjs/common';
import { KpiDefinitionsController, KpisController } from './kpi/kpi.controller.js';
import { KpiDefinitionsService } from './kpi/kpi-definitions.service.js';

/** Phase 11 — Insights (PHASE11_CONTRACT). B3a: KPI definitions and the measure catalogue. */
@Module({
  controllers: [KpiDefinitionsController, KpisController],
  providers: [KpiDefinitionsService],
  exports: [KpiDefinitionsService],
})
export class InsightsModule {}
