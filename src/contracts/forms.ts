import { z } from 'zod';
import { LanguageLabels } from './common.js';
import { EntityKey, FormSchemaInput } from './entities.js';

/** PHASE6_CONTRACT §3 / §11.4 — form definitions (studio), published forms and submissions. */
const Reason = z.string().trim().min(1).max(500);
export const FormKey = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/, 'lower_snake_case, 2–64 characters');
/** Which screen consumes the form (custom = standalone "Forms" list; entity = filled about a record) */
export const FORM_PURPOSES = ['custom', 'visit', 'task', 'claim', 'entity'] as const;
export const FormPurpose = z.enum(FORM_PURPOSES);

export const FormCreateRequest = z
  .object({
    key: FormKey,
    labels: LanguageLabels,
    description: LanguageLabels.optional(),
    purpose: FormPurpose.default('custom'),
    /** Required when purpose = entity */
    entityKey: EntityKey.nullish(),
    schema: FormSchemaInput.optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'FormCreateRequest' });

export const FormUpdateRequest = z
  .object({
    labels: LanguageLabels.optional(),
    description: LanguageLabels.optional(),
    schema: FormSchemaInput.optional(),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'FormUpdateRequest' });

export const FormPublishRequest = z
  .object({
    version: z.number().int().min(1),
    reason: Reason,
    dryRun: z.boolean().default(false),
  })
  .strict()
  .meta({ id: 'FormPublishRequest' });

export const FormStatusRequest = z
  .object({ version: z.number().int().min(1), reason: Reason })
  .strict()
  .meta({ id: 'FormStatusRequest' });

export const FormSummary = z
  .object({
    id: z.uuid(),
    key: z.string(),
    labels: LanguageLabels,
    description: LanguageLabels,
    purpose: FormPurpose,
    entityKey: z.string().nullable(),
    status: z.enum(['DRAFT', 'ACTIVE', 'INACTIVE']),
    publishedVersion: z.number().int().nullable(),
    hasDraftChanges: z.boolean(),
    submissionCount: z.number().int(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'FormSummary' });
export const FormSummaryList = z.array(FormSummary).meta({ id: 'FormSummaryList' });

export const FormDetail = FormSummary.extend({
  draft: FormSchemaInput,
  published: FormSchemaInput.nullable(),
  versions: z.array(
    z.object({
      version: z.number().int(),
      publishedAt: z.string(),
      publishedBy: z.uuid().nullable(),
      reason: z.string(),
    }),
  ),
}).meta({ id: 'FormDetail' });

export const FormPublishResult = z
  .object({
    dryRun: z.boolean(),
    fromVersion: z.number().int().nullable(),
    toVersion: z.number().int(),
    diff: z.object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      changed: z.array(z.object({ key: z.string(), changes: z.array(z.string()) })),
    }),
    /** Submissions on older versions keep their version (they are never migrated) */
    impact: z.object({ submissions: z.number().int() }),
    form: FormSummary.optional(),
  })
  .meta({ id: 'FormPublishResult' });

/** Published form for renderers (web + mobile). */
export const PublishedForm = z
  .object({
    key: z.string(),
    labels: LanguageLabels,
    description: LanguageLabels,
    purpose: FormPurpose,
    entityKey: z.string().nullable(),
    version: z.number().int(),
    schema: FormSchemaInput,
    publishedAt: z.string(),
  })
  .meta({ id: 'PublishedForm' });
export const PublishedFormList = z.array(PublishedForm).meta({ id: 'PublishedFormList' });

export const PublishedFormQuery = z
  .object({
    /** A specific published version (offline clients holding an older one); default = current */
    version: z.coerce.number().int().min(1).optional(),
  })
  .strict();
export const PublishedFormListQuery = z.object({ purpose: FormPurpose.optional() }).strict();

export const FormSubmitRequest = z
  .object({
    /** Client-generated id: the same id twice returns the first submission (idempotent) */
    operationId: z.uuid(),
    /** Version the client filled (offline: may be older than current); default = current */
    formVersion: z.number().int().min(1).optional(),
    values: z.record(z.string(), z.unknown()),
    /** purpose entity: the record the form is about (must be visible with entity.<key>.view) */
    recordId: z.uuid().nullish(),
    customerId: z.uuid().nullish(),
    clientTime: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()
  .meta({ id: 'FormSubmitRequest' });

export const FormSubmission = z
  .object({
    id: z.uuid(),
    formKey: z.string(),
    formVersion: z.number().int(),
    entityKey: z.string().nullable(),
    recordId: z.uuid().nullable(),
    customerId: z.uuid().nullable(),
    /** Simulator round 3 S1: the customer's name (visit forms: the visit's customer); null without a customer */
    customerName: z.string().nullable(),
    data: z.record(z.string(), z.unknown()),
    submittedBy: z.uuid(),
    submittedByName: z.string().nullable(),
    operationId: z.uuid(),
    clientTime: z.string().nullable(),
    createdAt: z.string(),
    /** §4.2d: places in `data` of somebody the caller may not follow were left out (null) */
    positionsHidden: z.literal(true).optional(),
  })
  .meta({ id: 'FormSubmission' });
export const FormSubmissionList = z.array(FormSubmission).meta({ id: 'FormSubmissionList' });

/** Phase 10 (PHASE10_CONTRACT §11.9.3): GET /mobile/forms/submissions — my own submissions, newest first. */
export const MyFormSubmissionQuery = z
  .object({
    /** SEC10-2 L2: printable text (no control characters) */
    formKey: z
      .string()
      .min(1)
      .max(100)
      .refine((v) => ![...v].some((ch) => ch.charCodeAt(0) < 32), { message: 'Control characters are not allowed' })
      .optional(),
    cursor: z.string().max(200).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict();
export const MyFormSubmission = FormSubmission.extend({
  /** labels of the form (null when the form is gone) */
  formLabels: LanguageLabels.nullable(),
}).meta({ id: 'MyFormSubmission' });
export const MyFormSubmissionPage = z
  .object({ data: z.array(MyFormSubmission), nextCursor: z.string().nullable(), hasMore: z.boolean() })
  .meta({ id: 'MyFormSubmissionPage' });

export const FormSubmissionListQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().max(200).optional(),
    recordId: z.uuid().optional(),
    customerId: z.uuid().optional(),
    submittedBy: z.uuid().optional(),
    formVersion: z.coerce.number().int().min(1).optional(),
  })
  .strict();
