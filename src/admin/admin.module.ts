import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller.js';
import { AdminSecurityService } from './admin-security.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { BillingModule } from '../saas/billing.module.js';
import { AdminUsersService } from './admin-users.service.js';
import { AdminRolesService } from './admin-roles.service.js';

@Module({
  imports: [AuthModule, BillingModule],
  controllers: [AdminController],
  providers: [AdminSecurityService, AdminUsersService, AdminRolesService],
})
export class AdminModule {}
