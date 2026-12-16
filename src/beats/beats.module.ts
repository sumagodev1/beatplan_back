import { Global, Module } from '@nestjs/common';
import { BeatsController, MobileBeatsController } from './beats.controller.js';
import { BeatImportHandler } from './beat-import.handler.js';
import { BeatsService } from './beats.service.js';
import { MobileBeatsService } from './mobile-beats.service.js';

/** Beats (PHASE7_CONTRACT §5): admin CRUD + impact, mobile read, BEAT import, transfer / customer hooks. */
@Global()
@Module({
  controllers: [BeatsController, MobileBeatsController],
  providers: [BeatsService, MobileBeatsService, BeatImportHandler],
  exports: [BeatsService, BeatImportHandler],
})
export class BeatsModule {}
