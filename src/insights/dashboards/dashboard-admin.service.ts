import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../../common/audit/audit.service.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, type FieldIssue, invalid } from '../../common/errors/app-error.js';
import { zodIssues } from '../../common/errors/error-envelope.js';
import {
  type DashboardResetRequest,
  type DashboardTemplate,
  type DashboardTemplateList,
  type DashboardTemplateUpdateRequest,
  MAX_WIDGETS,
  WIDGETS,
} from '../../contracts/dashboards.js';
import { Prisma } from '../../generated/prisma/client.js';
import { type Terms, termsOf, withoutTerms, withTerms } from '../../masters/term-text.js';
import { masterValues } from '../../planning/planning-masters.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import { PermissionCatalogueService } from '../../rbac/catalogue.service.js';
import { TenantConfigService } from '../../tenants/tenant-config.service.js';
import { KpiDefinitionsService } from '../kpi/kpi-definitions.service.js';
import { CARD_TERM_LABELS, DASHBOARD_TERM_LABELS, titleTermLabels } from '../term-labels.js';
import { ALERT_ACCESS, CONFIG, COUNT_ACCESS, WIDGET_CATALOGUE } from '../widgets/catalogue.js';
import { DASHBOARD_TEMPLATES, FALLBACK_TEMPLATE, type TemplateSeed, widgetRows } from './defaults.js';
import { type TemplateRow, templateRow, type WidgetRow, widgetsOf } from './store.js';

type Template = z.output<typeof DashboardTemplate>;
type Update = z.output<typeof DashboardTemplateUpdateRequest>;
/** A card as it is written, without id and place. */
type Saved = Omit<WidgetRow, 'id' | 'sortOrder'>;

const seedOf = (key: string) => DASHBOARD_TEMPLATES.find((t) => t.key === key);
const seedCards = (t: TemplateSeed): Saved[] =>
  widgetRows(t).map(({ widgetKey, sortOrder: _, ...x }) => ({
    ...x,
    widget: widgetKey,
    config: x.config,
    size: x.size,
  }));
const saved = ({ id: _, sortOrder: _s, ...w }: WidgetRow): Saved => w;
/** Without the languages that were left empty. */
const texts = (l: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(l).flatMap(([k, v]) => (v ? [[k, v]] : [])));

