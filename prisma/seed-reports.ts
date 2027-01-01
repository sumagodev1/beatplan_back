/**
 * The standard reports of the platform (PHASE11_CONTRACT §4): the single source of `report_definitions`. The migration
 * is made from it by scripts/gen-phase11-reports-sql.ts. Nothing here is read at run time.
 */
import {
  type ChartDef,
  type CodedLabels,
  type ColumnDef,
  type FilterDef,
  type Labels,
  NO_CODE,
  type Preset,
  type ReportDef,
} from '../src/insights/reports/report-types.js';

/** In the order written here */
const coded = (values: Record<string, Labels>): CodedLabels =>
  Object.entries(values).map(([code, labels]) => ({ code, labels }));
const L = (en: string, hi: string, mr: string): Labels => ({ en, hi, mr });
type SeedColumn = ColumnDef & { hidden?: true };
/** The migration that delivers a report: what was delivered once stays as it was written then */
export type ReportModule = 'B6a' | 'B6b' | 'B6c';
export type SeedReport = Omit<ReportDef, 'viewModules' | 'defaultColumns' | 'columns' | 'group' | 'detail'> & {
  since: ReportModule;
  group: keyof typeof REPORT_GROUPS;
  detail: (Pick<ReportDef, 'dataset' | 'defaultSort'> & { columns: SeedColumn[] }) | null;
  columns: SeedColumn[];
  available: boolean;
  sortOrder: number;
};

export const REPORT_GROUPS = {
  attendance: L('Attendance & leave', 'उपस्थिति और छुट्टी', 'उपस्थिती व रजा'),
  activity: L('Field activity', 'फ़ील्ड गतिविधि', 'फील्ड कामकाज'),
  tracking: L('Location & tracking', 'लोकेशन और ट्रैकिंग', 'लोकेशन व ट्रॅकिंग'),
  planning: L('Planning & visits', 'योजना और विज़िट', 'नियोजन व भेटी'),
  customers: L('Customers', 'ग्राहक', 'ग्राहक'),
  performance: L('Performance & targets', 'प्रदर्शन और लक्ष्य', 'कामगिरी व लक्ष्य'),
  work: L('Tasks, approvals & expenses', 'कार्य, मंज़ूरी और खर्च', 'कामे, मंजुरी व खर्च'),
  audit: L('Audit', 'ऑडिट', 'ऑडिट'),
  industry: L('Industry reports', 'उद्योग रिपोर्ट', 'उद्योग अहवाल'),
};

const PERSON: SeedColumn = {
  key: 'person',
  labels: L('Employee', 'कर्मचारी', 'कर्मचारी'),
  term: 'employee',
  type: 'PERSON',
  sortable: true,
};
const DAY: SeedColumn = { key: 'day', labels: L('Date', 'तारीख', 'तारीख'), type: 'DATE', sortable: true };
const col = (key: string, type: ColumnDef['type'], labels: Labels, more: Partial<SeedColumn> = {}): SeedColumn => ({
  key,
  labels,
  type,
  sortable: true,
  ...more,
});
const HIDDEN = { hidden: true as const };
const SUM = { total: 'SUM' as const };
/** Made for the rows that are shown: no order and no total */
const LATE = { sortable: false };
const GPS = { requires: ['gps.timeline.view'], module: 'gps_tracking' };

/** What the server notes at a day: codes of the software, their texts are data */
const FLAGS = coded({
  OFFLINE: L('Recorded offline', 'ऑफ़लाइन दर्ज', 'ऑफलाइन नोंद'),
  CLOCK_SKEW: L('Phone clock wrong', 'फ़ोन की घड़ी गलत', 'फोनचे घड्याळ चुकीचे'),
  NO_DEVICE_TIME: L('No time from the phone', 'फ़ोन से समय नहीं मिला', 'फोनकडून वेळ मिळाली नाही'),
  OUTSIDE_GEOFENCE: L('Outside the allowed area', 'अनुमत क्षेत्र के बाहर', 'परवानगी असलेल्या क्षेत्राबाहेर'),
  LOW_ACCURACY: L('Inaccurate position', 'लोकेशन सटीक नहीं', 'लोकेशन अचूक नाही'),
  MOCK_LOCATION: L('Mock location', 'नकली लोकेशन', 'बनावट लोकेशन'),
  SELFIE_MISSING: L('Selfie missing', 'सेल्फ़ी नहीं', 'सेल्फी नाही'),
  EVIDENCE_MISSING: L('Photo missing', 'फ़ोटो नहीं', 'फोटो नाही'),
  EVIDENCE_PENDING_UPLOAD: L('Photo not uploaded yet', 'फ़ोटो अभी अपलोड नहीं हुई', 'फोटो अजून अपलोड झाला नाही'),
  CORRECTED: L('Corrected', 'सुधारा गया', 'दुरुस्त केले'),
  AUTO_CHECKOUT: L('Automatic check-out', 'स्वतः चेक-आउट', 'आपोआप चेक-आउट'),
  AUTO_CHECKOUT_CAPPED: L('Automatic check-out, time limited', 'स्वतः चेक-आउट, समय सीमित', 'आपोआप चेक-आउट, वेळ मर्यादित'),
});
const GEOFENCE = coded({
  INSIDE: L('Inside', 'अंदर', 'आत'),
  OUTSIDE: L('Outside', 'बाहर', 'बाहेर'),
  NO_ANCHOR: L('No area set', 'कोई क्षेत्र तय नहीं', 'क्षेत्र ठरवलेले नाही'),
  NO_FIX: L('No position', 'लोकेशन नहीं', 'लोकेशन नाही'),
});
const SOURCES = coded({
  SYNC: L('Phone', 'फ़ोन', 'फोन'),
  LEAVE: L('Leave', 'छुट्टी', 'रजा'),
  CALENDAR: L('Calendar', 'कैलेंडर', 'कॅलेंडर'),
  JOB: L('Day closing', 'दिन की समाप्ति', 'दिवस बंद करणे'),
  CORRECTION: L('Correction', 'सुधार', 'दुरुस्ती'),
});
const DECISIONS = coded({
  PENDING: L('Waiting for a decision', 'निर्णय बाकी', 'निर्णय बाकी'),
  APPROVED: L('Approved', 'स्वीकृत', 'मंजूर'),
  REJECTED: L('Rejected', 'अस्वीकृत', 'नामंजूर'),
  CANCELLED: L('Cancelled', 'रद्द', 'रद्द'),
});
const EXCEPTIONS = coded({
  NO_CHECK_IN: L('No check-in', 'चेक-इन नहीं', 'चेक-इन नाही'),
  LATE: L('Late', 'देर से', 'उशिरा'),
  EARLY_EXIT: L('Left early', 'जल्दी गए', 'लवकर गेले'),
  NO_CHECK_OUT: L('No check-out', 'चेक-आउट नहीं', 'चेक-आउट नाही'),
  SHORT_HOURS: L('Short hours', 'कम घंटे', 'कमी तास'),
});
const PARTS = coded({
  FULL: L('Full days', 'पूरे दिन', 'पूर्ण दिवस'),
  HALF: L('With a half day', 'आधे दिन के साथ', 'अर्ध्या दिवसासह'),
});
const GAP_REASONS = coded({
  GPS_OFF: L('Location switched off', 'लोकेशन बंद', 'लोकेशन बंद'),
  OFFLINE: L('Phone not reachable', 'फ़ोन से संपर्क नहीं', 'फोनशी संपर्क नाही'),
  NO_DATA: L('No positions received', 'लोकेशन नहीं मिली', 'लोकेशन मिळाली नाही'),
});

const STATUS = { list: 'attendance_status' };
const F = {
  status: { key: 'status', labels: L('Status', 'स्थिति', 'स्थिती'), kind: 'SELECT', ...STATUS },
  flag: { key: 'flag', labels: L('Remark', 'टिप्पणी', 'नोंद'), kind: 'SELECT', values: FLAGS },
  workType: {
    key: 'work_type',
    labels: L('Work type', 'कार्य प्रकार', 'कामाचा प्रकार'),
    kind: 'SELECT',
    list: 'work_type',
  },
} satisfies Record<string, FilterDef>;

const base = (preset: Preset, days: number, chart: ChartDef | null) => ({
  since: 'B6a' as ReportModule,
  detail: null as SeedReport['detail'],
  descriptions: {},
  term: null,
  pickers: ['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE'] as SeedReport['pickers'],
  defaultPeriod: preset,
  maxDays: days,
  fileMaxDays: days,
  chart,
  settings: {},
  exportKeys: [] as string[],
  available: true,
});

