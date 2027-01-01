import { Injectable, Logger } from '@nestjs/common';
import type { z } from 'zod';
import { type IsoDay, todayIn } from '../../common/dates.js';
import type { AuthContext } from '../../common/decorators/auth-context.js';
import { AppError, type FieldIssue, invalid } from '../../common/errors/app-error.js';
import {
  DASHBOARD_FILTERS,
  type DashboardChoiceRequest,
  type DashboardFilter,
  type DashboardLayout,
  type DashboardList,
  type MobileDashboard,
  type MobileDashboardQuery,
  type WidgetData,
  type WidgetDataRequest,
} from '../../contracts/dashboards.js';
import { type FigurePeriod, PERIOD_PRESETS } from '../../contracts/insights.js';
import { type Terms, termsOf, withTerms } from '../../masters/term-text.js';
import { TEAM_LIVE_BLOCKS } from '../../monitoring/team-live.service.js';
import { OrgSetupService } from '../../org-setup/org-setup.service.js';
import { masterValues } from '../../planning/planning-masters.js';
import { PrismaService, type Tx } from '../../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../../rbac/authz.service.js';
import { CardGate, personOf } from '../card-gate.js';
import { type LoadedKpi, readMeta, textIn, versionOn } from '../kpi/definitions.js';
import { FigureAccess } from '../kpi/figure-access.js';
import type { FigureDays } from '../kpi/figure-period.js';
import { FiguresService } from '../kpi/figures.service.js';
import { KpiDefinitionsService } from '../kpi/kpi-definitions.service.js';
import { CARD_TERM_LABELS, DASHBOARD_TERM_LABELS, titleTermLabels } from '../term-labels.js';
import { type Card, type CardBase, type CardFilters, openCard, ownCard } from '../widgets/card.js';
import { configOf, WIDGET_CATALOGUE } from '../widgets/catalogue.js';
import { type FigureCall, FigureCards } from '../widgets/figure-cards.js';
import { TargetCards } from '../widgets/target-cards.js';
import { WorkCards } from '../widgets/work-cards.js';
import { DEFAULT_PERIOD } from './defaults.js';
import {
  alertsFor,
  cardOn,
  type Channel,
  codesFor,
  countsFor,
  filtersOf,
  openingKeys,
  type ShowContext,
  shows,
  showsTargets,
  surfacesOf,
  type TemplateRow,
  templateRow,
  templatesFor,
  widgetRow,
  type WidgetRow,
  widgetsOf,
} from './store.js';

type Layout = z.output<typeof DashboardLayout>;
type Data = z.output<typeof WidgetData>;
type Request = z.output<typeof WidgetDataRequest>;
type Period = z.output<typeof FigurePeriod>;
type Preset = (typeof PERIOD_PRESETS)[number];
type Choice = { hidden: string[]; order: string[]; period: Preset | null };
/** Who asks, on which channel: every method takes it from the guards, never from the request. */
export type Caller = { auth: AuthContext; authz: EffectiveAuthz; modules: ReadonlySet<string>; channel: Channel };
/** What all cards of a person have in common; read once for the whole dashboard of the phone. */
type Desk = Caller & {
  now: Date;
  today: IsoDay;
  timezone: string;
  weekStart: number;
  language: string;
  kpis: LoadedKpi[];
  /** The organization's words */
  terms: Terms;
  /** One answer with all cards: none of them may hold up the others by calculating coverage of many people */
  page?: true;
};

/** The type of target that the figures of a card are about */
type AboutTarget = { code: string; label: string };

/** Cards of the phone that are calculated at the same time: one person must not take every connection. */
const AT_ONCE = 3;
const notFound = () => new AppError('NOT_FOUND', 'Not found');
const isPreset = (p: string | null): p is Preset => (PERIOD_PRESETS as readonly string[]).includes(p ?? '');

/** Dashboards of the signed-in person (PHASE11_CONTRACT §3, §8.2). */
@Injectable()
export class DashboardsService {
  private readonly log = new Logger(DashboardsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly org: OrgSetupService,
    private readonly access: FigureAccess,
    private readonly definitions: KpiDefinitionsService,
    private readonly figures: FiguresService,
    private readonly work: WorkCards,
    private readonly cards: FigureCards,
    private readonly targets: TargetCards,
    private readonly gate: CardGate,
  ) {}

  // ───────────────────────────── layout ─────────────────────────────

  list(c: Caller): Promise<z.output<typeof DashboardList>> {
    return this.prisma.withTenant(c.auth.tenantId, async (tx) => {
      const desk = await this.desk(tx, c);
      return this.names(desk, await templatesFor(tx, c.authz, c.channel));
    });
  }

