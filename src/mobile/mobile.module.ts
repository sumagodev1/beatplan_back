import { Module } from '@nestjs/common';
import { BootstrapController } from './bootstrap.controller.js';
import { BootstrapService, LocationDisclosureService } from './bootstrap.service.js';

@Module({ controllers: [BootstrapController], providers: [BootstrapService, LocationDisclosureService] })
export class MobileModule {}
