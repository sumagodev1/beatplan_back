import { VISIT_ACTION_MAX_PHOTOS } from './limits.js';
import { z } from 'zod';
import { IsoDate } from './common.js';

/** Server → client record shapes (camelCase). */
export const CustomerRecord = z
  .object({
    id: z.uuid(),
    code: z.string().nullable(),
    name: z.string(),
    phone: z.string().nullable(),
    category: z.string().nullable(),
    address: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    /** Organization custom fields (Phase 6, optional): values of the published `customer` custom-field schema */
    customData: z.record(z.string(), z.unknown()).optional(),
    version: z.number().int(),
    // ── Phase 7 (PHASE7_CONTRACT §11.0 / §11.5), all optional on the wire ──
    type: z.string().nullable().optional(),
    customerClass: z.string().nullable().optional(),
    priority: z.string().nullable().optional(),
    visitFrequency: z.string().nullable().optional(),
    visitEveryDays: z.number().int().nullable().optional(),
    parentCustomerId: z.uuid().nullable().optional(),
    territoryNodeId: z.uuid().nullable().optional(),
    territoryName: z.string().nullable().optional(),
    assignedUserId: z.uuid().nullable().optional(),
    status: z.string().optional(),
    verificationStatus: z.string().nullable().optional(),
    verificationLabels: z.record(z.string(), z.string()).nullable().optional(),
    verificationCategory: z.string().nullable().optional(),
    taxId: z.string().nullable().optional(),
    email: z.string().nullable().optional(),
    addressLine2: z.string().nullable().optional(),
    city: z.string().nullable().optional(),
    district: z.string().nullable().optional(),
    state: z.string().nullable().optional(),
    pinCode: z.string().nullable().optional(),
    /** Alias of pinCode */
    pincode: z.string().nullable().optional(),
    locationAccuracyM: z.number().nullable().optional(),
    locationCapturedAt: z.string().nullable().optional(),
    contacts: z
      .array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          designation: z.string().nullable(),
          phone: z.string().nullable(),
          email: z.string().nullable(),
          isPrimary: z.boolean(),
        }),
      )
      .optional(),
  })
  .meta({ id: 'CustomerRecord' });
export type CustomerRecord = z.infer<typeof CustomerRecord>;

export const VisitRecord = z
  .object({
    id: z.uuid(),
    customerId: z.uuid(),
    plannedDate: IsoDate,
    /** Stop number on the planned route; null when the visit was created without one (unplanned visit) */
    sequence: z.number().int().nullable(),
    status: z.string(),
    outcome: z.string().nullable(),
    notes: z.string().nullable(),
    missedReason: z.string().nullable(),
    checkInAt: z.string().nullable(),
    checkInLat: z.number().nullable(),
    checkInLng: z.number().nullable(),
    completedAt: z.string().nullable(),
    /** Review fix M12 (§11.8): GPS evidence of the transition out of IN_PROGRESS (DONE / MISSED / …), server time */
    checkOutAt: z.string().nullable().optional(),
    checkOutLat: z.number().nullable().optional(),
    checkOutLng: z.number().nullable().optional(),
    // Phase 9 visit execution (PHASE9_CONTRACT §6.3) — optional so older builds keep parsing
    purposeCode: z.string().nullable().optional(),
    /** The version of the visit workflow this visit runs in (bootstrap: `workflowVersions`, `olderWorkflows`) */
    workflowVersion: z.number().int().optional(),
    /** What `status` means, in the version of the workflow this visit runs in (the phone knows only the newest) */
    statusCategory: z.enum(['OPEN', 'IN_PROGRESS', 'DONE', 'CANCELLED']).optional(),
    /** PLANNED | UNPLANNED */
    source: z.string().optional(),
    planItemId: z.uuid().nullable().optional(),
    /** INSIDE | OUTSIDE | NO_CUSTOMER_LOCATION | NO_FIX */
    radiusResult: z.string().nullable().optional(),
    /** Phase 10 (§11.8): why the phone had no position at check-in, as it sent it (null: had one / older build) */
    noFixReason: z.string().nullable().optional(),
    checkInDistanceM: z.number().nullable().optional(),
    /** §4.2d (B6d): the distance is limited (rounded up to 100 m, at most the limit); sent only when true */
    checkInDistanceRounded: z.literal(true).optional(),
    /** §4.2d: the real distance is more than `checkInDistanceM` (the organization's limit); sent only when true */
    checkInDistanceOver: z.literal(true).optional(),
    /** §4.2d: at least one stored position of another person was left out; sent only when true */
    positionsHidden: z.literal(true).optional(),
    checkInAccuracyM: z.number().nullable().optional(),
    durationMin: z.number().int().nullable().optional(),
    productive: z.boolean().optional(),
    outcomes: z
      .array(z.object({ code: z.string(), value: z.number().nullable(), note: z.string().nullable() }))
      .optional(),
    formSubmissionId: z.uuid().nullable().optional(),
    photoFileIds: z.array(z.uuid()).optional(),
    signatureFileId: z.uuid().nullable().optional(),
    documentFileIds: z.array(z.uuid()).optional(),
    participants: z
      .array(z.object({ userId: z.uuid(), name: z.string().nullable(), role: z.enum(['PRIMARY', 'JOINT']) }))
      .optional(),
    /** OUT_OF_RADIUS, MOCK_LOCATION, LOW_ACCURACY, SHORT_DURATION, OFFLINE, CLOCK_SKEW, EVIDENCE_PENDING_UPLOAD, … */
    flags: z.array(z.string()).optional(),
    customData: z.record(z.string(), z.unknown()).optional(),
    /** the visit's customer name (P10-BF64): shown when the customer is not on this phone (a manager's team visit) */
    customerName: z.string().nullable().optional(),
    /** my role on this visit: OWNER, or JOINT (read-only on the phone); absent = neither (e.g. a manager's team visit) */
    role: z.enum(['OWNER', 'JOINT']).optional(),
    version: z.number().int(),
  })
  .meta({ id: 'VisitRecord' });
