import { z } from 'zod';
import { WORKFLOW_STATE_CATEGORIES } from './bootstrap.js';
import { LanguageLabels } from './common.js';

/** PHASE6_CONTRACT §2 / §11.3 — Entity Engine (studio + records) and custom fields of core objects. */
const Reason = z.string().trim().min(1).max(500);
export const EntityKey = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/, 'lower_snake_case, 2–40 characters');
const FieldKey = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/);

/** Form-engine schema v1 (validated by the engine's checkSchema at save time; issues → 400 details[]). */
export const FormSchemaInput = z
  .looseObject({ schemaVersion: z.number().int().optional(), fields: z.array(z.unknown()).max(300) })
  .meta({ id: 'FormSchema' });

export const EntityEditPolicy = z
  .object({ lockedCategories: z.array(z.enum(WORKFLOW_STATE_CATEGORIES)).max(4) })
  .strict()
  .meta({ id: 'EntityEditPolicy' });

/**
 * Auto-numbering (§11.9, S01-542): the server writes `field` on create (API + import) from `pattern` — tokens
 * {PREFIX} {YYYY} {YY} {MM} {DD} {SEQ} / {SEQ:n} — with a counter that restarts per `reset` period. The field is
 * read-only for clients (sending it → 400 READ_ONLY params.reason AUTO_NUMBER).
 */
export const EntityAutoNumber = z
  .object({
    field: FieldKey,
    pattern: z.string().min(1).max(60),
    prefix: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9\-_/.]{0,11}$/)
      .optional(),
    reset: z.enum(['NEVER', 'YEARLY', 'MONTHLY']).default('NEVER'),
  })
  .strict()
  .meta({ id: 'EntityAutoNumber' });

export const EntityRelationDef = z
  .object({
    key: FieldKey,
    labels: LanguageLabels,
    /** Another entity key, or a core object: customer | user */
    target: z.string().min(2).max(40),
    cardinality: z.enum(['ONE', 'MANY']).default('MANY'),
  })
  .strict();

export const EntityDefinitionInput = z
  .object({
    schema: FormSchemaInput,
    /** Title of a record: "{assetTag} – {name}" (field keys in braces) */
    titleTemplate: z.string().max(200).optional(),
    /** Text-like fields indexed for search and filterable with f.<key>= (max 10) */
    searchFields: z.array(FieldKey).max(10).default([]),
    listColumns: z.array(FieldKey).max(12).default([]),
    relations: z.array(EntityRelationDef).max(20).default([]),
    /** Published workflow key (§4) records follow; null = no workflow */
    workflowKey: z.string().max(64).nullish(),
    /** Records may be linked to a node of this tree (scope by node), null = no node */
    nodeTreeKey: z.string().max(64).nullish(),
    /** CREATOR: owner = creator; ASSIGNED: an owner in the creator's scope may be chosen */
    ownerMode: z.enum(['CREATOR', 'ASSIGNED']).default('CREATOR'),
    /**
     * Who may edit a record when (§11.8): records in a state of `lockedCategories` cannot be edited (409 CONFLICT
     * RECORD_LOCKED). Default = DONE + CANCELLED. Fields an approval relied on are locked separately (READ_ONLY).
     */
    editPolicy: EntityEditPolicy.optional(),
    /** Auto-numbering of a text field (§11.9); null / absent = none */
    autoNumber: EntityAutoNumber.nullish(),
    /** Phase 7: the geo field stored as the record's location (maps, near-me filter); absent = the first geo field */
    locationField: FieldKey.nullish(),
    /**
     * Phase 10 (PHASE10_CONTRACT §7.3, D-7): records of this entity the user owns or created are kept on the phone
     * (pull dataset entity_records) and can be created / edited / moved offline. Default false.
     */
    mobileOffline: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'EntityDefinition' });
export type EntityDefinitionInput = z.output<typeof EntityDefinitionInput>;

