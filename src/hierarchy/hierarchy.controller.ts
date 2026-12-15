import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { PageQuery } from '../contracts/common.js';
import {
  AsOfQuery,
  AssignmentCreateRequest,
  AssignmentEndRequest,
  FullTreeQuery,
  IntegrityCheckRequest,
  LevelCreateRequest,
  LevelUpdateRequest,
  NodeCreateRequest,
  NodeDeleteRequest,
  NodeListQuery,
  NodeMoveRequest,
  NodeUpdateRequest,
  RestructureRequest,
  TransferRequest,
  TraversalQuery,
  HierarchyTreeKey,
  UnplacedQuery,
  UserAssignmentsQuery,
} from '../contracts/hierarchy.js';
import { Auth, type AuthContext } from '../common/decorators/auth-context.js';
import { Idempotent, SkipDevice } from '../common/decorators/route-flags.js';
import { paged, paginated } from '../common/http/envelope.js';
import { parseOrThrow, uuidParam } from '../common/validation/parse.js';
import { ApiEnvelope, ApiZodBody } from '../openapi/api-docs.js';
import { RequireAnyPermission, RequirePermissions } from '../rbac/decorators.js';
import { PERM, TREE_ACTION_ANY } from '../rbac/permission-keys.js';
import { HierarchyService } from './hierarchy.service.js';
import { RestructureService } from './restructure.service.js';

const tree = (v: string) => parseOrThrow(HierarchyTreeKey, v, 'Unknown tree key');

/**
 * PHASE5_CONTRACT §7 — `/admin/hierarchy/*`. Reads hierarchy.node.view (node lists scoped by its data scope); node
 * writes hierarchy.node.manage. On the TERRITORY tree territory.node.view / territory.node.manage open the same reads /
 * node writes (§11, platform gates hierarchy.tree.<KEY>.<view|manage>): the decorators are the coarse any-of check, the
 * service resolves the tree's gate and uses the scope of the held key(s) of THAT tree; tree-less lists only return
 * the trees the caller may view. Unplaced people and restructure operations stay hierarchy.node.view. Levels hierarchy.level.manage; people hierarchy.assignment.manage; restructure and
 * the integrity check hierarchy.restructure.execute (organization-wide scope). Every write needs a reason and is
 * audited.
 */
@ApiTags('admin-hierarchy')
@ApiBearerAuth()
@Controller('admin/hierarchy')
@SkipDevice()
export class HierarchyController {
  constructor(
    private readonly h: HierarchyService,
    private readonly restructure: RestructureService,
  ) {}

  @Get('trees')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({ summary: 'Hierarchy trees with version, level / node counts and the plan level limit' })
  @ApiEnvelope('HierarchyTreeList')
  trees(@Auth() auth: AuthContext) {
    return this.h.listTrees(auth);
  }

  @Get('trees/:tree/levels')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({ summary: 'Live levels of a tree (order, 1-based position, settings, draft, counts)' })
  @ApiEnvelope('HierarchyLevelList')
  levels(@Auth() auth: AuthContext, @Param('tree') treeKey: string) {
    return this.h.listLevels(auth, tree(treeKey));
  }