/** A stored reason that a hand-over wrote: the text of the exit or transfer is shown to nobody (P11-C65) */
const HANDED_OVER = coded({ HANDED_OVER: L('Handed over', 'सौंपा गया', 'हस्तांतरित') });
const ITEM_STATES = coded({
  PLANNED: L('Planned', 'नियोजित', 'नियोजित'),
  EXECUTED: L('Done', 'पूर्ण', 'पूर्ण'),
  MISSED: L('Missed', 'छूटा', 'चुकलेली'),
  PENDING: L('Pending', 'बाकी', 'प्रलंबित'),
  CARRIED_FORWARD: L('Carried forward', 'आगे बढ़ाया', 'पुढे नेलेली'),
  REASSIGNED: L('Reassigned', 'दूसरे को सौंपा', 'दुसऱ्याला सोपवलेली'),
  RESCHEDULED: L('Rescheduled', 'पुनर्निर्धारित', 'पुनर्नियोजित'),
  CANCELLED: L('Cancelled', 'रद्द', 'रद्द'),
});
const MOVES = {
  RESCHEDULE: L('Rescheduled', 'पुनर्निर्धारित', 'पुनर्नियोजित'),
  REASSIGN: L('Reassigned', 'दूसरे को सौंपा', 'दुसऱ्याला सोपवले'),
  CARRY_FORWARD: L('Carried forward', 'आगे बढ़ाया', 'पुढे नेले'),
};
const MISSED_DECISIONS = coded({
  OPEN: L('Open', 'खुला', 'खुले'),
  WAITING_APPROVAL: L('Waiting for approval', 'मंज़ूरी बाकी', 'मंजुरी बाकी'),
  ...MOVES,
  CLOSED: L('Closed without a move', 'बिना बदलाव बंद', 'बदल न करता बंद'),
});
const MOVE_RESULTS = coded({
  WAITING: L('Waiting for a plan', 'योजना की प्रतीक्षा', 'नियोजनाच्या प्रतीक्षेत'),
  PASSED_ON: L('Moved on again', 'फिर आगे भेजा', 'पुन्हा पुढे पाठवले'),
  CLOSED: L('Closed', 'बंद', 'बंद'),
});
const VISIT_KINDS = coded({
  PLANNED: L('Planned', 'नियोजित', 'नियोजित'),
  UNPLANNED: L('Unplanned', 'अनियोजित', 'अनियोजित'),
});
const VISIT_APPROVAL = coded({
  NOT_NEEDED: L('Not needed', 'ज़रूरी नहीं', 'गरज नाही'),
  PENDING: L('Waiting for a decision', 'निर्णय बाकी', 'निर्णय बाकी'),
  APPROVED: L('Approved', 'स्वीकृत', 'मंजूर'),
  REJECTED: L('Rejected', 'अस्वीकृत', 'नामंजूर'),
});
const RADIUS = coded({
  INSIDE: L('Inside', 'अंदर', 'आत'),
  OUTSIDE: L('Outside', 'बाहर', 'बाहेर'),
  NO_CUSTOMER_LOCATION: L('Customer without a position', 'ग्राहक की लोकेशन नहीं', 'ग्राहकाचे लोकेशन नाही'),
  NO_FIX: L('No position', 'लोकेशन नहीं', 'लोकेशन नाही'),
});
const COVERAGE_STATES = coded({
  DUE: L('Due', 'देय', 'देय'),
  COVERED: L('Due and visited', 'देय और विज़िट हुई', 'देय व भेट झाली'),
  DUE_NOT_COVERED: L('Due, not visited', 'देय, विज़िट नहीं', 'देय, भेट नाही'),
  NOT_VISITED: L('Not visited', 'विज़िट नहीं हुई', 'भेट झाली नाही'),
  NO_INTERVAL: L('No visit interval', 'विज़िट अंतराल नहीं', 'भेटीचा कालावधी नाही'),
});
const CUSTOMERS = { module: 'customers' };
/** When and how often somebody was at a customer: only for whoever may see visits, as in the customer's own timeline */
const VISITED = { requires: ['visit.record.view'], byDataView: true as const, module: 'visits' };
const CUSTOMER = col('customer', 'CUSTOMER', L('Customer', 'ग्राहक', 'ग्राहक'), { term: 'customer', ...CUSTOMERS });
const BEAT = col('beat', 'TEXT', L('Beat', 'बीट', 'बीट'), { term: 'beat' });
const COUNTED = col('counted', 'BOOLEAN', L('Counted', 'गिना गया', 'मोजली'), {
  help: L('Counts in the KPI', 'KPI में गिना जाता है', 'KPI मध्ये मोजले जाते'),
});
const MISSED_REASON = { list: 'missed_reason', values: HANDED_OVER };
/** The text of rows without a reason, for their point in the chart */
const SHOWN_REASON = {
  ...MISSED_REASON,
  values: [...HANDED_OVER, ...coded({ [NO_CODE]: L('No reason', 'कोई कारण नहीं', 'कारण नाही') })],
};
const OUTCOME = {
  list: 'visit_outcome',
  values: coded({ [NO_CODE]: L('No outcome', 'कोई परिणाम नहीं', 'निष्कर्ष नाही') }),
};
const CLASS = { list: 'customer_class' };
const pick = (key: string, labels: Labels, of: Partial<FilterDef>): FilterDef => ({
  key,
  labels,
  kind: 'SELECT',
  ...of,
});
const yesNo = (key: string, labels: Labels): FilterDef => ({ key, labels, kind: 'BOOLEAN' });
const REASON = pick('reason', L('Reason', 'कारण', 'कारण'), MISSED_REASON);
const ONLY_COUNTED = yesNo('counted', L('Counted', 'गिना गया', 'मोजली'));
/** Pickers of the reports with a customer and, where the plan matters, a beat */
const WITH_CUSTOMER: SeedReport['pickers'] = ['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE', 'CUSTOMER'];
const WITH_BEAT: SeedReport['pickers'] = [...WITH_CUSTOMER, 'BEAT'];
const MINUTES = L('Duration', 'अवधि', 'कालावधी');
const SALES = col('sales', 'MONEY', L('Sales', 'बिक्री', 'विक्री'), SUM);
const COLLECTION = col('collection', 'MONEY', L('Collection', 'वसूली', 'वसुली'), SUM);
const byDay = { key: 'day', dir: 'ASC' as const };
const byPerson = { key: 'person', dir: 'ASC' as const };

