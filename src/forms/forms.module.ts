import { Module } from '@nestjs/common';
import { FormsController, FormStudioController } from './forms.controller.js';
import { FormsService } from './forms.service.js';

/** Forms: studio, published forms, submissions (Phase 6 §3). */
@Module({
  controllers: [FormStudioController, FormsController],
  providers: [FormsService],
  exports: [FormsService],
})
export class FormsModule {}
