import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { type IsoDay, todayIn } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, invalid } from '../../common/errors/app-error.js';
import type { MapAnswer, MapQuery } from '../../contracts/insights.js';
import { BeatsService } from '../../beats/beats.service.js';
import { RequestContext } from '../../common/context/request-context.js';
import { OrgSetupService } from '../../org-setup/org-setup.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import { TERRITORY_TREE } from '../../hierarchy/hierarchy-sql.js';
import { countedItemSql, livePlanKeys, plannedOnceSql } from '../../planning/kpi-engine.js';
import { masterValues } from '../../planning/planning-masters.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import { ScopeService, type Visible } from '../../rbac/scope.service.js';
import { TrackingAdminService } from '../../tracking/tracking-admin.service.js';
import { FigureAccess } from '../kpi/figure-access.js';
import { FiguresService } from '../kpi/figures.service.js';
import { nodesBelow } from '../kpi/figure-reader.js';
import { MAP_LAYER_ACCESS, type MapLayerKey } from './map-layers.js';
import { missedExceptionSql, pendingOrMissedSql } from '../../planning/plan-item-states.js';

type Query = z.output<typeof MapQuery>;
type Answer = z.output<typeof MapAnswer>;
type LayerOut = Answer['layers'][number];
type Box = { minLat: number; minLng: number; maxLat: number; maxLng: number };
type Reason = 'PERMISSION' | 'MODULE' | 'SCOPE';
type LinkKind = 'CUSTOMER' | 'VISIT' | 'PLAN_ITEM' | 'TERRITORY' | 'BEAT' | 'GEOFENCE';
/** Who the map is narrowed to: a person, a node of one tree, or everybody in scope. */
/** What the map is about; `nodes` = the node and all below it on the day of the map. */
type Of =
  | { kind: 'ALL' }
  | { kind: 'USER'; id: string }
  | { kind: 'NODE'; id: string; treeKey: string; nodes: readonly string[] };
type PointRow = {
  id: string;
  lat: number | null;
  lng: number | null;
  title: string | null;
  state: string | null;
  at: 'CHECK_IN' | 'CUSTOMER' | null;
  user_id: string | null;
  /** labels of the state, where the organization names it (workflow state of a visit) */
  label: Record<string, string> | null;
};
type Cluster = { lat: number; lng: number; count: number; people: string[] | null };

/** Above this many objects in the box a point layer comes as grid clusters (§7.2). */
export const MAP_MAX_POINTS = 2000;
/** Objects without a position named for the list beside the map. */
export const MAP_WITHOUT_POSITION_ITEMS = 200;
/** Cells per side of the cluster grid: 44 × 44 = 1 936, so clusters are never more than MAP_MAX_POINTS. */
const GRID = 44;
/** Stops of one beat drawn at most; a beat with more comes with the first ones and `truncated` on the layer. */
export const MAP_BEAT_MAX_STOPS = 200;
/**
 * The access log (§2.8b) of the map: a caller who looks at the same day again within this window adds a row only for
 * people not logged yet (the coordinator's decision, P11-B9-8) — who looked at whom and when stays answerable.
 */
export const MAP_ACCESS_LOG_WINDOW_MS = 10 * 60_000;

/**
 * The map (PHASE11_CONTRACT §7.2): each layer with its own view key, module and scope; points up to 2 000 in the box,
 * above that grid clusters; shapes of territories and geofences; beats as their customers in order. A completed visit
 * is drawn at its check-in position only where the §2.8b rule (FiguresService.whoCounts) opens the person's location
 * data, else at its customer — `at: 'CUSTOMER'` also when there was no check-in position at all, so it never tells which
 * (P11-B9-3). Check-in positions of other people shown in an answer are written to the location access log.
 * Google Roads is not used here (P11-MAP7).
 */
