/**
 * Simulator re-test (notification texts): every catalogue template rendered with the data its producer sends (after
 * the pipeline's id → name enrichment), through the same label + format steps as the pipeline, in en / hi / mr.
 * Asserts: every variable the text uses has a value, no raw ISO date / instant, no code from the payload (status,
 * master, kind, …), no doubled words. Labels come from the Sumago seed data (workflows, terminology, masters) — what a
 * new organization has.
 */
import { describe, expect, it } from 'vitest';
import { MASTER_DEFAULTS, TERM_CATALOGUE } from '../../prisma/seed-masters.js';
import { DEFAULT_WORKFLOWS } from '../../prisma/seed-workflows.js';
import { ORG_SETTINGS_DEFAULTS } from '../org-setup/org-defaults.js';
import {
  NOTIFICATION_CATALOGUE,
  NOTIFICATION_LOCALES,
  renderText,
  scalar,
  SECURITY_ALERT_REASONS,
  SYSTEM_ACTOR,
  textVariables,
} from './catalogue.js';
import {
  assignmentName,
  deviceLabel,
  formatDay,
  formatInstant,
  formatVars,
  humanizeCode,
  type LabelLookup,
  labelCodes,
  money,
} from './notification-format.js';

type Labels = Record<string, string>;
const wfs = new Map(DEFAULT_WORKFLOWS.map((w) => [w.key, w]));
const terms = new Map(TERM_CATALOGUE.map((t) => [t.key, t.labels as Labels]));
const lookup: LabelLookup = {
  state: (k, c) => wfs.get(k)?.definition.states.find((s) => s.code === c)?.labels,
  action: (k, c) => wfs.get(k)?.definition.transitions.find((t) => t.action === c)?.labels,
  term: (k) => terms.get(k),
  master: (list, code) => MASTER_DEFAULTS.find((m) => m.key === list)?.values.find((v) => v.code === code)?.labels,
};
const entityLabel = (key: string) => terms.get(key) ?? wfs.get(key)?.labels;

const DAY = '2026-12-29';
const DAY2 = '2026-12-31';
const AT = '2026-12-22T18:29:59.000Z';
const leave = { master: 'leave_type', code: 'CASUAL' };
const period = (from: string, to: string) => ({ period: { from, to }, from, to });
const approval = (status: string) => ({
  requestId: 'r1',
  entityKey: 'leave_request',
  entityLabel: entityLabel('leave_request'),
  requesterUserId: 'u1',
  requesterName: 'Rahul Patil',
  status,
});