export type VisitRecord = z.infer<typeof VisitRecord>;

export const AttendanceRecord = z
  .object({
    id: z.uuid(),
    date: IsoDate,
    checkInAt: z.string().nullable(),
    checkInLat: z.number().nullable(),
    checkInLng: z.number().nullable(),
    checkOutAt: z.string().nullable(),
    checkOutLat: z.number().nullable(),
    checkOutLng: z.number().nullable(),
    version: z.number().int(),
    // ── Phase 9 (PHASE9_CONTRACT §3.3 / §11.3), all optional on the wire; computed by the server ──
    statusCode: z.string().nullable().optional(),
    statusCodes: z.array(z.string()).optional(),
    statusLabels: z.record(z.string(), z.string()).nullable().optional(),
    workTypeCode: z.string().nullable().optional(),
    shiftCode: z.string().nullable().optional(),
    expectedStart: z.string().nullable().optional(),
    expectedEnd: z.string().nullable().optional(),
    lateMinutes: z.number().int().nullable().optional(),
    earlyExitMinutes: z.number().int().nullable().optional(),
    workedMinutes: z.number().int().nullable().optional(),
    breakMinutes: z.number().int().optional(),
    onBreakSince: z.string().nullable().optional(),
    /** Phase 10 (§7.4): when "Start field work" was recorded (attendance.startFieldWorkStep); null = not yet */
    fieldWorkStartedAt: z.string().nullable().optional(),
    checkInAccuracyM: z.number().nullable().optional(),
    checkOutAccuracyM: z.number().nullable().optional(),
    /**
     * `{ result: INSIDE | OUTSIDE | NO_ANCHOR | NO_FIX | SKIPPED, anchor, geofenceId, customerId, distanceM, radiusM }`;
     * §4.2d (B6d): for whom the positions of this person are limited, `distanceM` of OUTSIDE is rounded up to 100 m and at
     * most the limit, with `distanceRounded: true` and above the limit `distanceOver: true`
     */
    checkInGeofence: z.record(z.string(), z.unknown()).nullable().optional(),
    checkOutGeofence: z.record(z.string(), z.unknown()).nullable().optional(),
    selfieFileId: z.uuid().nullable().optional(),
    /** OUTSIDE_GEOFENCE, MOCK_LOCATION, LOW_ACCURACY, CLOCK_SKEW, OFFLINE, AUTO_CHECKOUT, SELFIE_MISSING, EVIDENCE_PENDING_UPLOAD, CORRECTED */
    flags: z.array(z.string()).optional(),
    autoCheckedOut: z.boolean().optional(),
    clientCheckInAt: z.string().nullable().optional(),
    clientCheckOutAt: z.string().nullable().optional(),
    /** SYNC | LEAVE | CALENDAR | JOB | CORRECTION */
    source: z.string().optional(),
    leaveTypeCode: z.string().nullable().optional(),
    /** §4.2d (B6d): at least one stored position of another person was left out; sent only when true */
    positionsHidden: z.literal(true).optional(),
  })
  .meta({ id: 'AttendanceRecord' });
