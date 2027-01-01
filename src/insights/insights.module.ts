import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module.js';
import { BeatsModule } from '../beats/beats.module.js';
import { LeaveModule } from '../leave/leave.module.js';
import { TrackingModule } from '../tracking/tracking.module.js';
import { BuilderController } from './builder/builder.controller.js';
import { BuilderExportSource } from './builder/builder-export-source.js';
import { BuilderService } from './builder/builder.service.js';
import { ViewsController } from './builder/views.controller.js';
import { ViewsLifecycle } from './builder/views-lifecycle.js';
import { ViewsService } from './builder/views.service.js';
import { CalendarController, MobileCalendarController } from './calendar/calendar.controller.js';
import { CalendarItems } from './calendar/calendar-items.js';
import { CalendarDaysOff } from './calendar/calendar-off.js';
import { CalendarService } from './calendar/calendar.service.js';
import { DashboardAdminService } from './dashboards/dashboard-admin.service.js';
import {
  DashboardAdminController,
  DashboardsController,
  MobileDashboardController,
} from './dashboards/dashboards.controller.js';
import { DashboardsService } from './dashboards/dashboards.service.js';
import { ExportsModule } from './exports/exports.module.js';
import { ReportExportSource } from './exports/report-source.js';
import { TrackingFacts } from './facts/sources/tracking-facts.js';
import { AttendanceFacts } from './facts/sources/attendance-facts.js';
import { FactsReader } from './facts/facts-reader.js';
import { FactsBackfill } from './facts/backfill.js';
import { FactsService } from './facts/facts.service.js';
import { GapsFill } from './facts/gaps-fill.js';
import { FactsRetention } from './facts/retention.js';
import { PeriodFactsService } from './facts/period-facts.service.js';
import { FilterOptionsService } from './filters/filter-options.service.js';
import { FilterOptionsController, MobileFilterOptionsController } from './filters/filters.controller.js';
import { KpiBreakdownService } from './kpi/breakdown.js';
import { FigureAccess } from './kpi/figure-access.js';
import { FigureEngine } from './kpi/figure-engine.js';
import { FigureReader } from './kpi/figure-reader.js';
import { CardGate } from './card-gate.js';
import { FigureTargets } from './kpi/figure-targets.js';
import { FiguresService } from './kpi/figures.service.js';
import { KpiValuesService } from './kpi/values.js';
import { KpiDefinitionsController, KpisController, MobileKpisController } from './kpi/kpi.controller.js';
import { KpiDefinitionsService } from './kpi/kpi-definitions.service.js';
import { FigureCards } from './widgets/figure-cards.js';
import { TargetCards } from './widgets/target-cards.js';
import { WorkCards } from './widgets/work-cards.js';
import { MapController, MobileMapController } from './map/map.controller.js';
import { MapService } from './map/map.service.js';

import { ActivityReports } from './reports/datasets/activity.js';
import { ApprovalReports } from './reports/datasets/approvals.js';
import { AttendanceReports } from './reports/datasets/attendance.js';
import { AuditReports } from './reports/datasets/audit.js';
import { ClaimReports } from './reports/datasets/claims.js';
import { PerformanceReports } from './reports/datasets/performance.js';
import { TargetReports } from './reports/datasets/targets.js';
import { CustomerReports } from './reports/datasets/customers.js';
import { LeaveReports } from './reports/datasets/leave.js';
import { PlanReports } from './reports/datasets/plans.js';
import { TaskReports } from './reports/datasets/tasks.js';
import { TrackingReports } from './reports/datasets/tracking.js';
import { VisitReports } from './reports/datasets/visits.js';
import { ReportAccess } from './reports/report-access.js';
import { ReportDatasets } from './reports/report-datasets.js';
import { ReportDefinitions } from './reports/report-definitions.js';
import { ReportFigureRows } from './reports/report-figure-rows.js';
import { ReportGate } from './reports/report-gate.js';
import { ReportReader } from './reports/report-reader.js';
import { ReportSettingsController, ReportsController } from './reports/reports.controller.js';
import { ReportSettingsService } from './reports/report-settings.service.js';
import { ReportsService } from './reports/reports.service.js';
import { TargetShortfall } from './shortfall.js';

/** Phase 11 — Insights (PHASE11_CONTRACT). B3a: KPI definitions and the measure catalogue; B3b, B3d: daily and period facts (marks, job steps, past days, retention); B4a: figures from them; B5: dashboards; B6a: reports; B7a: export frame; B9: calendar and map. */
@Module({
  imports: [ExportsModule, AttendanceModule, TrackingModule, LeaveModule, BeatsModule],
  controllers: [
    KpiDefinitionsController,
    KpisController,
    MobileKpisController,
    FilterOptionsController,
    MobileFilterOptionsController,
    DashboardsController,
    MobileDashboardController,
    DashboardAdminController,
    // before ReportsController: its GET /reports/:code would take /reports/datasets
    BuilderController,
    ViewsController,
    ReportsController,
    ReportSettingsController,
    CalendarController,
    MobileCalendarController,
    MapController,
    MobileMapController,
  ],
  providers: [
    TargetShortfall,
    KpiDefinitionsService,
    FactsService,
    PeriodFactsService,
    FactsReader,
    AttendanceFacts,
    TrackingFacts,
    FactsBackfill,
    FactsRetention,
    FigureReader,
    FigureEngine,
    FigureAccess,
    FigureTargets,
    FiguresService,
    KpiValuesService,
    KpiBreakdownService,
    FilterOptionsService,
    CardGate,
    WorkCards,
    FigureCards,
    TargetCards,
    DashboardsService,
    DashboardAdminService,
    ReportDatasets,
    ReportDefinitions,
    ReportAccess,
    ReportReader,
    ReportGate,
    ReportFigureRows,
    ReportsService,
    ReportExportSource,
    BuilderExportSource,
    ReportSettingsService,
    BuilderService,
    ViewsService,
    ViewsLifecycle,
    AttendanceReports,
    LeaveReports,
    ActivityReports,
    TrackingReports,
    PlanReports,
    VisitReports,
    CustomerReports,
    TaskReports,
    ApprovalReports,
    AuditReports,
    ClaimReports,
    PerformanceReports,
    TargetReports,
    CalendarItems,
    CalendarDaysOff,
    CalendarService,
    MapService,
    GapsFill,
  ],
  exports: [KpiDefinitionsService, FactsService, PeriodFactsService, FactsReader],
})
export class InsightsModule {}