  layout(c: Caller, key: string): Promise<Layout> {
    return this.prisma.withTenant(c.auth.tenantId, async (tx) => {
      const desk = await this.desk(tx, c);
      const t = this.mine(await templatesFor(tx, c.authz, c.channel), key);
      return this.layoutOf(desk, t, await this.visible(tx, desk, t), await this.choice(tx, c.auth, t.key));
    });
  }

  /** My hidden cards, order and period. An id that is no card of mine on this dashboard is refused, not stored. */
  choose(c: Caller, key: string, input: z.output<typeof DashboardChoiceRequest>): Promise<Layout> {
    return this.prisma.withTenant(c.auth.tenantId, async (tx) => {
      const desk = await this.desk(tx, c);
      const t = this.mine(await templatesFor(tx, c.authz, c.channel), key);
      const cards = await this.visible(tx, desk, t);
      const own = new Set(cards.map((w) => w.id));
      const wrong = (['hidden', 'order'] as const).flatMap((path) =>
        input[path].flatMap((id, i): FieldIssue[] => {
          if (!own.has(id)) return [{ path: `${path}.${i}`, code: 'NOT_IN_LIST' }];
          return input[path].indexOf(id) === i ? [] : [{ path: `${path}.${i}`, code: 'DUPLICATE' }];
        }),
      );
      if (wrong.length) throw invalid('This card is not on the dashboard', wrong);
      const { tenantId, userId } = c.auth;
      const saved = { hidden: input.hidden, order: input.order, periodPreset: input.period, updatedAt: desk.now };
      await tx.userDashboard.upsert({
        where: { tenantId_userId_templateKey: { tenantId, userId, templateKey: t.key } },
        create: { tenantId, userId, templateKey: t.key, ...saved },
        update: saved,
      });
      return this.layoutOf(desk, t, cards, input);
    });
  }

  private mine(list: readonly TemplateRow[], key: string): TemplateRow {
    const t = list.find((x) => x.key === key);
    if (!t) throw notFound();
    return t;
  }

  private async choice(tx: Tx, auth: AuthContext, key: string): Promise<Choice> {
    const { tenantId, userId } = auth;
    const r = await tx.userDashboard.findUnique({
      where: { tenantId_userId_templateKey: { tenantId, userId, templateKey: key } },
    });
    return {
      hidden: r?.hidden ?? [],
      order: r?.order ?? [],
      period: r && isPreset(r.periodPreset) ? r.periodPreset : null,
    };
  }

  private async desk(tx: Tx, c: Caller): Promise<Desk> {
    const s = await this.org.settingsOf(tx, c.auth.tenantId);
    const u = await tx.user.findUnique({ where: { id: c.auth.userId }, select: { language: true } });
    const now = new Date();
    return {
      ...c,
      now,
      today: todayIn(s.timezone, now),
      timezone: s.timezone,
      weekStart: s.weekStart,
      language: u?.language ?? s.defaultLanguage,
      kpis: await this.definitions.load(tx),
      terms: await termsOf(tx),
    };
  }

  private context(d: Desk, t: TemplateRow): ShowContext {
    return {
      viewer: { permissions: d.authz.permissions, modules: d.modules },
      surfaces: surfacesOf(t, d.authz.permissions),
      kpis: d.kpis,
      today: d.today,
    };
  }

  /** The cards I may see here, in the order of the organization. */
  private async visible(tx: Tx, d: Desk, t: TemplateRow): Promise<WidgetRow[]> {
    const c = this.context(d, t);
    return (await widgetsOf(tx, t.id)).filter((w) => cardOn(w, d.channel) && shows(w, c));
  }

  private names(d: Desk, list: readonly TemplateRow[]): z.output<typeof DashboardList> {
    return list.map((t) => ({
      key: t.key,
      title: this.title(d, t),
      surface: t.surface as 'WEB' | 'MOBILE' | 'BOTH',
    }));
  }

  private title(d: Desk, t: TemplateRow): string {
    return textIn(withTerms(t.labels, DASHBOARD_TERM_LABELS.get(t.key), d.terms), d.language, t.key);
  }