/** What each producer sends (ids already turned into names by the pipeline's enrich step). */
const SAMPLES: Record<string, Record<string, unknown>> = {
  'exception.missed': { exceptionId: 'e', userName: 'Rahul Patil', customerName: 'Shree Traders', date: DAY },
  'exception.pending': { count: 3, from: DAY, to: DAY2 },
  'exception.absence': { exceptionId: 'e', userName: 'Rahul Patil', customerName: 'Shree Traders', date: DAY },
  'exception.present_no_visit': { exceptionId: 'e', userName: 'Rahul Patil', customerId: null, date: DAY },
  'exception.planned_move': { exceptionId: 'e', userName: 'Rahul Patil', customerName: 'Shree Traders', date: DAY },
  'exception.escalated': { exceptionId: 'e', userName: 'Rahul Patil', reason: 'CARRY_FORWARD_LIMIT' },
  'planning.reschedule': { exceptionId: 'e', customerName: 'Shree Traders', date: DAY, count: 1 },
  'planning.reassign': { exceptionId: 'e', customerName: 'Shree Traders', date: DAY, count: 1 },
  'planning.carry_forward': { count: 4, auto: true, date: DAY },
  'planning.absence_replanning': { replanningEventId: 'x', from: DAY, to: DAY2 },
  'planning.no_check_in': { replanningEventId: 'x', userName: 'Rahul Patil', date: DAY },
  'issue.raised': { issueId: 'i', title: 'Shelf damaged', userName: 'Rahul Patil' },
  'issue.comment': { issueId: 'i', title: 'Shelf damaged', actorName: 'Asha Rao' },
  'issue.transition': {
    issueId: 'i',
    title: 'Shelf damaged',
    workflowKey: 'issue',
    action: 'resolve',
    actorName: 'Asha Rao',
  },
  'issue.escalated': { issueId: 'i', title: 'Shelf damaged' },
  'issue.sla_reminder': { issueId: 'i', title: 'Shelf damaged' },
  'approval.requested': approval('PENDING'),
  'approval.sla_reminder': approval('PENDING'),
  'approval.escalated': approval('PENDING'),
  'approval.decided': {
    ...approval('REJECTED'),
    recordId: 'l1',
    period: { from: DAY, to: DAY2 },
    detail: leave,
    comment: 'Too many people away that week',
  },
  'approval.stuck': approval('PENDING'),
  'attendance.late_check_in': { userName: 'Rahul Patil', lateMinutes: 25, date: DAY },
  'attendance.auto_checkout': { userName: 'Rahul Patil', date: DAY, time: '21:00' },
  'attendance.correction_requested': { userName: 'Rahul Patil', date: DAY },
  'attendance.correction_decided': { date: DAY, status: 'REJECTED', workflowKey: 'attendance_correction' },
  'leave.requested': { ...period(DAY, DAY), days: 1, leaveType: leave, workflowKey: 'leave_request', userName: 'R P' },
  'leave.decided': {
    ...period(DAY, DAY),
    days: 1,
    leaveType: leave,
    workflowKey: 'leave_request',
    status: 'APPROVED',
    comment: 'Enjoy the break',
  },
  'leave.cancelled': { ...period(DAY, DAY2), days: 3, leaveType: leave, workflowKey: 'leave_request', userName: 'R P' },
  'tracking.offline': { userName: 'Rahul Patil', minutes: 30 },
  'tracking.gps_off': { userName: 'Rahul Patil', minutes: 5 },
  'tracking.mock_location': { userName: 'Rahul Patil' },
  'visit.missed': { userName: 'Rahul Patil', customerName: 'Shree Traders', date: DAY },
  'visit.unplanned_pending': { userName: 'Rahul Patil', customerName: 'Shree Traders' },
  'visit.handover_returned': { userName: 'Rahul Patil', customerName: 'Shree Traders', date: DAY },
  'visit.handover_conflict': { userName: 'Rahul Patil', customerName: 'Shree Traders', date: DAY },
  'task.assigned': { title: 'Shelf audit', dueAt: AT, actorName: SYSTEM_ACTOR },
  'task.submitted': { title: 'Shelf audit', userName: 'Rahul Patil', comment: 'Done' },
  'task.returned': { title: 'Shelf audit', comment: 'Add a photo' },
  'task.closed': { title: 'Shelf audit', userName: 'Asha Rao', comment: '' },
  'task.cancelled': { title: 'Shelf audit', userName: 'Asha Rao', comment: '' },
  'task.overdue': { title: 'Shelf audit', dueAt: AT },
  'task.escalated': { title: 'Shelf audit', userName: 'Rahul Patil', comment: 'Need stock' },
  'expense.submitted': { userName: 'Rahul Patil', number: 'CLM-2026-00012', amount: money('INR', 1234.5) },
  'expense.decided': {
    number: 'CLM-2026-00012',
    period: { from: DAY, to: DAY2 },
    status: 'REJECTED',
    comment: 'Fuel receipt missing',
    workflowKey: 'expense_claim',
  },
  'expense.returned': {
    number: 'CLM-2026-00012',
    status: 'DRAFT',
    comment: 'Bill missing',
    workflowKey: 'expense_claim',
  },
  'expense.paid': { number: 'CLM-2026-00012', status: 'PAID', comment: '', workflowKey: 'expense_claim' },
  'workflow.notify': {
    entityKey: 'task',
    recordId: 't',
    action: 'submit',
    from: 'IN_PROGRESS',
    to: 'SUBMITTED',
    state: 'SUBMITTED',
    title: 'Shelf audit',
  },
  'workflow.sla_reminder': { title: 'Shelf audit', state: 'SUBMITTED', entityKey: 'task', recordId: 't', dueAt: AT },
  'workflow.sla_breached': { title: 'Shelf audit', state: 'SUBMITTED', entityKey: 'task', recordId: 't' },
  'security.new_device_login': { platform: 'ios', model: 'ios', device: deviceLabel('ios', 'ios') },
  'security.alert': { reason: SECURITY_ALERT_REASONS['security.password_reset'] },
  'org.suspended': { status: 'SUSPENDED' },
  'platform.app_update': { version: '2.3.0', platform: 'android' },
  'platform.maintenance': { message: 'Back at 22:00' },
  'plan.published': { planId: 'p', date: DAY },
  'plan.submitted': { planId: 'p', date: DAY, ownerName: 'Rahul Patil' },
  'plan.approved': { planId: 'p', date: DAY },
  'plan.rejected': { planId: 'p', date: DAY, comment: 'Add the two new outlets' },
  'plan.cancelled': { planId: 'p', date: DAY },
  'assignment.new': { kind: 'CUSTOMER', count: 3, name: assignmentName(['Shree Traders', 'A', 'B']) },
  'target.shortfall': { metric: 'Sales', achieved: 40, target: 100, name: 'Priya Deshmukh' },
  'export.ready': { report: 'Visit register', jobId: 'j' },
  'export.failed': { report: 'Visit register', jobId: 'j' },
  'policy.productive_rule_option': {},
  'kpi.definition_needed': {},
  'role.permissions_not_added': {
    roles: 'Auditor, Business Head',
    permissions: { en: 'Share report views', hi: 'रिपोर्ट व्यू साझा करें', mr: 'अहवाल दृश्ये शेअर करणे' },
    roleId: 'r',
  },
  'subscription.expiring': { daysLeft: 7, periodEnd: '2027-01-01' },
  'user.role_changed': { roles: 'Field employee, Team leader' },
  'notification.test': { userName: 'Rahul Patil', channel: 'PUSH' },
};