const B6A_B6B_REPORTS: readonly SeedReport[] = [
  {
    ...base('THIS_WEEK', 366, { kind: 'SHARE', by: 'status', series: ['count'] }),
    code: 'RPT-01',
    labels: L('Daily Attendance', 'दैनिक उपस्थिति', 'दैनंदिन उपस्थिती'),
    group: 'attendance',
    module: 'attendance',
    viewKeys: ['att.record.view'],
    dataset: 'attendance.days',
    defaultSort: byDay,
    columns: [
      DAY,
      PERSON,
      col('shift', 'TEXT', L('Shift', 'शिफ़्ट', 'शिफ्ट')),
      col('status', 'LABEL', L('Status', 'स्थिति', 'स्थिती'), STATUS),
      col('statuses', 'LABELS', L('More statuses', 'अन्य स्थितियाँ', 'इतर स्थिती'), { ...STATUS, ...HIDDEN, ...LATE }),
      col('check_in', 'DATETIME', L('Check-in', 'चेक-इन', 'चेक-इन')),
      col('check_out', 'DATETIME', L('Check-out', 'चेक-आउट', 'चेक-आउट')),
      col('worked', 'DURATION', L('Worked', 'काम का समय', 'कामाचा वेळ'), SUM),
      col('late', 'DURATION', L('Late by', 'देरी', 'उशीर'), SUM),
      col('early', 'DURATION', L('Left early by', 'जल्दी गए', 'लवकर गेले'), SUM),
      col('work_type', 'LABEL', L('Work type', 'कार्य प्रकार', 'कामाचा प्रकार'), { list: 'work_type' }),
      col('geofence', 'LABEL', L('Check-in area', 'चेक-इन क्षेत्र', 'चेक-इन क्षेत्र'), { values: GEOFENCE }),
      col('selfie', 'BOOLEAN', L('Selfie', 'सेल्फ़ी', 'सेल्फी')),
      col('source', 'LABEL', L('Recorded by', 'दर्ज करने वाला', 'नोंद कशी झाली'), { values: SOURCES }),
      col('flags', 'LABELS', L('Remarks', 'टिप्पणियाँ', 'नोंदी'), { values: FLAGS, ...LATE }),
      col('correction', 'BOOLEAN', L('Correction pending', 'सुधार बाकी', 'दुरुस्ती बाकी'), HIDDEN),
    ],
    filters: [F.status, F.flag, F.workType],
    tiles: ['attendance_pct'],
    openWithDataView: true,
    sortOrder: 10,
  },
  {
    ...base('THIS_MONTH', 366, null),
    code: 'RPT-02',
    labels: L('Attendance Summary', 'उपस्थिति सारांश', 'उपस्थिती सारांश'),
    group: 'attendance',
    module: 'attendance',
    viewKeys: ['att.record.view'],
    dataset: 'attendance.months',
    defaultSort: byPerson,
    columns: [
      PERSON,
      { ...DAY, key: 'month', labels: L('Month from', 'महीना (से)', 'महिना (पासून)') },
      col('working_days', 'NUMBER', L('Working days', 'कार्य दिवस', 'कामाचे दिवस'), SUM),
      col('attended', 'NUMBER', L('Attended', 'उपस्थित', 'उपस्थित'), SUM),
      col('half_days', 'NUMBER', L('Half days', 'आधे दिन', 'अर्धे दिवस'), SUM),
      col('absent', 'NUMBER', L('Absent', 'अनुपस्थित', 'अनुपस्थित'), SUM),
      col('leave', 'NUMBER', L('Leave', 'छुट्टी', 'रजा'), { ...SUM, term: 'leave' }),
      col('no_record', 'NUMBER', L('No record', 'कोई रिकॉर्ड नहीं', 'नोंद नाही'), SUM),
      col('weekly_off', 'NUMBER', L('Weekly off', 'साप्ताहिक अवकाश', 'साप्ताहिक सुट्टी'), SUM),
      col('holidays', 'NUMBER', L('Holidays', 'अवकाश', 'सुट्ट्या'), SUM),
      col('worked_off', 'NUMBER', L('Worked off days', 'छुट्टी के दिन काम', 'सुट्टीत काम'), SUM),
      col('late_days', 'NUMBER', L('Late days', 'देरी वाले दिन', 'उशिराचे दिवस'), SUM),
      col('early_days', 'NUMBER', L('Early-exit days', 'जल्दी जाने वाले दिन', 'लवकर गेलेले दिवस'), SUM),
      col('worked', 'DURATION', L('Worked', 'काम का समय', 'कामाचा वेळ'), SUM),
      col('attendance_pct', 'PERCENT', L('Attendance %', 'उपस्थिति %', 'उपस्थिती %'), {
        kpi: 'attendance_pct',
        total: 'OWN',
        ...LATE,
      }),
    ],
    filters: [],
    tiles: ['attendance_pct'],
    openWithDataView: true,
    sortOrder: 20,
  },
  {
    ...base('THIS_WEEK', 366, { kind: 'BAR', by: 'exception', series: ['count'] }),
    code: 'RPT-03',
    labels: L('Late / Early Exceptions', 'देरी / जल्दी जाने के मामले', 'उशीर / लवकर जाण्याच्या नोंदी'),
    group: 'attendance',
    module: 'attendance',
    viewKeys: ['att.record.view'],
    dataset: 'attendance.exceptions',
    defaultSort: byDay,
    columns: [
      DAY,
      PERSON,
      col('exception', 'LABEL', L('Exception', 'मामला', 'नोंद'), { values: EXCEPTIONS }),
      col('planned', 'DATETIME', L('Planned time', 'नियोजित समय', 'नियोजित वेळ')),
      col('actual', 'DATETIME', L('Actual time', 'वास्तविक समय', 'प्रत्यक्ष वेळ')),
      col('minutes', 'DURATION', L('Difference', 'अंतर', 'फरक'), SUM),
      col('grace', 'DURATION', L('Allowed', 'छूट', 'सवलत')),
      col('correction', 'LABEL', L('Correction', 'सुधार', 'दुरुस्ती'), { values: DECISIONS }),
    ],
    filters: [
      { key: 'exception', labels: L('Exception', 'मामला', 'नोंद'), kind: 'SELECT', values: EXCEPTIONS },
      {
        key: 'min_minutes',
        labels: L('At least minutes', 'कम से कम मिनट', 'किमान मिनिटे'),
        kind: 'NUMBER',
        min: 1,
        max: 1440,
      },
    ],
    tiles: ['attendance_pct'],
    openWithDataView: true,
    sortOrder: 30,
  },
  {
    ...base('THIS_MONTH', 366, { kind: 'SHARE', by: 'type', series: ['days'] }),
    code: 'RPT-04',
    labels: L('Leave', 'छुट्टी', 'रजा'),
    term: 'leave',
    group: 'attendance',
    module: 'attendance',
    viewKeys: ['att.record.view'],
    dataset: 'leave.requests',
    defaultSort: { key: 'from', dir: 'ASC' },
    columns: [
      PERSON,
      col('type', 'LABEL', L('Type', 'प्रकार', 'प्रकार'), { list: 'leave_type' }),
      col('from', 'DATE', L('From', 'से', 'पासून')),
      col('to', 'DATE', L('To', 'तक', 'पर्यंत')),
      col('days', 'NUMBER', L('Days', 'दिन', 'दिवस'), SUM),
      col('part', 'LABEL', L('Part', 'भाग', 'भाग'), { values: PARTS }),
      col('state', 'LABEL', L('State', 'स्थिति', 'स्थिती'), { values: DECISIONS }),
      col('applied_on', 'DATETIME', L('Applied on', 'आवेदन की तारीख', 'अर्जाची तारीख')),
      col('decided_by', 'TEXT', L('Decided by', 'निर्णय लेने वाला', 'निर्णय घेणारा'), LATE),
      col('decided_on', 'DATETIME', L('Decided on', 'निर्णय की तारीख', 'निर्णयाची तारीख')),
      col('balance', 'NUMBER', L('Balance now', 'अभी शेष', 'आता शिल्लक'), LATE),
    ],
    filters: [
      { key: 'type', labels: L('Type', 'प्रकार', 'प्रकार'), kind: 'SELECT', list: 'leave_type' },
      { key: 'state', labels: L('State', 'स्थिति', 'स्थिती'), kind: 'SELECT', values: DECISIONS },
    ],
    tiles: [],
    openWithDataView: true,
    sortOrder: 40,
  },
  {
    ...base('THIS_WEEK', 92, { kind: 'LINE', by: 'DAY', series: ['planned', 'done'] }),
    // the page has less time than a file, which is made in parts (20270228130000)
    fileMaxDays: 366,
    code: 'RPT-05',
    labels: L('Employee Activity', 'कर्मचारी गतिविधि', 'कर्मचारी कामकाज'),
    group: 'activity',
    module: 'visits',
    viewKeys: ['visit.record.view', 'att.record.view'],
    dataset: 'activity.days',
    defaultSort: byDay,
    columns: [
      DAY,
      PERSON,
      col('first_at', 'DATETIME', L('First activity', 'पहली गतिविधि', 'पहिले काम')),
      col('last_at', 'DATETIME', L('Last activity', 'अंतिम गतिविधि', 'शेवटचे काम')),
      col('status', 'LABEL', L('Attendance', 'उपस्थिति', 'उपस्थिती'), { ...STATUS, module: 'attendance' }),
      col('planned', 'COUNT', L('Visits planned', 'नियोजित विज़िट', 'नियोजित भेटी'), SUM),
      col('done', 'COUNT', L('Visits done', 'पूर्ण विज़िट', 'पूर्ण भेटी'), SUM),
      col('unplanned', 'COUNT', L('Unplanned visits', 'अनियोजित विज़िट', 'अनियोजित भेटी'), SUM),
      col('joint', 'COUNT', L('Joint visits', 'संयुक्त विज़िट', 'संयुक्त भेटी'), SUM),
      col('tasks', 'COUNT', L('Tasks closed', 'पूर्ण कार्य', 'पूर्ण कामे'), {
        ...SUM,
        requires: ['task.record.view'],
        module: 'tasks',
      }),
      col('forms', 'COUNT', L('Forms sent', 'भेजे गए फ़ॉर्म', 'पाठवलेले फॉर्म'), SUM),
      col('distance', 'DISTANCE', L('Distance', 'दूरी', 'अंतर'), { ...SUM, ...GPS, ...HIDDEN }),
      col('stops', 'COUNT', L('Stops', 'ठहराव', 'थांबे'), { ...SUM, ...GPS, ...HIDDEN }),
      col('expenses', 'MONEY', L('Expenses claimed', 'दावा किया गया खर्च', 'मागणी केलेला खर्च'), {
        ...SUM,
        requires: ['exp.claim.view'],
        module: 'expenses',
      }),
      col('no_visits', 'BOOLEAN', L('Present without visits', 'उपस्थित पर विज़िट नहीं', 'उपस्थित पण भेट नाही')),
    ],
    filters: [
      {
        key: 'no_visits',
        labels: L('Only present without visits', 'केवल उपस्थित पर विज़िट नहीं', 'फक्त उपस्थित पण भेट नाही'),
        kind: 'BOOLEAN',
      },
    ],
    tiles: ['planned_visits', 'completed_visits', 'unplanned_visits', 'attendance_pct'],
    openWithDataView: true,
    sortOrder: 50,
  },
  {
    ...base('YESTERDAY', 92, { kind: 'LINE', by: 'DAY', series: ['distance'] }),
    code: 'RPT-06',
    labels: L('GPS Movement & Distance', 'GPS आवाजाही और दूरी', 'GPS हालचाल व अंतर'),
    group: 'tracking',
    module: 'gps_tracking',
    viewKeys: ['gps.timeline.view'],
    dataset: 'tracking.movement',
    defaultSort: byDay,
    columns: [
      DAY,
      PERSON,
      col('first_at', 'DATETIME', L('First position', 'पहली लोकेशन', 'पहिले लोकेशन')),
      col('first_place', 'TEXT', L('First place', 'पहला स्थान', 'पहिले ठिकाण'), LATE),
      col('last_at', 'DATETIME', L('Last position', 'अंतिम लोकेशन', 'शेवटचे लोकेशन')),
      col('last_place', 'TEXT', L('Last place', 'अंतिम स्थान', 'शेवटचे ठिकाण'), LATE),
      col('distance', 'DISTANCE', L('Distance', 'दूरी', 'अंतर'), SUM),
      col('moving', 'DURATION', L('Moving', 'चलते हुए', 'प्रवासात'), SUM),
      col('idle', 'DURATION', L('Standing', 'रुके हुए', 'थांबलेले'), SUM),
      col('stops', 'COUNT', L('Stops', 'ठहराव', 'थांबे'), SUM),
      col('mock', 'COUNT', L('Mock positions', 'नकली लोकेशन', 'बनावट लोकेशन'), SUM),
      col('samples', 'COUNT', L('Positions', 'लोकेशन की संख्या', 'लोकेशनची संख्या'), { ...SUM, ...HIDDEN }),
    ],
    filters: [
      {
        key: 'mock',
        labels: L('Only with mock positions', 'केवल नकली लोकेशन वाले', 'फक्त बनावट लोकेशन असलेले'),
        kind: 'BOOLEAN',
      },
    ],
    tiles: ['distance_travelled'],
    /** `nearMeters`: farthest customer whose name stands for a position */
    settings: { nearMeters: 200 },
    openWithDataView: false,
    sortOrder: 60,
  },
  {
    ...base('YESTERDAY', 92, { kind: 'LINE', by: 'DAY', series: ['expected', 'tracked'] }),
    code: 'RPT-07',
    labels: L('Location Gaps / Tracking Compliance', 'लोकेशन अंतराल / ट्रैकिंग अनुपालन', 'लोकेशन खंड / ट्रॅकिंग पालन'),
    group: 'tracking',
    module: 'gps_tracking',
    viewKeys: ['gps.timeline.view'],
    dataset: 'tracking.compliance',
    defaultSort: byDay,
    columns: [
      DAY,
      PERSON,
      col('consent', 'BOOLEAN', L('Consent', 'सहमति', 'संमती')),
      col('expected', 'DURATION', L('Expected', 'अपेक्षित', 'अपेक्षित'), SUM),
      col('tracked', 'DURATION', L('Tracked', 'ट्रैक किया गया', 'ट्रॅक केलेले'), SUM),
      col('compliance', 'PERCENT', L('Compliance %', 'अनुपालन %', 'पालन %'), { total: 'OWN' }),
      col('gaps', 'COUNT', L('Gaps', 'अंतराल', 'खंड'), LATE),
      col('longest_gap', 'DURATION', L('Longest gap', 'सबसे लंबा अंतराल', 'सर्वात मोठा खंड'), LATE),
      col('gap_reasons', 'LABELS', L('Reasons', 'कारण', 'कारणे'), { values: GAP_REASONS, ...LATE }),
      col('gps_off', 'DURATION', L('Location off', 'लोकेशन बंद', 'लोकेशन बंद'), LATE),
      col('mock', 'COUNT', L('Mock positions', 'नकली लोकेशन', 'बनावट लोकेशन'), SUM),
    ],
    filters: [
      {
        key: 'below',
        labels: L('Compliance below %', 'अनुपालन % से कम', 'पालन % पेक्षा कमी'),
        kind: 'NUMBER',
        min: 1,
        max: 100,
      },
      {
        key: 'reason',
        labels: L('Reason of a gap', 'अंतराल का कारण', 'खंडाचे कारण'),
        kind: 'SELECT',
        values: GAP_REASONS,
      },
    ],
    tiles: ['tracking_compliance_pct'],
    openWithDataView: false,
    sortOrder: 70,
  },
  {
    ...base('THIS_MONTH', 366, { kind: 'BAR', by: 'DAY', series: ['planned', 'done'] }),
    since: 'B6b',
    code: 'RPT-08',
    labels: L('Beat Plan Adherence', 'बीट प्लान पालन', 'बीट प्लॅन पालन'),
    group: 'planning',
    module: 'beat_planning',
    viewKeys: ['plan.record.view'],
    dataset: 'plans.adherence',
    defaultSort: byDay,
    pickers: ['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE', 'BEAT'],
    columns: [
      { ...DAY, labels: L('From', 'से', 'पासून') },
      col('until', 'DATE', L('To', 'तक', 'पर्यंत'), LATE),
      PERSON,
      col('state', 'LABEL', L('Plan state', 'योजना की स्थिति', 'नियोजनाची स्थिती'), { workflow: 'plan' }),
      col('planned', 'COUNT', L('Planned', 'नियोजित', 'नियोजित'), SUM),
      col('done', 'COUNT', L('Done as planned', 'योजना अनुसार पूर्ण', 'नियोजनानुसार पूर्ण'), SUM),
      col('missed', 'COUNT', L('Missed', 'छूटी', 'चुकलेल्या'), SUM),
      col('pending', 'COUNT', L('Pending', 'बाकी', 'प्रलंबित'), SUM),
      col('carried', 'COUNT', L('Carried forward', 'आगे बढ़ाई', 'पुढे नेलेल्या'), SUM),
      col('rescheduled', 'COUNT', L('Rescheduled', 'पुनर्निर्धारित', 'पुनर्नियोजित'), SUM),
      col('reassigned', 'COUNT', L('Reassigned', 'दूसरे को सौंपी', 'दुसऱ्याला सोपवलेल्या'), SUM),
      col('adherence', 'PERCENT', L('Adherence %', 'पालन %', 'पालन %'), {
        kpi: 'visit_adherence_pct',
        total: 'OWN',
        help: L(
          'In a period that is still running, only the visits due so far count',
          'चालू अवधि में केवल अब तक देय विज़िट गिनी जाती हैं',
          'चालू कालावधीत फक्त आतापर्यंत देय असलेल्या भेटी मोजल्या जातात',
        ),
        ...LATE,
      }),
    ],
    filters: [
      pick('by', L('One row per', 'प्रति पंक्ति', 'प्रत्येक ओळ'), {
        single: true,
        values: coded({ WEEK: L('Week', 'सप्ताह', 'आठवडा'), DAY: L('Day', 'दिन', 'दिवस') }),
      }),
      pick('state', L('Plan state', 'योजना की स्थिति', 'नियोजनाची स्थिती'), { workflow: 'plan' }),
    ],
    tiles: ['planned_visits', 'visit_adherence_pct', 'missed_visits', 'carry_forward_count'],
    openWithDataView: true,
    sortOrder: 80,
  },
  {
    ...base('THIS_WEEK', 366, null),
    since: 'B6b',
    code: 'RPT-09',
    labels: L('Planned vs Actual Visits', 'नियोजित बनाम वास्तविक विज़िट', 'नियोजित विरुद्ध प्रत्यक्ष भेटी'),
    group: 'planning',
    module: 'beat_planning',
    viewKeys: ['plan.record.view'],
    dataset: 'plans.items',
    defaultSort: byDay,
    pickers: WITH_BEAT,
    columns: [
      DAY,
      PERSON,
      col('kind', 'LABEL', L('Kind', 'प्रकार', 'प्रकार'), { values: VISIT_KINDS }),
      BEAT,
      CUSTOMER,
      COUNTED,
      col('planned_time', 'TEXT', L('Planned time', 'नियोजित समय', 'नियोजित वेळ')),
      col('item_state', 'LABEL', L('Plan item', 'योजना प्रविष्टि', 'नियोजन नोंद'), { values: ITEM_STATES }),
      col('visit_state', 'LABEL', L('Visit state', 'विज़िट की स्थिति', 'भेटीची स्थिती'), { workflow: 'visit' }),
      col('check_in', 'DATETIME', L('Check-in', 'चेक-इन', 'चेक-इन')),
      col('check_out', 'DATETIME', L('Check-out', 'चेक-आउट', 'चेक-आउट')),
      col('minutes', 'DURATION', MINUTES),
      col('planned_no', 'NUMBER', L('Planned order', 'नियोजित क्रम', 'नियोजित क्रम')),
      col('actual_no', 'NUMBER', L('Actual order', 'वास्तविक क्रम', 'प्रत्यक्ष क्रम'), LATE),
      col('outcome', 'LABEL', L('Outcome', 'परिणाम', 'निष्कर्ष'), { list: 'visit_outcome' }),
      col('moved_to', 'DATE', L('Moved to', 'इस दिन पर', 'या दिवशी हलवली'), { ...LATE, ...HIDDEN }),
      col('moved_person', 'TEXT', L('Moved to person', 'इस व्यक्ति को', 'या व्यक्तीकडे'), { ...LATE, ...HIDDEN }),
    ],
    filters: [
      pick('plan_state', L('Plan state', 'योजना की स्थिति', 'नियोजनाची स्थिती'), { workflow: 'plan' }),
      pick('item_state', L('Plan item', 'योजना प्रविष्टि', 'नियोजन नोंद'), { values: ITEM_STATES }),
      ONLY_COUNTED,
    ],
    tiles: ['planned_visits', 'completed_visits', 'visit_adherence_pct', 'unplanned_visits'],
    openWithDataView: true,
    sortOrder: 90,
  },
  {
    ...base('THIS_MONTH', 366, null),
    since: 'B6b',
    code: 'RPT-10',
    labels: L('Customer Coverage', 'ग्राहक कवरेज', 'ग्राहक कव्हरेज'),
    group: 'customers',
    module: 'customers',
    viewKeys: ['customer.record.view'],
    exportKeys: ['customer.record.export'],
    dataset: 'customers.coverage',
    defaultSort: { key: 'territory', dir: 'ASC' },
    pickers: WITH_BEAT,
    columns: [
      CUSTOMER,
      col('class', 'LABEL', L('Class', 'श्रेणी', 'श्रेणी'), { ...CLASS, ...CUSTOMERS }),
      col('territory', 'TEXT', L('Territory', 'क्षेत्र', 'प्रदेश'), { term: 'territory' }),
      col('assigned', 'TEXT', L('Assigned to', 'किसे सौंपा', 'कोणाकडे')),
      col('interval', 'NUMBER', L('Interval (days)', 'अंतराल (दिन)', 'कालावधी (दिवस)')),
      col('last_before', 'DATE', L('Last visit before', 'पहले की अंतिम विज़िट', 'आधीची शेवटची भेट'), VISITED),
      col('due', 'BOOLEAN', L('Due', 'देय', 'देय')),
      col('visits', 'COUNT', L('Visits', 'विज़िट', 'भेटी'), { ...SUM, ...VISITED }),
      col('covered', 'BOOLEAN', L('Covered', 'कवर हुआ', 'कव्हर झाले')),
      col('coverage', 'PERCENT', L('Coverage %', 'कवरेज %', 'कव्हरेज %'), { total: 'OWN', ...LATE }),
      col('last_visit', 'DATE', L('Last visit', 'अंतिम विज़िट', 'शेवटची भेट'), VISITED),
      col('days_since', 'NUMBER', L('Days since', 'कितने दिन पहले', 'किती दिवस झाले'), VISITED),
      col('next_due', 'DATE', L('Next due', 'अगली देय तारीख', 'पुढील देय तारीख'), VISITED),
      col('phone', 'TEXT', L('Phone', 'फ़ोन', 'फोन'), {
        ...CUSTOMERS,
        ...HIDDEN,
        ...LATE,
        requires: ['customer.record.view'],
      }),
    ],
    filters: [
      pick('state', L('State', 'स्थिति', 'स्थिती'), { values: COVERAGE_STATES }),
      pick('class', L('Class', 'श्रेणी', 'श्रेणी'), CLASS),
      pick('type', L('Type', 'प्रकार', 'प्रकार'), { list: 'customer_type' }),
    ],
    tiles: ['coverage_pct'],
    openWithDataView: true,
    sortOrder: 100,
  },
  {
    ...base('LAST_7_DAYS', 366, { kind: 'SHARE', by: 'reason', series: ['count'] }),
    since: 'B6b',
    code: 'RPT-11',
    labels: L('Missed Visits', 'छूटी हुई विज़िट', 'चुकलेल्या भेटी'),
    group: 'planning',
    module: 'beat_planning',
    viewKeys: ['exception.record.view'],
    dataset: 'visits.missed',
    defaultSort: byDay,
    pickers: WITH_BEAT,
    columns: [
      DAY,
      PERSON,
      CUSTOMER,
      BEAT,
      col('reason', 'LABEL', L('Reason', 'कारण', 'कारण'), SHOWN_REASON),
      col('remark', 'TEXT', L('Remark', 'टिप्पणी', 'शेरा')),
      col('decision', 'LABEL', L('Decision', 'निर्णय', 'निर्णय'), { values: MISSED_DECISIONS }),
      col('new_date', 'DATE', L('New date', 'नई तारीख', 'नवीन तारीख')),
      col('new_person', 'TEXT', L('New person', 'नया व्यक्ति', 'नवीन व्यक्ती')),
      col('times', 'NUMBER', L('Times moved', 'कितनी बार बदला', 'किती वेळा हलवली')),
    ],
    filters: [REASON, pick('decision', L('Decision', 'निर्णय', 'निर्णय'), { values: MISSED_DECISIONS })],
    tiles: ['missed_visits', 'carry_forward_count'],
    openWithDataView: true,
    sortOrder: 110,
  },
  {
    ...base('LAST_7_DAYS', 366, { kind: 'LINE', by: 'DAY', series: ['count'] }),
    since: 'B6b',
    code: 'RPT-12',
    labels: L('Unplanned Visits', 'अनियोजित विज़िट', 'अनियोजित भेटी'),
    group: 'planning',
    module: 'visits',
    viewKeys: ['visit.record.view'],
    dataset: 'visits.unplanned',
    defaultSort: byDay,
    pickers: WITH_CUSTOMER,
    columns: [
      DAY,
      PERSON,
      CUSTOMER,
      col('purpose', 'LABEL', L('Purpose', 'उद्देश्य', 'उद्देश'), { list: 'visit_purpose' }),
      col('state', 'LABEL', L('State', 'स्थिति', 'स्थिती'), { workflow: 'visit' }),
      col('approval', 'LABEL', L('Approval', 'मंज़ूरी', 'मंजुरी'), { values: VISIT_APPROVAL }),
      COUNTED,
      col('check_in', 'DATETIME', L('Check-in', 'चेक-इन', 'चेक-इन')),
      col('minutes', 'DURATION', MINUTES),
      col('distance_m', 'METERS', L('Distance from customer (m)', 'ग्राहक से दूरी (मी)', 'ग्राहकापासून अंतर (मी)')),
      col('radius', 'LABEL', L('Check-in area', 'चेक-इन क्षेत्र', 'चेक-इन क्षेत्र'), { values: RADIUS }),
      col('productive', 'BOOLEAN', L('Productive', 'उत्पादक', 'फलदायी')),
      col('outcome', 'LABEL', L('Outcome', 'परिणाम', 'निष्कर्ष'), { list: 'visit_outcome' }),
    ],
    filters: [
      pick('purpose', L('Purpose', 'उद्देश्य', 'उद्देश'), { list: 'visit_purpose' }),
      pick('approval', L('Approval', 'मंज़ूरी', 'मंजुरी'), { values: VISIT_APPROVAL }),
      pick('radius', L('Check-in area', 'चेक-इन क्षेत्र', 'चेक-इन क्षेत्र'), { values: RADIUS }),
      ONLY_COUNTED,
    ],
    tiles: ['unplanned_visits'],
    openWithDataView: true,
    sortOrder: 120,
  },
  {
    ...base('THIS_MONTH', 366, { kind: 'SHARE', by: 'outcome', series: ['visits'] }),
    since: 'B6b',
    code: 'RPT-13',
    labels: L('Visit Outcome Analysis', 'विज़िट परिणाम विश्लेषण', 'भेट निष्कर्ष विश्लेषण'),
    group: 'planning',
    module: 'visits',
    viewKeys: ['visit.record.view'],
    dataset: 'visits.outcomes',
    defaultSort: { key: 'visits', dir: 'DESC' },
    pickers: WITH_CUSTOMER,
    columns: [
      col('outcome', 'LABEL', L('Outcome', 'परिणाम', 'निष्कर्ष'), OUTCOME),
      col('visits', 'COUNT', L('Visits', 'विज़िट', 'भेटी'), SUM),
      col('share', 'PERCENT', L('Share %', 'हिस्सा %', 'वाटा %'), { total: 'OWN' }),
      col('productive', 'COUNT', L('Productive', 'उत्पादक', 'फलदायी'), SUM),
      col('unproductive', 'COUNT', L('Unproductive', 'अनुत्पादक', 'निष्फळ'), SUM),
      col('follow_ups', 'COUNT', L('With follow-up', 'फ़ॉलो-अप के साथ', 'फॉलो-अपसह'), SUM),
      SALES,
      COLLECTION,
      col('average', 'DURATION', L('Average duration', 'औसत अवधि', 'सरासरी कालावधी'), { total: 'OWN' }),
    ],
    filters: [
      pick('outcome', L('Outcome', 'परिणाम', 'निष्कर्ष'), OUTCOME),
      yesNo('productive', L('Productive', 'उत्पादक', 'फलदायी')),
      yesNo('follow_up', L('With follow-up', 'फ़ॉलो-अप के साथ', 'फॉलो-अपसह')),
      pick('class', L('Customer class', 'ग्राहक श्रेणी', 'ग्राहक श्रेणी'), CLASS),
    ],
    detail: {
      dataset: 'visits.outcomes.detail',
      defaultSort: byDay,
      columns: [
        DAY,
        PERSON,
        CUSTOMER,
        col('productive', 'BOOLEAN', L('Productive', 'उत्पादक', 'फलदायी')),
        col('minutes', 'DURATION', MINUTES),
        SALES,
        COLLECTION,
        col('follow_up_on', 'DATE', L('Follow-up on', 'फ़ॉलो-अप तारीख', 'फॉलो-अप तारीख')),
      ],
    },
    tiles: ['completed_visits', 'productive_visit_pct', 'sales_value', 'collection_value'],
    openWithDataView: true,
    sortOrder: 130,
  },
  {
    ...base('THIS_MONTH', 366, { kind: 'BAR', by: 'reason', series: ['count'] }),
    since: 'B6b',
    code: 'RPT-22',
    labels: L('Carry-Forward', 'आगे बढ़ाया गया काम', 'पुढे नेलेले काम'),
    group: 'planning',
    module: 'beat_planning',
    viewKeys: ['exception.record.view'],
    dataset: 'plans.carry_forward',
    defaultSort: { key: 'decided_on', dir: 'DESC' },
    pickers: WITH_CUSTOMER,
    columns: [
      col('decided_on', 'DATETIME', L('Decided on', 'निर्णय की तारीख', 'निर्णयाची तारीख')),
      col('from_date', 'DATE', L('From date', 'पुरानी तारीख', 'मूळ तारीख')),
      { ...PERSON, labels: L('From person', 'पहले का व्यक्ति', 'मूळ व्यक्ती'), term: undefined },
      CUSTOMER,
      col('reason', 'LABEL', L('Reason', 'कारण', 'कारण'), SHOWN_REASON),
      col('decision', 'LABEL', L('Decision', 'निर्णय', 'निर्णय'), { values: coded(MOVES) }),
      col('to_date', 'DATE', L('To date', 'नई तारीख', 'नवीन तारीख')),
      col('to_person', 'TEXT', L('To person', 'नया व्यक्ति', 'नवीन व्यक्ती')),
      col('times', 'NUMBER', L('Times moved', 'कितनी बार बदला', 'किती वेळा हलवली')),
      col('remark', 'TEXT', L('Remark', 'टिप्पणी', 'शेरा')),
      col('decided_by', 'TEXT', L('Decided by', 'निर्णय लेने वाला', 'निर्णय घेणारा')),
      col('result', 'LABEL', L('Result now', 'अभी का परिणाम', 'सध्याची स्थिती'), {
        values: [...MOVE_RESULTS, ...ITEM_STATES],
      }),
    ],
    filters: [
      pick('decision', L('Decision', 'निर्णय', 'निर्णय'), { values: coded(MOVES) }),
      REASON,
      {
        key: 'min_times',
        labels: L('Moved at least times', 'कम से कम कितनी बार', 'किमान किती वेळा'),
        kind: 'NUMBER',
        min: 1,
        max: 99,
      },
    ],
    tiles: [],
    /** `systemName`: who decided when nobody did */
    settings: { systemName: L('System', 'सिस्टम', 'सिस्टम') },
    openWithDataView: true,
    sortOrder: 220,
  },
];

