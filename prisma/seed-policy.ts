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
};

export const POLICY_SECTION_KEYS = [
  'gps',
  'attendance',
  'visit',
  'beat',
  'device',
  'customer',
  'notification',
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
