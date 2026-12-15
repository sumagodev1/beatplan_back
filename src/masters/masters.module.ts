import { Global, Module } from '@nestjs/common';
import { MastersController } from './masters.controller.js';
import { MastersService } from './masters.service.js';
import { TerminologyService } from './terminology.service.js';

/** Masters (configurable lists) and terminology (Phase 6 §1). */
@Global()
@Module({
  controllers: [MastersController],
  providers: [MastersService, TerminologyService],
  exports: [MastersService, TerminologyService],
})
export class MastersModule {}