const ISO = /\d{4}-\d{2}-\d{2}/;
const ctx = (locale: string) => ({
  locale,
  dateFormat: ORG_SETTINGS_DEFAULTS.dateFormat,
  timeFormat: ORG_SETTINGS_DEFAULTS.timeFormat,
  timezone: 'Asia/Kolkata',
});
/** Codes the payload carries (status / master / kind values): none may be printed. */
const codesOf = (data: Record<string, unknown>) =>
  Object.entries(data).flatMap(([k, v]) => {
    if (v && typeof v === 'object' && 'code' in v) return [String((v as { code: string }).code)];
    if (['status', 'state', 'kind', 'reason', 'action', 'channel', 'platform'].includes(k) && typeof v === 'string')
      return [v];
    return [];
  });

describe('notification texts (simulator re-test)', () => {
  it('every catalogue template has a producer sample', () => {
    expect(NOTIFICATION_CATALOGUE.map((c) => c.key).filter((k) => !SAMPLES[k])).toEqual([]);
  });

  for (const c of NOTIFICATION_CATALOGUE)
    for (const l of NOTIFICATION_LOCALES)
      it(`${c.key} (${l}): every variable filled, no ISO date, no code, no doubled word`, () => {
        const data = SAMPLES[c.key]!;
        const vars: Record<string, unknown> = { ...formatVars(labelCodes(data, lookup), ctx(l)), recipientName: 'Me' };
        const push = c.pushVariables.map((v) => `{{${v}}}`).join(' · ');
        for (const text of [c.title[l], c.body[l], push]) {
          for (const v of textVariables(text))
            expect(scalar(vars[v]).trim(), `${c.key}.${l}: {{${v}}} is empty`).not.toBe('');
          const out = renderText(text, vars, Object.fromEntries([...terms].map(([k, t]) => [k, t[l] ?? t.en!])));
          expect(out, `${c.key}.${l}: ${out}`).not.toMatch(ISO);
          for (const code of codesOf(data))
            if (code.length > 1)
              expect(out, `${c.key}.${l}: code ${code} in "${out}"`).not.toMatch(new RegExp(`\\b${code}\\b`));
          const w = out
            .toLowerCase()
            .split(/[\s,.:;()·–→]+/u)
            .filter((x) => x.length > 2);
          // adjacent repeats; one word apart only for Latin words ("ios device ios"; "जमा करें → जमा किया" is fine)
          const doubled = w.find((x, i) => x === w[i + 1] || (/^[a-z]/.test(x) && x === w[i + 2]));
          expect(doubled, `${c.key}.${l}: doubled word in "${out}"`).toBeUndefined();
        }
      });

  it('status words follow the workflow, else the status_<code> term, in the recipient language', () => {
    const d = labelCodes(SAMPLES['leave.decided']!, lookup);
    expect(formatVars(d, ctx('hi')).status).toBe('स्वीकृत');
    expect(formatVars(d, ctx('mr')).leaveType).toBe('नैमित्तिक');
    const a = labelCodes({ entityKey: 'leave_request', status: 'RETURNED' }, lookup);
    expect(formatVars(a, ctx('en')).status).toBe('Returned for changes');
    expect(formatVars(labelCodes({ status: 'SUSPENDED' }, lookup), ctx('mr')).status).toBe('निलंबित');
    // unknown code → words, never the code
    expect(formatVars(labelCodes({ status: 'ON_HOLD' }, lookup), ctx('en')).status).toBe('On hold');
    expect(formatVars(labelCodes({ kind: 'BEAT' }, lookup), ctx('en')).kind).toBe('Beat');
    expect(
      formatVars(labelCodes({ leaveType: { master: 'leave_type', code: 'NOPE' } }, lookup), ctx('en')).leaveType,
    ).toBe('Nope');
  });

  it('dates in the organization format (all DATE_FORMATS), instants in its time zone + time format', () => {
    const base = { locale: 'en', timeFormat: 'HH:mm', timezone: 'Asia/Kolkata' };
    expect(formatDay('2026-12-29', { ...base, dateFormat: 'DD/MM/YYYY' })).toBe('29/12/2026');
    expect(formatDay('2026-12-29', { ...base, dateFormat: 'MM/DD/YYYY' })).toBe('12/29/2026');
    expect(formatDay('2026-12-29', { ...base, dateFormat: 'DD-MM-YYYY' })).toBe('29-12-2026');
    expect(formatDay('2026-12-29', { ...base, dateFormat: 'DD MMM YYYY' })).toBe('29 Dec 2026');
    expect(formatDay('2026-12-29', { ...base, locale: 'hi', dateFormat: 'DD MMM YYYY' })).not.toContain('Dec');
    expect(formatInstant(AT, { ...base, dateFormat: 'DD/MM/YYYY' })).toBe('22/12/2026 23:59');
    expect(formatInstant(AT, { ...base, dateFormat: 'DD/MM/YYYY', timeFormat: 'hh:mm A' })).toBe('22/12/2026 11:59 PM');
  });

  it('device phrase never repeats the platform; codes in words', () => {
    expect(deviceLabel('ios', 'ios')).toBe('iOS');
    expect(deviceLabel('ios', 'iPhone 15')).toBe('iPhone 15 (iOS)');
    expect(deviceLabel('android', undefined)).toBe('Android');
    expect(humanizeCode('CARRY_FORWARD_LIMIT')).toBe('Carry forward limit');
    expect(assignmentName(['Only'])).toBe('Only');
    expect(money('INR', 1234.5)).toBe('₹1,234.50');
  });
});