export const EntityCreateRequest = z
  .object({
    key: EntityKey,
    labels: LanguageLabels,
    pluralLabels: LanguageLabels,
    icon: z.string().max(40).optional(),
    definition: EntityDefinitionInput.optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'EntityCreateRequest' });

export const EntityUpdateRequest = z
  .object({
    labels: LanguageLabels.optional(),
    pluralLabels: LanguageLabels.optional(),
    icon: z.string().max(40).nullish(),
    definition: EntityDefinitionInput.optional(),
    version: z.number().int().min(1),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'EntityUpdateRequest' });

export const EntityPublishRequest = z
  .object({
    version: z.number().int().min(1),
    reason: Reason,
    /** true = return the diff + impact only */
    dryRun: z.boolean().default(false),
    /** Breaking changes (removed / newly required fields) need this */
    acceptBreaking: z.boolean().default(false),
  })
  .strict()
  .meta({ id: 'EntityPublishRequest' });

export const EntityStatusRequest = z
  .object({ version: z.number().int().min(1), reason: Reason })
  .strict()
  .meta({ id: 'EntityStatusRequest' });

export const EntitySummary = z
  .object({
    id: z.uuid(),
    key: z.string(),
    labels: LanguageLabels,
    pluralLabels: LanguageLabels,
    icon: z.string().nullable(),
    status: z.enum(['DRAFT', 'ACTIVE', 'INACTIVE']),
    publishedVersion: z.number().int().nullable(),
    hasDraftChanges: z.boolean(),
    recordCount: z.number().int(),
    version: z.number().int(),
    updatedAt: z.string(),
  })
  .meta({ id: 'EntitySummary' });
export const EntitySummaryList = z.array(EntitySummary).meta({ id: 'EntitySummaryList' });
export const EntityDetail = EntitySummary.extend({
  /** Draft definition (may not validate yet — it is checked on publish) */
  draft: EntityDefinitionInput,
  published: EntityDefinitionInput.nullable(),
  versions: z.array(
    z.object({
      version: z.number().int(),
      publishedAt: z.string(),
      publishedBy: z.uuid().nullable(),
      reason: z.string(),
    }),
  ),
  permissions: z.array(z.object({ key: z.string(), channel: z.string() })),
}).meta({ id: 'EntityDetail' });

export const EntityPublishResult = z
  .object({
    dryRun: z.boolean(),
    fromVersion: z.number().int().nullable(),
    toVersion: z.number().int(),
    diff: z.object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      /** changes: type | required | requiredIf | options | unique | visibleIf | readOnly | labels | bounds | regex |
       * expression | lookup | fields.<child>.<change> (repeat) */
      changed: z.array(z.object({ key: z.string(), changes: z.array(z.string()) })),
    }),
    /**
     * REMOVED | TYPE_CHANGED | NOW_REQUIRED | NEW_REQUIRED | NOW_CONDITIONALLY_REQUIRED | NOW_UNIQUE | OPTIONS_REMOVED |
     * OPTIONS_SOURCE_CHANGED | BOUNDS_TIGHTENED | PATTERN_CHANGED | LOOKUP_TARGET_CHANGED; repeat children as
     * `<repeat>.<child>` (§11.8)
     */
    breaking: z.array(
      z.object({ key: z.string(), reason: z.string(), params: z.record(z.string(), z.unknown()).optional() }),
    ),
    impact: z.object({
      records: z.number().int(),
      /** Records on a version older than the currently published one */
      recordsOnOlderVersions: z.number().int(),
      byVersion: z.array(z.object({ version: z.number().int(), records: z.number().int() })),
      /** Newly unique fields whose existing values repeat (publish is refused: 409 UNIQUE_DUPLICATES) */
      duplicates: z.array(z.object({ field: z.string(), values: z.array(z.string()) })),
    }),
    entity: EntitySummary.optional(),
  })
  .meta({ id: 'EntityPublishResult' });

// ───────────────────────────── records ─────────────────────────────