export type AttendanceRecord = z.infer<typeof AttendanceRecord>;

export const MasterValueRecord = z
  .object({
    id: z.uuid(),
    listKey: z.string(),
    code: z.string(),
    sort: z.number().int(),
    active: z.boolean(),
    labels: z.record(z.string(), z.string()),
    /** Phase 6 (optional): display colour #RRGGBB, free attributes, parent value of a dependent list */
    color: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    parentValueId: z.uuid().nullable().optional(),
    /** Code of the parent value (dependent lists filter by code without a second lookup) */
    parentCode: z.string().nullable().optional(),
  })
  .meta({ id: 'MasterValueRecord' });
export type MasterValueRecord = z.infer<typeof MasterValueRecord>;

export const TerminologyRecord = z
  .object({ id: z.uuid(), key: z.string(), labels: z.record(z.string(), z.string()) })
  .meta({ id: 'TerminologyRecord' });
export type TerminologyRecord = z.infer<typeof TerminologyRecord>;

// ── Client → server payloads (per entity + op). Server-owned fields (version, timestamps, owner) are ignored. ──
const Lat = z.number().min(-90).max(90);
const Lng = z.number().min(-180).max(180);
const MasterCode = z.string().trim().min(1).max(64);

const Txt = (max: number) => z.string().trim().max(max);
export const CustomerCreatePayload = z.object({
  code: z.string().trim().max(64).nullish(),
  name: z.string().trim().min(1).max(200),
  phone: z.string().trim().max(20).nullish(),
  category: MasterCode.nullish(),
  address: z.string().trim().max(500).nullish(),
  lat: Lat.nullish(),
  lng: Lng.nullish(),
  /** Phase 6: custom-field values (UPDATE merges; null clears a key); validated against the published schema */
  customData: z.record(z.string(), z.unknown()).optional(),
  // ── Phase 7 (§11.0 mobile names). Owner, territory, status and verification are server-owned. ──
  type: MasterCode.nullish(),
  customerClass: MasterCode.nullish(),
  priority: MasterCode.nullish(),
  visitFrequency: MasterCode.nullish(),
  visitEveryDays: z.number().int().min(1).max(365).nullish(),
  taxId: Txt(30).nullish(),
  email: z
    .email()
    .max(254)
    .nullish()
    .or(z.literal('').transform(() => null)),
  addressLine2: Txt(200).nullish(),
  city: Txt(100).nullish(),
  district: Txt(100).nullish(),
  state: Txt(100).nullish(),
  pinCode: Txt(12).nullish(),
  pincode: Txt(12).nullish(),
  locationAccuracyM: z.number().min(0).max(100_000).nullish(),
  locationCapturedAt: z.iso.datetime({ offset: true }).nullish(),
  /** Replaces the contact list (ids kept) */
  contacts: z
    .array(
      z.object({
        id: z.uuid().nullish(),
        name: z.string().trim().min(1).max(200),
        designation: Txt(100).nullish(),
        phone: Txt(20).nullish(),
        email: z
          .email()
          .max(254)
          .nullish()
          .or(z.literal('').transform(() => null)),
        isPrimary: z.boolean().optional(),
      }),
    )
    .max(20)
    .optional(),
  /** "Create / save anyway" after DUPLICATE_SUSPECTED: reason = master duplicate_override_reason code */
  duplicateOverride: z
    .object({ reason: MasterCode, remark: Txt(500).nullish(), candidateIds: z.array(z.uuid()).max(50).optional() })
    .nullish(),
});
export const CustomerUpdatePayload = CustomerCreatePayload.partial();

