import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../common/audit/audit.service.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, invalid, isNotFound } from '../../common/errors/app-error.js';
import { isUniqueViolation } from '../../common/prisma-errors.js';
import {
  BUILDER_LIMITS,
  ReportQuery,
  type SavedView,
  type SavedViewCopied,
  type SavedViewCopy,
  type SavedViewCreate,
  type SavedViewList,
  type SavedViewResult,
  type SavedViewRun,
  type SavedViewShare,
  type SavedViewShareRoles,
  type SavedViewUpdate,
  StandardViewQuery,
} from '../../contracts/builder.js';
import type { SavedReportView } from '../../generated/prisma/client.js';
import { type Terms, termsOf } from '../../masters/term-text.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { PERM } from '../../rbac/permission-keys.js';
import { FiguresService } from '../kpi/figures.service.js';
import { PICKER_OF, ReportAccess } from '../reports/report-access.js';
import { ReportsService } from '../reports/reports.service.js';
import { idsOutside } from './builder-scope.js';
import { BuilderTexts } from './builder-texts.js';
import type { DatasetDef, FieldDef } from './builder-types.js';
import { BuilderService, type BuilderContext } from './builder.service.js';
import { datasetOpen, fieldOpen, loadDatasets } from './catalogue.js';
import type { Query } from './query-plan.js';
import { ensureSystemViews, viewName } from './system-views.js';
import { cutName, VIEW_NAME_MAX } from './view-name.js';

type View = z.input<typeof SavedView>;
type Standard = z.output<typeof StandardViewQuery>;
type Share = z.output<typeof SavedViewShare>;
type Row = SavedReportView;

/**
 * The id filters of a standard report (§8.2): values a shared view may not show to a viewer outside them. Every common
 * filter of the reports (`PICKER_OF`), so that a new one cannot be forgotten here (P11-B192).
 */