/* ───────────── B6c: RPT-15, RPT-18, RPT-21, RPT-24 (§4.2, §4.2c) ───────────── */
const OVERDUE = coded({ OVERDUE: L('Overdue', 'समय से पीछे', 'मुदत संपलेले') });
// the groups of a late task are the organization's master list ageing_bucket (§1.4); "not due yet" is a code of its own
const AGEING = coded({
  NOT_DUE: L('Not due yet', 'अभी देय नहीं', 'अजून मुदत आहे'),
});
const RESULTS = coded({
  PENDING: L('Open', 'खुला', 'खुले'),
  APPROVED: L('Approved', 'स्वीकृत', 'मंजूर'),
  REJECTED: L('Rejected', 'अस्वीकृत', 'नामंजूर'),
  RETURNED: L('Returned', 'लौटाया गया', 'परत पाठवले'),
  CANCELLED: L('Cancelled', 'रद्द', 'रद्द'),
});
const AUDIT_RESULTS = coded({
  SUCCESS: L('Done', 'पूरा हुआ', 'पूर्ण'),
  FAILED: L('Failed', 'विफल', 'अयशस्वी'),
});
const CLAIM_LEVELS = coded({
  CLAIM: L('One row per claim', 'हर दावे की एक पंक्ति', 'प्रत्येक दाव्याची एक ओळ'),
  ITEM: L('One row per expense', 'हर खर्च की एक पंक्ति', 'प्रत्येक खर्चाची एक ओळ'),
});
const EXPENSE_TYPE = {
  list: 'expense_type',
  values: coded({ MIXED: L('Several types', 'कई प्रकार', 'अनेक प्रकार') }),
};

