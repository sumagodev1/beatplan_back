import { Module } from '@nestjs/common';
import { FormsController, FormStudioController, MobileFormsController } from './forms.controller.js';
import { FormsService } from './forms.service.js';

/** Forms: studio, published forms, submissions (Phase 6 §3). */
@Module({
  controllers: [FormStudioController, FormsController, MobileFormsController],
  providers: [FormsService],
  exports: [FormsService],
})
export class FormsModule {}
