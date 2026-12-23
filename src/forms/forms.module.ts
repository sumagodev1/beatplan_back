import { Module } from '@nestjs/common';
import {
  FormsController,
  FormStudioController,
  MobileFormsController,
  MobileWorkFormsController,
} from './forms.controller.js';
import { FormsService } from './forms.service.js';

/** Forms: studio, published forms, submissions (Phase 6 §3). */
@Module({
  controllers: [FormStudioController, FormsController, MobileFormsController, MobileWorkFormsController],
  providers: [FormsService],
  exports: [FormsService],
})
export class FormsModule {}
