import type { KpiFix } from './kpi-fix.js';

/** The numbers of PHASE11_CONTRACT §2.10, typed by hand from the document and never calculated: one line per subject. */
export const FIX_CODES = [
  'planned_visits',
  'completed_visits',
  'missed_visits',
  'pending_visits',
  'carry_forward_count',
  'unplanned_visits',
  'visit_adherence_pct',
  'productive_visit_pct',
  'coverage_pct',
  'attendance_pct',
  'sales_value',
  'order_count',
  'collection_value',
  'new_customers',
  'activities_done',
  'task_completion_pct',
  'approval_turnaround',
  'distance_travelled',
  'tracking_compliance_pct',
  'expense_per_visit',
  'productivity_score',
] as const;
export type FixSubject = 'A' | 'B' | 'C' | 'north' | 'south' | 'root' | 'org';

/** Step 1: the week as it is on Monday morning. */
const STEP_1: Record<FixSubject, string> = {
  A: '9 8 2 1 1 2 66.67 62.50 71.43 80.00 2400.75 3 2000 2 1 60.00 120.00 40.00 90.00 68.81 67.96',
  B: '6 3 2 1 0 0 50.00 33.33 50.00 60.00 1000 1 0 0 1 100.00 60.00 26.50 75.00 40.00 55.83',
  C: '8 6 1 1 1 1 62.50 50.00 80.00 80.00 800 2 1500 1 0 33.33 600.00 25.13 64.29 50.00 59.38',
  north: '19 14 5 2 1 2 63.16 57.14 63.64 76.92 3900.75 5 3500 2 2 62.50 105.00 86.50 82.98 62.89 65.00',
  south: '4 3 0 1 1 1 50.00 33.33 80.00 50.00 300 1 0 1 0 50.00 600.00 5.13 25.00 30.00 45.83',
  root: '23 17 5 3 2 3 60.87 52.94 68.75 73.33 4200.75 6 3500 3 2 60.00 204.00 91.63 76.42 57.09 61.87',
  org: '23 17 5 3 2 3 60.87 52.94 64.71 73.33 4200.75 6 3500 3 2 60.00 204.00 91.63 76.42 57.09 61.87',
};
/** Step 2a: B's pending visit of Thursday has arrived completed, the week is still open. */
const STEP_2A: Record<FixSubject, string> = {
  ...STEP_1,
  B: '6 4 2 0 0 0 66.67 50.00 50.00 60.00 1000 1 0 0 1 100.00 60.00 26.50 75.00 30.00 65.83',
  north: '19 15 5 1 1 2 68.42 60.00 63.64 76.92 3900.75 5 3500 2 2 62.50 105.00 86.50 82.98 58.70 67.55',
  root: '23 18 5 2 2 3 65.22 55.56 68.75 73.33 4200.75 6 3500 3 2 60.00 204.00 91.63 76.42 53.92 64.05',
  org: '23 18 5 2 2 3 65.22 55.56 64.71 73.33 4200.75 6 3500 3 2 60.00 204.00 91.63 76.42 53.92 64.05',
};
const parse = (text: string): Record<string, string> =>
  Object.fromEntries(text.split(' ').map((v, i) => [FIX_CODES[i]!, v.includes('.') ? v : `${v}.00`]));
export const expected = (step: '1' | '2a', who: FixSubject) => parse((step === '1' ? STEP_1 : STEP_2A)[who]);
export const FIX_SUBJECTS = Object.keys(STEP_1) as FixSubject[];

export const subjectOf = (f: KpiFix, who: string): { kind: string; id?: string } =>
  who === 'org'
    ? { kind: 'ORG' }
    : who in f.users
      ? { kind: 'USER', id: f.users[who as 'A'] }
      : { kind: 'NODE', id: f.nodes[who as 'north'] };
