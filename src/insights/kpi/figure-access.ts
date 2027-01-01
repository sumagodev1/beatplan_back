import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { IsoDay } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import type { FigureFilters, FigureSubject } from '../../contracts/insights.js';
import { Prisma } from '../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE, validOn } from '../../hierarchy/hierarchy-sql.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { withoutNestedLoops } from '../../prisma/without-nested-loops.js';
import { PERM } from '../../rbac/permission-keys.js';
import { ScopeService, seesAll, type Visible } from '../../rbac/scope.service.js';
import { compareGrants, isSubtree } from '../../rbac/scope.js';
import { andAll } from './figure-math.js';
import type { DepthLimit, Filters, Subject } from './figure-reader.js';

/** Screens that show figures: at least one of these keys is needed, except for one's own figures (§8.2). */
export const SURFACE_KEYS: readonly string[] = [PERM.dashboardOrgView, PERM.dashboardTeamView, PERM.reportStandardView];
/** Trees whose places the facts hold. */
const TREES: readonly string[] = [REPORTING_TREE, TERRITORY_TREE];

export type SubjectInput = z.output<typeof FigureSubject>;
export type FilterInput = z.output<typeof FigureFilters>;
export type NamedSubject = {
  subject: Subject;
  view: { kind: 'ORG' | 'NODE' | 'USER' | 'ME'; id?: string; code?: string; name?: string };
  /** The caller's own figures: no key and no scope is needed (§2.8) */
  own: boolean;
};
/** How one set of keys opens the subject: the grants, and the depth that a node figure is limited to. */
export type Opening = { visible: Visible; limit: DepthLimit | null };

const notFound = () => new AppError('NOT_FOUND', 'Not found');

/** Who may ask for which figure (PHASE11_CONTRACT §2.8, §8.2a "Scope with several keys", §8.3). */
@Injectable()
export class FigureAccess {
  constructor(readonly scope: ScopeService) {}

  /** The surface keys the caller holds, the widest scope first. */
  surfaces(permissions: { has(key: string): boolean }): string[] {
    return SURFACE_KEYS.filter((k) => permissions.has(k)).sort((a, b) =>
      compareGrants(this.scope.grantOf(b), this.scope.grantOf(a)),
    );
  }

  /** The subject with its names; an id that does not exist, or a removed node, is 404 for everybody. */
  async subject(tx: Tx, auth: AuthContext, s: SubjectInput): Promise<NamedSubject> {
    if (s.kind === 'ORG') return { subject: { kind: 'ORG' }, view: { kind: 'ORG' }, own: false };
    if (s.kind === 'NODE') {
      const n = await this.node(tx, s.id);
      if (!n) throw notFound();
      return {
        subject: { kind: 'NODE', id: s.id, treeKey: n.treeKey },
        view: { kind: 'NODE', id: s.id, code: n.code, name: n.name },
        own: false,
      };
    }
    const id = s.kind === 'ME' ? auth.userId : s.id;
    const u = await tx.user.findUnique({ where: { id }, select: { employeeCode: true, name: true } });
    if (!u) throw notFound();
    return {
      subject: { kind: 'USER', id },
      view: { kind: s.kind, id, ...(u.employeeCode ? { code: u.employeeCode } : {}), name: u.name },
      own: id === auth.userId,
    };
  }

  /**
   * Without a subject in the request, in this order (§8.2a v2.5): the organization, my node of the reporting tree, my node
   * of the territory tree, myself. The first one that is open for a held surface key and an asked figure is used.
   */
  async candidates(tx: Tx, auth: AuthContext, surfaces: readonly string[], today: IsoDay): Promise<SubjectInput[]> {
    const scopes = new Set(surfaces.map((k) => this.scope.grantOf(k).scope));
    const out: SubjectInput[] = scopes.has('ORG') ? [{ kind: 'ORG' }] : [];
    // also when the screen is open for everybody: a figure's own key may reach only my node
    if ([...scopes].some((x) => x !== 'OWN'))
      for (const tree of TREES) {
        const id = await this.myNode(tx, auth, tree, today);
        if (id) out.push({ kind: 'NODE', id });
      }
    return [...out, { kind: 'ME' }];
  }

  async node(tx: Tx, id: string) {
    const n = await tx.hierarchyNode.findUnique({
      where: { id },
      select: { treeKey: true, code: true, name: true, deletedAt: true },
    });
    return n && !n.deletedAt && TREES.includes(n.treeKey) ? n : null;
  }

  /**
   * Filters narrow a node or the organization; a person's figures are complete (§8.2a). The error is returned, not
   * thrown: first comes whether the caller may know this person at all (§8.3).
   */
  filters(input: FilterInput | undefined, s: NamedSubject): { filters: Filters; error: AppError | null } {
    const filters = Object.fromEntries(Object.entries(input ?? {}).filter(([, v]) => v !== undefined)) as Filters;
    const given = Object.keys(filters);
    const error =
      given.length && s.subject.kind === 'USER'
        ? invalid(
            'A person’s figures cannot be filtered',
            given.map((k) => ({ path: `filters.${k}`, code: 'NOT_ALLOWED' })),
          )
        : null;
    return { filters, error };
  }