export const RecordCreateRequest = z
  .object({
    data: z.record(z.string(), z.unknown()),
    nodeId: z.uuid().nullish(),
    ownerUserId: z.uuid().nullish(),
  })
  .strict()
  .meta({ id: 'EntityRecordCreateRequest' });

export const RecordUpdateRequest = z
  .object({
    /** Merged over the stored values (a key with null clears it), then cleaned + validated as a whole */
    data: z.record(z.string(), z.unknown()).optional(),
    nodeId: z.uuid().nullish(),
    ownerUserId: z.uuid().nullish(),
    version: z.number().int().min(1),
  })
  .strict()
  .meta({ id: 'EntityRecordUpdateRequest' });

export const RecordDeleteRequest = z
  .object({ version: z.number().int().min(1), reason: Reason.optional() })
  .strict()
  .meta({ id: 'EntityRecordDeleteRequest' });

export const RecordListQuery = z.looseObject({
  state: z.string().max(64).optional(),
  ownerUserId: z.uuid().optional(),
  nodeId: z.uuid().optional(),
  search: z.string().trim().min(1).max(200).optional(),
  /** Phase 7 (near me): records whose location is within radiusM (≤ 50 000) of nearLat / nearLng */
  nearLat: z.coerce.number().min(-90).max(90).optional(),
  nearLng: z.coerce.number().min(-180).max(180).optional(),
  radiusM: z.coerce.number().min(1).max(50_000).optional(),
  /** Phase 7 (lookup titles by id): comma-separated record ids, at most 100 — only those in scope come back */
  ids: z
    .string()
    .max(3800)
    .transform((s) => [
      ...new Set(
        s
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ])
    .pipe(z.array(z.uuid()).max(100))
    .optional(),
  cursor: z.string().max(600).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /**
   * Phase 10 (PHASE10_CONTRACT §7.2): server-side sort — updatedAt (default) | createdAt | status | <field key> (a
   * top-level text / number / decimal / currency / date / datetime / dropdown / radio / rating / qr field). Keyset on
   * (sort value, id); empty values last in both directions. The cursor belongs to one sort + order.
   */
  sort: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/)
    .optional(),
  order: z.enum(['asc', 'desc']).optional(),
});

export const EntityRecord = z
  .object({
    id: z.uuid(),
    entityKey: z.string(),
    entityVersion: z.number().int(),
    title: z.string(),
    data: z.record(z.string(), z.unknown()),
    nodeId: z.uuid().nullable(),
    ownerUserId: z.uuid().nullable(),
    workflowKey: z.string().nullable(),
    workflowVersion: z.number().int().nullable(),
    stateKey: z.string().nullable(),
    pendingApprovalRequestId: z.uuid().nullable(),
    /** Fields an applied / approved transition relied on: changing them → 400 READ_ONLY (`*` = every field, §11.8.2) */
    lockedFields: z.array(z.string()),
    /** Phase 7: the location field's value as columns (null when the record has none) */
    location: z
      .object({
        lat: z.number(),
        lng: z.number(),
        accuracyM: z.number().nullable(),
        capturedAt: z.string().nullable(),
      })
      .nullable(),
    version: z.number().int(),
    createdBy: z.uuid().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
    /** Phase 9 (§9): running SLA timer of the current state (workflow side effect startSla); list + detail only */
    sla: z.object({ dueAt: z.string(), overdue: z.boolean() }).nullable().optional(),
  })
  .meta({ id: 'EntityRecord' });
export const EntityRecordList = z.array(EntityRecord).meta({ id: 'EntityRecordList' });

export const RelationCreateRequest = z
  .object({ relationKey: FieldKey, toId: z.uuid() })
  .strict()
  .meta({ id: 'EntityRelationCreateRequest' });
export const EntityRelationRow = z
  .object({
    id: z.uuid(),
    relationKey: z.string(),
    target: z.string(),
    fromRecordId: z.uuid(),
    toId: z.uuid(),
    toTitle: z.string().nullable(),
    createdAt: z.string(),
  })
  .meta({ id: 'EntityRelation' });
