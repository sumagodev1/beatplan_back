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
  })
  .meta({ id: 'CustomerRecord' });
export type CustomerRecord = z.infer<typeof CustomerRecord>;

export const VisitRecord = z
  .object({
    id: z.uuid(),
    customerId: z.uuid(),
    plannedDate: IsoDate,
    sequence: z.number().int(),
    status: z.string(),
    outcome: z.string().nullable(),
    notes: z.string().nullable(),
    missedReason: z.string().nullable(),
    checkInAt: z.string().nullable(),
    checkInLat: z.number().nullable(),
    checkInLng: z.number().nullable(),
    completedAt: z.string().nullable(),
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
});
export const CustomerUpdatePayload = CustomerCreatePayload.partial();

export const VisitCreatePayload = z.object({
  customerId: z.uuid(),
  plannedDate: IsoDate,
  sequence: z.number().int().min(0).max(10_000).optional(),
  notes: z.string().max(2000).nullish(),
});
/** Status cannot change through UPDATE — only through ACTION (workflow transition). */
export const VisitUpdatePayload = z.object({
  notes: z.string().max(2000).nullish(),
  outcome: MasterCode.nullish(),
  sequence: z.number().int().min(0).max(10_000).optional(),
  status: z.string().optional(),
});
export const VisitActionPayload = z.object({
  /** Optional expected target state; must match the workflow transition if given. */
  status: z.string().optional(),
  outcome: MasterCode.nullish(),
  notes: z.string().max(2000).nullish(),
  missedReason: MasterCode.nullish(),
  checkInLat: Lat.nullish(),
  checkInLng: Lng.nullish(),
});

export const AttendanceCreatePayload = z.object({
  date: IsoDate,
  checkInLat: Lat.nullish(),
  checkInLng: Lng.nullish(),
});
export const AttendanceUpdatePayload = z.object({
  checkOut: z.boolean().optional(),
  checkOutLat: Lat.nullish(),
  checkOutLng: Lng.nullish(),
});