export const VisitCreatePayload = z.object({
  customerId: z.uuid(),
  plannedDate: IsoDate,
  /**
   * Phase 7: start state — the workflow's first OPEN state by default; another OPEN state that no transition leads
   * to (e.g. UNPLANNED) needs visit.unplanned.create
   */
  status: z.string().max(64).optional(),
  sequence: z.number().int().min(0).max(10_000).optional(),
  notes: z.string().max(2000).nullish(),
  /** Phase 9: master visit_purpose */
  purposeCode: z.string().max(64).nullish(),
  /** Phase 9: custom fields of target `visit` */
  customData: z.record(z.string(), z.unknown()).optional(),
});
/** Phase 9 follow-up asked at completion (§6.2). */
export const VisitFollowUp = z
  .object({
    kind: z.enum(['VISIT', 'TASK']),
    date: IsoDate,
    note: z.string().max(1000).nullish(),
    purposeCode: z.string().max(64).nullish(),
    taskCategoryCode: z.string().max(64).nullish(),
  })
  .strict()
  .meta({ id: 'VisitFollowUp' });
/** Status cannot change through UPDATE — only through ACTION (workflow transition). */
export const VisitUpdatePayload = z.object({
  notes: z.string().max(2000).nullish(),
  outcome: MasterCode.nullish(),
  sequence: z.number().int().min(0).max(10_000).optional(),
  status: z.string().optional(),
});
export { VISIT_ACTION_MAX_PHOTOS };
export const VISIT_ACTION_MAX_DOCUMENTS = 5;
export const VisitActionPayload = z.object({
  /** Optional expected target state; must match the workflow transition if given. */
  status: z.string().optional(),
  outcome: MasterCode.nullish(),
  notes: z.string().max(2000).nullish(),
  missedReason: MasterCode.nullish(),
  checkInLat: Lat.nullish(),
  checkInLng: Lng.nullish(),
  /**
   * Review fix M12 (§11.8): the device position at this transition (evidence.gps). Stored as check-in GPS when the
   * target state is IN_PROGRESS, as check-out GPS otherwise. checkInLat/Lng are still accepted as aliases.
   */
  lat: Lat.nullish(),
  lng: Lng.nullish(),
  /** Phase 7: comment of the transition (evidence.comment / reasonRequired; notes also count) */
  comment: z.string().max(2000).nullish(),
  // Phase 9 (§6.3)
  accuracyM: z.number().min(0).max(100_000).nullish(),
  isMock: z.boolean().nullish(),
  /**
   * Phase 10 (§11.8): sent by builds that know the no-position rule when a check-in has no position. Its presence
   * means "the phone applied visit.outOfRadiusAction itself"; without it (older builds) the server never refuses.
   */
  noFixReason: z.enum(['PERMISSION_DENIED', 'UNAVAILABLE', 'SKIPPED']).nullish(),
  outcomes: z
    .array(
      z
        .object({ code: MasterCode, value: z.number().min(0).max(1e12).nullish(), note: z.string().max(500).nullish() })
        .strict(),
    )
    .max(20)
    .optional(),
  form: z
    .object({
      formKey: z.string().min(1).max(64),
      formVersion: z.number().int().min(1),
      values: z.record(z.string(), z.unknown()),
    })
    .strict()
    .optional(),
  photoFileIds: z.array(z.uuid()).max(VISIT_ACTION_MAX_PHOTOS).optional(),
  signatureFileId: z.uuid().nullish(),
  documentFileIds: z.array(z.uuid()).max(VISIT_ACTION_MAX_DOCUMENTS).optional(),
  followUp: VisitFollowUp.optional(),
  customData: z.record(z.string(), z.unknown()).optional(),
});

/** Phase 9 evidence of a phone position (all optional; older builds keep working). */
const PositionEvidence = {
  accuracyM: z.number().min(0).max(100_000).nullish(),
  /** expo-location `mocked` */
  isMock: z.boolean().nullish(),
};
export const AttendanceCreatePayload = z.object({
  date: IsoDate,
  checkInLat: Lat.nullish(),
  checkInLng: Lng.nullish(),
  ...PositionEvidence,
  workTypeCode: z.string().max(64).nullish(),
  selfieFileId: z.uuid().nullish(),
  note: z.string().max(1000).nullish(),
});
export const AttendanceUpdatePayload = z.object({
  checkOut: z.boolean().optional(),
  checkOutLat: Lat.nullish(),
  checkOutLng: Lng.nullish(),
  ...PositionEvidence,
  note: z.string().max(1000).nullish(),
});
/** ACTION break_start / break_end (policy attendance.trackBreaks); Phase 10: start_field_work (attendance.startFieldWorkStep) */
export const AttendanceActionPayload = z.object({ lat: Lat.nullish(), lng: Lng.nullish(), ...PositionEvidence });