  /**
   * The scopes of figures that can be filtered at all, with the subject of a screen that names none: not when only the
   * caller's own figures are open, or when no node is open for all keys: a filter would always be refused.
   */
  async takesFilters(tx: Tx, auth: AuthContext, list: readonly Visible[], today: IsoDay): Promise<Visible[]> {
    if (list.every(seesAll)) return [...list];
    const mine: { kind: 'NODE'; id: string; treeKey: string }[] = [];
    for (const treeKey of TREES) {
      const id = await this.myNode(tx, auth, treeKey, today);
      if (id) mine.push({ kind: 'NODE', id, treeKey });
    }
    const out: Visible[] = [];
    for (const v of list) {
      let ok = seesAll(v);
      for (const n of mine) ok ||= await this.covers(tx, v, n, {}, today);
      if (ok) out.push(v);
    }
    return out;
  }

  private async myNode(tx: Tx, auth: AuthContext, tree: string, today: IsoDay): Promise<string | null> {
    const [a] = await tx.$queryRaw<{ id: string }[]>`
      SELECT a.node_id::text AS id FROM node_user_assignments a
       WHERE a.user_id = ${auth.userId}::uuid AND a.tree_key = ${tree} AND a.is_primary AND ${validOn('a', today)}
       ORDER BY a.effective_from DESC, a.created_at DESC LIMIT 1`;
    return a?.id ?? null;
  }

  /**
   * The opening of the subject and every filter for a figure that needs `requires`, through any held surface key: one of
   * them AND every key of the figure must cover all ids. Null = not in the caller's scope.
   */
  async open(
    tx: Tx,
    auth: AuthContext,
    surfaces: readonly string[],
    requires: readonly string[] | null,
    s: NamedSubject,
    filters: Filters,
    today: IsoDay,
    standIn: readonly string[] | null = null,
  ): Promise<Opening | null> {
    if (s.own) return { visible: { actorId: auth.userId, grants: [{ scope: 'OWN', maxDepth: null }] }, limit: null };
    let best: Opening | null = null;
    for (const visible of this.ways(auth, surfaces, requires, standIn)) {
      if (!(await this.covers(tx, visible, s.subject, filters, today))) continue;
      const limit = this.limitOf(visible, s.subject);
      if (!limit) return { visible, limit };
      if (!best?.limit || limit.maxDepth > best.limit.maxDepth) best = { visible, limit };
    }
    return best;
  }

  /**
   * The ways in: each surface with every key of the figure (`requires`, null = the caller lacks one of them), and the
   * complete set `standIn` that a report allows in their place, each in its own scope. With both, one that sees the
   * whole organization comes first.
   */
  private ways(
    auth: AuthContext,
    surfaces: readonly string[],
    requires: readonly string[] | null,
    standIn: readonly string[] | null,
  ): Visible[] {
    const own = requires ? surfaces.map((surface) => this.scope.visible(auth, [surface, ...requires], 'all')) : [];
    if (!standIn) return own;
    const all = [...own, this.scope.visible(auth, standIn, 'all')];
    return [...all.filter(seesAll), ...all.filter((v) => !seesAll(v))];
  }

  /**
   * `open` for many people, or many nodes of one tree, at once: the same opening for each id as one by one (without
   * filters). An id that does not exist, or a removed node, is open to nobody. The caller's own figures (`own`) follow
   * another rule and are not asked for here.
   */
  async openMany(
    tx: Tx,
    auth: AuthContext,
    surfaces: readonly string[],
    requires: readonly string[] | null,
    of: { kind: 'USER' } | { kind: 'NODE'; treeKey: string },
    ids: readonly string[],
    today: IsoDay,
    standIn: readonly string[] | null = null,
  ): Promise<Map<string, Opening | null>> {
    const out = new Map<string, Opening | null>(ids.map((id) => [id, null]));
    const table = Prisma.raw(of.kind === 'NODE' ? 'hierarchy_nodes' : 'users');
    const there =
      of.kind === 'NODE' ? Prisma.sql`x.tree_key = ${of.treeKey} AND x.deleted_at IS NULL` : Prisma.sql`TRUE`;
    for (const visible of this.ways(auth, surfaces, requires, standIn)) {
      const id = Prisma.sql`x.id`;
      const open =
        of.kind === 'NODE'
          ? this.scope.figureNodeSql(visible, of.treeKey, id, today)
          : this.scope.figureUserSql(visible, id, today);
      const ask = () => tx.$queryRaw<{ id: string }[]>`
        SELECT x.id::text AS id FROM ${table} x
         WHERE x.id = ANY(${[...out.keys()]}::uuid[]) AND ${there} AND (${open}) IS TRUE`;
      // everybody in the scope is found first: of an organization that the statistics do not know yet row by row, 6 s for
      // 20 000 people. Who sees everything asks for no scope
      const rows = await (seesAll(visible) ? ask() : withoutNestedLoops(tx, ask));
      const limit = this.limitOf(visible, of.kind === 'NODE' ? { ...of, id: '' } : { kind: 'USER', id: '' });
      // one object for everybody it opens: who has the same ways in is then known without comparing them
      const opening: Opening = { visible, limit };
      for (const r of rows) {
        const best = out.get(r.id);
        // as in `open`: the first way in without a depth, else the deepest
        if (!best || (best.limit && (!limit || limit.maxDepth > best.limit.maxDepth))) out.set(r.id, opening);
      }
    }
    return out;
  }