/** The KPI columns of RPT-14, 16 and 17: each one a figure with its own keys, and its total that of the subject (§4.2c) */
const figure = (code: string, type: ColumnDef['type'], labels: Labels) =>
  col(code, type, labels, { kpi: code, total: 'OWN' as const });
const PERFORMANCE = [
  figure('attendance_pct', 'PERCENT', L('Attendance %', 'उपस्थिति %', 'उपस्थिती %')),
  figure('planned_visits', 'COUNT', L('Planned', 'नियोजित', 'नियोजित')),
  figure('completed_visits', 'COUNT', L('Completed', 'पूरी हुई', 'पूर्ण')),
  figure('visit_adherence_pct', 'PERCENT', L('Adherence %', 'पालन %', 'पालन %')),
  figure('productive_visit_pct', 'PERCENT', L('Productive %', 'उत्पादक %', 'उत्पादक %')),
  figure('coverage_pct', 'PERCENT', L('Coverage %', 'कवरेज %', 'व्याप्ती %')),
  figure('unplanned_visits', 'COUNT', L('Unplanned', 'अनियोजित', 'अनियोजित')),
  figure('task_completion_pct', 'PERCENT', L('Task completion %', 'कार्य पूर्णता %', 'काम पूर्णता %')),
  figure('order_count', 'COUNT', L('Orders', 'ऑर्डर', 'ऑर्डर')),
  figure('sales_value', 'MONEY', L('Sales', 'बिक्री', 'विक्री')),
  figure('collection_value', 'MONEY', L('Collection', 'वसूली', 'वसुली')),
  figure('new_customers', 'COUNT', L('New customers', 'नए ग्राहक', 'नवीन ग्राहक')),
  figure('distance_travelled', 'DISTANCE', L('Distance', 'दूरी', 'अंतर')),
  figure('target_achievement_pct', 'PERCENT', L('Achievement %', 'उपलब्धि %', 'साध्य %')),
  figure('productivity_score', 'NUMBER', L('Productivity score', 'उत्पादकता स्कोर', 'उत्पादकता गुण')),
];
const TARGET_TYPE = pick('target_type', L('Target type', 'लक्ष्य का प्रकार', 'लक्ष्याचा प्रकार'), {
  list: 'target_type',
  single: true,
});
const NODE = col('node', 'NODE', L('Node', 'नोड', 'नोड'));
/** RPT-16 and 17: all nodes of these levels below the chosen node instead of its children (§4.2c, P11-C93) */
const LEVEL = (texts: string) => pick('level', L('Level', 'स्तर', 'स्तर'), { texts });
/** RPT-14: the smallest number of planned visits of a row in the period (§4.2c, P11-C93) */
const MIN_PLANNED: FilterDef = {
  key: 'min_planned',
  labels: L('At least planned visits', 'कम से कम नियोजित विज़िट', 'किमान नियोजित भेटी'),
  kind: 'NUMBER',
  whole: true,
  min: 0,
  max: 100_000,
};
/** RPT-17: the two counts behind Coverage %, from the same figure (§4.2c) */
const coverageSide = (key: string, part: 'numerator' | 'denominator', labels: Labels, help: Labels) =>
  col(key, 'COUNT', labels, { kpi: 'coverage_pct', part, total: 'OWN' as const, sortable: false, help });
