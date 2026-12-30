import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { customerActiveSql } from '../../beats/beat-records.js';
import { RequestContext } from '../../common/context/request-context.js';
import { type IsoDay, todayIn } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { invalid } from '../../common/errors/app-error.js';
import type { FilterKind, FilterOptions, FilterOptionsQuery } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../../hierarchy/hierarchy-sql.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { seesAll, type Visible } from '../../rbac/scope.service.js';
import { FigureAccess } from '../kpi/figure-access.js';
import { KpiDefinitionsService } from '../kpi/kpi-definitions.service.js';
import { ReportAccess } from '../reports/report-access.js';
import { ReportDefinitions } from '../reports/report-definitions.js';
import { FIGURE_SURFACES, type SurfaceContext } from './figure-surfaces.js';

type Query = z.output<typeof FilterOptionsQuery>;
type Answer = z.output<typeof FilterOptions>;
type Option = { id: string; code: string | null; name: string; path: string | null; inactive: boolean };

const TREE_OF: Partial<Record<FilterKind, string>> = { NODE: REPORTING_TREE, TERRITORY_NODE: TERRITORY_TREE };
const SEPARATOR = ' / ';

/**
 * Names for the filters of a screen with figures (PHASE11_CONTRACT §8.2b): only what the figures of that screen accept,
 * by the same predicates (FigureAccess), never what a management screen would show.
 */
