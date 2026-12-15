import { Global, Module } from '@nestjs/common';
import { PermissionCatalogueService } from './catalogue.service.js';
import { PermissionsController } from './permissions.controller.js';
import { PermissionsService } from './permissions.service.js';
import { AuthzService } from './authz.service.js';
import { RolesController } from './roles.controller.js';
import { RolesService } from './roles.service.js';
import { RolePolicyReader } from './role-policy.reader.js';
import { PermissionGuard } from './permission.guard.js';

/** RBAC engine (Phase 4): permission catalogue, roles, authorization, data scope, policies, navigation. */
@Global()
@Module({
  controllers: [PermissionsController, RolesController],
  providers: [
    PermissionCatalogueService,
    PermissionsService,
    AuthzService,
    RolesService,
    RolePolicyReader,
    PermissionGuard,
  ],
  exports: [PermissionCatalogueService, PermissionsService, AuthzService, RolesService, RolePolicyReader],
})
export class RbacModule {}
