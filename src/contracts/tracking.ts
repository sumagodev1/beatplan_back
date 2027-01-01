import { z } from 'zod';
import { IsoDate } from './common.js';

/** PHASE9_CONTRACT §5 (GPS tracking). Shapes recorded in §11.5. */

export const TRACKING_MODES = ['DISABLED', 'CHECKIN_ONLY', 'PERIODIC', 'LIVE', 'GEOFENCE'] as const;
export const TRACKING_INACTIVE_REASONS = [
  'MODE_DISABLED',
  'CONSENT_REQUIRED',
  'NOT_TRACKING_DAY',
  'OUTSIDE_HOURS',
  'NOT_CHECKED_IN',
] as const;
export const LIVE_STATUSES = ['LIVE', 'STALE', 'OFFLINE', 'GPS_OFF', 'NOT_TRACKING'] as const;
/** Why a person shows no live position (web ask, §11.12); fixed engine reasons, clients translate them. */
export const NOT_TRACKING_REASONS = [
  'TRACKING_DISABLED',
  'ON_LEAVE',
  'NOT_CHECKED_IN',
  'CHECKED_OUT',
  'OUTSIDE_WORK_WINDOW',
  'NO_CONSENT',
  'GPS_OFF',
  'OFFLINE',
] as const;
export const TRACKING_ALERT_KINDS = ['MOCK_LOCATION', 'OFFLINE', 'GPS_OFF', 'OUTSIDE_TERRITORY'] as const;
export const LOCATION_ACCESS_KINDS = [
  'LIVE_VIEW',
  'TIMELINE_VIEW',
  'DISTANCE_VIEW',
  'DAY_DETAIL',
  'EXPORT',
  'VISIT_DETAIL',
  // §4.2d (review of B6d): the exact places in form answers of somebody else (form routes)
  'FORM_ANSWER',
] as const;
/** P11-B182: a shift counts as one day */
const DecidedBy = z
  .object({ date: IsoDate, trackingDay: z.boolean(), until: z.string().nullable() })
  .nullable()
  .describe(
    'The date that decided at `serverTime`, and whether it is a tracking day. A shift counts as one day: with tracking hours over midnight it is the date on which the hours began, without hours the date of the open attendance day until that day closes by itself, else the calendar date. `inactiveReason` NOT_TRACKING_DAY always speaks of the calendar date of `serverTime`; a shift of a day off that runs into a tracking day is OUTSIDE_HOURS with `trackingDay` false. `until`: when the open attendance day that was looked at closes by itself; nothing after it counts for that shift (null: none is open at `serverTime`, or it is outside the tracking hours). Null with MODE_DISABLED. A server that does not send it judges every position by its own calendar date.',
  );
const Page = {
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
};

export const TrackingConsentState = z
  .object({
    required: z.boolean(),
    disclosureVersion: z.string().nullable(),
    policyHash: z.string(),
    accepted: z.boolean(),
    /** server time: the official one */
    acceptedAt: z.string().nullable(),
    /** P11-K37: the phone's own clock (unverified); null = not sent or not believable */
    deviceAcceptedAt: z.string().nullable(),
  })
  .meta({ id: 'TrackingConsentState' });

export const TrackingConfig = z
  .object({
    mode: z.enum(TRACKING_MODES),
    periodicMinutes: z.number().int(),
    liveSeconds: z.number().int(),
    accuracyThresholdM: z.number(),
    trackingDays: z.string(),
    trackingStart: z.string(),
    trackingEnd: z.string(),
    workWindowOnly: z.boolean(),
    mockLocationAction: z.enum(['BLOCK', 'FLAG']),
    active: z.boolean(),
    inactiveReason: z.enum(TRACKING_INACTIVE_REASONS).nullable(),
    decidedBy: DecidedBy,
    consent: TrackingConsentState,
    uploadEveryMinutes: z.number().int(),
    batchMaxSamples: z.number().int(),
    serverTime: z.string(),
    rawRetentionDays: z
      .number()
      .int()
      .describe(
        "Review H1 #6 (additive): a sample recorded more than this many days before the upload is dropped as tooOld (organization policy gps.rawRetentionDays, default 90). A sample is stored only if it lies inside a check-in → check-out interval of a live attendance day at upload time (a day corrected later included): hold a day's points while its check-in or correction is pending.",
      ),
  })
  .meta({ id: 'TrackingConfig' });