@Injectable()
export class MapService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly access: FigureAccess,
    private readonly figures: FiguresService,
    private readonly beats: BeatsService,
    private readonly tracking: TrackingAdminService,
    private readonly org: OrgSetupService,
  ) {}

  async map(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>, q: Query): Promise<Answer> {
    if (q.nodeId && q.userId) throw invalid('Choose a node or a person', [{ path: 'userId', code: 'NOT_ALLOWED' }]);
    const box = q.bbox ? this.box(q.bbox) : null;
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const s = await this.org.settingsOf(tx, auth.tenantId);
      const me = await tx.user.findUnique({ where: { id: auth.userId }, select: { language: true } });
      // as the figures (and so the calendar): the caller's language, else the organization's
      const language = me?.language ?? s.defaultLanguage;
      const today = todayIn(s.timezone);
      const date = q.date ?? today;
      const omitted: { layer: MapLayerKey; reason: Reason }[] = [];
      // review S1: module and key first, the id only then — a caller without any layer's key learns nothing about it
      const held: MapLayerKey[] = [];
      for (const layer of q.layers) {
        const { key, module } = MAP_LAYER_ACCESS[layer];
        if (module && !modules.has(module)) omitted.push({ layer, reason: 'MODULE' });
        else if (!authz.permissions.has(key)) omitted.push({ layer, reason: 'PERMISSION' });
        else held.push(layer);
      }
      let of: Of = { kind: 'ALL' };
      if (held.length && q.nodeId) {
        const n = await this.access.node(tx, q.nodeId);
        if (!n) throw new AppError('NOT_FOUND', 'Not found');
        const nodes = await nodesBelow(tx, n.treeKey, q.nodeId, date);
        of = { kind: 'NODE', id: q.nodeId, treeKey: n.treeKey, nodes };
      } else if (held.length && q.userId) {
        const u = await tx.user.findUnique({ where: { id: q.userId }, select: { id: true } });
        if (!u) throw new AppError('NOT_FOUND', 'Not found');
        of = { kind: 'USER', id: q.userId };
      }
      const layers: LayerOut[] = [];
      const shownCheckIns = new Set<string>();
      for (const layer of held) {
        const v = this.scope.visible(auth, MAP_LAYER_ACCESS[layer].key);
        if (!(await this.opens(tx, v, of, today))) {
          omitted.push({ layer, reason: 'SCOPE' });
          continue;
        }
        const ctx = { tx, auth, authz, modules, v, of, box, date, today, language, shownCheckIns };
        layers.push(await this.layer(layer, ctx));
      }
      omitted.sort((a, b) => q.layers.indexOf(a.layer) - q.layers.indexOf(b.layer));
      if (q.layers.length && !layers.length && omitted.some((o) => o.reason === 'SCOPE'))
        throw new AppError('NOT_FOUND', 'Not found');
      // §2.8b: every look at other people's positions is logged; within the window only people not logged yet
      const people = await this.notLoggedYet(
        tx,
        auth,
        date,
        [...shownCheckIns].filter((u) => u !== auth.userId),
      );
      if (people.length)
        await this.tracking.access(
          tx,
          auth,
          'VISIT_DETAIL',
          people.length === 1 ? people[0]! : null,
          { from: date, to: date },
          people.length,
          // always the list, also for one person: that marks a row of the map (P11-B9-8), the opening of one visit
          // writes none
          people,
        );
      return { date, bbox: box, omitted, layers };
    });
  }

  /**
   * Of `people`, those whose positions of `date` this caller has not been logged looking at on the map within the window,
   * from the same address and channel (P11-B9-8). Only rows of the map count (they always carry the list of people); the
   * opening of a single visit is no "already logged".
   */
  private async notLoggedYet(tx: Tx, auth: AuthContext, date: IsoDay, people: string[]): Promise<string[]> {
    if (!people.length) return people;
    const since = new Date(Date.now() - MAP_ACCESS_LOG_WINDOW_MS);
    const c = RequestContext.get();
    const logged = await tx.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT x::text AS id
        FROM location_access_audit a, unnest(a.subject_user_ids) x
       WHERE a.tenant_id = ${auth.tenantId}::uuid AND a.at >= ${since} AND a.actor_user_id = ${auth.userId}::uuid
         AND a.kind = 'VISIT_DETAIL' AND a.range_from = ${date}::date AND a.range_to = ${date}::date
         AND cardinality(a.subject_user_ids) > 0
         AND a.ip IS NOT DISTINCT FROM ${c?.ip ?? null}::text AND a.channel IS NOT DISTINCT FROM ${c?.channel ?? null}::text
         AND x = ANY(${people}::uuid[])`;
    const seen = new Set(logged.map((r) => r.id));
    return people.filter((u) => !seen.has(u));
  }

  private box(raw: string): Box {
    const [minLng, minLat, maxLng, maxLat] = raw.split(',').map(Number) as [number, number, number, number];
    const bad = (path: string) => invalid('The map box is not valid', [{ path, code: 'OUT_OF_RANGE' }]);
    if (minLat < -90 || maxLat > 90 || minLat > maxLat) throw bad('bbox');
    if (minLng < -180 || maxLng > 180 || minLng > maxLng) throw bad('bbox');
    return { minLat, minLng, maxLat, maxLng };
  }

  /**
   * Is the node or person of the map open with this layer's key? The rules of the figures and of the filter options
   * (§8.2b "exactly when", review S2): a node only of the tree of a subtree scope, a person by figureUserSql.
   */
  private async opens(tx: Tx, v: Visible, of: Of, today: IsoDay): Promise<boolean> {
    if (of.kind === 'ALL') return true;
    const ok =
      of.kind === 'NODE'
        ? this.scope.figureNodeSql(v, of.treeKey, Prisma.sql`${of.id}::uuid`, today)
        : this.scope.figureUserSql(v, Prisma.sql`${of.id}::uuid`, today);
    const [r] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT ${ok} AS ok`;
    return r?.ok === true;
  }

  // ───────────────────────────── narrowing to a node or person ─────────────────────────────

  /** The person `user` is the map's person, or is placed (primary) below its node on `day`. */
  private personSql(of: Of, user: Prisma.Sql, day: IsoDay): Prisma.Sql {
    if (of.kind === 'ALL') return Prisma.sql`TRUE`;
    if (of.kind === 'USER') return Prisma.sql`${user} = ${of.id}::uuid`;
    // review B9 #1 (§2.8): the structure of the map's day, as the calendar and every figure. Review of the speed (B9
    // times): one set of people read once per statement, not the place looked up for every row (5 000 lookups of about
    // 115 pages each for the beats of an area); IS TRUE keeps it a hashed subplan (see FigureReader.personWithin)
    return Prisma.sql`(${user} IN (SELECT pa.user_id FROM node_user_assignments pa
       WHERE pa.tree_key = ${of.treeKey} AND pa.is_primary AND pa.effective_from <= ${day}::date
         AND (pa.effective_to IS NULL OR pa.effective_to >= ${day}::date)
         AND pa.node_id = ANY(${of.nodes}::uuid[]))) IS TRUE`;
  }

  /**
   * A territory node of the map: below the node of a territory map; for a person or a node of the reporting tree the
   * territory nodes where its people are placed (primary) on `day`.
   */
  private territorySql(of: Of, node: Prisma.Sql, day: IsoDay): Prisma.Sql {
    if (of.kind === 'ALL') return Prisma.sql`TRUE`;
    if (of.kind === 'NODE' && of.treeKey === TERRITORY_TREE) return Prisma.sql`${node} = ANY(${of.nodes}::uuid[])`;
    return Prisma.sql`${node} IN (SELECT ta.node_id FROM node_user_assignments ta
        WHERE ta.tree_key = ${TERRITORY_TREE} AND ta.is_primary AND ta.effective_from <= ${day}::date
          AND (ta.effective_to IS NULL OR ta.effective_to >= ${day}::date)
          AND ${this.personSql(of, Prisma.sql`ta.user_id`, day)})`;
  }

  private customerOfSql(of: Of, c: string, day: IsoDay): Prisma.Sql {
    const a = Prisma.raw(c);
    if (of.kind === 'ALL') return Prisma.sql`TRUE`;
    const assigned = this.personSql(of, Prisma.sql`${a}.assigned_user_id`, day);
    return of.kind === 'NODE' && of.treeKey === TERRITORY_TREE
      ? Prisma.sql`(${assigned} OR ${this.territorySql(of, Prisma.sql`${a}.territory_node_id`, day)})`
      : assigned;
  }

  private boxSql(lat: Prisma.Sql, lng: Prisma.Sql, box: Box | null): Prisma.Sql {
    return box
      ? Prisma.sql`${lat} BETWEEN ${box.minLat} AND ${box.maxLat} AND ${lng} BETWEEN ${box.minLng} AND ${box.maxLng}`
      : Prisma.sql`TRUE`;
  }

  private overlapSql(alias: string, box: Box | null): Prisma.Sql {
    const a = Prisma.raw(alias);
    return box
      ? Prisma.sql`NOT (${a}.max_lat < ${box.minLat} OR ${a}.min_lat > ${box.maxLat}
                     OR ${a}.max_lng < ${box.minLng} OR ${a}.min_lng > ${box.maxLng})`
      : Prisma.sql`TRUE`;
  }

  // ───────────────────────────── layers ─────────────────────────────

  private async layer(layer: MapLayerKey, x: LayerCtx): Promise<LayerOut> {
    switch (layer) {
      case 'customers':
        return this.points(x, layer, 'CUSTOMER', this.customersSql(x), await masterValues(x.tx, 'customer_status'));
      case 'visits_planned':
      case 'visits_pending':
        return this.points(x, layer, 'PLAN_ITEM', this.planItemsSql(x, layer, await livePlanKeys(x.tx)));
      case 'visits_completed':
        return this.points(x, layer, 'VISIT', this.completedSql(x));
      case 'territories':
        return this.territories(x);
      case 'geofences':
        return this.geofences(x);
      case 'beats':
        return this.beatPaths(x);
    }
  }

  private customersSql(x: LayerCtx): Prisma.Sql {
    return Prisma.sql`SELECT c.id::text, c.lat, c.lng, c.name AS title, c.status AS state, NULL AS at, NULL AS user_id,
             NULL::jsonb AS label
        FROM customers c
       WHERE c.deleted_at IS NULL AND ${this.scope.customerSql(x.v, 'c')} AND ${this.customerOfSql(x.of, 'c', x.date)}`;
  }

  /**
   * Planned or pending items of the day at their customers: the rules of the planned_visits / pending_visits measures
   * (§2.4, facts-sql.ts) — live plans, each counted item once; pending with the missed ones.
   */
  private planItemsSql(x: LayerCtx, layer: 'visits_planned' | 'visits_pending', live: readonly string[]): Prisma.Sql {
    const which =
      layer === 'visits_planned'
        ? Prisma.sql`ii.once`
        : Prisma.sql`ii.once AND ${pendingOrMissedSql(Prisma.sql`ii.state`, Prisma.sql`ii.date`, Prisma.sql`ii.missed_ex`, x.today)}`;
    return Prisma.sql`SELECT ii.id::text, ii.lat, ii.lng, ii.title, ii.state, NULL AS at, ii.user_id::text AS user_id,
             NULL::jsonb AS label
        FROM (SELECT i.id, i.date, i.state, i.user_id, cu.lat, cu.lng, COALESCE(cu.name, i.title) AS title,
                     ${plannedOnceSql(Prisma.sql`i`, Prisma.sql`pl`, live)} AS once,
                     ${missedExceptionSql(Prisma.sql`i`)} AS missed_ex
                FROM plan_items i
                JOIN plans pl ON pl.id = i.plan_id AND pl.deleted_at IS NULL
                     AND ${countedItemSql(Prisma.sql`i`, Prisma.sql`pl`)}
                     AND (pl.workflow_version || ':' || pl.status) = ANY(${live}::text[])
                LEFT JOIN customers cu ON cu.id = i.customer_id AND cu.deleted_at IS NULL
               WHERE i.deleted_at IS NULL AND i.item_type = 'VISIT' AND i.date = ${x.date}::date
                 AND ${this.scope.sql(x.v, Prisma.sql`i.user_id`)}
                 AND ${this.personSql(x.of, Prisma.sql`i.user_id`, x.date)}) ii
       WHERE ${which}`;
  }

  /** Completed visits of the day: at the check-in where the §2.8b rule allows it, else at the customer. */
  private completedSql(x: LayerCtx): Prisma.Sql {
    const gps = x.authz.permissions.has(PERM.gpsTimelineView)
      ? this.figures.whoCounts(
          // a screen: no export keys
          { auth: x.auth, today: x.today, alsoKeys: [] },
          this.scope.visible(x.auth, [PERM.visitView, PERM.gpsTimelineView]),
        )
      : (user: Prisma.Sql) => Prisma.sql`${user} = ${x.auth.userId}::uuid`;
    const may = gps ? gps(Prisma.sql`v.user_id`) : Prisma.sql`TRUE`;
    const here = Prisma.sql`(${may} AND v.check_in_lat IS NOT NULL AND v.check_in_lng IS NOT NULL)`;
    return Prisma.sql`
      WITH done AS MATERIALIZED (
        SELECT wd.version, s ->> 'code' AS code, s -> 'labels' AS labels
          FROM workflow_definitions wd, jsonb_array_elements(wd.definition -> 'states') s
         WHERE wd.key = 'visit' AND s ->> 'category' = 'DONE')
      SELECT v.id::text, CASE WHEN ${here} THEN v.check_in_lat ELSE cu.lat END AS lat,
             CASE WHEN ${here} THEN v.check_in_lng ELSE cu.lng END AS lng, cu.name AS title, v.status AS state,
             CASE WHEN ${here} THEN 'CHECK_IN' ELSE 'CUSTOMER' END AS at, v.user_id::text AS user_id, done.labels AS label
        FROM visits v JOIN done ON done.version = v.workflow_version AND done.code = v.status
        JOIN customers cu ON cu.id = v.customer_id
       WHERE v.deleted_at IS NULL AND NOT ('UNPLANNED_REJECTED' = ANY(v.flags)) AND v.planned_date = ${x.date}::date
         AND ${this.scope.visitSql(x.v, 'v')} AND ${this.personSql(x.of, Prisma.sql`v.user_id`, x.date)}`;
  }

  /**
   * A point layer: the objects in the box as points, or as grid clusters above 2 000; those without a position apart.
   * The layer's rows are read once (MATERIALIZED) for the counts, the list and the clusters (review of the speed, 1).
   * `states`: labels of the states from a master list, where the rows bring none of their own.
   */
  private async points(
    x: LayerCtx,
    layer: MapLayerKey,
    kind: LinkKind,
    rows: Prisma.Sql,
    states?: ReadonlyMap<string, { labels: Record<string, string> }>,
  ): Promise<LayerOut> {
    const { tx, box } = x;
    const placed = Prisma.sql`r.lat IS NOT NULL AND r.lng IS NOT NULL`;
    const inBox = Prisma.sql`${placed} AND ${this.boxSql(Prisma.sql`r.lat`, Prisma.sql`r.lng`, box)}`;
    // the grid spans the box, or (without one) the extent of what is placed
    const extent = box
      ? Prisma.sql`SELECT ${box.minLat}::float8 AS min_lat, ${box.minLng}::float8 AS min_lng,
                          ${box.maxLat}::float8 AS max_lat, ${box.maxLng}::float8 AS max_lng`
      : Prisma.sql`SELECT min(r.lat)::float8 AS min_lat, min(r.lng)::float8 AS min_lng,
                          max(r.lat)::float8 AS max_lat, max(r.lng)::float8 AS max_lng FROM r WHERE ${placed}`;
    const cell = (v: string, lo: string, hi: string) =>
      Prisma.sql`LEAST(floor((r.${Prisma.raw(v)} - e.${Prisma.raw(lo)}) / GREATEST((e.${Prisma.raw(hi)} - e.${Prisma.raw(lo)}) / ${GRID}, 1e-9)), ${GRID - 1})`;
    const [a] = await tx.$queryRaw<
      { total: number; without: number; nopos: PointRow[] | null; list: PointRow[] | null; cells: Cluster[] | null }[]
    >`
      WITH r AS MATERIALIZED (${rows}),
      -- review of a9228f67: the extent is a step of its own, never calculated again for each point of r
      e AS MATERIALIZED (${extent}),
      n AS (SELECT count(*) FILTER (WHERE ${inBox})::int AS total, count(*) FILTER (WHERE NOT (${placed}))::int AS without FROM r)
      SELECT n.total, n.without,
             (SELECT json_agg(w ORDER BY w.title, w.id) FROM (SELECT * FROM r WHERE NOT (${placed}) ORDER BY r.title, r.id
                                        LIMIT ${MAP_WITHOUT_POSITION_ITEMS}) w) AS nopos,
             CASE WHEN n.total <= ${MAP_MAX_POINTS}
                  THEN (SELECT json_agg(l ORDER BY l.title, l.id) FROM (SELECT * FROM r WHERE ${inBox} ORDER BY r.title, r.id LIMIT ${MAP_MAX_POINTS}) l)
             END AS list,
             CASE WHEN n.total > ${MAP_MAX_POINTS}
                  THEN (SELECT json_agg(g ORDER BY g.count DESC) FROM (
                          SELECT avg(r.lat)::float8 AS lat, avg(r.lng)::float8 AS lng, count(*)::int AS count,
                                 array_agg(DISTINCT r.user_id) FILTER (WHERE r.at = 'CHECK_IN' AND r.user_id IS NOT NULL) AS people
                            FROM r CROSS JOIN e WHERE ${inBox}
                           GROUP BY ${cell('lat', 'min_lat', 'max_lat')}, ${cell('lng', 'min_lng', 'max_lng')}
                           ORDER BY count DESC) g)
             END AS cells
        FROM n`;
    const label = (r: PointRow) => {
      const labels = r.label ?? (r.state ? states?.get(r.state)?.labels : undefined);
      const text = labels ? labels[x.language] || labels.en : undefined;
      return text ? { stateLabel: text } : {};
    };
    const out: LayerOut = {
      layer,
      total: a?.total ?? 0,
      withoutPosition: {
        count: a?.without ?? 0,
        items: (a?.nopos ?? []).map((r) => ({
          id: r.id,
          title: r.title ?? '',
          ...(r.state ? { state: r.state } : {}),
          link: { kind, id: r.id },
        })),
      },
    };
    if (a?.cells) {
      // review L2: the people of the access log are those whose check-ins went into what is sent
      for (const c of a.cells) for (const u of c.people ?? []) x.shownCheckIns.add(u);
      out.clusters = a.cells.map(({ lat, lng, count }) => ({ lat, lng, count }));
      return out;
    }
    const list = a?.list ?? [];
    for (const r of list) if (r.at === 'CHECK_IN' && r.user_id) x.shownCheckIns.add(r.user_id);
    out.points = list.map((r) => ({
      id: r.id,
      lat: Number(r.lat),
      lng: Number(r.lng),
      title: r.title ?? '',
      ...(r.state ? { state: r.state } : {}),
      ...label(r),
      ...(r.at ? { at: r.at } : {}),
      link: { kind, id: r.id },
    }));
    return out;
  }

  private async territories(x: LayerCtx): Promise<LayerOut> {
    const rows = await x.tx.$queryRaw<{ id: string; title: string; geometry: unknown; all: number }[]>`
      SELECT n.id::text, n.name AS title, b.geometry, count(*) OVER ()::int AS all
        FROM territory_boundaries b JOIN hierarchy_nodes n ON n.id = b.node_id AND n.deleted_at IS NULL
       WHERE b.deleted_at IS NULL AND ${this.overlapSql('b', x.box)}
         AND ${this.scope.nodeSql(x.v, TERRITORY_TREE, Prisma.sql`b.node_id`)}
         AND ${this.territorySql(x.of, Prisma.sql`b.node_id`, x.date)}
       ORDER BY n.name, n.id LIMIT ${MAP_MAX_POINTS}`;
    return this.shapes(
      'territories',
      rows[0]?.all ?? 0,
      rows.map((r) => ({
        id: r.id,
        title: r.title,
        link: { kind: 'TERRITORY' as const, id: r.id },
        kind: 'POLYGON' as const,
        geometry: r.geometry,
      })),
    );
  }

  private async geofences(x: LayerCtx): Promise<LayerOut> {
    const rows = await x.tx.$queryRaw<
      {
        id: string;
        title: string;
        shape: string;
        lat: number | null;
        lng: number | null;
        radius: number | null;
        geometry: unknown;
        all: number;
      }[]
    >`
      SELECT g.id::text, g.name AS title, g.shape, g.center_lat AS lat, g.center_lng AS lng, g.radius_m AS radius, g.geometry,
             count(*) OVER ()::int AS all
        FROM geofences g
       WHERE g.deleted_at IS NULL AND g.active AND ${this.overlapSql('g', x.box)}
         AND (g.territory_node_id IS NULL OR ${this.scope.nodeSql(x.v, TERRITORY_TREE, Prisma.sql`g.territory_node_id`)})
         AND ${
           x.of.kind === 'ALL'
             ? Prisma.sql`TRUE`
             : Prisma.sql`(${this.territorySql(x.of, Prisma.sql`g.territory_node_id`, x.date)}
                 OR EXISTS (SELECT 1 FROM customers gc WHERE gc.id = g.customer_id AND gc.deleted_at IS NULL
                             AND ${this.customerOfSql(x.of, 'gc', x.date)}))`
         }
       ORDER BY g.name, g.id LIMIT ${MAP_MAX_POINTS}`;
    return this.shapes(
      'geofences',
      rows[0]?.all ?? 0,
      rows.map((r) =>
        r.shape === 'CIRCLE' && r.lat !== null && r.lng !== null
          ? {
              id: r.id,
              title: r.title,
              link: { kind: 'GEOFENCE' as const, id: r.id },
              kind: 'CIRCLE' as const,
              center: { lat: r.lat, lng: r.lng },
              ...(r.radius !== null ? { radiusM: r.radius } : {}),
            }
          : {
              id: r.id,
              title: r.title,
              link: { kind: 'GEOFENCE' as const, id: r.id },
              kind: 'POLYGON' as const,
              geometry: r.geometry,
            },
      ),
    );
  }

  /** At most 2 000 shapes; `total` is the true number, `truncated` says that some were left out (zoom in). */
  private shapes(layer: MapLayerKey, total: number, list: NonNullable<LayerOut['shapes']>): LayerOut {
    return {
      layer,
      total,
      shapes: list,
      ...(total > list.length ? { truncated: true as const } : {}),
      withoutPosition: { count: 0, items: [] },
    };
  }

  /** Beats in scope (BeatsService's own rule) with their customers in order; a beat without positions goes in the list. */
  private async beatPaths(x: LayerCtx): Promise<LayerOut> {
    const people =
      x.of.kind === 'ALL'
        ? Prisma.sql`TRUE`
        : Prisma.sql`(EXISTS (SELECT 1 FROM beat_assignments ba WHERE ba.beat_id = b.id
              AND ba.effective_from <= ${x.date}::date AND (ba.effective_to IS NULL OR ba.effective_to >= ${x.date}::date)
              AND (${this.personSql(x.of, Prisma.sql`ba.user_id`, x.date)}
                   OR EXISTS (SELECT 1 FROM team_memberships tm WHERE tm.team_id = ba.team_id
                               AND tm.effective_from <= ${x.date}::date
                               AND (tm.effective_to IS NULL OR tm.effective_to >= ${x.date}::date)
                               AND ${this.personSql(x.of, Prisma.sql`tm.user_id`, x.date)})))
            ${
              x.of.kind === 'NODE' && x.of.treeKey === TERRITORY_TREE
                ? Prisma.sql`OR ${this.territorySql(x.of, Prisma.sql`b.territory_node_id`, x.date)}`
                : Prisma.empty
            })`;
    const visible = this.beats.beatSql({ actorId: x.auth.userId, today: x.today, visible: x.v }, 'b');
    // review L1: without the customers' key or module the stops are not shown, and the answer says why
    const stopsOpen = x.authz.permissions.has(PERM.customerView) && x.modules.has(MAP_LAYER_ACCESS.customers.module!);
    const customers = this.scope.visible(x.auth, PERM.customerView);
    const inBox = this.boxSql(Prisma.sql`s.lat`, Prisma.sql`s.lng`, x.box);
    // review of the speed (5): box, limits and order in SQL; a beat is drawn when one of its stops is in the box
    type Path = {
      id: string;
      title: string;
      stops: { id: string; lat: number; lng: number; title: string }[] | null;
      cut: boolean;
    };
    const [a] = await x.tx.$queryRaw<
      { total: number; without: number; nopos: { id: string; title: string }[] | null; paths: Path[] | null }[]
    >`
      -- review of the speed (B9 times, no statistics after a large import): one pass over the stops, numbered and grouped
      -- once by beat; never a join of two steps of this query to each other (without statistics PostgreSQL expects one
      -- row in each and compared 5 000 beats with 50 000 stops one by one, over 60 s). Review M3 still holds.
      WITH k AS MATERIALIZED (
        SELECT b.id, b.name FROM beats b WHERE b.deleted_at IS NULL AND b.active AND ${visible} AND ${people}),
      s AS (
        SELECT k.id AS beat_id, k.name AS beat, c.id::text AS stop, c.lat, c.lng, c.name,
               row_number() OVER (PARTITION BY k.id ORDER BY (c.id IS NULL), bc.sequence, c.id::text) AS n
          FROM k LEFT JOIN beat_customers bc ON bc.beat_id = k.id
          LEFT JOIN customers c ON c.id = bc.customer_id AND c.deleted_at IS NULL AND ${stopsOpen ? Prisma.sql`TRUE` : Prisma.sql`FALSE`}
               AND ${this.scope.customerSql(customers, 'c')} AND c.lat IS NOT NULL AND c.lng IS NOT NULL),
      g AS MATERIALIZED (
        SELECT s.beat_id AS id, s.beat AS name, count(s.stop)::int AS stops,
               COALESCE(bool_or(s.stop IS NOT NULL AND ${inBox}), FALSE) AS drawn,
               json_agg(json_build_object('id', s.stop, 'lat', s.lat, 'lng', s.lng, 'title', COALESCE(s.name, ''))
                        ORDER BY s.n) FILTER (WHERE s.stop IS NOT NULL AND s.n <= ${MAP_BEAT_MAX_STOPS}) AS path
          FROM s GROUP BY s.beat_id, s.beat)
      SELECT (SELECT count(*) FROM g WHERE g.drawn)::int AS total,
             (SELECT count(*) FROM g WHERE g.stops = 0)::int AS without,
             (SELECT json_agg(w ORDER BY w.title, w.id) FROM (SELECT g.id::text AS id, g.name AS title FROM g WHERE g.stops = 0
                                        ORDER BY g.name, g.id LIMIT ${MAP_WITHOUT_POSITION_ITEMS}) w) AS nopos,
             (SELECT json_agg(json_build_object('id', p.id::text, 'title', p.name, 'stops', p.path,
                                                'cut', p.stops > ${MAP_BEAT_MAX_STOPS}) ORDER BY p.name, p.id)
                FROM (SELECT g.* FROM g WHERE g.drawn ORDER BY g.name, g.id LIMIT ${MAP_MAX_POINTS}) p) AS paths`;
    const paths = a?.paths ?? [];
    const total = a?.total ?? 0;
    return {
      layer: 'beats',
      total,
      paths: paths.map((p) => ({
        id: p.id,
        title: p.title,
        stops: (p.stops ?? []).map((t) => ({ id: t.id, lat: Number(t.lat), lng: Number(t.lng), title: t.title })),
        link: { kind: 'BEAT' as const, id: p.id },
      })),
      ...(total > paths.length || paths.some((p) => p.cut) ? { truncated: true as const } : {}),
      ...(stopsOpen ? {} : { stopsHidden: true as const }),
      withoutPosition: {
        count: a?.without ?? 0,
        items: (a?.nopos ?? []).map((p) => ({ id: p.id, title: p.title, link: { kind: 'BEAT' as const, id: p.id } })),
      },
    };
  }
}

type LayerCtx = {
  tx: Tx;
  auth: AuthContext;
  authz: EffectiveAuthz;
  modules: ReadonlySet<string>;
  v: Visible;
  of: Of;
  box: Box | null;
  date: IsoDay;
  today: IsoDay;
  language: string;
  shownCheckIns: Set<string>;
};
