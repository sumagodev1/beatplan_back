import { Global, Module } from '@nestjs/common';
import { AppConfigController } from './app-config.controller.js';
import { AppVersionService } from './app-version.service.js';

/** Release policy + maintenance evaluation (used by AppVersionGuard, login and the platform catalogue). */
@Global()
@Module({ controllers: [AppConfigController], providers: [AppVersionService], exports: [AppVersionService] })
export class AppConfigModule {}
