/**
 * Policy field definitions (platform data, PHASE4_CONTRACT §6): one row per policy path with its kind, bounds,
 * options and the Sumago default. Names follow the web policy editor (beatplan_front src/lib/policy.ts) so the web,
 * the mobile app and the backend read the same paths. `legacyKey` = the Phase 1–3 flat tenant key that mirrors the
 * path (kept in sync on every organization write so older readers keep working).
 */
import type { PrismaClient } from '../src/generated/prisma/client.js';

export type PolicyFieldSeed = {
  path: string;
  kind: 'bool' | 'number' | 'select' | 'time';
  default: boolean | number | string;
  label: string;
  options?: string[];
  min?: number;
  max?: number;
  unit?: string;
  integer?: boolean;
  legacyKey?: string;
  /** Organization-level only: role / employee overrides cannot set it (validation) and are ignored for it */
  orgOnly?: boolean;
};

export const POLICY_SECTION_KEYS = [
  'gps',
  'attendance',
  'visit',
  'beat',
  'device',
  'customer',
  'notification',
  'overrides',
  'planning',
  'leave',
  'expense',
  'files',
] as const;

export const POLICY_FIELDS: PolicyFieldSeed[] = [
  {
    path: 'gps.mode',
    kind: 'select',
    default: 'PERIODIC',
    label: 'Tracking mode',
    options: ['DISABLED', 'CHECKIN_ONLY', 'PERIODIC', 'LIVE', 'GEOFENCE'],
  },
  {
    path: 'gps.periodicMinutes',
    kind: 'number',
    default: 15,
    label: 'Periodic interval',
    min: 5,
    max: 60,
    unit: 'min',
    integer: true,
  },
  {
    path: 'gps.liveSeconds',
    kind: 'number',
    default: 60,
    label: 'Live interval',
    min: 30,
    max: 300,
    unit: 'sec',
    integer: true,
  },
  { path: 'gps.workWindowOnly', kind: 'bool', default: true, label: 'Track only inside work window' },
  {
    path: 'gps.mockLocationAction',
    kind: 'select',
    default: 'FLAG',
    label: 'Mock location detected',
    options: ['BLOCK', 'FLAG'],
  },
  { path: 'attendance.selfieRequired', kind: 'bool', default: true, label: 'Selfie at check-in' },
  { path: 'attendance.geofenceRequired', kind: 'bool', default: true, label: 'Geofence check' },
  {
    path: 'attendance.geofenceAnchor',
    kind: 'select',
    default: 'FIRST_CUSTOMER',
    label: 'Geofence anchor',
    options: ['OFFICE', 'FIRST_CUSTOMER'],
  },
  {
    path: 'attendance.geofenceRadiusM',
    kind: 'number',
    default: 300,
    label: 'Geofence radius',
    min: 50,
    max: 5000,
    unit: 'm',
    integer: true,
  },
  {
    path: 'attendance.offlineAllowed',
    kind: 'bool',
    default: false,
    label: 'Offline attendance',
    legacyKey: 'allowOfflineAttendance',
  },
  { path: 'attendance.autoCheckoutTime', kind: 'time', default: '22:00', label: 'Auto check-out at' },
  {
    path: 'attendance.lateGraceMin',
    kind: 'number',
    default: 15,
    label: 'Late grace',
    min: 0,
    max: 120,
    unit: 'min',
    integer: true,
  },
  {
    path: 'attendance.halfDayMinHours',
    kind: 'number',
    default: 4,
    label: 'Half-day below',
    min: 1,
    max: 8,
    unit: 'h',
  },
  {
    path: 'attendance.fullDayMinHours',
    kind: 'number',
    default: 8,
    label: 'Full day from',
    min: 4,
    max: 12,
    unit: 'h',
  },
  {
    path: 'attendance.correctionWindowDays',
    kind: 'number',
    default: 7,
    label: 'Correction window',
    min: 1,
    max: 31,
    unit: 'days',
    integer: true,
  },
  {
    path: 'visit.radiusM',
    kind: 'number',
    default: 200,
    label: 'Check-in radius',
    min: 25,
    max: 2000,
    unit: 'm',
    integer: true,
    legacyKey: 'visitRadiusMeters',
  },
  {
    path: 'visit.outOfRadiusAction',
    kind: 'select',
    default: 'FLAG',
    label: 'Out of radius',
    options: ['BLOCK', 'FLAG'],
  },
  { path: 'visit.allowUnplanned', kind: 'bool', default: true, label: 'Allow unplanned visits' },
  { path: 'visit.unplannedNeedsApproval', kind: 'bool', default: false, label: 'Unplanned visits need approval' },
  {
    path: 'visit.minDurationMin',
    kind: 'number',
    default: 5,
    label: 'Minimum duration',
    min: 0,
    max: 120,
    unit: 'min',
    integer: true,
  },
  { path: 'visit.photoRequired', kind: 'bool', default: true, label: 'Photo required' },
  { path: 'visit.signatureRequired', kind: 'bool', default: false, label: 'Customer signature required' },
  { path: 'visit.customerOtp', kind: 'bool', default: false, label: 'Customer OTP confirmation (future)' },
  { path: 'beat.approvalRequired', kind: 'bool', default: true, label: 'Plans need approval' },
  { path: 'beat.lockTime', kind: 'time', default: '18:00', label: 'Lock time' },
  {
    path: 'beat.lockDaysBefore',
    kind: 'number',
    default: 1,
    label: 'Lock days before start',
    min: 0,
    max: 7,
    unit: 'days',
    integer: true,
  },
  { path: 'beat.allowAdhoc', kind: 'bool', default: true, label: 'Allow ad-hoc stops' },
  {
    path: 'beat.maxStopsPerDay',
    kind: 'number',
    default: 12,
    label: 'Max stops per day',
    min: 1,
    max: 40,
    integer: true,
  },
  {
    path: 'device.maxDevicesPerUser',
    kind: 'number',
    default: 1,
    label: 'Devices per user',
    min: 1,
    // The ONE upper bound of the device limit (review M10): the Phase 1–3 security policy allowed 20.
    max: 20,
    integer: true,
    legacyKey: 'device.maxPerUser',
  },
  { path: 'device.bindingRequired', kind: 'bool', default: true, label: 'Device binding' },
  { path: 'device.biometricUnlock', kind: 'bool', default: true, label: 'Biometric unlock' },
  {
    path: 'customer.onboardingNeedsVerification',
    kind: 'bool',
    default: true,
    label: 'Mobile onboarding needs verification',
  },
  {
    path: 'customer.duplicateRadiusM',
    kind: 'number',
    default: 200,
    label: 'Duplicate check radius',
    min: 50,
    max: 1000,
    unit: 'm',
    integer: true,
  },
  { path: 'customer.fuzzyNameMatch', kind: 'bool', default: true, label: 'Fuzzy name matching' },
  { path: 'notification.quietHoursStart', kind: 'time', default: '21:00', label: 'Quiet hours from' },
  { path: 'notification.quietHoursEnd', kind: 'time', default: '07:00', label: 'Quiet hours to' },
  { path: 'notification.dailyDigestEmail', kind: 'bool', default: true, label: 'Daily digest email' },
  // ── Added 2026-12-16 (Phase 4 audit). Appended so the sort order of the existing rows never changes; the editor
  // groups by section. A2.5 "tracking policy engine: mode, frequency, days, hours, accuracy threshold" (P4-S1) —
  // mode = gps.mode, frequency = gps.periodicMinutes / gps.liveSeconds; days, hours and accuracy below.
  {
    path: 'gps.trackingDays',
    kind: 'select',
    default: 'WORK_DAYS',
    label: 'Tracking days',
    options: ['WORK_DAYS', 'ALL_DAYS', 'MON_FRI', 'MON_SAT'],
  },
  { path: 'gps.trackingStart', kind: 'time', default: '09:00', label: 'Tracking from' },
  { path: 'gps.trackingEnd', kind: 'time', default: '19:00', label: 'Tracking to' },
  {
    path: 'gps.accuracyThresholdM',
    kind: 'number',
    default: 50,
    label: 'Accuracy threshold (points less accurate are flagged)',
    min: 5,
    max: 500,
    unit: 'm',
    integer: true,
  },
  // S04-184 "policy override levels enabled only when approved and configured" (P4-S5): organization switches for
  // the Role and Employee layers. Default ON keeps every existing organization's overrides (DECISIONS_LOG 2026-12-16).
  {
    path: 'overrides.roleLayerEnabled',
    kind: 'bool',
    default: true,
    label: 'Allow role policy overrides',
    orgOnly: true,
  },
  {
    path: 'overrides.employeeLayerEnabled',
    kind: 'bool',
    default: true,
    label: 'Allow employee policy overrides',
    orgOnly: true,
  },
  // ── Added 2026-12-16 (Phase 7 customers): fuzzy name threshold of the duplicate check (Sørensen–Dice, 0…1) ──
  {
    path: 'customer.duplicateNameThreshold',
    kind: 'number',
    default: 0.8,
    label: 'Duplicate name similarity',
    min: 0.5,
    max: 1,
  },
  // ── Added 2026-12-17 (Phase 7 follow-up; the mobile app reads both from the bootstrap policy) ──
  {
    path: 'customer.weakAccuracyM',
    kind: 'number',
    default: 100,
    label: 'Weak GPS accuracy warning above',
    min: 5,
    max: 5000,
    unit: 'm',
    integer: true,
  },
  {
    path: 'customer.maxContacts',
    kind: 'number',
    default: 5,
    label: 'Contacts per customer',
    min: 1,
    max: 20,
    integer: true,
  },
  // ── Added 2026-12-17 (Phase 8, PHASE8_CONTRACT §2 / §5): planning rules. The daily lock time and same-day change rule
  // are organization settings (`planning.lockTime`, `planning.sameDayChange`, Phase 7); `beat.approvalRequired` says
  // whether submitted plans wait for approval. ──
  {
    path: 'planning.maxVisitsPerDay',
    kind: 'number',
    default: 20,
    label: 'Planned visits per day (capacity)',
    min: 1,
    max: 100,
    integer: true,
  },
  {
    path: 'planning.allowDuplicateVisits',
    kind: 'bool',
    default: false,
    label: 'Allow two visits to one customer a day',
  },
  {
    path: 'planning.reapproveOnEdit',
    kind: 'bool',
    default: true,
    label: 'Re-approval after an approved plan changes',
  },
  {
    path: 'planning.employeeCreatesWeeklyPlan',
    kind: 'bool',
    default: false,
    label: 'Employees may create their own weekly plan',
  },
  {
    path: 'planning.fieldCanProposeChanges',
    kind: 'bool',
    default: true,
    label: 'Field users may propose plan changes',
  },
  {
    path: 'planning.carryForwardEscalateAfter',
    kind: 'number',
    default: 3,
    label: 'Escalate after this many carry-forwards',
    min: 1,
    max: 10,
    integer: true,
    orgOnly: true,
  },
  {
    path: 'planning.presentNoVisitCutoff',
    kind: 'time',
    default: '14:00',
    label: 'Present but no visit — check at',
    orgOnly: true,
  },
  {
    path: 'planning.weekCloseTime',
    kind: 'time',
    default: '23:00',
    label: 'Close the week at (last day)',
    orgOnly: true,
  },
  {
    path: 'planning.issueSlaHours',
    kind: 'number',
    default: 24,
    label: 'Issue reply due within',
    min: 1,
    max: 720,
    unit: 'h',
    integer: true,
    orgOnly: true,
  },
  // operational windows (P8-S4: were code constants; defaults = the values used until now)
  {
    path: 'planning.syncPullWindowDays',
    kind: 'number',
    default: 35,
    label: 'Phone keeps plans that ended up to this many days ago',
    min: 7,
    max: 120,
    unit: 'd',
    integer: true,
    orgOnly: true,
  },
  {
    path: 'planning.pendingLookbackDays',
    kind: 'number',
    default: 7,
    label: 'Flag still-planned visits as pending for this many past days',
    min: 1,
    max: 31,
    unit: 'd',
    integer: true,
    orgOnly: true,
  },
  {
    path: 'planning.closureLookbackDays',
    kind: 'number',
    default: 35,
    label: 'Close ended weeks up to this many days late',
    min: 7,
    max: 120,
    unit: 'd',
    integer: true,
    orgOnly: true,
  },
  {
    path: 'planning.absenceMaxDays',
    kind: 'number',
    default: 31,
    label: 'Longest absence that can be marked at once',
    min: 1,
    max: 90,
    unit: 'd',
    integer: true,
    orgOnly: true,
  },
  {
    path: 'planning.replanSuggestions',
    kind: 'number',
    default: 3,
    label: 'Teammates suggested per affected visit',
    min: 1,
    max: 10,
    integer: true,
    orgOnly: true,
  },
  {
    path: 'planning.commitmentOverTarget',
    kind: 'select',
    default: 'WARN',
    label: 'Monthly commitments above the target',
    options: ['WARN', 'BLOCK'],
    orgOnly: true,
  },
  // ── Added 2026-12-21 (Phase 9, PHASE9_CONTRACT §10.6). Appended (sort order of existing rows unchanged). ──
  {
    path: 'files.pendingUploadHours',
    kind: 'number',
    default: 72,
    label: 'Evidence not uploaded after this many hours is marked missing',
    min: 1,
    max: 720,
    unit: 'h',
    integer: true,
    orgOnly: true,
  },
  // ── Added 2026-12-21 (Phase 9 §3.2 / §10.6): attendance rules ──
  {
    path: 'attendance.outsideGeofenceAction',
    kind: 'select',
    default: 'FLAG',
    label: 'Check-in outside the geofence',
    options: ['FLAG', 'BLOCK'],
  },
  { path: 'attendance.trackBreaks', kind: 'bool', default: false, label: 'Track breaks' },
  {
    path: 'attendance.clockSkewToleranceMin',
    kind: 'number',
    default: 10,
    label: 'Phone clock difference tolerated',
    min: 1,
    max: 120,
    unit: 'min',
    integer: true,
  },
  {
    // Phones without a camera module (until the Phase 10 build) cannot send a selfie: FLAG keeps them working
    path: 'attendance.selfieMissingAction',
    kind: 'select',
    default: 'FLAG',
    label: 'Check-in without the required selfie',
    options: ['FLAG', 'BLOCK'],
  },
];

export function policyFieldRow(f: PolicyFieldSeed, i: number) {
  return {
    section: f.path.split('.')[0]!,
    kind: f.kind,
    options: f.options ?? [],
    minValue: f.min ?? null,
    maxValue: f.max ?? null,
    isInteger: f.integer ?? false,
    unit: f.unit ?? null,
    defaultValue: f.default,
    labels: { en: f.label },
    legacyKey: f.legacyKey ?? null,
    orgOnly: f.orgOnly ?? false,
    sortOrder: (i + 1) * 10,
    isActive: true,
  };
}

export async function seedPolicyFields(prisma: PrismaClient) {
  for (const [i, f] of POLICY_FIELDS.entries()) {
    const data = policyFieldRow(f, i);
    await prisma.policyField.upsert({ where: { path: f.path }, create: { path: f.path, ...data }, update: data });
  }
}