  private limitOf(v: Visible, s: Subject): DepthLimit | null {
    if (s.kind !== 'NODE') return null;
    const depths = v.grants.flatMap((g) => (isSubtree(g.scope) && g.maxDepth != null ? [g.maxDepth] : []));
    return depths.length ? { treeKey: s.treeKey, actorId: v.actorId, maxDepth: Math.min(...depths) } : null;
  }

  /** Are the subject and every filter in this scope? */
  async covers(tx: Tx, v: Visible, s: Subject | null, f: Filters, today: IsoDay): Promise<boolean> {
    const parts = this.filterParts(v, f, today);
    if (s?.kind === 'ORG') {
      if (!seesAll(v)) return false;
    } else if (s?.kind === 'NODE') parts.push(this.scope.figureNodeSql(v, s.treeKey, Prisma.sql`${s.id}::uuid`, today));
    else if (s) parts.push(this.scope.figureUserSql(v, Prisma.sql`${s.id}::uuid`, today));
    return this.all(tx, parts);
  }

  /** Every filter is inside the scope: also for cards and lists that are no figure of a subject (§3.3). */
  filtersOpen(tx: Tx, v: Visible, f: Filters & { customerId?: string }, today: IsoDay): Promise<boolean> {
    const parts = this.filterParts(v, f, today);
    if (f.customerId)
      parts.push(
        Prisma.sql`EXISTS (SELECT 1 FROM customers c WHERE c.id = ${f.customerId}::uuid AND ${this.customerSql(v)})`,
      );
    return this.all(tx, parts);
  }

  private filterParts(v: Visible, f: Filters, today: IsoDay): Prisma.Sql[] {
    const parts: Prisma.Sql[] = [];
    if (f.nodeId) parts.push(this.nodeOffered(v, REPORTING_TREE, f.nodeId, today));
    if (f.territoryNodeId) parts.push(this.nodeOffered(v, TERRITORY_TREE, f.territoryNodeId, today));
    if (f.teamId)
      parts.push(
        Prisma.sql`EXISTS (SELECT 1 FROM teams t WHERE t.id = ${f.teamId}::uuid AND ${this.teamSql(v, today)})`,
      );
    if (f.userId)
      parts.push(
        Prisma.sql`EXISTS (SELECT 1 FROM users u WHERE u.id = ${f.userId}::uuid AND ${this.personSql(v, today)})`,
      );
    return parts;
  }

  private async all(tx: Tx, parts: Prisma.Sql[]): Promise<boolean> {
    if (!parts.length) return true;
    const [r] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT (${andAll(parts)}) AS ok`;
    return r?.ok === true;
  }

  /** Would the filter options of a screen with this opening offer every one of these ids? (reports, §8.2b) */
  offers(tx: Tx, v: Visible, f: Filters, today: IsoDay): Promise<boolean> {
    return this.covers(tx, v, null, f, today);
  }

  private nodeOffered(v: Visible, treeKey: string, id: string, today: IsoDay): Prisma.Sql {
    return Prisma.sql`EXISTS (SELECT 1 FROM hierarchy_nodes n WHERE n.id = ${id}::uuid AND ${this.nodeSql(v, treeKey, today)})`;
  }

  // what a picker offers is what a filter accepts (§8.2b): the same predicates

  /** Node `n` can be chosen. */
  nodeSql(v: Visible, treeKey: string, today: IsoDay): Prisma.Sql {
    return Prisma.sql`(n.tree_key = ${treeKey} AND n.deleted_at IS NULL
      AND ${this.scope.figureNodeSql(v, treeKey, Prisma.sql`n.id`, today)})`;
  }

  /** Person `u` can be chosen: active and in scope; people who left only by a caller who sees the organization. */
  personSql(v: Visible, today: IsoDay): Prisma.Sql {
    const open = this.scope.figureUserSql(v, Prisma.sql`u.id`, today);
    return seesAll(v) ? open : Prisma.sql`(u.status = 'ACTIVE' AND ${open})`;
  }

  /** Customer `c` can be chosen. */
  customerSql(v: Visible): Prisma.Sql {
    return Prisma.sql`(c.deleted_at IS NULL AND ${this.scope.customerSql(v, 'c')})`;
  }

  /** Team `t` can be chosen: it has an active member today who can be chosen. */
  teamSql(v: Visible, today: IsoDay): Prisma.Sql {
    return Prisma.sql`(t.deleted_at IS NULL AND EXISTS (
      SELECT 1 FROM team_memberships tm JOIN users u ON u.id = tm.user_id
       WHERE tm.team_id = t.id AND ${validOn('tm', today)} AND u.status = 'ACTIVE' AND ${this.personSql(v, today)}))`;
  }
}
