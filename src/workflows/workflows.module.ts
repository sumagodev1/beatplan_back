import { Module } from '@nestjs/common';
import { FormsModule } from '../forms/forms.module.js';
import { WorkflowRuntimeService } from './workflow-runtime.service.js';
import { WorkflowStudioService } from './workflow-studio.service.js';
import { RecordWorkflowController, WorkflowStudioController } from './workflows.controller.js';

/** Workflow engine: studio + record transitions (Phase 6 §4). */
@Module({
  imports: [FormsModule],
  controllers: [WorkflowStudioController, RecordWorkflowController],
  providers: [WorkflowStudioService, WorkflowRuntimeService],
  exports: [WorkflowStudioService, WorkflowRuntimeService],
})
export class WorkflowsModule {}
