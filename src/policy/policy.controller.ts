import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PolicyWriteRequest } from '../contracts/policy.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { SkipDevice } from '../common/decorators/route-flags.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { RequirePermissions } from '../rbac/decorators.js';
import { PERM } from '../rbac/permission-keys.js';
import { PolicyService } from './policy.service.js';

/** PHASE4_CONTRACT §6 — reads org.profile.view, writes org.policy.manage. */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@SkipDevice()
export class PolicyController {
  constructor(private readonly policies: PolicyService) {}

  @Get('policies')
  @RequirePermissions(PERM.orgProfileView)
  @ApiOperation({
    summary:
      'Organization policy: own values (partial), effective (with platform defaults) + sources, field definitions ' +
      '(kind, bounds, options, default, labels) and version (= config version, send it back on PUT)',
  })
  @ApiEnvelope('OrgPolicyResponse')
  getOrg(@Auth() auth: AuthContext) {
    return this.policies.getOrg(auth);
  }

  @Put('policies')
  @RequirePermissions(PERM.orgPolicyManage)
  @ApiOperation({
    summary:
      'Replace the organization values (paths not sent → platform default). 400 with paths; stale version → 409 ' +
      'VERSION_CONFLICT; bumps config_version',
  })
  @ApiZodBody('PolicyWriteRequest')
  @ApiEnvelope('OrgPolicyResponse')
  putOrg(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.policies.putOrg(auth, parseOrThrow(PolicyWriteRequest, body));
  }

  @Get('roles/:id/policy-overrides')
  @RequirePermissions(PERM.orgProfileView)
  @ApiOperation({ summary: 'Partial policy override of a role (version 0 = none yet)' })
  @ApiEnvelope('PolicyOverrideResponse')
  getRole(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.policies.getRole(auth, uuidParam(id));
  }

  @Put('roles/:id/policy-overrides')
  @RequirePermissions(PERM.orgPolicyManage)
  @ApiOperation({
    summary: 'Replace a role override ({} clears it). Multiple roles: highest policyPriority wins per path',
  })
  @ApiZodBody('PolicyWriteRequest')
  @ApiEnvelope('PolicyOverrideResponse')
  putRole(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.policies.putRole(auth, uuidParam(id), parseOrThrow(PolicyWriteRequest, body));
  }

  @Get('users/:id/policy-overrides')
  @RequirePermissions(PERM.orgProfileView)
  @ApiOperation({ summary: 'Partial policy override of an employee (scoped; version 0 = none yet)' })
  @ApiEnvelope('PolicyOverrideResponse')
  getUser(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.policies.getUser(auth, uuidParam(id));
  }

  @Put('users/:id/policy-overrides')
  @RequirePermissions(PERM.orgPolicyManage)
  @ApiOperation({ summary: 'Replace an employee override ({} clears it); scoped (out of scope → 404)' })
  @ApiZodBody('PolicyWriteRequest')
  @ApiEnvelope('PolicyOverrideResponse')
  putUser(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.policies.putUser(auth, uuidParam(id), parseOrThrow(PolicyWriteRequest, body));
  }

  @Get('users/:id/effective-policy')
  @RequirePermissions(PERM.orgProfileView)
  @ApiOperation({
    summary: "Effective policy of an employee + per-path source: 'DEFAULT' | 'ORG' | 'ROLE:<key>' | 'USER'",
  })
  @ApiEnvelope('EffectivePolicyResponse')
  effective(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.policies.effective(auth, uuidParam(id));
  }
}
