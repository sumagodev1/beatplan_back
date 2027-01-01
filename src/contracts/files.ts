import { z } from 'zod';

/**
 * PHASE9_CONTRACT §1 / §11.1 — files service. Purposes are platform data (`file_purposes`); the technical enums below
 * are platform behaviour (file status, parent types the resolvers know).
 */
export const FILE_STATUSES = ['PENDING_UPLOAD', 'READY', 'QUARANTINED', 'REJECTED', 'MISSING', 'DELETED'] as const;
export const FileStatus = z.enum(FILE_STATUSES);
export type FileStatus = z.infer<typeof FileStatus>;

/** Record types a file can belong to (access follows the parent record, §1). */
export const FILE_PARENT_TYPES = [
  'attendance_day',
  'attendance_correction',
  'leave_request',
  'visit',
  'task',
  'expense_item',
  'customer',
  'form_submission',
  'entity_record',
  'export_job',
  // Phase 11 (P11-C49), set by the server only: files of work that was refused because the visit was handed over
  'visit_handover_conflict',
] as const;
export const FileParentType = z.enum(FILE_PARENT_TYPES);
export type FileParentType = z.infer<typeof FileParentType>;

/** Flags the server sets on a file (never blocking, shown in monitoring). */
export const FILE_FLAGS = ['EXIF_TIME_MISMATCH', 'EXIF_LOCATION_MISMATCH', 'DUPLICATE_HASH'] as const;

const Sha256 = z
  .string()
  .regex(/^[0-9a-f]{64}$/i, 'hex SHA-256')
  .transform((s) => s.toLowerCase());
const Lat = z.number().min(-90).max(90);
const Lng = z.number().min(-180).max(180);

export const FileParentRef = z.object({ type: FileParentType, id: z.uuid() }).meta({ id: 'FileParentRef' });
export type FileParentRef = z.infer<typeof FileParentRef>;

export const FilePresignUploadRequest = z
  .object({
    /** Client-generated id (offline references); omitted → the server creates one */
    fileId: z.uuid().optional(),
    purpose: z.string().trim().min(1).max(64),
    mime: z.string().trim().toLowerCase().min(3).max(127),
    sizeBytes: z.number().int().min(1),
    sha256: Sha256,
    fileName: z.string().trim().min(1).max(255).optional(),
    parent: FileParentRef.optional(),
    capturedAt: z.iso.datetime({ offset: true }).optional(),
    lat: Lat.optional(),
    lng: Lng.optional(),
    /** P11-C82: the person this work belongs to. Only compared: anybody else signed in → 409 PERSON_MISMATCH */
    forUserId: z.uuid().optional(),
  })
  .meta({ id: 'FilePresignUploadRequest' });
export type FilePresignUploadRequest = z.infer<typeof FilePresignUploadRequest>;

export const FileUploadTicket = z
  .object({
    fileId: z.uuid(),
    method: z.literal('PUT'),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
    expiresAt: z.string(),
    maxBytes: z.number().int(),
    status: FileStatus,
  })
  .meta({ id: 'FileUploadTicket' });

export const FileCompleteRequest = z.object({ sha256: Sha256 }).meta({ id: 'FileCompleteRequest' });

export const FileMeta = z
  .object({
    id: z.uuid(),
    purpose: z.string(),
    mime: z.string(),
    sizeBytes: z.number().int(),
    sha256: z.string(),
    fileName: z.string().nullable(),
    status: FileStatus,
    ownerUserId: z.uuid().nullable(),
    parent: FileParentRef.nullable(),
    capturedAt: z.string().nullable(),
    exif: z
      .object({ takenAt: z.string().nullable(), lat: z.number().nullable(), lng: z.number().nullable() })
      .nullable(),
    flags: z.array(z.string()),
    createdAt: z.string(),
    completedAt: z.string().nullable(),
  })
  .meta({ id: 'FileMeta' });
export type FileMeta = z.infer<typeof FileMeta>;

export const FileDownloadTicket = z
  .object({
    url: z.string(),
    expiresAt: z.string(),
    /**
     * §4.2d (B6d): the photo of another person without its position, so the delivered bytes differ from `sha256` (only
     * when true; the stored original never changes)
     */
    positionRemoved: z.literal(true).optional(),
  })
  .meta({ id: 'FileDownloadTicket' });

export const FilePurposeView = z
  .object({
    key: z.string(),
    allowedMime: z.array(z.string()),
    maxBytes: z.number().int(),
    parentTypes: z.array(z.string()),
    sensitive: z.boolean(),
    systemOnly: z.boolean(),
  })
  .meta({ id: 'FilePurposeView' });