/** Units of the target types (`target_type.metadata.unit`): the units of the KPIs (KPI_UNITS), fixed codes */
const UNITS = coded({
  COUNT: L('Count', 'संख्या', 'संख्या'),
  PERCENT: L('Percent', 'प्रतिशत', 'टक्के'),
  CURRENCY: L('Amount', 'राशि', 'रक्कम'),
  DURATION: L('Minutes', 'मिनट', 'मिनिटे'),
  DISTANCE: L('Kilometres', 'किलोमीटर', 'किलोमीटर'),
});
const MANAGER = col('manager', 'TEXT', L('Manager', 'प्रबंधक', 'व्यवस्थापक'), { sortable: false });

export const B6C_REPORTS: readonly SeedReport[] = [
  {
    ...base('THIS_MONTH', 366, null),
    since: 'B6c',
    code: 'RPT-14',
    labels: L('Employee Productivity', 'कर्मचारी उत्पादकता', 'कर्मचारी उत्पादकता'),
    group: 'performance',
    module: 'visits',
    viewKeys: ['visit.record.view'],
    dataset: 'performance.people',
    defaultSort: { key: 'visit_adherence_pct', dir: 'DESC' },
    pickers: ['NODE', 'TERRITORY_NODE', 'TEAM', 'EMPLOYEE'],
    columns: [PERSON, ...PERFORMANCE],
    filters: [TARGET_TYPE, MIN_PLANNED],
    tiles: ['visit_adherence_pct', 'productive_visit_pct', 'coverage_pct'],
    openWithDataView: true,
    sortOrder: 140,
  },
  {
    ...base('THIS_MONTH', 366, null),
    since: 'B6c',
    code: 'RPT-16',
    labels: L('Team Performance', 'टीम प्रदर्शन', 'संघ कामगिरी'),
    group: 'performance',
    module: 'visits',
    viewKeys: ['visit.record.view'],
    dataset: 'performance.teams',
    defaultSort: { key: 'node', dir: 'ASC' },
    pickers: ['NODE', 'TEAM'],
    columns: [NODE, MANAGER, col('people', 'COUNT', L('People', 'लोग', 'लोक'), { sortable: false }), ...PERFORMANCE],
    filters: [TARGET_TYPE, LEVEL('hierarchy_levels')],
    tiles: ['visit_adherence_pct', 'productive_visit_pct', 'coverage_pct'],
    openWithDataView: true,
    sortOrder: 160,
  },
  {
    ...base('THIS_MONTH', 366, null),
    since: 'B6c',
    code: 'RPT-17',
    labels: L('Territory Performance', 'क्षेत्र प्रदर्शन', 'प्रदेश कामगिरी'),
    group: 'performance',
    module: 'customers',
    viewKeys: ['customer.record.view', 'visit.record.view'],
    dataset: 'performance.territories',
    defaultSort: { key: 'node', dir: 'ASC' },
    pickers: ['TERRITORY_NODE'],
    columns: [
      NODE,
      MANAGER,
      col('customers', 'COUNT', L('Customers', 'ग्राहक', 'ग्राहक'), { sortable: false, term: 'customer' }),
      // Coverage % by the customer's territory, the others by the territory place of the person on the day (§4.2)
      coverageSide(
        'due',
        'denominator',
        L('Due', 'देय', 'देय'),
        L(
          "Customers due a visit in the period, by the customer's territory",
          'अवधि में विज़िट के लिए देय ग्राहक, ग्राहक के क्षेत्र के अनुसार',
          'कालावधीत भेटीसाठी देय ग्राहक, ग्राहकाच्या प्रदेशानुसार',
        ),
      ),
      coverageSide(
        'covered',
        'numerator',
        L('Covered', 'कवर किए गए', 'भेट दिलेले'),
        L(
          "Of these, customers visited in the period, by the customer's territory",
          'इनमें से अवधि में विज़िट किए गए ग्राहक, ग्राहक के क्षेत्र के अनुसार',
          'यापैकी कालावधीत भेट दिलेले ग्राहक, ग्राहकाच्या प्रदेशानुसार',
        ),
      ),
      ...PERFORMANCE.filter((c) => ['coverage_pct', 'completed_visits'].includes(c.key)),
      figure('missed_visits', 'COUNT', L('Missed', 'छूटी', 'चुकलेल्या')),
      ...PERFORMANCE.filter((c) =>
        ['sales_value', 'collection_value', 'new_customers', 'target_achievement_pct'].includes(c.key),
      ),
    ],
    filters: [TARGET_TYPE, LEVEL('territory_levels')],
    tiles: ['coverage_pct'],
    openWithDataView: true,
    sortOrder: 170,
  },
  {
    ...base('THIS_MONTH', 366, { kind: 'SHARE', by: 'state', series: ['count'] }),
    since: 'B6c',
    code: 'RPT-15',
    labels: L('Task Completion', 'कार्य पूर्णता', 'काम पूर्णता'),
    term: 'task',
    group: 'work',
    module: 'tasks',
    viewKeys: ['task.record.view'],
    dataset: 'tasks.list',
    defaultSort: { key: 'due', dir: 'ASC' },
    pickers: WITH_CUSTOMER,
    columns: [
      col('task', 'TEXT', L('Task', 'कार्य', 'काम'), { term: 'task' }),
      col('category', 'LABEL', L('Category', 'श्रेणी', 'प्रकार'), { list: 'task_category' }),
      col('priority', 'LABEL', L('Priority', 'प्राथमिकता', 'प्राधान्य'), { list: 'priority' }),
      { ...PERSON, labels: L('Assignee', 'जिसे सौंपा गया', 'ज्याला दिले') },
      col('given_by', 'TEXT', L('Given by', 'देने वाला', 'देणारा'), LATE),
      CUSTOMER,
      col('due', 'DATETIME', L('Due', 'नियत समय', 'मुदत')),
      col('state', 'LABEL', L('State', 'स्थिति', 'स्थिती'), { workflow: 'task' }),
      col('closed_on', 'DATETIME', L('Closed on', 'बंद होने की तारीख', 'बंद केल्याची तारीख')),
      col('on_time', 'BOOLEAN', L('On time', 'समय पर', 'वेळेत')),
      col('days_late', 'COUNT', L('Days late', 'कितने दिन देर', 'किती दिवस उशीर')),
      col('ageing', 'LABEL', L('Ageing', 'कितनी पुरानी', 'किती जुने'), { list: 'ageing_bucket', values: AGEING }),
      col('is_due', 'COUNT', L('Due tasks', 'देय कार्य', 'देय कामे'), { ...SUM, ...HIDDEN }),
      col('is_closed', 'COUNT', L('Closed', 'बंद', 'बंद'), { ...SUM, ...HIDDEN }),
      col('completion', 'PERCENT', L('Completion %', 'पूर्णता %', 'पूर्णता %'), { total: 'OWN', ...HIDDEN }),
    ],
    filters: [
      pick('state', L('State', 'स्थिति', 'स्थिती'), { workflow: 'task', values: OVERDUE }),
      pick('category', L('Category', 'श्रेणी', 'प्रकार'), { list: 'task_category' }),
      pick('priority', L('Priority', 'प्राथमिकता', 'प्राधान्य'), { list: 'priority' }),
    ],
    tiles: ['task_completion_pct'],
    openWithDataView: true,
    sortOrder: 150,
  },
  {
    ...base('THIS_MONTH', 366, { kind: 'SHARE', by: 'type', series: ['count'] }),
    since: 'B6c',
    code: 'RPT-18',
    labels: L('Approvals Turnaround', 'मंज़ूरी में लगा समय', 'मंजुरीला लागलेला वेळ'),
    group: 'work',
    module: 'approvals',
    viewKeys: ['approval.inbox.view'],
    dataset: 'approvals.requests',
    defaultSort: { key: 'submitted', dir: 'DESC' },
    columns: [
      col('type', 'LABEL', L('Type', 'प्रकार', 'प्रकार'), { texts: 'approval_types' }),
      col('title', 'TEXT', L('Title', 'शीर्षक', 'शीर्षक')),
      { ...PERSON, labels: L('Requester', 'अनुरोधकर्ता', 'विनंती करणारा') },
      col('submitted', 'DATETIME', L('Submitted', 'भेजा गया', 'पाठवले')),
      col('decided', 'DATETIME', L('Decided', 'निर्णय हुआ', 'निर्णय झाला')),
      col('result', 'LABEL', L('Result', 'परिणाम', 'निकाल'), { values: RESULTS }),
      col('steps', 'COUNT', L('Steps', 'चरण', 'टप्पे')),
      col('hours', 'NUMBER', L('Hours in total', 'कुल घंटे', 'एकूण तास'), {
        help: L(
          'From submission to decision; for an open request until now',
          'भेजने से निर्णय तक; खुले अनुरोध के लिए अभी तक',
          'पाठवल्यापासून निर्णयापर्यंत; खुल्या विनंतीसाठी आतापर्यंत',
        ),
      }),
      col('hours_per_step', 'NUMBER', L('Hours per step', 'प्रति चरण घंटे', 'प्रति टप्पा तास'), HIDDEN),
      col('over_sla', 'BOOLEAN', L('Over SLA', 'SLA से अधिक', 'SLA पेक्षा जास्त')),
      col('approver', 'TEXT', L('Current approver', 'अभी के मंज़ूरीकर्ता', 'सध्याचे मंजूरकर्ते'), LATE),
    ],
    filters: [
      pick('type', L('Type', 'प्रकार', 'प्रकार'), { texts: 'approval_types' }),
      pick('result', L('Result', 'परिणाम', 'निकाल'), { values: RESULTS }),
      yesNo('over_sla', L('Over SLA', 'SLA से अधिक', 'SLA पेक्षा जास्त')),
    ],
    // its hours go by the day of submission, the figure approval_turnaround by the day of the decision (§4.2c)
    tiles: [],
    openWithDataView: true,
    sortOrder: 180,
  },
  {
    ...base('THIS_WEEK', 93, null),
    since: 'B6c',
    code: 'RPT-21',
    labels: L('Audit Trail', 'ऑडिट ट्रेल', 'ऑडिट नोंदी'),
    // below the whole organization a scope opens the entries by or about its people; report.standard.view counts too
    descriptions: L(
      'Shows entries by or about people in your area. Exact locations, phone numbers and e-mail addresses are hidden. The employee filter finds what that person did.',
      'आपके क्षेत्र के लोगों द्वारा या उनके बारे में प्रविष्टियाँ दिखाता है। सटीक स्थान, फ़ोन नंबर और ई-मेल पते छिपे रहते हैं। कर्मचारी फ़िल्टर उस व्यक्ति के किए काम दिखाता है।',
      'तुमच्या क्षेत्रातील लोकांनी केलेल्या किंवा त्यांच्याबद्दलच्या नोंदी दाखवते. अचूक ठिकाणे, फोन नंबर आणि ई-मेल पत्ते लपवलेले असतात. कर्मचारी फिल्टर त्या व्यक्तीने केलेल्या कृती दाखवतो.',
    ),
    group: 'audit',
    // the audit trail belongs to no module of its own: that of the reports is enough
    module: 'reports',
    viewKeys: ['audit.log.view'],
    exportKeys: ['audit.log.export'],
    dataset: 'audit.entries',
    defaultSort: { key: 'time', dir: 'DESC' },
    // the person who acted
    pickers: ['EMPLOYEE'],
    columns: [
      col('time', 'DATETIME', L('Time', 'समय', 'वेळ')),
      col('actor', 'TEXT', L('Actor', 'करने वाला', 'करणारा')),
      col('action', 'TEXT', L('Action', 'कार्रवाई', 'कृती')),
      col('object', 'TEXT', L('Object', 'वस्तु', 'वस्तू')),
      col('object_id', 'TEXT', L('Object id', 'वस्तु आईडी', 'वस्तू आयडी'), HIDDEN),
      col('object_name', 'TEXT', L('Object name', 'वस्तु का नाम', 'वस्तूचे नाव'), LATE),
      col('result', 'LABEL', L('Result', 'परिणाम', 'निकाल'), { values: AUDIT_RESULTS }),
      col('ip', 'TEXT', L('IP address', 'IP पता', 'IP पत्ता')),
      // the app names its device itself: nothing checks it (the review of RPT-21)
      col('device', 'TEXT', L('Device id sent by the app', 'ऐप द्वारा भेजी गई डिवाइस आईडी', 'ॲपने पाठवलेला डिव्हाइस आयडी')),
      col('request_id', 'TEXT', L('Request id', 'अनुरोध आईडी', 'विनंती आयडी'), HIDDEN),
      col('before', 'TEXT', L('Before', 'पहले', 'आधी'), { ...HIDDEN, sortable: false }),
      col('after', 'TEXT', L('After', 'बाद में', 'नंतर'), { ...HIDDEN, sortable: false }),
    ],
    filters: [pick('result', L('Result', 'परिणाम', 'निकाल'), { values: AUDIT_RESULTS })],
    tiles: [],
    /** Actions whose entry says that something failed (codes of the software, kept as data) */
    settings: { failedActions: ['auth.login_failed', 'auth.otp_failed', 'auth.locked'] },
    openWithDataView: false,
    sortOrder: 210,
  },
  {
    ...base('THIS_MONTH', 366, { kind: 'SHARE', by: 'type', series: ['claimed'] }),
    since: 'B6c',
    code: 'RPT-24',
    labels: L('Expense Claims', 'खर्च दावे', 'खर्च दावे'),
    term: 'expense',
    group: 'work',
    module: 'expenses',
    viewKeys: ['exp.claim.view'],
    exportKeys: ['exp.claim.export'],
    dataset: 'expenses.claims',
    defaultSort: { key: 'item_date', dir: 'DESC' },
    columns: [
      col('claim', 'TEXT', L('Claim number', 'दावा संख्या', 'दावा क्रमांक')),
      PERSON,
      col('item_date', 'DATE', L('Expense date', 'खर्च की तारीख', 'खर्चाची तारीख'), {
        help: L('Of a claim: its first expense', 'दावे के लिए: पहला खर्च', 'दाव्यासाठी: पहिला खर्च'),
      }),
      col('type', 'LABEL', L('Type', 'प्रकार', 'प्रकार'), EXPENSE_TYPE),
      col('claimed', 'MONEY', L('Claimed', 'मांगा गया', 'मागितलेले'), SUM),
      col('approved', 'MONEY', L('Approved', 'स्वीकृत', 'मंजूर'), {
        ...SUM,
        help: L('Only when the claim is decided', 'केवल दावे के निर्णय के बाद', 'दाव्याचा निर्णय झाल्यावरच'),
      }),
      col('distance', 'DISTANCE', L('Distance claimed (km)', 'दावा की गई दूरी (किमी)', 'दावा केलेले अंतर (किमी)'), SUM),
      col('gps_km', 'DISTANCE', L('GPS distance (km)', 'GPS दूरी (किमी)', 'GPS अंतर (किमी)'), { ...SUM, ...GPS }),
      col('violation', 'BOOLEAN', L('Policy violation', 'नीति उल्लंघन', 'धोरण उल्लंघन')),
      col('receipt', 'BOOLEAN', L('Receipt', 'रसीद', 'पावती'), {
        help: L('Of a claim: every expense has one', 'दावे के लिए: हर खर्च की', 'दाव्यासाठी: प्रत्येक खर्चाची'),
      }),
      col('state', 'LABEL', L('State', 'स्थिति', 'स्थिती'), { workflow: 'expense_claim' }),
      col('decided_by', 'TEXT', L('Decided by', 'निर्णय लेने वाला', 'निर्णय घेणारा'), LATE),
      col('paid_on', 'DATETIME', L('Paid on', 'भुगतान की तारीख', 'पैसे दिल्याची तारीख')),
      col('pending', 'COUNT', L('Pending claims', 'लंबित दावे', 'प्रलंबित दावे'), { ...SUM, ...HIDDEN }),
    ],
    filters: [
      { ...pick('level', L('Rows', 'पंक्तियाँ', 'ओळी'), { values: CLAIM_LEVELS }), single: true },
      pick('type', L('Type', 'प्रकार', 'प्रकार'), { list: 'expense_type' }),
      pick('state', L('State', 'स्थिति', 'स्थिती'), { workflow: 'expense_claim' }),
      yesNo('violation', L('Policy violation', 'नीति उल्लंघन', 'धोरण उल्लंघन')),
    ],
    tiles: ['expense_per_visit'],
    openWithDataView: true,
    sortOrder: 240,
  },
  {
    ...base('THIS_MONTH', 31, null),
    since: 'B6c',
    code: 'RPT-23',
    labels: L(
      'Target vs Planned vs Actual vs Gap',
      'लक्ष्य बनाम नियोजित बनाम वास्तविक बनाम अंतर',
      'लक्ष्य, नियोजित, प्रत्यक्ष व तफावत',
    ),
    group: 'performance',
    module: 'targets',
    viewKeys: ['target.record.view'],
    dataset: 'targets.achievement',
    // the rows are the subjects with a target in force, in tree order: no other order (§4.2)
    defaultSort: { key: 'subject', dir: 'ASC' },
    pickers: ['NODE', 'EMPLOYEE'],
    columns: [
      col('subject', 'SUBJECT', L('Node or employee', 'नोड या कर्मचारी', 'नोड किंवा कर्मचारी')),
      col('target_type', 'LABEL', L('Target type', 'लक्ष्य का प्रकार', 'लक्ष्याचा प्रकार'), {
        list: 'target_type',
        sortable: false,
      }),
      col('unit', 'LABEL', L('Unit', 'इकाई', 'एकक'), { values: UNITS, sortable: false }),
      col('target', 'NUMBER', L('Target', 'लक्ष्य', 'लक्ष्य'), { sortable: false }),
      col('planned', 'NUMBER', L('Planned', 'नियोजित', 'नियोजित'), { sortable: false }),
      col('actual', 'NUMBER', L('Actual', 'वास्तविक', 'प्रत्यक्ष'), { sortable: false }),
      col('gap', 'NUMBER', L('Gap', 'अंतर', 'तफावत'), { sortable: false }),
      col('achievement_pct', 'PERCENT', L('Achievement %', 'उपलब्धि %', 'साध्य %'), { sortable: false }),
      col('frozen', 'BOOLEAN', L('Frozen', 'स्थिर', 'गोठवलेले'), { sortable: false }),
    ],
    filters: [
      pick('target_type', L('Target type', 'लक्ष्य का प्रकार', 'लक्ष्याचा प्रकार'), { list: 'target_type' }),
      pick('level', L('Level', 'स्तर', 'स्तर'), { texts: 'hierarchy_levels' }),
    ],
    tiles: [],
    openWithDataView: true,
    sortOrder: 230,
  },
];