  private layoutOf(d: Desk, t: TemplateRow, cards: readonly WidgetRow[], mine: Choice): Layout {
    const hidden = new Set(mine.hidden);
    const at = new Map(mine.order.map((id, i) => [id, i]));
    const place = (id: string) => at.get(id) ?? Infinity;
    const c = this.context(d, t);
    // equal places (Infinity − Infinity is no number) keep the order of the organization
    const sorted = [...cards].sort((a, b) => (place(a.id) === place(b.id) ? 0 : place(a.id) - place(b.id)));
    return {
      key: t.key,
      title: this.title(d, t),
      version: t.version,
      period: { preset: mine.period ?? DEFAULT_PERIOD },
      filters: DASHBOARD_FILTERS.filter((f) => cards.some((w) => filtersOf(w, c.viewer).includes(f))),
      widgets: sorted.map((w) => {
        const e = WIDGET_CATALOGUE[w.widget];
        const base = withTerms(e.labels, CARD_TERM_LABELS[w.widget], d.terms);
        const own = w.labels && withTerms(w.labels, titleTermLabels(t.key, w.widget), d.terms);
        return {
          id: w.id,
          widget: w.widget,
          title: textIn(own ?? base, d.language, textIn(base, d.language, w.widget)),
          size: w.size,
          config: this.settings(w, c),
          usesPeriod: !!e.period && !w.config.period,
          usesFilters: filtersOf(w, c.viewer),
          ...(hidden.has(w.id) ? { hidden: true as const } : {}),
        };
      }),
    };
  }

  /** The settings as the person may know them: not the name of a figure, alert or count that is closed to them. */
  private settings(w: WidgetRow, c: ShowContext): Record<string, unknown> {
    const { config } = w;
    if ('codes' in config) {
      const codes = codesFor(w, c);
      // the type of target says something only next to a figure about targets
      return { ...config, codes, ...('targetType' in config && !showsTargets(w, c) ? { targetType: null } : {}) };
    }
    if (w.widget === 'alerts') return { ...config, alerts: alertsFor(w, c) };
    if (w.widget === 'org_counts') return { ...config, counts: countsFor(w, c) };
    return config;
  }

  // ───────────────────────────── data ─────────────────────────────

  /**
   * One card (§8.2). Everything is checked again with every request: the dashboard is still mine, the card is still on
   * it, its keys and module, and every chosen id. Whatever is wrong answers 404, so an id says nothing about itself.
   */
  data(c: Caller, id: string, input: Request): Promise<Data> {
    return this.gate.run(personOf(c.auth), () => this.one(c, id, input));
  }

  private async one(c: Caller, id: string, input: Request): Promise<Data> {
    const found = await this.prisma.withTenant(c.auth.tenantId, async (tx) => {
      const [w] = (await tx.dashboardWidget.findMany({ where: { id } })).flatMap(widgetRow);
      const row = w && (await tx.dashboardWidget.findUnique({ where: { id }, select: { template: true } }));
      if (!w || !row) return null;
      const t = templateRow(row.template);
      if (!(await templatesFor(tx, c.authz, c.channel)).some((x) => x.id === t.id)) return null;
      const desk = await this.desk(tx, c);
      if (!cardOn(w, c.channel) || !shows(w, this.context(desk, t))) return null;
      return {
        desk,
        t,
        w,
        period: input.period ?? { preset: (await this.choice(tx, c.auth, t.key)).period ?? DEFAULT_PERIOD },
      };
    });
    if (!found) throw notFound();
    return this.card(found.desk, found.t, found.w, { ...input, period: found.period });
  }

