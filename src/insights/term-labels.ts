import type { WidgetKey } from '../contracts/dashboards.js';
import type { TermText } from '../masters/term-text.js';

const T = (en: string, hi: string, mr: string): TermText => ({ en, hi, mr });

/**
 * Where the names of the platform's KPIs and cards contain a word that organizations can rename. Without a renamed word
 * each text is exactly the default (KPI_CATALOGUE, WIDGET_CATALOGUE, DASHBOARD_TEMPLATES): a test compares them, and finds
 * a default with such a word that is missing here.
 */
export const KPI_TERM_LABELS: ReadonlyMap<string, TermText> = new Map([
  ['attendance_pct', T('{{term.attendance}} %', '{{term.attendance}} %', 'उपस्थिती %')],
  ['planned_visits', T('Planned {{term.visits}}', 'नियोजित {{term.visits}}', 'नियोजित {{term.visits}}')],
  ['completed_visits', T('Completed {{term.visits}}', 'पूर्ण {{term.visits}}', 'पूर्ण {{term.visits}}')],
  ['visit_adherence_pct', T('{{term.visit}} adherence %', '{{term.visit}} अनुपालन %', '{{term.visit}} अनुपालन %')],
  ['productive_visit_pct', T('Productive {{term.visit}} %', 'उत्पादक {{term.visit}} %', 'उत्पादक {{term.visits}} %')],
  ['missed_visits', T('Missed {{term.visits}}', 'छूटी {{term.visits}}', 'चुकलेल्या {{term.visits}}')],
  ['pending_visits', T('Pending {{term.visits}}', 'लंबित {{term.visits}}', 'प्रलंबित {{term.visits}}')],
  ['carry_forward_count', T('Carry-forward count', 'आगे बढ़ाई गई {{term.visits}}', 'पुढे ढकललेल्या {{term.visits}}')],
  ['unplanned_visits', T('Unplanned {{term.visits}}', 'अनियोजित {{term.visits}}', 'अनियोजित {{term.visits}}')],
  ['order_count', T('{{term.order}} count', '{{term.order}} संख्या', '{{term.order}} संख्या')],
  ['new_customers', T('New {{term.customers}}', 'नए {{term.customers}}', 'नवीन {{term.customers}}')],
  ['target_achievement_pct', T('{{term.target}} achievement %', '{{term.target}} उपलब्धि %', '{{term.target}} साध्य %')],
  ['task_completion_pct', T('{{term.task}} completion %', '{{term.task}} पूर्णता %', 'कार्य पूर्णता %')],
  ['expense_per_visit', T('Expense per {{term.visit}}', 'प्रति {{term.visit}} खर्च', 'प्रति {{term.visit}} खर्च')],
]);

/** Titles of the cards. */
export const CARD_TERM_LABELS: Partial<Record<WidgetKey, TermText>> = {
  attendance_today: T('{{term.attendance}} today', 'आज की {{term.attendance}}', 'आजची उपस्थिती'),
  visits_today: T('{{term.visits}} today', 'आज की {{term.visits}}', 'आजच्या {{term.visits}}'),
  missed_today: T('Missed {{term.visits}}', 'छूटी हुई {{term.visits}}', 'चुकलेल्या {{term.visits}}'),
  visit_trend: T('{{term.visits}} over time', 'समय के साथ {{term.visits}}', 'कालानुसार {{term.visits}}'),
  tasks_open: T('Open {{term.tasks}}', 'खुले {{term.tasks}}', 'खुली {{term.tasks}}'),
  my_beat_today: T('My {{term.beat}} today', 'आज की मेरी {{term.beat}}', 'आजची माझी {{term.beat}}'),
  my_visits: T('My {{term.visits}}', 'मेरी {{term.visits}}', 'माझ्या {{term.visits}}'),
  my_tasks: T('My {{term.tasks}}', 'मेरे {{term.tasks}}', 'माझी {{term.tasks}}'),
  my_target: T('My {{term.target}}', 'मेरा {{term.target}}', 'माझे {{term.target}}'),
  my_attendance: T('My {{term.attendance}}', 'मेरी {{term.attendance}}', 'माझी उपस्थिती'),
};

/** Names of dashboards. */
export const DASHBOARD_TERM_LABELS: ReadonlyMap<string, TermText> = new Map([
  ['TEAM_LEADER', T('My {{term.team}} today', 'आज मेरी {{term.team}}', 'आज माझी {{term.team}}')],
  ['MANAGER', T('My {{term.team}}', 'मेरी {{term.team}}', 'माझी {{term.team}}')],
]);

/** Titles that a default dashboard gives a card instead of the card's own. */
const TITLES: readonly { dashboard: string; widget: WidgetKey; text: TermText }[] = [
  { dashboard: 'ORG_ADMIN', widget: 'kpi_row', text: T('{{term.visits}}', '{{term.visits}}', '{{term.visits}}') },
  {
    dashboard: 'ORG_ADMIN',
    widget: 'node_comparison',
    text: T('{{term.team}} performance', '{{term.team}} का प्रदर्शन', 'टीमची कामगिरी'),
  },
  {
    dashboard: 'BUSINESS_HEAD',
    widget: 'node_comparison',
    text: T('{{term.territories}}', '{{term.territories}}', 'प्रदेश'),
  },
];
export const titleTermLabels = (dashboard: string, widget: WidgetKey): TermText | undefined =>
  TITLES.find((t) => t.dashboard === dashboard && t.widget === widget)?.text;