@Injectable()
export class FilterOptionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: FigureAccess,
    private readonly definitions: KpiDefinitionsService,
    private readonly reports: ReportDefinitions,
    private readonly reportAccess: ReportAccess,
  ) {}

  async options(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>, q: Query): Promise<Answer> {
    const surface = FIGURE_SURFACES[q.for];
    if (!surface) throw invalid('This screen has no filters yet', [{ path: 'for', code: 'NOT_ALLOWED' }]);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const t = await tx.tenant.findUniqueOrThrow({ where: { id: auth.tenantId }, select: { timezone: true } });
      const today = todayIn(t.timezone);
      const context: SurfaceContext = {
        tx,
        today,
        viewer: { permissions: authz.permissions, modules },
        surfaces: this.access.surfaces(authz.permissions),
        definitions: this.definitions,
        reports: this.reports,
        grantOf: (key) => this.access.scope.grantOf(key),
        authz,
        channel: RequestContext.get()?.channel === 'MOBILE' ? 'MOBILE' : 'WEB',
        kind: q.kind,
      };
      const opened = (await surface.sets(context, q.key)).map((s) => ('direct' in s ? s : { keys: s, direct: false }));
      const scopes = (direct: boolean) =>
        this.different(
          opened.filter((s) => s.direct === direct).map(({ keys }) => this.access.scope.visible(auth, keys, 'all')),
        );
      const [figures, cards] = [scopes(false), scopes(true)];
      if (q.includeInactive && ![...figures, ...cards].every((v) => seesAll(v)))
        throw invalid('People who left are only offered with the whole organization in scope', [
          { path: 'includeInactive', code: 'NOT_ALLOWED' },
        ]);
      const none = { available: false, items: [], page: q.page, hasMore: false };
      if (!(await surface.kinds(context, q.key)).includes(q.kind)) return none;
      const tree = TREE_OF[q.kind];
      const opens = (v: Visible) => !tree || this.opensTree(v, tree);
      const open = figures.filter(opens);
      const able = [...cards.filter(opens), ...(await this.access.takesFilters(tx, auth, open, today))];
      if (!able.length) return none;
      const rows = await this.rows(tx, q, able, today);
      // the ids of a choice are answered completely: at most 50, never a page
      const size = q.ids ? rows.length : q.pageSize;
      return {
        available: true,
        items: rows.slice(0, size).map((r) => ({
          id: r.id,
          code: r.code,
          name: r.name,
          ...(r.path ? { path: r.path } : {}),
          ...(r.inactive ? { inactive: true as const } : {}),
        })),
        page: q.page,
        hasMore: rows.length > size,
      };
    });
  }

  /** Many figures share their keys and scopes: each scope is asked once. */
  private different(list: Visible[]): Visible[] {
    return [...new Map(list.map((v) => [JSON.stringify(v.grants), v])).values()];
  }

  /** Can this scope ever open a node of the tree? */
  private opensTree(v: Visible, tree: string): boolean {
    return v.grants.every(
      (g) => g.scope === 'ORG' || (g.scope !== 'OWN' && this.access.scope.treeOf(g.scope) === tree),
    );
  }

  private rows(tx: Tx, q: Query, visible: Visible[], today: IsoDay): Promise<Option[]> {
    const any = (one: (v: Visible) => Prisma.Sql) => Prisma.sql`(${Prisma.join(visible.map(one), ' OR ')})`;
    const like = q.q ? `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const ids = q.ids ?? null;
    /** `ids` instead of search and page */
    const wanted = (id: Prisma.Sql, texts: Prisma.Sql[]) => {
      if (ids) return Prisma.sql`${id} = ANY(${ids}::uuid[])`;
      if (!like) return Prisma.sql`TRUE`;
      const hits = texts.map((x) => Prisma.sql`${x} ILIKE ${like}`);
      return Prisma.sql`(${Prisma.join(hits, ' OR ')})`;
    };
    const page = ids ? Prisma.empty : Prisma.sql`LIMIT ${q.pageSize + 1} OFFSET ${(q.page - 1) * q.pageSize}`;
    const nodeOpen = (tree: string, alias: string) => {
      const n = Prisma.raw(alias);
      return any(
        (v) =>
          Prisma.sql`(${n}.deleted_at IS NULL AND ${this.access.scope.figureNodeSql(v, tree, Prisma.sql`${n}.id`, today)})`,
      );
    };

    const tree = TREE_OF[q.kind];
    if (tree)
      return tx.$queryRaw<Option[]>`
        SELECT n.id::text AS id, n.code, n.name, FALSE AS inactive,
               (SELECT string_agg(a.name, ${SEPARATOR} ORDER BY c.depth DESC)
                  FROM hierarchy_closure c JOIN hierarchy_nodes a ON a.id = c.ancestor_id
                 WHERE c.tree_key = ${tree} AND c.descendant_id = n.id AND c.depth > 0 AND ${nodeOpen(tree, 'a')}) AS path
          FROM hierarchy_nodes n
         WHERE ${any((v) => this.access.nodeSql(v, tree, today))}
           AND ${wanted(Prisma.sql`n.id`, [Prisma.sql`n.name`, Prisma.sql`n.code`])}
         ORDER BY (SELECT array_agg(a.name || chr(1) || a.id::text ORDER BY c.depth DESC)
                     FROM hierarchy_closure c JOIN hierarchy_nodes a ON a.id = c.ancestor_id
                    WHERE c.tree_key = ${tree} AND c.descendant_id = n.id) ${page}`;
    if (q.kind === 'TEAM')
      return tx.$queryRaw<Option[]>`
        SELECT t.id::text AS id, t.code, t.name, FALSE AS inactive, NULL AS path FROM teams t
         WHERE ${any((v) => this.access.teamSql(v, today))}
           AND ${wanted(Prisma.sql`t.id`, [Prisma.sql`t.name`, Prisma.sql`t.code`])}
         ORDER BY t.name, t.id ${page}`;
    if (q.kind === 'EMPLOYEE')
      return tx.$queryRaw<Option[]>`
        SELECT u.id::text AS id, u.employee_code AS code, u.full_name AS name, u.status <> 'ACTIVE' AS inactive,
               (SELECT n.name FROM node_user_assignments pa JOIN hierarchy_nodes n ON n.id = pa.node_id
                 WHERE pa.user_id = u.id AND pa.tree_key = ${REPORTING_TREE} AND pa.is_primary AND ${validOn('pa', today)}
                   AND ${nodeOpen(REPORTING_TREE, 'n')}
                 ORDER BY pa.effective_from DESC, pa.created_at DESC LIMIT 1) AS path
          FROM users u
         WHERE ${any((v) => this.access.personSql(v, today))}
           ${ids || q.includeInactive ? Prisma.empty : Prisma.sql`AND u.status = 'ACTIVE'`}
           AND ${wanted(Prisma.sql`u.id`, [Prisma.sql`u.full_name`, Prisma.sql`u.employee_code`])}
         ORDER BY u.full_name, u.id ${page}`;
    if (q.kind === 'BEAT')
      return tx.$queryRaw<Option[]>`
        SELECT b.id::text AS id, b.code, b.name, NOT b.active AS inactive,
               (SELECT n.name FROM hierarchy_nodes n WHERE n.id = b.territory_node_id AND ${nodeOpen(TERRITORY_TREE, 'n')}) AS path
          FROM beats b
         WHERE ${any((v) => this.reportAccess.beat(v, 'b', today))}
           ${ids || q.includeInactive ? Prisma.empty : Prisma.sql`AND b.active`}
           AND ${wanted(Prisma.sql`b.id`, [Prisma.sql`b.name`, Prisma.sql`b.code`])}
         ORDER BY b.name, b.id ${page}`;
    return tx.$queryRaw<Option[]>`
      SELECT c.id::text AS id, c.code, c.name, NOT ${customerActiveSql(Prisma.sql`c`)} AS inactive,
             (SELECT n.name FROM hierarchy_nodes n WHERE n.id = c.territory_node_id AND ${nodeOpen(TERRITORY_TREE, 'n')}) AS path
        FROM customers c
       WHERE ${any((v) => this.reportAccess.choice(v, 'c'))}
         ${ids || q.includeInactive ? Prisma.empty : Prisma.sql`AND ${customerActiveSql(Prisma.sql`c`)}`}
         AND ${wanted(Prisma.sql`c.id`, [Prisma.sql`c.name`, Prisma.sql`c.code`])}
       ORDER BY c.name, c.id ${page}`;
  }
}
