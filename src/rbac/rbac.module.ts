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
import { GatesService } from './gates.service.js';
import { DisclosureService } from './disclosure.service.js';
import { RoleChannelsService } from './role-channels.service.js';
import { NavigationController } from './navigation.controller.js';
import { NavigationService } from './navigation.service.js';
import { PolicyController } from '../policy/policy.controller.js';
import { PolicyService } from '../policy/policy.service.js';
import { PositionAccess } from './position-access.js';

/** RBAC engine (Phase 4): permission catalogue, roles, authorization, data scope, policies, navigation. */
@Global()
@Module({
  controllers: [PermissionsController, RolesController, PolicyController, NavigationController],
  providers: [
    PermissionCatalogueService,
    PermissionsService,
    AuthzService,
    RolesService,
    RolePolicyReader,
    PermissionGuard,
    ScopeService,
    PolicyService,
    NavigationService,
    GatesService,
    RoleChannelsService,
    DisclosureService,
    PositionAccess,
  ],
  exports: [
    PermissionCatalogueService,
    PermissionsService,
    AuthzService,
    RolesService,
    RolePolicyReader,
    ScopeService,
    PolicyService,
    NavigationService,
    GatesService,
    RoleChannelsService,
    DisclosureService,
    PositionAccess,
  ],
})
export class RbacModule {}
