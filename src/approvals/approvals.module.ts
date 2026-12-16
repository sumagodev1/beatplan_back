import { Global, Module } from '@nestjs/common';
import { WorkflowsModule } from '../workflows/workflows.module.js';
import { ApprovalRoutingService } from './approval-routing.service.js';
import { ApprovalRulesService } from './approval-rules.service.js';
import { ApprovalRulesController, ApprovalsController } from './approvals.controller.js';
import { ApprovalsMaintenanceJob } from './approvals-job.js';
import { ApprovalsService } from './approvals.service.js';

/** Approval & rule engine (Phase 6 §5): rules studio, requests, inbox, decisions, delegations, SLA job. */
@Global()
@Module({
  imports: [WorkflowsModule],
  controllers: [ApprovalRulesController, ApprovalsController],
  providers: [ApprovalRoutingService, ApprovalRulesService, ApprovalsService, ApprovalsMaintenanceJob],
  exports: [ApprovalRoutingService, ApprovalRulesService, ApprovalsService, ApprovalsMaintenanceJob],
})
export class ApprovalsModule {}