export const TrackingConsentRequest = z
  .object({
    /** P11-C82: the person this belongs to. Only compared: anybody else signed in → 409 PERSON_MISMATCH */
    forUserId: z.uuid().optional(),
    disclosureVersion: z.string().trim().min(1).max(64),
    policyHash: z.string().trim().min(1).max(128),
    /** P11-K37: when the person agreed, by the phone's clock (offline consent). Never refuses the consent */
    deviceAcceptedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .meta({ id: 'TrackingConsentRequest' });

export const TrackingSample = z.object({
  recordedAt: z.iso.datetime({ offset: true }),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(100_000),
  altitudeM: z.number().optional(),
  speedMps: z.number().min(0).max(1000).optional(),
  headingDeg: z.number().min(0).max(360).optional(),
  batteryPct: z.number().int().min(0).max(100).optional(),
  isMock: z.boolean().optional(),
  provider: z.enum(['GPS', 'NETWORK', 'FUSED']).optional(),
  activity: z.enum(['STILL', 'WALKING', 'VEHICLE', 'UNKNOWN']).optional(),
  trigger: z.enum(['PERIODIC', 'LIVE', 'GEOFENCE', 'CHECK_IN', 'CHECK_OUT', 'VISIT']).optional(),
});
/** Phase 10 (§7.4, D-9): location providers the phone reports (technical enum) */
export const TRACKING_PROVIDERS = ['expo', 'licensed', 'mock'] as const;
export const TrackingBatch = z
  .object({
    /** P11-C82: the person this work belongs to. Only compared: anybody else signed in → 409 PERSON_MISMATCH */
    forUserId: z.uuid().optional(),
    batchId: z.uuid(),
    deviceTime: z.iso.datetime({ offset: true }),
    samples: z.array(TrackingSample).min(1).max(500),
    /**
     * Phase 10 (optional): `droppedOnDevice` = samples the phone dropped since the last accepted batch (buffer cap
     * 20 000, oldest first); `provider` = the location provider in use. Stored per batch, shown in compliance.
     */
    meta: z
      .object({
        droppedOnDevice: z.number().int().min(0).max(1_000_000).optional(),
        provider: z.enum(TRACKING_PROVIDERS).optional(),
      })
      .strict()
      .optional(),
    /**
     * Phase 11 (map settings): the person said "do not send my route to Google" and that answer still waits on the
     * phone. Written before the points, in the same transaction. A value that cannot be read never refuses the points:
     * it counts as a no from the receipt.
     */
    routeSharingNo: z
      .object({ textVersion: z.string().min(1).max(40).optional(), answeredAt: z.string().max(64).optional() })
      .optional()
      .catch({})
      // absent = no answer waits: the fallback for unreadable values must not read as a default in the document
      .meta({ default: undefined }),
  })
  .meta({ id: 'TrackingBatch' });

export const TrackingBatchResult = z
  .object({
    batchId: z.uuid(),
    received: z.number().int(),
    stored: z.number().int(),
    dropped: z.object({
      outsideWorkWindow: z.number().int(),
      modeDisabled: z.number().int(),
      inaccurate: z.number().int(),
      mockBlocked: z.number().int(),
      duplicate: z.number().int(),
      future: z.number().int(),
      tooOld: z.number().int(),
    }),
    geofenceEvents: z.number().int(),
    active: z.boolean(),
    inactiveReason: z.enum(TRACKING_INACTIVE_REASONS).nullable(),
    decidedBy: DecidedBy,
    serverTime: z.string(),
  })
  .meta({ id: 'TrackingBatchResult' });

// ───────────────────────────── reads ─────────────────────────────

export const TrackingLiveQuery = z.object({
  nodeId: z.uuid().optional(),
  teamId: z.uuid().optional(),
  status: z.enum(LIVE_STATUSES).optional(),
  /** minLng,minLat,maxLng,maxLat */
  bbox: z
    .string()
    .regex(/^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){3}$/)
    .optional(),
});
export const LivePosition = z
  .object({
    userId: z.uuid(),
    userName: z.string(),
    employeeCode: z.string().nullable(),
    nodeName: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    accuracyM: z.number().nullable(),
    recordedAt: z.string().nullable(),
    status: z.enum(LIVE_STATUSES),
    /** null while LIVE / STALE; else the first reason that applies, in this order (§11.12) */
    notTrackingReason: z.enum(NOT_TRACKING_REASONS).nullable(),
    attendanceState: z.enum(['NOT_CHECKED_IN', 'CHECKED_IN', 'ON_BREAK', 'CHECKED_OUT']),
    batteryPct: z.number().nullable(),
    isMock: z.boolean(),
    currentVisit: z.object({ visitId: z.uuid(), customerId: z.uuid(), customerName: z.string() }).nullable(),
    /** done = plannedDone + unplannedDone (§11.11, `visitPlannedSql`) */
    visits: z.object({
      done: z.number().int(),
      planned: z.number().int(),
      plannedDone: z.number().int(),
      unplannedDone: z.number().int(),
    }),
    speedKmh: z.number().nullable(),
  })
  .meta({ id: 'LivePosition' });

export const TrackingTimelineQuery = z.object({ userId: z.uuid(), date: IsoDate });
export const TrackingTimeline = z
  .object({
    userId: z.uuid(),
    userName: z.string(),
    date: IsoDate,
    attendance: z
      .object({
        checkInAt: z.string().nullable(),
        checkOutAt: z.string().nullable(),
        statusCode: z.string().nullable(),
        /** Phase 10 (§11.8): when the person tapped Start field work that day (null = not started / step off) */
        fieldWorkStartedAt: z.string().nullable().optional(),
      })
      .nullable(),
    points: z.array(
      z.object({ t: z.string(), lat: z.number(), lng: z.number(), acc: z.number().nullable(), mock: z.boolean() }),
    ),
    stops: z.array(
      z.object({
        from: z.string(),
        to: z.string(),
        lat: z.number(),
        lng: z.number(),
        durationMin: z.number().int(),
        visitId: z.uuid().nullable(),
        customerName: z.string().nullable(),
      }),
    ),
    visits: z.array(
      z.object({
        visitId: z.uuid(),
        customerName: z.string().nullable(),
        checkInAt: z.string().nullable(),
        checkOutAt: z.string().nullable(),
        lat: z.number().nullable(),
        lng: z.number().nullable(),
        distanceFromCustomerM: z.number().nullable(),
        statusCode: z.string().nullable(),
      }),
    ),
    geofenceEvents: z.array(z.object({ kind: z.enum(['ENTER', 'EXIT']), at: z.string(), name: z.string() })),
    distanceKm: z.number(),
    rawCount: z.number().int(),
    filteredCount: z.number().int(),
    dropped: z.object({ lowAccuracy: z.number().int(), mock: z.number().int(), jump: z.number().int() }).meta({
      description:
        'Positions left out of the distance, each counted once: a mock position as mock, else one beyond the accuracy limit as lowAccuracy, else an impossible jump as jump. rawCount = filteredCount + the sum.',
    }),
    accuracyLimitM: z.number().nullable().meta({
      description:
        'The accuracy limit in metres that was applied when the positions of this day arrived. Null when it is not known (received before the limit was stored, no positions) or when different limits were applied that day.',
    }),
    gaps: z.array(z.object({ from: z.string(), to: z.string(), reason: z.enum(['NO_DATA', 'OFFLINE', 'GPS_OFF']) })),
  })
  .meta({ id: 'TrackingTimeline' });

export const TrackingDistanceQuery = z.object({ userId: z.uuid(), from: IsoDate, to: IsoDate });
export const TrackingDistanceRow = z
  .object({ date: IsoDate, distanceKm: z.number(), source: z.enum(['SUMMARY', 'LIVE']) })
  .meta({ id: 'TrackingDistanceRow' });

export const GeofenceEventsQuery = z.object({
  userId: z.uuid().optional(),
  geofenceId: z.uuid().optional(),
  customerId: z.uuid().optional(),
  kind: z.enum(['ENTER', 'EXIT']).optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  ...Page,
});
export const GeofenceEventRow = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    userName: z.string().nullable(),
    geofenceId: z.uuid().nullable(),
    customerId: z.uuid().nullable(),
    name: z.string(),
    kind: z.enum(['ENTER', 'EXIT']),
    at: z.string(),
    lat: z.number(),
    lng: z.number(),
  })
  .meta({ id: 'GeofenceEventRow' });

