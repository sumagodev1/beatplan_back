import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller.js';
import { AdminSecurityService } from './admin-security.service.js';
import { AuthModule } from '../auth/auth.module.js';

@Module({ imports: [AuthModule], controllers: [AdminController], providers: [AdminSecurityService] })
export class AdminModule {}
