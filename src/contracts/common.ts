import { inYearRange, yearRangeMessage } from '../common/date-range.js';
import { z } from 'zod';
import { ERROR_CODES } from './error-codes.js';

export const LanguageLabels = z
  .object({ en: z.string().optional(), hi: z.string().optional(), mr: z.string().optional() })
  .meta({ id: 'LanguageLabels' });
export type LanguageLabels = z.infer<typeof LanguageLabels>;

/**
 * Text a person sends that the database compares or stores: a search, the value of a filter, a name. PostgreSQL text
 * can't hold a NUL character, so it is refused here with 400 `VALIDATION_FAILED` instead of failing in the database.
 * One schema for all of them (the report builder, RPT-23's `q`): chain `.trim()`, `.min()`, `.max()` after it.
 */
export const PlainText = z.string().refine((s) => !s.includes('\u0000'), {
  message: 'The text must not contain a NUL character',
});

export const ResponseMeta = z
  .object({
    requestId: z.string(),
    timestamp: z.string(),
    /** Lists with a direct export: the most rows it accepts (above → 400 TOO_MANY_ROWS) */
    exportMaxRows: z.number().int().optional(),
  })
  .meta({ id: 'ResponseMeta' });
/** Cursor lists fill nextCursor/hasMore; page-based admin lists also fill page/pageSize/total. */
export const Pagination = z
  .object({
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    page: z.number().int().optional(),
    pageSize: z.number().int().optional(),
    total: z.number().int().optional(),
  })
  .meta({ id: 'Pagination' });

export const PageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/**
 * Answer of the phone's comment routes to a repetition (known by its client id) when the person no longer sees the task
 * or issue: the comment is saved. Nothing of the task or issue is in it; `id` is the one the phone asked for.
 */
export const SavedComment = z
  .object({
    id: z.uuid(),
    alreadySaved: z.literal(true),
    comment: z.object({ id: z.uuid(), savedAt: z.string() }),
  })
  .meta({ id: 'SavedComment' });
export type SavedComment = z.infer<typeof SavedComment>;

export const ErrorBody = z
  .object({
    code: z.enum(ERROR_CODES),
    message: z.string(),
    details: z.unknown().optional(),
    retryable: z.boolean(),
  })
  .meta({ id: 'ErrorBody' });

export const ErrorEnvelope = z
  .object({ success: z.literal(false), error: ErrorBody, meta: z.object({ requestId: z.string() }) })
  .meta({ id: 'ErrorEnvelope' });
export type ErrorEnvelope = z.infer<typeof ErrorEnvelope>;

export const successEnvelope = <T extends z.ZodType>(data: T) =>
  z.object({ success: z.literal(true), data, meta: ResponseMeta, pagination: Pagination.optional() });

export type SuccessEnvelope<T> = {
  success: true;
  data: T;
  meta: { requestId: string; timestamp: string; exportMaxRows?: number };
  pagination?: { nextCursor: string | null; hasMore: boolean; page?: number; pageSize?: number; total?: number };
};

/**
 * Calendar date YYYY-MM-DD that really exists (2027-02-30 is refused): checked by a UTC round trip; its year in the
 * configured range (src/common/date-range.ts, DATE_MIN_YEAR / DATE_MAX_YEAR — "0027" is a field error).
 */
const IsoDateFormat = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(`${s}T00:00:00.000Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, 'Expected a valid YYYY-MM-DD date');
/** The year-range rule as a refinement (shared by every date / date-time type of the contract). */
export const inYearRangeRule = [inYearRange, { error: () => yearRangeMessage() }] as const;
export const IsoDate = IsoDateFormat.refine(...inYearRangeRule);
/**
 * A date field of an UPDATE request that may hold an old value outside the year range: sent back unchanged it is
 * accepted (the record stays editable in its other fields); the service checks a changed value
 * (assertChangedDatesInRange).
 */
export const StoredIsoDate = IsoDateFormat;
/** Instant with an offset (ISO 8601), year in the configured range. */
export const IsoDateTime = z.iso.datetime({ offset: true }).refine(...inYearRangeRule);
/** An instant of an UPDATE request that may hold an old value outside the range (see StoredIsoDate). */
export const StoredIsoDateTime = z.iso.datetime({ offset: true });