/** Every standard report, in the order of the waves that brought them */
export const STANDARD_REPORTS: readonly SeedReport[] = [...B6A_B6B_REPORTS, ...B6C_REPORTS];

/** RPT-30 to RPT-41 (§4.3): titles only; the industry packs deliver the rest. */
export const INDUSTRY_REPORTS: readonly { code: string; module: string; labels: Labels }[] = [
  { code: 'RPT-30', module: 'sfa', labels: L('Order Summary', 'ऑर्डर सारांश', 'ऑर्डर सारांश') },
  { code: 'RPT-31', module: 'sfa', labels: L('Target vs Achievement', 'लक्ष्य बनाम उपलब्धि', 'लक्ष्य विरुद्ध साध्य') },
  { code: 'RPT-32', module: 'sfa', labels: L('Lead Funnel', 'लीड फ़नल', 'लीड फनेल') },
  { code: 'RPT-33', module: 'ddm', labels: L('Partner Performance', 'पार्टनर प्रदर्शन', 'भागीदार कामगिरी') },
  { code: 'RPT-34', module: 'ddm', labels: L('Collections & Ageing', 'वसूली और बकाया अवधि', 'वसुली व थकबाकी कालावधी') },
  { code: 'RPT-35', module: 'ddm', labels: L('Enquiry Conversion', 'पूछताछ से ऑर्डर', 'चौकशीतून ऑर्डर') },
  { code: 'RPT-36', module: 'pha', labels: L('Call Average & Coverage', 'कॉल औसत और कवरेज', 'कॉल सरासरी व कव्हरेज') },
  { code: 'RPT-37', module: 'pha', labels: L('Product Detailing', 'उत्पाद जानकारी', 'उत्पादन माहिती') },
  { code: 'RPT-38', module: 'mnt', labels: L('Work Order SLA', 'वर्क ऑर्डर SLA', 'वर्क ऑर्डर SLA') },
  {
    code: 'RPT-39',
    module: 'mnt',
    labels: L('PM Compliance & Asset History', 'PM अनुपालन और एसेट इतिहास', 'PM पालन व मालमत्ता इतिहास'),
  },
  {
    code: 'RPT-40',
    module: 'mfg',
    labels: L('Inspection & Safety Findings', 'निरीक्षण और सुरक्षा निष्कर्ष', 'तपासणी व सुरक्षा निष्कर्ष'),
  },
  {
    code: 'RPT-41',
    module: 'dst',
    labels: L('Coverage & Stock Feedback', 'कवरेज और स्टॉक फ़ीडबैक', 'कव्हरेज व स्टॉक अभिप्राय'),
  },
];
