import { z } from 'zod';
import { LanguageLabels } from './common.js';

/** PHASE6_CONTRACT §1 — masters (configurable lists) and terminology. Every write carries a reason (audited). */
export const Reason = z.string().trim().min(1).max(500);
export const ListKey = z.string().regex(/^[a-z][a-z0-9_]{1,63}$/, 'lower_snake_case, 2–64 characters');
export const ValueCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/, 'letters, digits, _ . -; up to 64 characters');
const Color = z.string().regex(/^#[0-9A-Fa-f]{6}$/, '#RRGGBB');
const Metadata = z
  .record(z.string(), z.unknown())
  .refine((m) => JSON.stringify(m).length <= 4000, 'metadata too large');

export const MasterListCreateRequest = z
  .object({
    key: ListKey,
    labels: LanguageLabels,
    description: LanguageLabels.optional(),
    allowCustom: z.boolean().optional(),
    /** Dependent list: key of the parent list (values then name a parentValueId of that list) */
    parentListKey: ListKey.nullish(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'MasterListCreateRequest' });

export const MasterListUpdateRequest = z
  .object({
    labels: LanguageLabels.optional(),
    description: LanguageLabels.optional(),
    allowCustom: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'MasterListUpdateRequest' });

export const VersionedReason = z
  .object({ version: z.number().int().min(1), reason: Reason })
  .strict()
  .meta({ id: 'VersionedReasonRequest' });

export const MasterValueCreateRequest = z
  .object({
    code: ValueCode,
    labels: LanguageLabels,
    color: Color.nullish(),
    metadata: Metadata.optional(),
    parentValueId: z.uuid().nullish(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    active: z.boolean().optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'MasterValueCreateRequest' });

export const MasterValueUpdateRequest = z
  .object({
    labels: LanguageLabels.optional(),
    color: Color.nullish(),
    metadata: Metadata.optional(),
    parentValueId: z.uuid().nullish(),
    sortOrder: z.number().int().min(0).max(100000).optional(),
    active: z.boolean().optional(),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'MasterValueUpdateRequest' });

export const MasterValuesReorderRequest = z
  .object({ ids: z.array(z.uuid()).min(1).max(2000), reason: Reason })
  .strict()
  .meta({ id: 'MasterValuesReorderRequest' });

export const MasterValuesImportRequest = z
  .object({
    /** CSV text with the export header: code,label_en,label_hi,label_mr,color,active,sort_order,parent_code,metadata */
    csv: z.string().min(1).max(2_000_000),
    /** true = validate and report only (nothing is written) */
    dryRun: z.boolean().default(false),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'MasterValuesImportRequest' });

export const MasterValuesQuery = z.object({
  includeInactive: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  parentValueId: z.uuid().optional(),
});

export const MasterValueRow = z
  .object({
    id: z.uuid(),
    listKey: z.string(),
    code: z.string(),
    labels: LanguageLabels,
    color: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()),
    parentValueId: z.uuid().nullable(),
    sortOrder: z.number().int(),
    active: z.boolean(),
    isSystem: z.boolean(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'MasterValue' });

export const MasterListRow = z
  .object({
    id: z.uuid(),
    key: z.string(),
    labels: LanguageLabels,
    description: LanguageLabels,
    isSystem: z.boolean(),
    allowCustom: z.boolean(),
    parentListKey: z.string().nullable(),
    sortOrder: z.number().int(),
    valueCount: z.number().int(),
    activeValueCount: z.number().int(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'MasterList' });
export const MasterListList = z.array(MasterListRow).meta({ id: 'MasterListList' });
export const MasterListDetail = MasterListRow.extend({ values: z.array(MasterValueRow) }).meta({
  id: 'MasterListDetail',
});
export const MasterValueList = z.array(MasterValueRow).meta({ id: 'MasterValueList' });
/**
 * Form filling (§11.9, P6-B5): `GET /masters/:key/values` — ACTIVE values of a list for any signed-in user of the
 * organization (the same lists every phone already pulls). Optional dependent-list filter by parent id or code.
 */
export const MasterOptionsQuery = z
  .object({
    parentValueId: z.uuid().optional(),
    parentCode: z.string().min(1).max(64).optional(),
  })
  .strict();
export const MasterOption = z
  .object({
    id: z.uuid(),
    code: z.string(),
    labels: LanguageLabels,
    color: z.string().nullable(),
    metadata: z.record(z.string(), z.unknown()),
    parentValueId: z.uuid().nullable(),
    parentCode: z.string().nullable(),
    sortOrder: z.number().int(),
  })
  .meta({ id: 'MasterOption' });
export const MasterOptions = z
  .object({
    listKey: z.string(),
    labels: LanguageLabels,
    parentListKey: z.string().nullable(),
    values: z.array(MasterOption),
  })
  .meta({ id: 'MasterOptions' });

export const MasterImportResult = z
  .object({
    dryRun: z.boolean(),
    rows: z.number().int(),
    created: z.number().int(),
    updated: z.number().int(),
    unchanged: z.number().int(),
    errors: z.array(z.object({ row: z.number().int(), field: z.string(), code: z.string(), message: z.string() })),
  })
  .meta({ id: 'MasterImportResult' });

// ───────────────────────────── Terminology ─────────────────────────────

export const TerminologyTermRow = z
  .object({
    key: z.string(),
    group: z.string(),
    /** Sumago default labels (terminology catalogue) */
    defaultLabels: LanguageLabels,
    /** The organization's override (null = default in use) */
    labels: LanguageLabels.nullable(),
    /** What clients show: override in the language, else the English override, else the default. `labels` is what is stored */
    effective: LanguageLabels,
  })
  .meta({ id: 'TerminologyTerm' });
export const TerminologyResponse = z
  .object({ version: z.number().int(), terms: z.array(TerminologyTermRow) })
  .meta({ id: 'TerminologyResponse' });
/**
 * Effective terminology of the signed-in person (§11.9, P6-B6): `GET /me/terminology?lang=en|hi|mr`. `terms[key]` =
 * the label to show in `language` (override in that language → override en → Sumago default in that language →
 * default en → key); `labels[key]` = the same for all three languages, for a client that
 * switches language without a refetch. `version` = terminology_version; `configVersion` = tenants.config_version
 * (every terminology change bumps both — refetch when either moved).
 */
export const MeTerminologyQuery = z.object({ lang: z.enum(['en', 'hi', 'mr']).default('en') }).strict();
export const MeTerminologyResponse = z
  .object({
    language: z.enum(['en', 'hi', 'mr']),
    fallbackLanguage: z.literal('en'),
    version: z.number().int(),
    configVersion: z.number().int(),
    terms: z.record(z.string(), z.string()),
    labels: z.record(z.string(), LanguageLabels),
  })
  .meta({ id: 'MeTerminologyResponse' });

export const TerminologyPutRequest = z
  .object({
    /** The complete override set: term key → labels; a key that is absent or null falls back to the default */
    terms: z.record(z.string(), LanguageLabels.nullable()),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'TerminologyPutRequest' });