export const EntityRelationList = z.array(EntityRelationRow).meta({ id: 'EntityRelationList' });

export const RecordImportRequest = z
  .object({
    /** Header = field keys (+ optional node_id, owner_user_id); repeat / photo / file / signature / geo fields are not importable */
    csv: z.string().min(1).max(5_000_000),
    dryRun: z.boolean().default(true),
  })
  .strict()
  .meta({ id: 'EntityRecordImportRequest' });

export const DataJob = z
  .object({
    id: z.uuid(),
    kind: z.enum(['IMPORT', 'EXPORT']),
    entityKey: z.string(),
    status: z.enum(['QUEUED', 'RUNNING', 'DONE', 'FAILED']),
    dryRun: z.boolean(),
    result: z.object({
      rows: z.number().int(),
      created: z.number().int(),
      errors: z.array(z.object({ row: z.number().int(), path: z.string(), code: z.string() })),
    }),
    createdBy: z.uuid().nullable(),
    createdAt: z.string(),
    finishedAt: z.string().nullable(),
  })
  .meta({ id: 'DataJob' });

export const PublishedWorkflowState = z
  .object({
    code: z.string(),
    labels: LanguageLabels,
    category: z.string(),
    /** #RRGGBB or null */
    color: z.string().nullable(),
    initial: z.boolean(),
    terminal: z.boolean(),
    /** Only in an older workflow version (records still on that version may sit in it) */
    retired: z.boolean(),
  })
  .meta({ id: 'PublishedWorkflowState' });
export const PublishedWorkflow = z
  .object({
    key: z.string(),
    /** Published workflow version */
    version: z.number().int(),
    states: z.array(PublishedWorkflowState),
    transitions: z.array(z.object({ action: z.string(), from: z.string(), to: z.string(), labels: LanguageLabels })),
  })
  .meta({ id: 'PublishedWorkflow' });

export const PublishedEntity = z
  .object({
    key: z.string(),
    labels: LanguageLabels,
    pluralLabels: LanguageLabels,
    icon: z.string().nullable(),
    version: z.number().int(),
    definition: EntityDefinitionInput,
    /** What the caller may do (entity.<key>.<action> held, on this channel) */
    can: z.object({
      view: z.boolean(),
      create: z.boolean(),
      update: z.boolean(),
      delete: z.boolean(),
      export: z.boolean(),
      import: z.boolean(),
    }),
    /**
     * §11.10.1 — the entity's published workflow for record users (no studio permission needed): state labels,
     * category and colour, and transition labels (history / filters). null = the entity has no published workflow.
     */
    workflow: PublishedWorkflow.nullable(),
  })
  .meta({ id: 'PublishedEntity' });
export const PublishedEntityList = z.array(PublishedEntity).meta({ id: 'PublishedEntityList' });

// ───────────────────────────── custom fields ─────────────────────────────

export const CUSTOM_FIELD_TARGETS = ['customer', 'user', 'visit', 'task', 'claim', 'plan'] as const;
export const CustomFieldTarget = z.enum(CUSTOM_FIELD_TARGETS);
export const CustomFieldsPutRequest = z
  .object({ schema: FormSchemaInput, version: z.number().int().min(0), reason: Reason })
  .strict()
  .meta({ id: 'CustomFieldsPutRequest' });
export const CustomFieldsView = z
  .object({
    target: CustomFieldTarget,
    /** 0 = no custom fields yet */
    version: z.number().int(),
    schema: z.unknown(),
    publishedAt: z.string().nullable(),
    /** Wired into the target's create / update API and mobile sync (customer, user); others: Phases 7–9 */
    wired: z.boolean(),
  })
  .meta({ id: 'CustomFieldsView' });
export const CustomFieldsList = z.array(CustomFieldsView).meta({ id: 'CustomFieldsList' });