  /** Layout and data in one answer (§10.1). A card that fails has its error, the others stay. */
  async phone(c: Caller, q: z.output<typeof MobileDashboardQuery>): Promise<z.output<typeof MobileDashboard>> {
    const { desk, templates, t, cards, mine } = await this.prisma.withTenant(c.auth.tenantId, async (tx) => {
      const templates = await templatesFor(tx, c.authz, c.channel);
      const t = q.key ? this.mine(templates, q.key) : templates[0];
      if (!t) throw notFound();
      const desk: Desk = { ...(await this.desk(tx, c)), page: true };
      return { desk, templates, t, cards: await this.visible(tx, desk, t), mine: await this.choice(tx, c.auth, t.key) };
    });
    const layout = this.layoutOf(desk, t, cards, mine);
    const byId = new Map(cards.map((w) => [w.id, w]));
    const wanted = layout.widgets.filter((w) => !w.hidden).map((w) => byId.get(w.id)!);
    const period = { preset: q.period ?? layout.period.preset };
    const data: z.output<typeof MobileDashboard>['data'] = [];
    // the phone waits for the whole page, so its cards share one waiting time
    const until = this.gate.until();
    let next = 0;
    const worker = async () => {
      for (let i = next++; i < wanted.length; i = next++) {
        const w = wanted[i]!;
        try {
          const ask = { period, page: 1, ...(q.nodeId ? { nodeId: q.nodeId } : {}) };
          data[i] = {
            id: w.id,
            data: await this.gate.run(personOf(c.auth), () => this.card(desk, t, w, ask), until),
            error: null,
          };
        } catch (e) {
          if (!(e instanceof AppError)) this.log.error(e instanceof Error ? e.stack : String(e), `card ${w.widget}`);
          data[i] = { id: w.id, data: null, error: e instanceof AppError ? e.code : 'INTERNAL_ERROR' };
        }
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    return { templates: this.names(desk, templates), layout, data };
  }

  private async card(d: Desk, t: TemplateRow, w: WidgetRow, input: Request & { period: Period }): Promise<Data> {
    const c = this.context(d, t);
    const given = DASHBOARD_FILTERS.filter((f) => input[f] !== undefined);
    const usable = filtersOf(w, c.viewer);
    const used = given.filter((f) => usable.includes(f));
    const filters = Object.fromEntries(used.map((f) => [f, input[f]!])) as CardFilters;
    const ignored = new Set(given.filter((f) => !used.includes(f)));
    const own = w.config.period as Preset | null | undefined;
    const period: Period = own ? { preset: own } : input.period;
    const { data, more, targetType } = await this.calculate(d, w, c, filters, period, input.page);
    for (const f of more) ignored.add(f);
    return {
      id: w.id,
      widget: w.widget,
      generatedAt: d.now.toISOString(),
      filterIgnored: DASHBOARD_FILTERS.filter((f) => ignored.has(f)),
      ...(targetType === undefined ? {} : { targetType }),
      data,
    } as Data;
  }

  private async calculate(
    d: Desk,
    w: WidgetRow,
    c: ShowContext,
    filters: CardFilters,
    period: Period,
    page: number,
  ): Promise<{ data: unknown; more: DashboardFilter[]; targetType?: AboutTarget | null }> {
    // what the figures about targets are about; null = the organization has no type of target
    let about: AboutTarget | null | undefined;
    const done = await this.dataOf(d, w, c, filters, period, page, (t) => (about = t));
    return about === undefined ? done : { ...done, targetType: about };
  }

  private async dataOf(
    d: Desk,
    w: WidgetRow,
    c: ShowContext,
    filters: CardFilters,
    period: Period,
    page: number,
    says: (type: AboutTarget | null) => void,
  ): Promise<{ data: unknown; more: DashboardFilter[] }> {
    const e = WIDGET_CATALOGUE[w.widget];
    const { auth, authz, modules, today } = d;
    const { surfaces } = c;
    const only = (data: unknown) => ({ data, more: [] });
    const base = (tx: Tx): CardBase => ({
      tx,
      auth,
      viewer: c.viewer,
      now: d.now,
      today,
      timezone: d.timezone,
      language: d.language,
    });
    /** A card that is one short transaction */
    const work = (make: (card: Card, base: CardBase) => Promise<unknown>) =>
      this.prisma.withTenant(auth.tenantId, async (tx) => {
        const b = base(tx);
        const card = e.own ? ownCard(this.access, b) : await openCard(this.access, b, surfaces, e.requires, filters);
        if (!card) throw notFound();
        return only(await make(card, b));
      });
    /** A card whose lines have keys of their own */
    const lines = (make: (open: (key: string) => Promise<Card | null>, b: CardBase) => Promise<unknown>) =>
      this.prisma.withTenant(auth.tenantId, async (tx) => {
        const b = base(tx);
        const data = await make((key) => openCard(this.access, b, surfaces, [key], filters), b);
        if (!data) throw notFound();
        return only(data);
      });
    const figures = async (): Promise<FigureCall> => {
      const target = (code: string) => {
        const k = d.kpis.find((x) => x.code === code);
        return !!k && versionOn(k.versions, today)?.formula?.kind === 'TARGET';
      };
      const all = codesFor(w, c);
      const wanted = 'targetType' in w.config ? (w.config.targetType as string | null) : null;
      const type = all.some(target) ? await this.targetType(d, wanted) : undefined;
      if (type !== undefined) says(type);
      // without a type of target there is nothing that these figures could be about
      const codes = type ? all : all.filter((x) => !target(x));
      const days = await this.days(d, period);
      return {
        ...{ auth, authz, modules, surfaces, today, period, days, filters },
        codes,
        targetType: type?.code ?? null,
        storedOnly: !!d.page,
      };
    };

    switch (w.widget) {
      case 'kpi_row': {
        const { data, ignored } = await this.cards.kpiRow(await figures());
        return { data, more: ignored };
      }
      case 'my_kpis':
        return only((await this.cards.myKpis(await figures())).data);
      case 'visit_trend': {
        const { data, ignored } = await this.cards.trend(await figures(), configOf('visit_trend', w.config));
        return { data, more: ignored };
      }
      case 'coverage': {
        const { data, ignored } = await this.cards.coverage(await figures());
        return { data, more: ignored };
      }
      case 'node_comparison':
        return only(await this.cards.comparison(await figures(), configOf('node_comparison', w.config), page));
      case 'ranking': {
        const q = configOf('ranking', w.config);
        const k = d.kpis.find((x) => x.code === q.code);
        const down = !!k && (versionOn(k.versions, today) ?? readMeta(k.definition)).direction === 'DOWN';
        return only(await this.cards.ranking(await figures(), q, openingKeys(w, c.viewer), down, page));
      }
      case 'my_target':
        return only(await this.cards.myTarget(await figures()));
      case 'target_achievement': {
        const q = configOf('target_achievement', w.config);
        const { data, ignored } = await this.targets.achievement(await figures(), q);
        return { data, more: ignored };
      }
      case 'target_trend': {
        const q = configOf('target_trend', w.config);
        const type = await this.targetType(d, q.type);
        says(type);
        const { data, ignored } = await this.targets.trend(await figures(), q, type?.code ?? null);
        return { data, more: ignored };
      }
      case 'team_live': {
        const { depth } = configOf('team_live', w.config);
        const opening = openingKeys(w, c.viewer);
        const found = await this.prisma.withTenant(auth.tenantId, async (tx) => {
          const b = base(tx);
          // each block of the card follows its own key; the choice must be open for one of those that open the card
          for (const surface of surfaces) {
            const card = await openCard(this.access, b, [surface], [], filters);
            if (!card) continue;
            const keys = new Set<string>();
            for (const key of TEAM_LIVE_BLOCKS.filter((k) => authz.permissions.has(k)))
              if (await openCard(this.access, b, [surface], [key], filters)) keys.add(key);
            if (opening.some((k) => keys.has(k))) return { card, keys };
          }
          return null;
        });
        if (!found) throw notFound();
        return only(await this.cards.teamLive(await figures(), found.card, found.keys, depth));
      }
      case 'org_counts':
        return lines((open) => this.work.orgCounts(countsFor(w, c), open));
      case 'alerts':
        return lines((open) => this.work.alerts(alertsFor(w, c), Object.keys(filters).length > 0, open));
      case 'attendance_today':
      case 'absent_today': {
        const { length } = configOf(w.widget, w.config);
        return work((card) => this.work.attendance(card, length, page, w.widget === 'absent_today'));
      }
      case 'visits_today':
      case 'my_visits':
        return work((card) => this.work.visits(card));
      case 'missed_today':
        return work((card) => this.work.missed(card, configOf('missed_today', w.config), page));
      case 'approvals_waiting':
        return work((card) => this.work.approvals(card));
      case 'exceptions_open':
        return work((card) => this.work.exceptions(card, configOf('exceptions_open', w.config)));
      case 'replanning_actions':
        return work((card) => this.work.replanning(card, configOf('replanning_actions', w.config), page));
      case 'open_issues':
        return work((card) => this.work.issues(card));
      case 'tasks_open':
        return work((card) => this.work.tasks(card, true));
      case 'my_tasks':
        return work((card) => this.work.tasks(card, false));
      case 'live_map':
        return work((card) => this.work.liveMap(card));
      case 'my_beat_today':
        return work((card) => this.work.myBeat(card));
      case 'my_pending_work':
        return work((card) => this.work.myPending(card));
      case 'my_attendance':
        return work((card) => this.work.myAttendance(card));
    }
  }

  private days(d: Desk, period: Period): Promise<FigureDays> {
    return this.prisma.withTenant(d.auth.tenantId, (tx) => this.figures.days(tx, d, period));
  }

  /** The type of target of a card: its own setting, else the first one of the organization. */
  private targetType(d: Desk, wanted: string | null): Promise<AboutTarget | null> {
    return this.prisma.withTenant(d.auth.tenantId, async (tx) => {
      const types = await masterValues(tx, 'target_type');
      const type = types.get(wanted ?? '') ?? [...types.values()][0];
      return type ? { code: type.code, label: textIn(type.labels, d.language, type.code) } : null;
    });
  }
}