export const TrackingAlertsQuery = z.object({
  kind: z.enum(TRACKING_ALERT_KINDS).optional(),
  userId: z.uuid().optional(),
  open: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  ...Page,
});
export const TrackingAlertRow = z
  .object({
    id: z.uuid(),
    userId: z.uuid(),
    userName: z.string().nullable(),
    employeeCode: z.string().nullable(),
    kind: z.enum(TRACKING_ALERT_KINDS),
    startedAt: z.string(),
    endedAt: z.string().nullable(),
    open: z.boolean(),
    durationMinutes: z.number().int().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    details: z.record(z.string(), z.unknown()),
    notifiedAt: z.string().nullable(),
  })
  .meta({ id: 'TrackingAlertRow' });

export const TrackingComplianceQuery = z.object({ date: IsoDate.optional(), nodeId: z.uuid().optional(), ...Page });
export const TrackingComplianceRow = z
  .object({
    userId: z.uuid(),
    userName: z.string(),
    employeeCode: z.string().nullable(),
    consent: z.enum(['ACCEPTED', 'REQUIRED', 'NEVER']),
    acceptedVersion: z.string().nullable(),
    acceptedAt: z.string().nullable(),
    permission: z.string().nullable(),
    lastSeenAt: z.string().nullable(),
    trackedMinutes: z.number().int(),
    expectedMinutes: z.number().int(),
    coveragePct: z.number().nullable(),
    mockCount: z.number().int(),
    /** Phase 10: samples the phone reported as dropped on the device that day (sum of batch meta), 0 = none */
    droppedOnDevice: z.number().int().optional(),
    /** Phase 10: location providers the phone reported that day (sorted) */
    providers: z.array(z.string()).optional(),
  })
  .meta({ id: 'TrackingComplianceRow' });

export const LocationAccessAuditQuery = z.object({
  subjectUserId: z.uuid().optional(),
  actorUserId: z.uuid().optional(),
  kind: z.enum(LOCATION_ACCESS_KINDS).optional(),
  from: IsoDate.optional(),
  to: IsoDate.optional(),
  ...Page,
});
export const LocationAccessAuditRow = z
  .object({
    id: z.uuid(),
    actorUserId: z.uuid(),
    actorName: z.string().nullable(),
    subjectUserId: z.uuid().nullable(),
    subjectName: z.string().nullable(),
    subjects: z.number().int(),
    kind: z.enum(LOCATION_ACCESS_KINDS),
    rangeFrom: IsoDate.nullable(),
    rangeTo: IsoDate.nullable(),
    ip: z.string().nullable(),
    channel: z.string().nullable(),
    at: z.string(),
  })
  .meta({ id: 'LocationAccessAuditRow' });
