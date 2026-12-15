import { Global, Module } from '@nestjs/common';
import { PermissionCatalogueService } from './catalogue.service.js';
import { PermissionsController } from './permissions.controller.js';
import { PermissionsService } from './permissions.service.js';
import { AuthzService } from './authz.service.js';
import { RolesController } from './roles.controller.js';
import { RolesService } from './roles.service.js';
import { RolePolicyReader } from './role-policy.reader.js';
import { PermissionGuard } from './permission.guard.js';
import { ScopeService } from './scope.service.js';
import { PolicyController } from '../policy/policy.controller.js';
import { PolicyService } from '../policy/policy.service.js';

/** RBAC engine (Phase 4): permission catalogue, roles, authorization, data scope, policies, navigation. */
@Global()
@Module({
  controllers: [PermissionsController, RolesController, PolicyController],
  providers: [
    PermissionCatalogueService,
    PermissionsService,
    AuthzService,
    RolesService,
    RolePolicyReader,
    PermissionGuard,
    ScopeService,
    PolicyService,
  ],
  exports: [
    PermissionCatalogueService,
    PermissionsService,
    AuthzService,
    RolesService,
    RolePolicyReader,
    ScopeService,
    PolicyService,
  ],
})
export class RbacModule {}