/** The dashboards of an organization (PHASE11_CONTRACT §3.4): `dashboard.template.manage`, checked by the route. */
@Injectable()
export class DashboardAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly config: TenantConfigService,
    private readonly permissions: PermissionCatalogueService,
    private readonly kpis: KpiDefinitionsService,
  ) {}

  list(auth: AuthContext): Promise<z.output<typeof DashboardTemplateList>> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.dashboardTemplate.findMany({ orderBy: [{ priority: 'asc' }, { key: 'asc' }] });
      const terms = await termsOf(tx);
      const out: z.output<typeof DashboardTemplateList> = [];
      for (const r of rows) {
        const t = templateRow(r);
        const cards = await widgetsOf(tx, t.id);
        out.push({ ...this.head(t, cards, terms), widgetCount: cards.length });
      }
      return out;
    });
  }

  get(auth: AuthContext, key: string): Promise<Template> {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const row = await tx.dashboardTemplate.findFirst({ where: { key } });
      if (!row) throw new AppError('NOT_FOUND', 'Dashboard not found');
      return this.view(tx, templateRow(row));
    });
  }

  update(auth: AuthContext, key: string, input: Update): Promise<Template> {
    return this.write(auth, key, input, async (tx, t, before) => {
      if (input.active === false && t.key === FALLBACK_TEMPLATE)
        throw invalid('Everybody needs this dashboard when no other one fits', [
          { path: 'active', code: 'NOT_ALLOWED' },
        ]);
      const terms = await termsOf(tx);
      const cards = input.widgets && (await this.checked(tx, input.widgets, t.key, before, terms));
      return {
        labels: input.labels
          ? withoutTerms(texts(input.labels), t.labels, DASHBOARD_TERM_LABELS.get(t.key), terms)
          : t.labels,
        active: input.active ?? t.active,
        cards: cards ?? before.map((w) => ({ id: w.id, card: saved(w) })),
      };
    });
  }

  /** The default of the server again; a card of the same kind keeps its id, and with it the choice people made. */
  reset(auth: AuthContext, key: string, input: z.output<typeof DashboardResetRequest>): Promise<Template> {
    return this.write(auth, key, input, (_tx, t, before) => {
      const seed = seedOf(t.key);
      if (!seed) throw new AppError('NOT_FOUND', 'Dashboard not found');
      const free = [...before];
      const cards = seedCards(seed).map((card) => {
        const at = free.findIndex((w) => w.widget === card.widget);
        return { id: at < 0 ? undefined : free.splice(at, 1)[0]!.id, card };
      });
      return Promise.resolve({ labels: seed.labels, active: true, cards });
    });
  }

  // ───────────────────────────── writing ─────────────────────────────

  private write(
    auth: AuthContext,
    key: string,
    input: { version: number; reason: string },
    next: (
      tx: Tx,
      t: TemplateRow,
      before: WidgetRow[],
    ) => Promise<{ labels: Record<string, string>; active: boolean; cards: { id?: string; card: Saved }[] }>,
  ): Promise<Template> {
    const { tenantId, userId } = auth;
    return this.prisma.withTenant(tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM dashboard_templates WHERE key = ${key} FOR UPDATE`;
      const row = await tx.dashboardTemplate.findFirst({ where: { key } });
      if (!row) throw new AppError('NOT_FOUND', 'Dashboard not found');
      const t = templateRow(row);
      if (t.version !== input.version)
        throw new AppError('CONFLICT', 'The dashboard was changed by someone else. Reload and try again.', {
          reason: 'VERSION_CONFLICT',
          currentVersion: t.version,
        });
      const before = await widgetsOf(tx, t.id);
      const { labels, active, cards } = await next(tx, t, before);
      const now = new Date();
      await tx.dashboardTemplate.update({
        where: { id: t.id },
        data: { labels, active, version: t.version + 1, updatedAt: now },
      });
      const kept = cards.flatMap((c) => (c.id ? [c.id] : []));
      await tx.dashboardWidget.deleteMany({ where: { templateId: t.id, id: { notIn: kept } } });
      for (const [i, { id, card }] of cards.entries()) {
        const { widget, labels: own, config, ...rest } = card;
        const data = {
          ...rest,
          widgetKey: widget,
          labels: own ?? Prisma.DbNull,
          config: config as Prisma.InputJsonObject,
          sortOrder: (i + 1) * 10,
          updatedAt: now,
        };
        if (id) await tx.dashboardWidget.update({ where: { id }, data });
        else await tx.dashboardWidget.create({ data: { ...data, tenantId, templateId: t.id } });
      }
      const after = await widgetsOf(tx, t.id);
      const shown = (x: Pick<TemplateRow, 'labels' | 'active'>, list: readonly WidgetRow[]) => ({
        labels: x.labels,
        active: x.active,
        widgets: list.map(({ sortOrder: _, ...w }) => w),
      });
      await this.audit.record(tx, {
        tenantId,
        actorUserId: userId,
        action: 'dashboard.template_updated',
        entity: 'dashboard_template',
        entityId: t.id,
        before: shown(t, before),
        after: shown({ labels, active }, after),
        reason: input.reason,
        metadata: { key: t.key, version: t.version + 1 },
      });
      // phones load the layout again when the version of the configuration goes up (§3.4)
      await this.config.bump(tx, tenantId, {
        changeType: 'dashboard.template_updated',
        reason: input.reason,
        actor: { type: 'TENANT_USER', id: userId },
      });
      return this.view(tx, { ...t, labels, active, version: t.version + 1 });
    });
  }

  /** Every card of the request: its id is one of this dashboard, its settings fit, and what it names exists. */
  private async checked(
    tx: Tx,
    list: NonNullable<Update['widgets']>,
    dashboard: string,
    before: readonly WidgetRow[],
    terms: Terms,
  ): Promise<{ id?: string; card: Saved }[]> {
    const have = new Map(before.map((w) => [w.id, w]));
    const kpis = await this.kpis.load(tx);
    const known = new Set(kpis.map((k) => k.code));
    const aboutTargets = new Set(
      kpis.filter((k) => k.versions.some((v) => v.formula?.kind === 'TARGET')).map((k) => k.code),
    );
    const types = await masterValues(tx, 'target_type');
    const { byKey } = await this.permissions.loadTx(tx);
    const seen = new Set<string>();
    const issues: FieldIssue[] = [];
    const out = list.map((w, i) => {
      const at = `widgets.${i}`;
      const say = (path: string, code: string, params?: Record<string, unknown>) =>
        issues.push({ path: `${at}.${path}`, code, ...(params ? { params } : {}) });
      if (w.id) {
        const old = have.get(w.id);
        if (!old) say('id', 'NOT_IN_LIST');
        else if (old.widget !== w.widget) say('widget', 'NOT_ALLOWED');
        if (seen.has(w.id)) say('id', 'DUPLICATE');
        seen.add(w.id);
      }
      w.extraPermissions.forEach((k, n) => {
        if (!byKey.get(k)?.isActive) say(`extraPermissions.${n}`, 'NOT_IN_LIST', { list: 'permissions' });
      });
      const r = CONFIG[w.widget].safeParse(w.config);
      const config = (r.success ? r.data : {}) as Record<string, unknown>;
      if (!r.success) for (const { path } of zodIssues(r.error)) say(path ? `config.${path}` : 'config', 'INVALID');
      const old = w.id ? have.get(w.id) : undefined;
      const had = new Set([...((old?.config.codes as string[] | undefined) ?? []), old?.config.code]);
      const check = (code: string, path: string) => {
        if (!known.has(code)) say(path, 'UNKNOWN_KPI', { code });
        // a card that has the figure already may keep it: the other cards of the dashboard can still be saved
        else if (!types.size && aboutTargets.has(code) && !had.has(code))
          say(path, 'NOT_ALLOWED', { code, reason: 'NO_TARGET_TYPE' });
      };
      (config.codes as string[] | undefined)?.forEach((code, n) => check(code, `config.codes.${n}`));
      if (typeof config.code === 'string') check(config.code, 'config.code');
      for (const key of ['targetType', 'type'] as const)
        if (typeof config[key] === 'string' && !types.has(config[key]))
          say(`config.${key}`, 'NOT_IN_LIST', { list: 'target_type' });
      (config.types as string[] | undefined)?.forEach((code, n) => {
        if (!types.has(code)) say(`config.types.${n}`, 'NOT_IN_LIST', { list: 'target_type' });
      });
      const own = w.labels ? texts(w.labels) : null;
      const card: Saved = {
        widget: w.widget,
        labels: own && old?.labels ? withoutTerms(own, old.labels, titleTermLabels(dashboard, w.widget), terms) : own,
        config,
        enabled: w.enabled,
        size: w.size,
        surface: w.surface,
        extraPermissions: [...new Set(w.extraPermissions)],
      };
      return { id: w.id, card };
    });
    if (issues.length) throw invalid('The dashboard is not valid', issues);
    return out;
  }

  // ───────────────────────────── views ─────────────────────────────

  private head(t: TemplateRow, cards: readonly WidgetRow[], terms: Terms) {
    const seed = seedOf(t.key);
    const same =
      !!seed &&
      t.active &&
      isDeepStrictEqual(t.labels, seed.labels) &&
      isDeepStrictEqual(cards.map(saved), seedCards(seed));
    return {
      key: t.key,
      labels: withTerms(t.labels, DASHBOARD_TERM_LABELS.get(t.key), terms),
      surface: t.surface as Template['surface'],
      match: t.match,
      priority: t.priority,
      active: t.active,
      version: t.version,
      changed: !same,
    };
  }

  private async view(tx: Tx, t: TemplateRow): Promise<Template> {
    const cards = await widgetsOf(tx, t.id);
    const terms = await termsOf(tx);
    const types = [...(await masterValues(tx, 'target_type')).keys()];
    return {
      ...this.head(t, cards, terms),
      widgets: cards.map(({ id, sortOrder: _, ...w }) => ({
        id,
        ...w,
        labels: w.labels && withTerms(w.labels, titleTermLabels(t.key, w.widget), terms),
        surface: w.surface as Template['surface'],
      })),
      catalogue: WIDGETS.map((widget) => {
        const e = WIDGET_CATALOGUE[widget];
        const defaults = CONFIG[widget].parse({}) as Record<string, unknown>;
        return {
          widget,
          labels: withTerms(e.labels, CARD_TERM_LABELS[widget], terms),
          requires: [...e.requires],
          ...(e.anyOf ? { anyOf: [...e.anyOf] } : {}),
          module: e.module,
          fields: e.fields.map(({ options, ...f }) => {
            const list = f.key === 'targetType' ? types : options;
            return { ...f, ...(list ? { options: [...list] } : {}), default: defaults[f.key] ?? null };
          }),
          ...(e.waits ? { available: false as const } : {}),
        };
      }),
      optionKeys: {
        alerts: Object.entries(ALERT_ACCESS).map(([key, a]) => ({ key, requires: a.requires, module: a.module })),
        counts: Object.entries(COUNT_ACCESS).map(([key, a]) => ({ key, requires: a.requires, module: a.module })),
      },
      maxWidgets: MAX_WIDGETS,
    };
  }
}
