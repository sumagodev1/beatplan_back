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

/**
 * Titles of the standard reports (`renamedTitle`): used only in a language in which the organization chose another word.
 * Of two texts the first with such a word counts: the plan has a word of its own, and the beat inside it another.
 * RPT-11 in Hindi and Marathi: "missed" bends with the gender of the word, so it belongs to "काम" and the word stands in
 * brackets (language check; the delivered names stay).
 */
export const REPORT_TERM_LABELS: ReadonlyMap<string, readonly TermText[]> = new Map([
  ['RPT-01', [T('Daily {{term.attendance}}', 'दैनिक {{term.attendance}}', 'दैनंदिन {{term.attendance}}')]],
  ['RPT-02', [T('{{term.attendance}} Summary', '{{term.attendance}} सारांश', '{{term.attendance}} सारांश')]],
  ['RPT-05', [T('{{term.employee}} Activity', '{{term.employee}} गतिविधि', '{{term.employee}} कामकाज')]],
  [
    'RPT-08',
    [
      T('{{term.beat_plan}} Adherence', '{{term.beat_plan}} पालन', '{{term.beat_plan}} पालन'),
      T('{{term.beat}} Plan Adherence', '{{term.beat}} प्लान पालन', '{{term.beat}} प्लॅन पालन'),
    ],
  ],
  [
    'RPT-09',
    [
      T(
        'Planned vs Actual {{term.visits}}',
        'नियोजित बनाम वास्तविक {{term.visits}}',
        'नियोजित विरुद्ध प्रत्यक्ष {{term.visits}}',
      ),
    ],
  ],
  ['RPT-10', [T('{{term.customer}} Coverage', '{{term.customer}} कवरेज', '{{term.customer}} कव्हरेज')]],
  ['RPT-11', [T('Missed {{term.visits}}', 'छूटा हुआ काम ({{term.visits}})', 'चुकलेले काम ({{term.visits}})')]],
  ['RPT-12', [T('Unplanned {{term.visits}}', 'अनियोजित {{term.visits}}', 'अनियोजित {{term.visits}}')]],
  ['RPT-13', [T('{{term.visit}} Outcome Analysis', '{{term.visit}} परिणाम विश्लेषण', '{{term.visit}} निष्कर्ष विश्लेषण')]],
  ['RPT-14', [T('{{term.employee}} Productivity', '{{term.employee}} उत्पादकता', '{{term.employee}} उत्पादकता')]],
  ['RPT-15', [T('{{term.task}} Completion', '{{term.task}} पूर्णता', '{{term.task}} पूर्णता')]],
  ['RPT-16', [T('{{term.team}} Performance', '{{term.team}} प्रदर्शन', '{{term.team}} कामगिरी')]],
  ['RPT-17', [T('{{term.territory}} Performance', '{{term.territory}} प्रदर्शन', '{{term.territory}} कामगिरी')]],
  [
    'RPT-23',
    [
      T(
        '{{term.target}} vs Planned vs Actual vs Gap',
        '{{term.target}} बनाम नियोजित बनाम वास्तविक बनाम अंतर',
        '{{term.target}}, नियोजित, प्रत्यक्ष व तफावत',
      ),
    ],
  ],
  ['RPT-24', [T('{{term.claims}}', '{{term.claims}}', '{{term.claims}}')]],
]);