export const STANDARD_IDS = Object.keys(PICKER_OF) as (keyof typeof PICKER_OF)[];
const ORGANIZATION: Record<string, string> = { en: 'Organization', hi: 'संगठन', mr: 'संस्था' };
const notFound = () => new AppError('NOT_FOUND', 'Not found');
const RESTRICTED = { restricted: true } as const;
const HIDDEN = { hidden: true } as const;
const ID_TYPES = new Set(['user', 'node', 'customer']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the person may do with views (§5.4), worked out once per request. */
type Me = BuilderContext & {
  authz: EffectiveAuthz;
  modules: ReadonlySet<string>;
  /** The organization's words, for the names of system views */
  terms: Terms;
  roleIds: string[];
  /** report.view.share */
  shares: boolean;
  /** report.view.share with ORG scope: may change and delete shared views of others, and hide system views */
  sharesAll: boolean;
  /** report.builder.use: may save and change views */
  writes: boolean;
};

/**
 * Saved views of the builder and of standard reports, and their sharing (PHASE11_CONTRACT §5.4, module B8).
 * A shared view shares the question, never the answer: every viewer runs it with their own rights; values of its
 * filters that the viewer may not know are withheld, also from a copy.
 */
@Injectable()
export class ViewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly builder: BuilderService,
    private readonly reports: ReportsService,
    private readonly access: ReportAccess,
    private readonly figures: FiguresService,
    private readonly audit: AuditService,
  ) {}

  private async me(tx: Tx, auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>): Promise<Me> {
    const shares = authz.permissions.has(PERM.reportViewShare);
    return {
      ...(await this.builder.context(tx, auth, authz, modules)),
      authz,
      roleIds: authz.roles.map((r) => r.id),
      terms: await termsOf(tx),
      shares,
      sharesAll: shares && this.access.all(this.access.visible(auth, [[PERM.reportViewShare]])),
      modules,
      writes: authz.permissions.has(PERM.reportBuilderUse),
    };
  }

  // ───────────────────────────── reading ─────────────────────────────

  /** Live views the person may reach: own ones, system ones and views shared with everybody or one of their roles. */
  private reachable(m: Me) {
    return {
      deletedAt: null,
      OR: [
        { ownerUserId: m.auth.userId },
        { isSystem: true },
        { visibility: 'SHARED', sharedRoleIds: { isEmpty: true } },
        { visibility: 'SHARED', sharedRoleIds: { hasSome: m.roleIds } },
      ],
    };
  }

  /**
   * Whether the person may open what the view is about: the dataset (its keys and modules) or the report. A view that
   * one may not open is not in the list and its address answers 404 (§5.4).
   */
  private opener(tx: Tx, m: Me) {
    let datasets: Promise<DatasetDef[]> | null = null;
    const reports = new Map<string, Promise<boolean>>();
    return async (row: Row): Promise<DatasetDef | true | null> => {
      if (row.source === 'BUILDER') {
        datasets ??= loadDatasets(tx);
        const key = (row.query as { dataset?: unknown }).dataset;
        if (!(await datasets).some((x) => x.key === key)) return null;
        try {
          return await this.builder.dataset(tx, m, String(key), PERM.reportStandardView, !row.isSystem);
        } catch (e) {
          if (e instanceof AppError) return null;
          throw e;
        }
      }
      const code = row.reportCode!;
      if (!reports.has(code))
        reports.set(
          code,
          this.reports.opened(tx, m.auth, m.viewer, code, 'VIEW').then(
            () => true,
            (e: unknown) => {
              if (e instanceof AppError) return false;
              throw e;
            },
          ),
        );
      return (await reports.get(code)!) || null;
    };
  }

  /** The view behind an address, when the person may reach and open it; else 404. */
  private async find(tx: Tx, m: Me, id: string): Promise<{ row: Row; d: DatasetDef | null }> {
    if (!UUID.test(id)) throw notFound();
    const row = await tx.savedReportView.findFirst({ where: { id, ...this.reachable(m) } });
    if (!row) throw notFound();
    const opened = await this.opener(tx, m)(row);
    if (!opened) throw notFound();
    return { row, d: opened === true ? null : opened };
  }

  private mine(m: Me, row: Row) {
    return row.ownerUserId === m.auth.userId;
  }

  /** §5.4: only the owner, or a holder of report.view.share with ORG scope (shared views), may change or delete a view */
  private canEdit(m: Me, row: Row) {
    if (row.isSystem || !m.writes) return false;
    return this.mine(m, row) || (row.visibility === 'SHARED' && m.sharesAll);
  }

  private async owners(tx: Tx, rows: readonly Row[]): Promise<Map<string, string>> {
    const ids = [...new Set(rows.map((r) => r.ownerUserId).filter((x): x is string => !!x))];
    if (!ids.length) return new Map();
    const users = await tx.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  private head(m: Me, row: Row, names: ReadonlyMap<string, string>): View {
    const owner = row.ownerUserId;
    const mine = this.mine(m, row);
    return {
      id: row.id,
      name: viewName(row, m.language, m.terms),
      source: row.source as View['source'],
      report: row.reportCode,
      query: null,
      withheld: false,
      owner: { id: owner, name: owner ? (names.get(owner) ?? '') : (ORGANIZATION[m.language] ?? 'Organization') },
      mine,
      visibility: row.visibility as View['visibility'],
      // which roles see a view is for the owner and for those who manage sharing
      roleIds: mine || m.sharesAll ? row.sharedRoleIds : [],
      system: row.isSystem,
      canEdit: this.canEdit(m, row),
      canShare: this.canEdit(m, row) && m.shares,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async list(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
  ): Promise<z.input<typeof SavedViewList>> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const m = await this.me(tx, auth, authz, modules);
      await ensureSystemViews(tx, auth.tenantId);
      const rows = await tx.savedReportView.findMany({
        where: this.reachable(m),
        orderBy: [{ isSystem: 'desc' }, { name: 'asc' }, { id: 'asc' }],
      });
      const opens = this.opener(tx, m);
      const open: Row[] = [];
      for (const r of rows) if (await opens(r)) open.push(r);
      const names = await this.owners(tx, open);
      return { views: open.map((r) => this.head(m, r, names)) };
    });
  }

  /**
   * P11-B201: the roles a view may be shared with, for the share dialog — the same rule as share() (active, live roles
   * of this organization), id and name only. The route needs report.view.share; no permissions or scopes of the roles.
   */
  async shareRoles(auth: AuthContext): Promise<z.input<typeof SavedViewShareRoles>> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => ({
      roles: await tx.role.findMany({
        where: { tenantId: auth.tenantId, status: 'ACTIVE', deletedAt: null },
        select: { id: true, name: true },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
      }),
    }));
  }

  /** Shared and system views of others for the catalogue of reports (`GET /reports`). */
  async catalogue(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>) {
    const { views } = await this.list(auth, authz, modules);
    return views.filter((v) => !v.mine).map((v) => ({ id: v.id, name: v.name, report: v.report ?? null }));
  }

  async get(auth: AuthContext, authz: EffectiveAuthz, modules: ReadonlySet<string>, id: string): Promise<View> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const m = await this.me(tx, auth, authz, modules);
      const { row, d } = await this.find(tx, m, id);
      const masked = await this.mask(tx, m, row, d);
      const head = this.head(m, row, await this.owners(tx, [row]));
      return { ...head, query: masked.query, withheld: masked.dropped.length > 0 };
    });
  }

  // ───────────────────────────── withheld values ─────────────────────────────

  /**
   * §5.4 "Nothing leaks through the view itself": a person, node, customer or team outside my access becomes
   * `{ restricted: true }`; free text on a name, phone or e-mail field, and any value of a field I may not use, is
   * `{ hidden: true }` for everybody but the owner (P11-B140). `dropped` names the filters that lost a value.
   */
  private async mask(
    tx: Tx,
    m: Me,
    row: Row,
    d: DatasetDef | null,
  ): Promise<{ query: unknown; dropped: string[]; closed?: ClosedParts }> {
    if (row.source === 'BUILDER') return this.maskBuilder(tx, m, row, d!);
    return this.maskStandard(tx, m, row);
  }

  private async maskBuilder(tx: Tx, m: Me, row: Row, d: DatasetDef) {
    const q = ReportQuery.parse(row.query);
    const owner = this.mine(m, row);
    const all = await loadDatasets(tx);
    const related = (r: { relation: string }) => {
      const rel = d.relations?.find((x) => x.key === r.relation);
      return rel ? (all.find((x) => x.key === rel.dataset) ?? null) : null;
    };
    // a related dataset the person may not open counts as gone: its filter values are hidden (P11-B140)
    const rds = q.rollups
      .map(related)
      .map((rd) => (rd && datasetOpen(rd, m.viewer, PERM.reportStandardView, !row.isSystem) ? rd : null));
    const texts = await BuilderTexts.load(tx, m.language, [d, ...rds.filter((x): x is DatasetDef => x !== null)]);
    const dropped: string[] = [];
    const filters = await this.maskFilters(tx, m, d, q.filters ?? [], owner, texts, 'filters', dropped);
    // §5.4: the filters of a rollup the same way, with the fields of its related dataset (a dataset gone: all hidden)
    const rollups: Query['rollups'] = [];
    for (const [i, r] of q.rollups.entries()) {
      const rd = rds[i];
      if (!r.filters?.length) {
        rollups.push(r);
        continue;
      }
      const f = rd
        ? await this.maskFilters(tx, m, rd, r.filters, owner, texts, `rollups.${i}.filters`, dropped)
        : r.filters.map((x) => (x.value === undefined ? x : { ...x, value: HIDDEN as never }));
      if (!rd) dropped.push('a field');
      rollups.push({ ...r, filters: f });
    }
    const shown = owner
      ? { ...q, filters, rollups }
      : withoutClosed({ ...q, filters, rollups }, d, rds, m, texts, dropped);
    // each name once (two aggregates of one field, a sort on a column that is left out too)
    return { query: shown, dropped: [...new Set(dropped)] };
  }

  /**
   * One list of filters of dataset `d` as this person may read it: a field they may not use, and free text on a personal
   * field of somebody else's view, is `{ hidden: true }`; an id outside their access `{ restricted: true }`.
   */
  private async maskFilters(
    tx: Tx,
    m: Me,
    d: DatasetDef,
    list: Query['filters'],
    owner: boolean,
    texts: BuilderTexts,
    at: string,
    dropped: string[],
  ): Promise<Query['filters']> {
    const byKey = new Map(d.fields.map((f) => [f.key, f]));
    const filters: Query['filters'] = [];
    for (const [i, x] of list.entries()) {
      const f = byKey.get(x.field);
      if (x.value === undefined) {
        // a filter without a value ("is empty") on a field I may not use, or one no longer in the dataset, is withheld
        // as well (G1 of the P11-B202 review): `{ hidden: true }` in its place, so a copy goes without it and it cannot
        // be saved away for everybody
        const closed = f ? !fieldOpen(f, m.viewer) : !owner;
        if (closed) {
          filters.push({ ...x, value: HIDDEN as never });
          dropped.push(!f || f.sensitivity === 'RESTRICTED' ? 'a field' : texts.text(f.labels, f.term));
        } else filters.push(x);
        continue;
      }
      // a field no longer in the dataset (removed from its form): nobody knows what it held, only the owner sees it
      if (!f) {
        if (owner) filters.push(x);
        else {
          filters.push({ ...x, value: HIDDEN as never });
          dropped.push('a field');
        }
        continue;
      }
      const open = fieldOpen(f, m.viewer);
      const label = f.sensitivity === 'RESTRICTED' && !open ? 'a field' : texts.text(f.labels, f.term);
      if (!open || (!owner && f.personal && f.type === 'text')) {
        filters.push({ ...x, value: HIDDEN as never });
        dropped.push(label);
        continue;
      }
      if (!ID_TYPES.has(f.type)) {
        filters.push(x);
        continue;
      }
      const ids = (Array.isArray(x.value) ? x.value : [x.value]).map(String);
      const out = new Set(await this.outside(tx, m, d, f, ids, `${at}.${i}.value`));
      if (!out.size) {
        filters.push(x);
        continue;
      }
      dropped.push(label);
      const value = Array.isArray(x.value) ? ids.map((v) => (out.has(v) ? RESTRICTED : v)) : RESTRICTED;
      filters.push({ ...x, value: value as never });
    }
    return filters;
  }

  /** Ids of one filter that the openings of this dataset for this person would not show */
  private async outside(tx: Tx, m: Me, d: DatasetDef, f: FieldDef, ids: string[], path: string) {
    const valid = ids.filter((x) => UUID.test(x));
    const open = this.access.visible(m.auth, [[PERM.reportStandardView, ...d.viewKeys, ...(f.requires ?? [])]]);
    const out = valid.length
      ? await idsOutside(tx, this.access.figures.scope, open, { field: f, ids: valid, path }, m.ctx.today)
      : [];
    return [...out, ...ids.filter((x) => !valid.includes(x))];
  }

  /**
   * A view of a standard report as this person may read it: an id filter outside their access is `{ restricted: true }`
   * (`restricted`: a run gives no rows); a column or the sort closed to them (G1 of the P11-B202 review) is left out of
   * the query and named in `dropped` (not for the owner), but is no restriction: a run leaves the column out and its
   * rows stay.
   */
  private async maskStandard(tx: Tx, m: Me, row: Row) {
    const q = StandardViewQuery.parse(row.query);
    const { open } = await this.reports.opened(tx, m.auth, m.viewer, row.reportCode!, 'VIEW');
    const filters: Record<string, unknown> = { ...q.filters };
    const dropped: string[] = [];
    let restricted = false;
    for (const key of STANDARD_IDS) {
      const id = q.filters[key];
      if (id === undefined) continue;
      try {
        await this.access.assertFilters(tx, m.auth, open, { [key]: id }, m.ctx.today);
      } catch (e) {
        if (!isNotFound(e)) throw e;
        filters[key] = RESTRICTED;
        dropped.push(key);
        restricted = true;
      }
    }
    // closed for everybody, the owner too: a run and a file leave them out (`runnableStandard`); the owner reads their
    // view as saved (as a builder view), the others without them
    const closed = await this.reports.closedParts(
      tx,
      await this.figures.context(tx, m.auth, m.authz, m.modules, new Date()),
      row.reportCode!,
      q,
    );
    const shown: Standard = { ...q, filters: filters as Standard['filters'] };
    if (!this.mine(m, row)) {
      const gone = new Set(closed.columns.map((x) => x.key));
      dropped.push(...closed.columns.map((x) => x.label), ...(closed.sort === null ? [] : [closed.sort]));
      if (q.columns && gone.size) shown.columns = q.columns.filter((k) => !gone.has(k));
      if (closed.sort !== null) delete shown.sort;
    }
    return { query: shown, dropped: [...new Set(dropped)], restricted, closed };
  }

  // ───────────────────────────── writing ─────────────────────────────

  /** The query as the person may save it: checked as an own request of theirs (400, 403, 404 as in §5.3 / §8.2). */
  private async checked(tx: Tx, m: Me, source: string, report: string | null, query: unknown): Promise<unknown> {
    if (source === 'BUILDER') {
      const q = parse(ReportQuery, query, 'query');
      const d = await this.builder.dataset(tx, m, q.dataset, PERM.reportBuilderUse);
      const { p } = await this.builder.planOf(tx, m, d, q, 'OWN', PERM.reportBuilderUse);
      const open = this.builder.openings(m, d, p, PERM.reportBuilderUse);
      if ((await this.builder.relatedScopes(tx, m, p, PERM.reportBuilderUse)).outside) throw notFound();
      for (const f of p.ids)
        if ((await idsOutside(tx, this.access.figures.scope, open, f, m.ctx.today)).length) throw notFound();
      return q;
    }
    const q = parse(StandardViewQuery, query, 'query');
    const c = await this.figures.context(tx, m.auth, m.authz, m.modules, new Date());
    await this.reports.prepare(tx, c, report!, { filters: q.filters, columns: q.columns, sort: q.sort }, 'VIEW');
    return q;
  }

  /** §5.4: sharing needs report.view.share; the roles must be active roles of this organization. */
  private async share(
    tx: Tx,
    m: Me,
    s: Share | undefined,
    current?: Row,
  ): Promise<Pick<Row, 'visibility' | 'sharedRoleIds'>> {
    if (!s) return { visibility: current?.visibility ?? 'PRIVATE', sharedRoleIds: current?.sharedRoleIds ?? [] };
    const before = current ?? { visibility: 'PRIVATE', sharedRoleIds: [] as string[] };
    const changes = before.visibility !== s.visibility || !sameSet(before.sharedRoleIds, s.roleIds);
    if (changes && !m.shares)
      throw new AppError('FORBIDDEN', 'You may not share views', {
        permission: PERM.reportViewShare,
        missing: [PERM.reportViewShare],
      });
    if (s.visibility === 'PRIVATE') {
      if (s.roleIds.length)
        throw invalid('A private view has no roles', [{ path: 'share.roleIds', code: 'NOT_ALLOWED' }]);
      return { visibility: 'PRIVATE', sharedRoleIds: [] };
    }
    const roleIds = [...new Set(s.roleIds)];
    if (roleIds.length) {
      const live = await tx.role.findMany({
        where: { tenantId: m.auth.tenantId, id: { in: roleIds }, status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      });
      const ok = new Set(live.map((r) => r.id));
      const issues = s.roleIds.flatMap((r, i) =>
        ok.has(r) ? [] : [{ path: `share.roleIds.${i}`, code: 'NOT_FOUND', params: { list: 'roles' } }],
      );
      if (issues.length) throw invalid('Only active roles of this organization', issues);
    }
    return { visibility: 'SHARED', sharedRoleIds: roleIds };
  }

  private async room(tx: Tx, m: Me) {
    const n = await tx.savedReportView.count({ where: { ownerUserId: m.auth.userId, deletedAt: null } });
    if (n >= BUILDER_LIMITS.viewsPerPerson)
      throw invalid('Too many saved views', [
        { path: 'view', code: 'TOO_MANY', params: { max: BUILDER_LIMITS.viewsPerPerson } },
      ]);
  }

  private async saved<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new AppError('DUPLICATE', 'You already have a view with this name', [
          { path: 'name', code: 'DUPLICATE' },
        ]);
      throw e;
    }
  }

  async create(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    input: z.output<typeof SavedViewCreate>,
  ): Promise<View> {
    return this.saved(() =>
      this.prisma.withTenant(auth.tenantId, async (tx) => {
        const m = await this.me(tx, auth, authz, modules);
        const v = input.view;
        const report = v.source === 'STANDARD' ? v.report : null;
        const query = await this.checked(tx, m, v.source, report, v.query);
        const sharing = await this.share(tx, m, input.share);
        await this.room(tx, m);
        const row = await tx.savedReportView.create({
          data: {
            tenantId: auth.tenantId,
            ownerUserId: auth.userId,
            name: v.name,
            source: v.source,
            reportCode: report,
            query: query as object,
            ...sharing,
          },
        });
        await this.record(tx, m, 'report.view.created', row);
        return this.head(m, row, await this.owners(tx, [row]));
      }),
    );
  }

  async update(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    id: string,
    input: z.output<typeof SavedViewUpdate>,
  ): Promise<View> {
    return this.saved(() =>
      this.prisma.withTenant(auth.tenantId, async (tx) => {
        const m = await this.me(tx, auth, authz, modules);
        const { row, d } = await this.find(tx, m, id);
        this.mayEdit(m, row);
        // P11-B197 (review): somebody else's view is shown without the parts the editor may not see (a column, group,
        // aggregate or sort of a closed field; a filter value outside their access). Its query sent back would drop
        // them for the owner and everybody it is shared with, or widen it: only its name and sharing may change then
        // P11-B207: the owner too, when their view comes back with values they no longer may use ({ hidden: true }
        // after losing a key): the answer says what is closed, not "invalid", and the stored view stays whole
        if (input.query !== undefined && (!this.mine(m, row) || withheldIn(row.source, input.query))) {
          const masked = await this.mask(tx, m, row, d);
          if (masked.dropped.length)
            throw new AppError('FORBIDDEN', 'This view has parts you may not see; save a copy to change it', {
              reason: 'WITHHELD_PARTS',
              withheld: masked.dropped,
            });
        }
        const query =
          input.query === undefined ? undefined : await this.checked(tx, m, row.source, row.reportCode, input.query);
        const sharing = await this.share(tx, m, input.share, row);
        const done = await tx.savedReportView.updateMany({
          where: { id: row.id, version: input.version, deletedAt: null },
          data: {
            ...(input.name !== undefined ? { name: input.name } : {}),
            ...(query !== undefined ? { query: query as object } : {}),
            ...sharing,
            version: { increment: 1 },
            updatedAt: new Date(),
          },
        });
        if (!done.count)
          throw new AppError('CONFLICT', 'The view was changed in the meantime', {
            reason: 'VERSION_MISMATCH',
            version: row.version,
          });
        const now = await tx.savedReportView.findUniqueOrThrow({ where: { id: row.id } });
        const shared = now.visibility !== row.visibility || !sameSet(now.sharedRoleIds, row.sharedRoleIds);
        await this.record(tx, m, shared ? 'report.view.shared' : 'report.view.updated', now, {
          before: { visibility: row.visibility, roleIds: row.sharedRoleIds, version: row.version },
        });
        return this.head(m, now, await this.owners(tx, [now]));
      }),
    );
  }

  private mayEdit(m: Me, row: Row) {
    if (this.canEdit(m, row)) return;
    throw new AppError('FORBIDDEN', row.isSystem ? 'A system view cannot be changed' : 'You may not change this view', {
      reason: row.isSystem ? 'SYSTEM_VIEW' : 'NOT_OWNER',
    });
  }

  /** Deleting a view; a system view is hidden for the organization by a holder of report.view.share with ORG scope. */
  async remove(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    id: string,
  ): Promise<{ id: string; deleted: true }> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const m = await this.me(tx, auth, authz, modules);
      const { row } = await this.find(tx, m, id);
      if (row.isSystem) {
        if (!(m.sharesAll && m.writes))
          throw new AppError('FORBIDDEN', 'You may not hide this view', { reason: 'SYSTEM_VIEW' });
      } else this.mayEdit(m, row);
      await tx.savedReportView.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
      await this.record(tx, m, row.isSystem ? 'report.view.hidden' : 'report.view.deleted', row);
      return { id: row.id, deleted: true as const };
    });
  }

  /** A copy of a view the person may open, as their own private view, without the values withheld from them. */
  async copy(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    id: string,
    input: z.output<typeof SavedViewCopy>,
  ): Promise<z.input<typeof SavedViewCopied>> {
    return this.saved(() =>
      this.prisma.withTenant(auth.tenantId, async (tx) => {
        const m = await this.me(tx, auth, authz, modules);
        const { row, d } = await this.find(tx, m, id);
        const masked = await this.mask(tx, m, row, d);
        const query = withoutWithheld(row.source, masked.query);
        // nothing of the view is left that I may see: the reason a run gives too, not an empty or a group-only copy
        // (a standard view with only closed columns as well, P11-B207)
        const first = masked.closed?.columns[0];
        if (row.source === 'STANDARD' && first && (query as Standard).columns?.length === 0)
          throw new AppError('FORBIDDEN', 'You may not see any column of this view', {
            reason: 'FIELD_NOT_ALLOWED',
            label: first.label,
          });
        if (row.source === 'BUILDER' && masked.dropped.length) {
          const q = query as Query;
          if (!q.columns.length && !q.aggregates.length && !q.rollups.length)
            throw new AppError('FORBIDDEN', 'You may not see any column of this view', {
              reason: 'FIELD_NOT_ALLOWED',
              label: masked.dropped[0],
            });
        }
        const checked = await this.checked(tx, m, row.source, row.reportCode, query);
        await this.room(tx, m);
        const name = input.name ?? (await this.freeName(tx, m, viewName(row, m.language, m.terms)));
        const copy = await tx.savedReportView.create({
          data: {
            tenantId: auth.tenantId,
            ownerUserId: auth.userId,
            name,
            source: row.source,
            reportCode: row.reportCode,
            query: checked as object,
          },
        });
        await this.record(tx, m, 'report.view.copied', copy, { from: row.id, dropped: masked.dropped.length });
        return { view: this.head(m, copy, await this.owners(tx, [copy])), dropped: masked.dropped };
      }),
    );
  }

  /**
   * The name itself when free, else "Name (2)", "Name (3)", … among the person's views; never longer than a typed one
   * (the organization's word inside the name of a supplied view can be that long alone).
   */
  private async freeName(tx: Tx, m: Me, full: string): Promise<string> {
    const name = cutName(full);
    const base = cutName(full, VIEW_NAME_MAX - 10);
    const rows = await tx.savedReportView.findMany({
      where: { ownerUserId: m.auth.userId, deletedAt: null, name: { startsWith: base, mode: 'insensitive' } },
      select: { name: true },
    });
    const taken = new Set(rows.map((x) => x.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    let n = 2;
    while (taken.has(`${base} (${n})`.toLowerCase())) n++;
    return `${base} (${n})`;
  }

  // ───────────────────────────── a file of a view (§6.1) ─────────────────────────────

  /**
   * A view as the source of a file, for the person now: reachable (own, system, or shared with them) and open (its
   * dataset or report), else 404, as its address answers. A builder view with its query and dataset; a view of a standard
   * report with its stored request, `restricted` when a filter of it names something outside the person's access.
   */
  async forFile(
    tx: Tx,
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    id: string,
  ): Promise<
    | {
        source: 'BUILDER';
        name: string;
        system: boolean;
        query: z.output<typeof ReportQuery>;
        /** The query as this person may read it (§5.4): what a file says of its filters */
        shown: z.output<typeof ReportQuery>;
        /** The person's own view: free text of others' filters is hidden from everybody else (P11-B140) */
        mine: boolean;
        d: DatasetDef;
      }
    | {
        source: 'STANDARD';
        name: string;
        report: string;
        query: Standard;
        restricted: boolean;
        /** Columns and sort closed to the person now: `runnableStandard` */
        closed: ClosedParts;
      }
  > {
    const m = await this.me(tx, auth, authz, modules);
    const { row, d } = await this.find(tx, m, id);
    const name = viewName(row, m.language, m.terms);
    if (row.source === 'BUILDER') {
      const shown = (await this.maskBuilder(tx, m, row, d!)).query;
      const query = ReportQuery.parse(row.query);
      return { source: 'BUILDER', name, system: row.isSystem, query, shown, mine: this.mine(m, row), d: d! };
    }
    const masked = await this.maskStandard(tx, m, row);
    return {
      source: 'STANDARD',
      name,
      report: row.reportCode!,
      query: StandardViewQuery.parse(row.query),
      restricted: masked.restricted,
      closed: masked.closed,
    };
  }

  // ───────────────────────────── the run ─────────────────────────────

  /** A run of a view with the viewer's own scope, rights, modules and language (§5.4). */
  async run(
    auth: AuthContext,
    authz: EffectiveAuthz,
    modules: ReadonlySet<string>,
    id: string,
    input: z.output<typeof SavedViewRun>,
  ): Promise<z.input<typeof SavedViewResult>> {
    const { row, restricted, name, standard } = await this.prisma.withTenant(auth.tenantId, async (tx) => {
      const m = await this.me(tx, auth, authz, modules);
      const found = await this.find(tx, m, id);
      const out = { row: found.row, name: viewName(found.row, m.language, m.terms) };
      if (found.row.source === 'BUILDER') return { ...out, restricted: false, standard: null };
      const masked = await this.maskStandard(tx, m, found.row);
      if (masked.restricted) return { ...out, restricted: true, standard: null };
      return {
        ...out,
        restricted: false,
        standard: runnableStandard(StandardViewQuery.parse(found.row.query), masked.closed),
      };
    });
    const view = {
      id: row.id,
      name,
      source: row.source as View['source'],
      report: row.reportCode,
    };
    if (row.source === 'BUILDER') {
      const builder = await this.builder.guarded(auth, async (tx) => {
        const m = await this.me(tx, auth, authz, modules);
        const q = ReportQuery.parse(row.query);
        const d = await this.builder.dataset(tx, m, q.dataset, PERM.reportStandardView, !row.isSystem);
        return this.builder.answer(tx, m, d, q, { mode: 'STORED', opener: PERM.reportStandardView, ...input });
      });
      return { view, builder, report: null, restricted: builder.restricted };
    }
    // §5.4: a stored view naming something outside my access has no rows, and no name is shown
    if (restricted || !standard) return { view, builder: null, report: null, restricted: true };
    const q = standard.query;
    const report = await this.reports.run(auth, authz, modules, row.reportCode!, {
      filters: q.filters,
      columns: q.columns,
      sort: q.sort,
      ...input,
    });
    // a sort left out is named with the columns left out, as a builder view names it (P11-B207)
    const left = standard.sortLeftOut;
    const hidden = report.hiddenFields ?? [];
    const named = left === null || hidden.includes(left) ? report : { ...report, hiddenFields: [...hidden, left] };
    return { view, builder: null, report: named, restricted: false };
  }

  private async record(tx: Tx, m: Me, action: string, row: Row, extra: Record<string, unknown> = {}) {
    await this.audit.record(tx, {
      tenantId: m.auth.tenantId,
      actorUserId: m.auth.userId,
      action,
      entity: 'saved_report_view',
      entityId: row.id,
      metadata: {
        name: row.name,
        source: row.source,
        report: row.reportCode,
        visibility: row.visibility,
        roleIds: row.sharedRoleIds,
        ...extra,
      },
    });
  }
}

function parse<T extends z.ZodType>(schema: T, value: unknown, at: string): z.output<T> {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw invalid(
    'The query is not valid',
    r.error.issues.map((i) => ({ path: [at, ...i.path.map(String)].join('.'), code: 'INVALID' })),
  );
}

function sameSet(a: readonly string[], b: readonly string[]) {
  const x = new Set(a);
  return x.size === new Set(b).size && b.every((v) => x.has(v));
}

type ClosedParts = Awaited<ReturnType<ReportsService['closedParts']>>;

/**
 * The stored request of a standard view as a run or a file of it asks it now (P11-B207): with only columns closed to
 * the person nothing is left to show (403, as a builder view); a closed sort is left out (the report's own order) and
 * `sortLeftOut` names it.
 */
export function runnableStandard(q: Standard, closed: ClosedParts): { query: Standard; sortLeftOut: string | null } {
  const gone = new Set(closed.columns.map((x) => x.key));
  if (q.columns?.length && q.columns.every((k) => gone.has(k)))
    throw new AppError('FORBIDDEN', 'You may not see any column of this view', {
      reason: 'FIELD_NOT_ALLOWED',
      label: closed.columns[0]!.label,
    });
  return closed.sort === null
    ? { query: q, sortLeftOut: null }
    : { query: { ...q, sort: undefined }, sortLeftOut: closed.sort };
}

/** Does a query sent back carry a withheld value (`{ hidden: true }`, `{ restricted: true }`) in a filter? */
function withheldIn(source: string, query: unknown): boolean {
  if (typeof query !== 'object' || query === null) return false;
  const q = query as { filters?: unknown; rollups?: unknown };
  const values = (list: unknown): unknown[] =>
    Array.isArray(list)
      ? list.flatMap((x) => {
          const v = typeof x === 'object' && x !== null ? (x as { value?: unknown }).value : undefined;
          return Array.isArray(v) ? (v as unknown[]) : [v];
        })
      : [];
  if (source === 'BUILDER') {
    const rollups = Array.isArray(q.rollups)
      ? q.rollups.flatMap((r) =>
          values(typeof r === 'object' && r !== null ? (r as { filters?: unknown }).filters : null),
        )
      : [];
    return [...values(q.filters), ...rollups].some(isWithheld);
  }
  return typeof q.filters === 'object' && q.filters !== null && Object.values(q.filters).some(isWithheld);
}

const isWithheld = (v: unknown): boolean =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  ((v as { restricted?: unknown }).restricted === true || (v as { hidden?: unknown }).hidden === true);

/**
 * §5.4, P11-B192: what of somebody else's view a person may not use is not in the view they read, and not in their copy:
 * a column, group or aggregate of a field they may not open, with its own label; a sort and a chart series on such a part
 * go with it (the places of aggregates are counted anew). A field no longer in the dataset goes the same way. `dropped`
 * gets its name, "a field" for a restricted one. A rollup they may not open keeps its place with its filters withheld
 * (P11-B140), without its own label.
 */
function withoutClosed(
  q: Query,
  d: DatasetDef,
  rds: readonly (DatasetDef | null)[],
  m: Me,
  texts: BuilderTexts,
  dropped: string[],
): Query {
  const byKey = new Map(d.fields.map((f) => [f.key, f]));
  const name = (f: FieldDef | undefined) =>
    !f || f.sensitivity === 'RESTRICTED' ? 'a field' : texts.text(f.labels, f.term);
  const open = (key: string) => {
    const f = byKey.get(key);
    if (f && fieldOpen(f, m.viewer)) return true;
    dropped.push(name(f));
    return false;
  };
  const columns = q.columns.filter((c) => open(c.field));
  const groupBy = q.groupBy.filter((g) => open(g.field));
  const aggPlace = new Map<number, number>();
  const aggregates = q.aggregates.filter((a, i) => {
    if (a.field !== undefined && !open(a.field)) return false;
    aggPlace.set(i, aggPlace.size);
    return true;
  });
  // a rollup keeps its place (its filters are withheld as above, P11-B140); a closed one loses its own label
  const rollups = q.rollups.map((r, i) => {
    const rd = rds[i];
    const f = rd && r.field !== undefined ? rd.fields.find((x) => x.key === r.field) : undefined;
    const ok = !!rd && (r.field === undefined || (!!f && fieldOpen(f, m.viewer)));
    if (ok || r.label === undefined) return r;
    const { label: _label, ...rest } = r;
    return rest;
  });
  const gone = new Set([...q.columns, ...q.groupBy].map((x) => x.field));
  for (const x of [...columns, ...groupBy]) gone.delete(x.field);
  /**
   * a reference of sort or chart as it reads now; null: its part is not there any more. A sort on a closed field that is
   * no column is named too (a left-out column or aggregate was named above)
   */
  const moved = (by: string): string | null => {
    const [kind, n] = by.split(':');
    if (kind === 'aggregate' && n !== undefined && /^[0-9]+$/.test(n)) {
      const to = aggPlace.get(Number(n));
      return to === undefined ? null : `${kind}:${to}`;
    }
    if (gone.has(by)) return null;
    const f = byKey.get(by);
    if (!f || fieldOpen(f, m.viewer)) return by;
    dropped.push(name(f));
    return null;
  };
  const sort = q.sort.flatMap((x) => {
    const by = moved(x.by);
    return by === null ? [] : [{ ...x, by }];
  });
  let chart = q.chart;
  if (chart) {
    const y = chart.y.map(moved).filter((v): v is string => v !== null);
    chart = moved(chart.x) === null || !y.length ? undefined : { ...chart, y };
  }
  const out: Query = { ...q, columns, groupBy, aggregates, rollups, sort };
  if (chart) out.chart = chart;
  else delete out.chart;
  return out;
}

/** The query of a copy: a filter loses its withheld values, and goes when none is left (§5.4) */
function withoutWithheld(source: string, query: unknown): unknown {
  if (source === 'BUILDER') {
    const q = query as Query;
    const clean = (list: Query['filters']) => {
      const filters: Query['filters'] = [];
      for (const x of list) {
        if (Array.isArray(x.value)) {
          const left = (x.value as unknown[]).filter((v) => !isWithheld(v));
          if (left.length === x.value.length) filters.push(x);
          else if (left.length && (x.op === 'in' || x.op === 'notIn')) filters.push({ ...x, value: left as never });
        } else if (!isWithheld(x.value)) filters.push(x);
      }
      return filters;
    };
    // the rollups' filters as the query's (§5.4)
    const rollups = (q.rollups ?? []).map((r) => (r.filters ? { ...r, filters: clean(r.filters) } : r));
    return { ...q, filters: clean(q.filters ?? []), rollups };
  }
  const q = query as Standard;
  return { ...q, filters: Object.fromEntries(Object.entries(q.filters).filter(([, v]) => !isWithheld(v))) };
}