  @Post('trees/:tree/levels')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.hierarchyLevelManage)
  @ApiOperation({
    summary:
      'Add a level at the bottom (409 HIERARCHY_LIMIT_EXCEEDED over the plan level limit). Other structural level ' +
      'changes only through restructure',
  })
  @ApiZodBody('HierarchyLevelCreateRequest')
  @ApiEnvelope('HierarchyLevel')
  createLevel(@Auth() auth: AuthContext, @Param('tree') treeKey: string, @Body() body: unknown) {
    return this.h.createLevel(auth, tree(treeKey), parseOrThrow(LevelCreateRequest, body));
  }

  @Patch('trees/:tree/levels/:id')
  @RequirePermissions(PERM.hierarchyLevelManage)
  @ApiOperation({
    summary:
      'Rename a level (labels apply at once) or change its settings: draft (validated, answer carries the impact ' +
      'preview) → publish: true (409 QUOTA_EXCEEDED when the settings would break a quota). version → 409',
  })
  @ApiZodBody('HierarchyLevelUpdateRequest')
  @ApiEnvelope('HierarchyLevelUpdateResponse')
  updateLevel(
    @Auth() auth: AuthContext,
    @Param('tree') treeKey: string,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    return this.h.updateLevel(auth, tree(treeKey), uuidParam(id), parseOrThrow(LevelUpdateRequest, body));
  }

  @Get('trees/:tree/nodes')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({ summary: 'Nodes (paged; parentId / root / levelId / status / search), within the caller scope' })
  @ApiQuery({ name: 'parentId', required: false })
  @ApiQuery({ name: 'root', required: false, enum: ['true', 'false'] })
  @ApiQuery({ name: 'levelId', required: false })
  @ApiQuery({ name: 'status', required: false, enum: ['ACTIVE', 'INACTIVE'] })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('HierarchyNodeList', { paginated: true })
  async nodes(@Auth() auth: AuthContext, @Param('tree') treeKey: string, @Query() query: unknown) {
    const q = parseOrThrow(NodeListQuery, query);
    const r = await this.h.listNodes(auth, tree(treeKey), q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('trees/:tree/full')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({
    summary:
      'Whole tree for the builder, keyset-paged by (level, id): cursor = nextCursor; levelId = one level only ' +
      '(lazy expand); asOf = structure on that date',
  })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiQuery({ name: 'levelId', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiEnvelope('HierarchyFullTree')
  full(@Auth() auth: AuthContext, @Param('tree') treeKey: string, @Query() query: unknown) {
    return this.h.fullTree(auth, tree(treeKey), parseOrThrow(FullTreeQuery, query));
  }

  @Get('trees/:tree/history')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({
    summary:
      'Tree version log, newest first (paged): action + params (i18n) + English summary. Non-organization-wide ' +
      'viewers see only rows about nodes / assignments in their scope',
  })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('HierarchyHistoryList', { paginated: true })
  async history(@Auth() auth: AuthContext, @Param('tree') treeKey: string, @Query() query: unknown) {
    const q = parseOrThrow(PageQuery, query);
    const r = await this.h.history(auth, tree(treeKey), q.page, q.pageSize);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Post('trees/:tree/restructure/preview')
  @HttpCode(200)
  @RequirePermissions(PERM.hierarchyRestructure)
  @ApiOperation({
    summary:
      'Impact preview of a restructure (nothing is changed); returns previewToken (15 min, bound to the tree ' +
      'version and this body)',
  })
  @ApiZodBody('HierarchyRestructureRequest')
  @ApiEnvelope('HierarchyRestructurePreview')
  preview(@Auth() auth: AuthContext, @Param('tree') treeKey: string, @Body() body: unknown) {
    return this.restructure.preview(auth, tree(treeKey), parseOrThrow(RestructureRequest, body));
  }

  @Post('trees/:tree/restructure/apply')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.hierarchyRestructure)
  @ApiOperation({
    summary:
      'Apply a previewed restructure in one transaction (same body + previewToken; 409 CONFLICT ' +
      "details.reason 'STALE_PREVIEW' when the tree changed or the token expired; 409 QUOTA_EXCEEDED)",
  })
  @ApiZodBody('HierarchyRestructureRequest')
  @ApiEnvelope('HierarchyRestructureOperation')
  apply(@Auth() auth: AuthContext, @Param('tree') treeKey: string, @Body() body: unknown) {
    return this.restructure.apply(auth, tree(treeKey), parseOrThrow(RestructureRequest, body));
  }

  @Post('trees/:tree/integrity-check')
  @HttpCode(200)
  @RequirePermissions(PERM.hierarchyRestructure)
  @ApiOperation({ summary: 'Support: closure / orphan integrity report; repair: true rebuilds the closure (reason)' })
  @ApiZodBody('HierarchyIntegrityCheckRequest')
  @ApiEnvelope('HierarchyIntegrityReport')
  integrity(@Auth() auth: AuthContext, @Param('tree') treeKey: string, @Body() body: unknown) {
    return this.h.integrity(auth, tree(treeKey), parseOrThrow(IntegrityCheckRequest, body ?? {}));
  }

  @Get('restructure-operations/:id')
  @RequirePermissions(PERM.hierarchyView)
  @ApiOperation({
    summary:
      'One restructure (APPLIED or FAILED; params, impact, actor, reason, duration). Organization-wide viewers only ' +
      '(404 otherwise)',
  })
  @ApiEnvelope('HierarchyRestructureOperation')
  operation(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.restructure.operation(auth, uuidParam(id));
  }

  @Get('nodes/:id')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({ summary: 'Node with breadcrumb (ancestors root first), child and assignment counts' })
  @ApiEnvelope('HierarchyNodeDetail')
  node(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.h.getNode(auth, uuidParam(id));
  }

  @Post('nodes')
  @HttpCode(200)
  @Idempotent()
  @RequireAnyPermission(...TREE_ACTION_ANY.manage)
  @ApiOperation({
    summary:
      'Create a node (level = the next level below the parent unless given; 409 QUOTA_EXCEEDED maxChildNodes; ' +
      '409 DUPLICATE code)',
  })
  @ApiZodBody('HierarchyNodeCreateRequest')
  @ApiEnvelope('HierarchyNodeDetail')
  createNode(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.h.createNode(auth, parseOrThrow(NodeCreateRequest, body));
  }

  @Patch('nodes/:id')
  @RequireAnyPermission(...TREE_ACTION_ANY.manage)
  @ApiOperation({ summary: 'Edit name, code, labels, metadata, status (INACTIVE only when empty). version → 409' })
  @ApiZodBody('HierarchyNodeUpdateRequest')
  @ApiEnvelope('HierarchyNodeDetail')
  updateNode(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.h.updateNode(auth, uuidParam(id), parseOrThrow(NodeUpdateRequest, body));
  }

  @Post('nodes/:id/move')
  @HttpCode(200)
  @RequireAnyPermission(...TREE_ACTION_ANY.manage)
  @ApiOperation({
    summary:
      'Re-parent a subtree (400 CYCLE, 409 INVALID_TRANSITION LEVEL_MISMATCH, 409 QUOTA_EXCEEDED); closure ' +
      'rewritten for the subtree only',
  })
  @ApiZodBody('HierarchyNodeMoveRequest')
  @ApiEnvelope('HierarchyNodeDetail')
  move(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.h.moveNode(auth, uuidParam(id), parseOrThrow(NodeMoveRequest, body));
  }

  @Delete('nodes/:id')
  @RequireAnyPermission(...TREE_ACTION_ANY.manage)
  @ApiOperation({ summary: 'Delete an empty leaf node (soft delete; history kept). Body { reason, version }' })
  @ApiZodBody('HierarchyNodeDeleteRequest')
  @ApiEnvelope('HierarchyNodeDeleted')
  deleteNode(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.h.deleteNode(auth, uuidParam(id), parseOrThrow(NodeDeleteRequest, body));
  }

  @Get('nodes/:id/descendants')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({
    summary:
      'Traversal down (depth = max distance; asOf = structure on that date), only nodes in the caller scope; ' +
      'keyset-paged: limit (default 2000, max 5000), cursor = pagination.nextCursor',
  })
  @ApiQuery({ name: 'depth', required: false })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiQuery({ name: 'limit', required: false })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiEnvelope('HierarchyNodeList', { paginated: true })
  async descendants(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    const r = await this.h.descendants(auth, uuidParam(id), parseOrThrow(TraversalQuery, query));
    return paginated(r.items, r.nextCursor, r.nextCursor !== null);
  }

  @Get('nodes/:id/ancestors')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({
    summary:
      'Traversal up, root first (asOf = structure on that date); only ancestors inside the caller scope (names ' +
      'of the others: breadcrumb of GET /nodes/:id)',
  })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiEnvelope('HierarchyNodeList')
  ancestors(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    return this.h.ancestors(auth, uuidParam(id), parseOrThrow(AsOfQuery, query));
  }

  @Get('nodes/:id/assignments')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({ summary: 'People on a node valid on asOf (default today)' })
  @ApiQuery({ name: 'asOf', required: false })
  @ApiEnvelope('HierarchyAssignmentList')
  nodeAssignments(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    return this.h.nodeAssignments(auth, uuidParam(id), parseOrThrow(AsOfQuery, query).asOf);
  }

  @Post('assignments')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.hierarchyAssign)
  @ApiOperation({
    summary:
      'Place a person on a node from effectiveFrom (default today; earlier needs org.hierarchy.backdate). A second ' +
      "primary in the same tree → 409 CONFLICT 'ALREADY_PLACED' (use transfer); 409 QUOTA_EXCEEDED",
  })
  @ApiZodBody('HierarchyAssignmentCreateRequest')
  @ApiEnvelope('HierarchyAssignment')
  createAssignment(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.h.createAssignment(auth, parseOrThrow(AssignmentCreateRequest, body));
  }

  @Post('assignments/:id/end')
  @HttpCode(200)
  @RequirePermissions(PERM.hierarchyAssign)
  @ApiOperation({ summary: 'End an open assignment (effectiveTo = last valid day, default yesterday). version → 409' })
  @ApiZodBody('HierarchyAssignmentEndRequest')
  @ApiEnvelope('HierarchyAssignment')
  endAssignment(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.h.endAssignment(auth, uuidParam(id), parseOrThrow(AssignmentEndRequest, body));
  }

  @Post('users/:id/transfer')
  @HttpCode(200)
  @Idempotent()
  @RequirePermissions(PERM.hierarchyAssign)
  @ApiOperation({
    summary:
      'Transfer: the open primary assignment of the tree ends the day before effectiveFrom, a new one starts ' +
      '(role kept unless given)',
  })
  @ApiZodBody('HierarchyTransferRequest')
  @ApiEnvelope('HierarchyTransferResult')
  transfer(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.h.transfer(auth, uuidParam(id), parseOrThrow(TransferRequest, body));
  }

  @Get('users/:id/assignments')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({ summary: 'Assignment history of a person (all trees or one), newest first' })
  @ApiQuery({ name: 'treeKey', required: false })
  @ApiEnvelope('HierarchyAssignmentList')
  userAssignments(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: unknown) {
    return this.h.userAssignments(auth, uuidParam(id), parseOrThrow(UserAssignmentsQuery, query).treeKey);
  }

  @Get('unplaced')
  @RequirePermissions(PERM.hierarchyView)
  @ApiOperation({ summary: 'People without a primary reporting-tree position today (paged, search)' })
  @ApiQuery({ name: 'search', required: false })
  @ApiQuery({ name: 'page', required: false })
  @ApiQuery({ name: 'pageSize', required: false })
  @ApiEnvelope('HierarchyUnplacedList', { paginated: true })
  async unplaced(@Auth() auth: AuthContext, @Query() query: unknown) {
    const q = parseOrThrow(UnplacedQuery, query);
    const r = await this.h.unplaced(auth, q);
    return paged(r.items, q.page, q.pageSize, r.total);
  }

  @Get('quotas/usage')
  @RequireAnyPermission(...TREE_ACTION_ANY.view)
  @ApiOperation({ summary: 'Per tree and level: nodes and people used vs quota limits (quota panel)' })
  @ApiEnvelope('HierarchyQuotaUsage')
  quotas(@Auth() auth: AuthContext) {
    return this.h.quotasUsage(auth);
  }
}
