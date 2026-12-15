import { Global, Module } from '@nestjs/common';
import { PermissionCatalogueService } from './catalogue.service.js';
import { PermissionsController } from './permissions.controller.js';
import { PermissionsService } from './permissions.service.js';

/** RBAC engine (Phase 4): permission catalogue, roles, authorization, data scope, policies, navigation. */
@Global()
@Module({
  controllers: [PermissionsController],
  providers: [PermissionCatalogueService, PermissionsService],
  exports: [PermissionCatalogueService, PermissionsService],
})
export class RbacModule {}
