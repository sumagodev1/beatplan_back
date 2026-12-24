import { Module } from '@nestjs/common';
import { ExportsModule } from './exports/exports.module.js';
import { KpiDefinitionsController, KpisController } from './kpi/kpi.controller.js';
import { KpiDefinitionsService } from './kpi/kpi-definitions.service.js';

/** Phase 11 — Insights (PHASE11_CONTRACT). B3a: KPI definitions and the measure catalogue; B7a: export frame. */
@Module({
  imports: [ExportsModule],
  controllers: [KpiDefinitionsController, KpisController],
  providers: [KpiDefinitionsService],
  exports: [KpiDefinitionsService],
})
export class InsightsModule {}
