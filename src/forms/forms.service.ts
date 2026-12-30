import { hidePositions, PositionAccess } from '../rbac/position-access.js';
import { fileIdsInValues } from '../files/content.js';
import { FilesService } from '../files/files.service.js';
import { Injectable, Optional } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../common/audit/audit.service.js';
import type { AuthContext } from '../common/decorators/auth-context.js';
import { AppError } from '../common/errors/app-error.js';
import { ClientRequests, operationIdReused } from '../common/idempotency/client-requests.js';
import { OutboxService } from '../common/outbox/outbox.service.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import type {
  FormCreateRequest,
  FormPublishRequest,
  FormStatusRequest,
  FormSubmissionListQuery,
  FormSubmitRequest,
  FormUpdateRequest,
  MyFormSubmissionQuery,
} from '../contracts/forms.js';
import type { LanguageLabels } from '../contracts/common.js';
import { diffDefinitions, EMPTY_DEFINITION } from '../entities/entity-definition.js';
import { EntityRecordsService } from '../entities/entity-records.service.js';
import { type FormSchema, migrate } from '../form-engine/index.js';
import { exprContext, FormRuntimeService } from '../forms-runtime/form-runtime.service.js';
import { type FormDefinition, type FormSubmission, Prisma } from '../generated/prisma/client.js';
import { PrismaService, type Tx } from '../prisma/prisma.service.js';
import type { EffectiveAuthz } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import { EntitlementService } from '../saas/entitlement.service.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';

type In<T extends z.ZodType> = z.output<T>;
type Authz = Pick<EffectiveAuthz, 'permissions'> & { authzVersion?: number };
export const FORM_LIMIT_KEY = 'max_forms';
const EMPTY_SCHEMA: FormSchema = { schemaVersion: 1, fields: [] };
const labels = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, string>) : {});
const asSchema = (v: unknown): FormSchema => {
  const s = v as Partial<FormSchema> | null;
  return s && Array.isArray(s.fields) ? migrate(s) : EMPTY_SCHEMA;
};
const conflict = (current: number) =>
  new AppError('CONFLICT', 'The form was changed by someone else. Reload and try again.', {
    reason: 'VERSION_CONFLICT',
    currentVersion: current,
  });
const encodeCursor = (d: Date, id: string) => Buffer.from(JSON.stringify([d.toISOString(), id])).toString('base64url');
function decodeCursor(c: string): { d: Date; id: string } {
  try {
    const [d, id] = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as [unknown, unknown];
    // SEC10-2 L2: an ISO time PostgreSQL can hold and a real uuid — anything else is a forged cursor (400, not 500)
    if (typeof d !== 'string' || typeof id !== 'string') throw new Error('bad');
    const at = new Date(d);
    const y = at.getUTCFullYear();
    if (Number.isNaN(at.getTime()) || y < 2000 || y > 9999) throw new Error('bad');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('bad');
    return { d: at, id };
  } catch {
    throw new AppError('VALIDATION_FAILED', 'Invalid cursor', [{ path: 'cursor', code: 'INVALID' }]);
  }
}

/**
 * Forms (PHASE6_CONTRACT §3): studio drafts published as immutable versions; clients render the published schema
 * with the shared engine; submissions are validated by the same engine + AJV against the version the client filled
 * and keep form key + version. Submissions are append-only and idempotent on operationId.
 */
/**
 * The form exists but its entity's view permission is missing (L2). On the wire exactly the 404 of an unknown form
 * (same message and details: no existence signal); the phone's sync keeps such a submission queued instead of refusing
 * it (review M6).
 */
export class FormNotVisible extends AppError {
  constructor() {
    super('NOT_FOUND', 'Form not found', { reason: 'FORM_WITHDRAWN' });
  }
}

@Injectable()
export class FormsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly config: TenantConfigService,
    private readonly runtime: FormRuntimeService,
    private readonly scope: ScopeService,
    private readonly records: EntityRecordsService,
    private readonly entitlements: EntitlementService,
    private readonly clientRequests: ClientRequests,
    @Optional() private readonly files?: FilesService,
    @Optional() private readonly positions?: PositionAccess,
  ) {}

  // ───────────────────────────── studio ─────────────────────────────

  private summary(f: FormDefinition, submissionCount: number) {
    return {
      id: f.id,
      key: f.key,
      labels: labels(f.labels),
      description: labels(f.description),
      purpose: f.purpose as 'custom',
      entityKey: f.entityKey,
      status: f.status,
      publishedVersion: f.publishedVersion,
      hasDraftChanges: f.draftDirty,
      submissionCount,
      version: f.version,
      updatedAt: f.updatedAt.toISOString(),
    };
  }

  private async counts(tx: Tx, keys: string[]) {
    if (!keys.length) return new Map<string, number>();
    const rows = await tx.formSubmission.groupBy({
      by: ['formKey'],
      where: { formKey: { in: keys } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.formKey, r._count._all]));
  }

  async list(auth: AuthContext) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.formDefinition.findMany({ orderBy: { key: 'asc' } });
      const counts = await this.counts(
        tx,
        rows.map((r) => r.key),
      );
      return rows.map((r) => this.summary(r, counts.get(r.key) ?? 0));
    });
  }

  private async require(tx: Tx, key: string, lock = false): Promise<FormDefinition> {
    const f = await tx.formDefinition.findFirst({ where: { key } });
    if (!f) throw new AppError('NOT_FOUND', 'Form not found');
    if (lock) await tx.$queryRaw`SELECT id FROM form_definitions WHERE id = ${f.id}::uuid FOR UPDATE`;
    return f;
  }

  async get(auth: AuthContext, key: string) {
    return this.prisma.withTenant(auth.tenantId, (tx) => this.detail(tx, key));
  }

  private async detail(tx: Tx, key: string) {
    const f = await this.require(tx, key);
    const [versions, counts] = await Promise.all([
      tx.formVersion.findMany({ where: { formKey: key }, orderBy: { version: 'desc' } }),
      this.counts(tx, [key]),
    ]);
    return {
      ...this.summary(f, counts.get(key) ?? 0),
      draft: f.draft,
      published: versions.find((v) => v.version === f.publishedVersion)?.schema ?? null,
      versions: versions.map((v) => ({
        version: v.version,
        publishedAt: v.publishedAt.toISOString(),
        publishedBy: v.publishedBy,
        reason: v.reason,
      })),
    };
  }

  private async checkEntity(tx: Tx, purpose: string, entityKey: string | null | undefined) {
    if (purpose === 'entity' && !entityKey) {
      throw new AppError('VALIDATION_FAILED', 'Choose the entity the form is about', [
        { path: 'entityKey', code: 'REQUIRED' },
      ]);
    }
    if (purpose !== 'entity' && entityKey) {
      throw new AppError('VALIDATION_FAILED', 'Only entity forms are bound to an entity', [
        { path: 'entityKey', code: 'NOT_ALLOWED' },
      ]);
    }
    if (entityKey && !(await tx.dynamicEntity.findFirst({ where: { key: entityKey }, select: { id: true } }))) {
      throw new AppError('VALIDATION_FAILED', 'Unknown entity', [
        { path: 'entityKey', code: 'ENTITY_NOT_FOUND', params: { entity: entityKey } },
      ]);
    }
  }

  async create(auth: AuthContext, input: In<typeof FormCreateRequest>) {
    const withinLimit = await this.entitlements.limitGuard(auth.tenantId, FORM_LIMIT_KEY);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      if (await tx.formDefinition.findFirst({ where: { key: input.key }, select: { id: true } })) {
        throw new AppError('DUPLICATE', 'A form with this key already exists', { key: input.key });
      }
      // Serialize creates of the organization: the quota count cannot race (L8).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`quota:${FORM_LIMIT_KEY}:${auth.tenantId}`}))`;
      const used = await tx.formDefinition.count();
      withinLimit(used, 1);
      await this.checkEntity(tx, input.purpose, input.entityKey);
      const schema = input.schema ? await this.runtime.checkOrThrow(tx, input.schema, 'schema') : EMPTY_SCHEMA;
      const f = await tx.formDefinition.create({
        data: {
          tenantId: auth.tenantId,
          key: input.key,
          labels: input.labels,
          description: input.description ?? {},
          purpose: input.purpose,
          entityKey: input.entityKey ?? null,
          draft: schema as unknown as Prisma.InputJsonValue,
          createdBy: auth.userId,
        },
      });
      await this.changed(tx, auth, 'form.created', f.id, null, { key: f.key, purpose: f.purpose }, input.reason);
      return this.detail(tx, f.key);
    });
  }

  async update(auth: AuthContext, key: string, input: In<typeof FormUpdateRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const f = await this.require(tx, key, true);
      if (f.version !== input.version) throw conflict(f.version);
      const data: Prisma.FormDefinitionUpdateInput = { version: { increment: 1 }, updatedAt: new Date() };
      if (input.labels) data.labels = input.labels;
      if (input.description) data.description = input.description;
      if (input.schema) {
        data.draft = (await this.runtime.checkOrThrow(tx, input.schema, 'schema')) as unknown as Prisma.InputJsonValue;
        data.draftDirty = true;
      }
      await tx.formDefinition.update({ where: { id: f.id }, data });
      await this.changed(
        tx,
        auth,
        'form.draft_saved',
        f.id,
        { labels: f.labels, draft: input.schema ? f.draft : undefined },
        { labels: input.labels, draft: data.draft },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  async publish(auth: AuthContext, key: string, input: In<typeof FormPublishRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const f = await this.require(tx, key, true);
      if (f.version !== input.version) throw conflict(f.version);
      const draft = asSchema(f.draft);
      if (!draft.fields.length) {
        throw new AppError('VALIDATION_FAILED', 'Add at least one field before publishing', [
          { path: 'schema.fields', code: 'REQUIRED' },
        ]);
      }
      await this.runtime.checkOrThrow(tx, draft, 'schema');
      const prev = f.publishedVersion
        ? await tx.formVersion.findFirst({ where: { formKey: key, version: f.publishedVersion } })
        : null;
      const diff = diffDefinitions(prev ? { ...EMPTY_DEFINITION, schema: asSchema(prev.schema) } : null, {
        ...EMPTY_DEFINITION,
        schema: draft,
      });
      const last = await tx.formVersion.aggregate({ where: { formKey: key }, _max: { version: true } });
      const toVersion = (last._max.version ?? 0) + 1;
      const submissions = await tx.formSubmission.count({ where: { formKey: key } });
      const result = {
        dryRun: input.dryRun,
        fromVersion: f.publishedVersion,
        toVersion,
        diff,
        impact: { submissions },
      };
      if (input.dryRun) return result;
      await tx.formVersion.create({
        data: {
          tenantId: auth.tenantId,
          formId: f.id,
          formKey: key,
          version: toVersion,
          schema: draft as unknown as Prisma.InputJsonValue,
          publishedBy: auth.userId,
          reason: input.reason,
        },
      });
      const saved = await tx.formDefinition.update({
        where: { id: f.id },
        data: {
          publishedVersion: toVersion,
          draftDirty: false,
          status: f.status === 'DRAFT' ? 'ACTIVE' : f.status,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      await this.changed(
        tx,
        auth,
        'form.published',
        f.id,
        { version: f.publishedVersion },
        { version: toVersion, diff },
        input.reason,
      );
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'form_definition',
        aggregateId: f.id,
        eventType: 'form.published',
        payload: { key, version: toVersion, purpose: f.purpose },
      });
      return { ...result, form: this.summary(saved, submissions) };
    });
  }

  async setStatus(auth: AuthContext, key: string, active: boolean, input: In<typeof FormStatusRequest>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const f = await this.require(tx, key, true);
      if (f.version !== input.version) throw conflict(f.version);
      if (active && !f.publishedVersion)
        throw new AppError('CONFLICT', 'Publish the form first', { reason: 'NOT_PUBLISHED' });
      const status = active ? 'ACTIVE' : 'INACTIVE';
      if (f.status === status) throw new AppError('CONFLICT', `The form is already ${status}`, { reason: 'NO_CHANGE' });
      await tx.formDefinition.update({
        where: { id: f.id },
        data: { status, version: { increment: 1 }, updatedAt: new Date() },
      });
      await this.changed(
        tx,
        auth,
        active ? 'form.activated' : 'form.deactivated',
        f.id,
        { status: f.status },
        { status },
        input.reason,
      );
      return this.detail(tx, key);
    });
  }

  private async changed(
    tx: Tx,
    auth: AuthContext,
    action: string,
    id: string,
    before: unknown,
    after: unknown,
    reason: string,
  ) {
    await this.audit.record(tx, {
      tenantId: auth.tenantId,
      actorUserId: auth.userId,
      action,
      entity: 'form_definition',
      entityId: id,
      before,
      after,
      reason,
    });
    await this.config.bump(tx, auth.tenantId, {
      changeType: action,
      reason,
      actor: { type: 'TENANT_USER', id: auth.userId },
    });
  }

  // ───────────────────────────── published forms ─────────────────────────────

  private publishedView(f: FormDefinition, v: { version: number; schema: unknown; publishedAt: Date }) {
    return {
      key: f.key,
      labels: labels(f.labels),
      description: labels(f.description),
      purpose: f.purpose as 'custom',
      entityKey: f.entityKey,
      version: v.version,
      schema: v.schema,
      publishedAt: v.publishedAt.toISOString(),
    };
  }

  /** Entity-purpose forms are listed / opened only by holders of entity.<key>.view (L2). */
  private async canSee(auth: AuthContext, authz: Authz, f: FormDefinition): Promise<boolean> {
    return !f.entityKey || this.records.can(auth, authz, f.entityKey, 'view');
  }

  /**
   * A submission of form `key` at `version` that the caller may read: in form.submission.view scope (GET
   * /forms/:key/submissions), or their own (my submissions) — and about a record they see.
   */
  private async readsSubmissionOf(tx: Tx, auth: AuthContext, authz: Authz, key: string, version: number) {
    const who = authz.permissions.has(PERM.formSubmissionView)
      ? Prisma.sql`(s.submitted_by = ${auth.userId}::uuid OR ${this.scope.sql(
          this.scope.visible(auth, PERM.formSubmissionView),
          Prisma.raw('s.submitted_by'),
        )})`
      : Prisma.sql`s.submitted_by = ${auth.userId}::uuid`;
    const [r] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT EXISTS (SELECT 1 FROM form_submissions s
        WHERE s.form_key = ${key} AND s.form_version = ${version} AND ${who}
          AND ${await this.aboutVisibleRecord(tx, auth, authz, key)}) AS ok`;
    return r?.ok === true;
  }

  /** ACTIVE published forms (current versions), optionally of one purpose. */
  async publishedList(auth: AuthContext, authz: Authz, purpose?: string) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const all = await tx.formDefinition.findMany({
        where: { status: 'ACTIVE', ...(purpose ? { purpose } : {}) },
        orderBy: { key: 'asc' },
      });
      const forms = [];
      for (const f of all) if (await this.canSee(auth, authz, f)) forms.push(f);
      if (!forms.length) return [];
      const versions = await tx.formVersion.findMany({
        where: { OR: forms.map((f) => ({ formKey: f.key, version: f.publishedVersion ?? 0 })) },
      });
      const byKey = new Map(versions.map((v) => [v.formKey, v]));
      return forms.flatMap((f) => {
        const v = byKey.get(f.key);
        return v ? [this.publishedView(f, v)] : [];
      });
    });
  }

  /** Current (or a given older) published version; unknown / draft / inactive form → 404. */
  /**
   * `visible`: may the caller see this form? Judged BEFORE the version (security audit 3 W1): a form the caller may not
   * see answers exactly like a missing one, with or without `?version=`.
   */
  private async publishedIn(
    tx: Tx,
    key: string,
    version: number | undefined,
    visible: (form: FormDefinition) => Promise<boolean>,
    /** may the caller read this older version? (viewers only; answered like a missing version) */
    olderAllowed?: (version: number) => Promise<boolean>,
    /**
     * Reads only (simulator round 3 W1): may the caller read `version` of a deactivated / withdrawn form? (a submission
     * they can read was made with it). Never passed by submit: new submissions stay impossible.
     */
    closedAllowed?: (version: number) => Promise<boolean>,
  ) {
    const active = await tx.formDefinition.findFirst({ where: { key, status: 'ACTIVE' } });
    // review M6: structured reasons (the phone's sync maps withdrawn / gone to STALE_VERSION, never by message text)
    const withdrawn = () => new AppError('NOT_FOUND', 'Form not found', { reason: 'FORM_WITHDRAWN' });
    const f = active?.publishedVersion ? active : null;
    if (!f) {
      const closed =
        closedAllowed && version !== undefined ? await tx.formDefinition.findFirst({ where: { key } }) : null;
      if (!closed || !(await visible(closed)) || !(await closedAllowed!(version!))) throw withdrawn();
      const v = await tx.formVersion.findFirst({ where: { formKey: key, version } });
      if (!v) throw withdrawn();
      return { form: closed, v };
    }
    if (!(await visible(f))) throw new FormNotVisible();
    const gone = () => new AppError('NOT_FOUND', 'Form version not found', { reason: 'FORM_VERSION_GONE', version });
    if (version !== undefined && version !== f.publishedVersion && olderAllowed && !(await olderAllowed(version)))
      throw gone();
    const v = await tx.formVersion.findFirst({ where: { formKey: key, version: version ?? f.publishedVersion! } });
    if (!v) throw gone();
    return { form: f, v };
  }

  /**
   * Simulator run 2 H2: the published schema of a work form (purpose visit / task / claim) for the person doing that
   * work — the caller (controller) already checked the purpose's module and gate; no form.submission.create needed
   * (the answers go in with the visit / task / claim). Another purpose answers like a missing form.
   */
  async publishedForWork(
    auth: AuthContext,
    key: string,
    purposes: (purpose: string) => Promise<boolean>,
    version?: number,
    authz?: Authz,
  ) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      // simulator round 3 W1: the version of a submission I can read, also once the form was deactivated / withdrawn
      const { form, v } = await this.publishedIn(
        tx,
        key,
        version,
        (f) => purposes(f.purpose),
        undefined,
        authz ? (n) => this.readsSubmissionOf(tx, auth, authz, key, n) : undefined,
      );
      return this.publishedView(form, v);
    });
  }

  async published(auth: AuthContext, authz: Authz, key: string, version?: number) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      // GAPS (web): form.submission.view alone reads the current version, and an older one only when a submission
      // it may read (scope on the submitter + the record it is about) was made with it
      const viewerOnly = !authz.permissions.has(PERM.formSubmissionCreate);
      const { form, v } = await this.publishedIn(
        tx,
        key,
        version,
        (f) => this.canSee(auth, authz, f),
        viewerOnly ? (n) => this.readsSubmissionOf(tx, auth, authz, key, n) : undefined,
        (n) => this.readsSubmissionOf(tx, auth, authz, key, n),
      );
      return this.publishedView(form, v);
    });
  }

  // ───────────────────────────── submissions ─────────────────────────────

  /**
   * Views of `rows` with the submitter's and the customer's names (two queries per page). §4.2d: with `auth`, the places
   * in the answers of somebody the caller may not follow are left out (own answers and those of people followed with
   * `gps.timeline.view` stay exact).
   */
  private async views(tx: Tx, rows: FormSubmission[], auth?: AuthContext) {
    const names = await this.names(
      tx,
      rows.map((r) => r.submittedBy),
    );
    const ids = [...new Set(rows.map((r) => r.customerId).filter((x): x is string => !!x))];
    const customers = ids.length
      ? new Map(
          (await tx.customer.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map((c) => [
            c.id,
            c.name,
          ]),
        )
      : new Map<string, string>();
    const pos =
      auth && this.positions
        ? await this.positions.view(
            tx,
            auth,
            rows.map((r) => r.submittedBy),
          )
        : null;
    const shown = new Set<string>();
    const out = rows.map((r) => {
      const v = this.submissionView(r, names, customers);
      if (!pos) return v;
      const cut = hidePositions(v.data);
      if (!cut.hidden) return v;
      if (pos.exact(r.submittedBy)) {
        shown.add(r.submittedBy);
        return v;
      }
      return { ...v, data: cut.value, positionsHidden: true as const };
    });
    // exact places of somebody else were shown: the location access log, once per person (review of B6d)
    if (auth && this.positions && shown.size) await this.positions.logShown(tx, auth, 'FORM_ANSWER', shown);
    return out;
  }

  private submissionView(s: FormSubmission, names: Map<string, string>, customers = new Map<string, string>()) {
    return {
      id: s.id,
      formKey: s.formKey,
      formVersion: s.formVersion,
      entityKey: s.entityKey,
      recordId: s.recordId,
      customerId: s.customerId,
      // simulator round 3 S1: the customer's name for a submission the caller may read (no access of its own)
      customerName: s.customerId ? (customers.get(s.customerId) ?? null) : null,
      data: s.data as Record<string, unknown>,
      submittedBy: s.submittedBy,
      submittedByName: names.get(s.submittedBy) ?? null,
      operationId: s.operationId,
      clientTime: s.clientTime?.toISOString() ?? null,
      createdAt: s.createdAt.toISOString(),
    };
  }

  private async names(tx: Tx, ids: string[]) {
    const users = await tx.user.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  async submit(auth: AuthContext, authz: Authz, key: string, input: In<typeof FormSubmitRequest>) {
    try {
      return await this.prisma.withTenant(auth.tenantId, (tx) => this.submitIn(tx, auth, authz, key, input));
    } catch (e) {
      // Two deliveries of one operationId at the same moment (M8): the loser retries and answers as a replay (or
      // OPERATION_ID_REUSED when the id belongs to someone else / another form).
      if (isUniqueViolation(e)) {
        return this.prisma.withTenant(auth.tenantId, (tx) => this.submitIn(tx, auth, authz, key, input));
      }
      throw e;
    }
  }

  /**
   * Submission inside the caller's transaction (also used by workflow transitions with form evidence: `bound` = the
   * record the transition is on, accepted for any form purpose).
   */
  async submitIn(
    tx: Tx,
    auth: AuthContext,
    authz: Authz,
    key: string,
    input: In<typeof FormSubmitRequest>,
    /** `customerId`: the record's customer, set by the server (a visit's customer) — trusted, not re-checked */
    bound?: { entityKey: string; recordId: string; customerId?: string | null },
    /** Phase 10: the phone names its submission (sync form_submission CREATE: entityId) */
    opts: { id?: string } = {},
  ) {
    {
      const { recordId = null, customerId = null, formVersion = null, values } = input;
      const sent = {
        tenantId: auth.tenantId,
        userId: auth.userId,
        kind: 'FORM_SUBMISSION' as const,
        clientId: input.operationId,
        content: [key, formVersion, values, bound?.recordId ?? recordId, bound ? null : customerId],
      };
      // Idempotent replay: the same operationId returns the first result (same submitter and same content only: a
      // corrected form must not be told that it is saved).
      const prior = await tx.formSubmission.findFirst({ where: { operationId: input.operationId } });
      if (prior) {
        if (
          prior.submittedBy !== auth.userId ||
          prior.formKey !== key ||
          this.clientRequests.differs(prior.contentHash, sent)
        )
          throw operationIdReused();
        return (await this.views(tx, [prior]))[0]!;
      }
      const { form, v } = await this.publishedIn(tx, key, input.formVersion, async (f) =>
        bound ? true : this.canSee(auth, authz, f),
      );
      let entityKey: string | null = bound?.entityKey ?? null;
      if (bound) {
        input = { ...input, recordId: bound.recordId };
        if (bound.customerId) input = { ...input, customerId: undefined };
      } else if (form.purpose === 'entity') {
        if (!input.recordId) {
          throw new AppError('VALIDATION_FAILED', 'Choose the record', [{ path: 'recordId', code: 'REQUIRED' }]);
        }
        entityKey = form.entityKey;
        // The record must exist and be visible to the submitter (entity.<key>.view + scope).
        await this.records.assertRecordVisible(tx, auth, authz, entityKey!, input.recordId);
      } else if (input.recordId) {
        throw new AppError('VALIDATION_FAILED', 'This form is not about a record', [
          { path: 'recordId', code: 'NOT_ALLOWED' },
        ]);
      }
      // The customer must be one the submitter sees (permission + scope); missing and invisible answer alike (M1).
      if (
        input.customerId &&
        !(await this.records.visibleTargets(tx, auth, authz, 'customer', [input.customerId])).has(input.customerId)
      ) {
        throw new AppError('VALIDATION_FAILED', 'Customer not found', [{ path: 'customerId', code: 'NOT_FOUND' }]);
      }
      const data = await this.runtime.prepare(tx, auth.tenantId, asSchema(v.schema), input.values, {
        data: exprContext({ userId: auth.userId, entityKey, recordId: input.recordId ?? null }),
        lookups: this.records.lookupsFor(auth, authz),
        readOnly: { changes: input.values },
      });
      // Phase 9 (§1): photo / file / signature values that are file ids must be this organization's files owned by
      // the submitter (unknown ids become PENDING_UPLOAD references); attached to the submission once it exists.
      const fileIds = this.files ? fileIdsInValues(asSchema(v.schema).fields, data) : [];
      if (fileIds.length) await this.files!.reference(tx, auth.tenantId, auth.userId, fileIds, 'FORM_FILE', null);
      // A concurrent delivery of the same operationId may win the race: its unique violation is rethrown as is, and
      // submit() (or the transition) retries once and answers from the stored submission (replay).
      const s = await tx.formSubmission.create({
        data: {
          ...(opts.id ? { id: opts.id } : {}),
          tenantId: auth.tenantId,
          formKey: key,
          formVersion: v.version,
          entityKey,
          recordId: input.recordId ?? null,
          customerId: bound?.customerId ?? input.customerId ?? null,
          data: data as Prisma.InputJsonValue,
          submittedBy: auth.userId,
          operationId: input.operationId,
          contentHash: this.clientRequests.contentHash(sent),
          clientTime: input.clientTime ? new Date(input.clientTime) : null,
        },
      });
      if (fileIds.length)
        await this.files!.attach(
          tx,
          fileIds,
          { type: 'form_submission', id: s.id },
          // C1: only a visit's purpose-form files (installed phones upload them with the visit as parent); a record's
          // files are never taken by its transition form (security audit 3 F3d)
          bound?.entityKey === 'visit' ? { type: 'visit', id: bound.recordId } : undefined,
        );
      await this.audit.record(tx, {
        tenantId: auth.tenantId,
        actorUserId: auth.userId,
        action: 'form.submitted',
        entity: 'form_submission',
        entityId: s.id,
        after: { formKey: key, formVersion: v.version, recordId: s.recordId },
      });
      await this.outbox.enqueue(tx, {
        tenantId: auth.tenantId,
        aggregateType: 'form_submission',
        aggregateId: s.id,
        eventType: 'form.submitted',
        payload: { formKey: key, formVersion: v.version, purpose: form.purpose, recordId: s.recordId, entityKey },
      });
      return (await this.views(tx, [s], auth))[0]!;
    }
  }

  /**
   * "Submission `s` is about no record, or about a record the caller sees" (entity.<key>.view + its scope, L3): one
   * predicate per entity the form's submissions are about.
   */
  private async aboutVisibleRecord(tx: Tx, auth: AuthContext, authz: Authz, formKey: string): Promise<Prisma.Sql> {
    const keys = await tx.$queryRaw<{ k: string }[]>`
      SELECT DISTINCT s.entity_key AS k FROM form_submissions s
       WHERE s.form_key = ${formKey} AND s.record_id IS NOT NULL AND s.entity_key IS NOT NULL`;
    const parts: Prisma.Sql[] = [Prisma.sql`s.record_id IS NULL`];
    for (const { k } of keys) {
      const sql = await this.records.visibleRecordSql(tx, auth, authz, k, Prisma.raw('s.record_id'));
      if (sql) parts.push(Prisma.sql`(s.entity_key = ${k} AND ${sql})`);
    }
    return Prisma.sql`(${Prisma.join(parts, ' OR ')})`;
  }

  /**
   * Submissions of a form in the caller's scope (form.submission.view; scope = the submitter) — and, for submissions
   * about a record, only when the caller sees that record (L3).
   */
  async listSubmissions(auth: AuthContext, authz: Authz, key: string, q: In<typeof FormSubmissionListQuery>) {
    const v = this.scope.visible(auth, PERM.formSubmissionView);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      await this.require(tx, key);
      const conds: Prisma.Sql[] = [
        Prisma.sql`s.form_key = ${key}`,
        this.scope.sql(v, Prisma.raw('s.submitted_by')),
        await this.aboutVisibleRecord(tx, auth, authz, key),
      ];
      if (q.recordId) conds.push(Prisma.sql`s.record_id = ${q.recordId}::uuid`);
      if (q.customerId) conds.push(Prisma.sql`s.customer_id = ${q.customerId}::uuid`);
      if (q.submittedBy) conds.push(Prisma.sql`s.submitted_by = ${q.submittedBy}::uuid`);
      if (q.formVersion) conds.push(Prisma.sql`s.form_version = ${q.formVersion}`);
      if (q.cursor) {
        const c = decodeCursor(q.cursor);
        conds.push(Prisma.sql`(s.created_at, s.id) < (${c.d}, ${c.id}::uuid)`);
      }
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT s.id FROM form_submissions s WHERE ${Prisma.join(conds, ' AND ')}
         ORDER BY s.created_at DESC, s.id DESC LIMIT ${q.limit + 1}`;
      const page = ids.slice(0, q.limit).map((r) => r.id);
      const rows = await tx.formSubmission.findMany({
        where: { id: { in: page } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const last = rows.at(-1);
      return {
        data: await this.views(tx, rows, auth),
        nextCursor: ids.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
        hasMore: ids.length > q.limit,
      };
    });
  }

  /**
   * Phase 10 (PHASE10_CONTRACT §11.9.3): my own submissions across forms (or of one form), newest first. The
   * submitter is the caller (never from the client); a submission about a record I can no longer see is left out (the
   * same rule as GET /forms/submissions/:id), so a page may hold fewer than `limit` rows while `hasMore` is true.
   */
  async mySubmissions(auth: AuthContext, authz: Authz, q: In<typeof MyFormSubmissionQuery>) {
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const conds: Prisma.Sql[] = [Prisma.sql`s.submitted_by = ${auth.userId}::uuid`];
      if (q.formKey) conds.push(Prisma.sql`s.form_key = ${q.formKey}`);
      if (q.cursor) {
        const c = decodeCursor(q.cursor);
        conds.push(Prisma.sql`(s.created_at, s.id) < (${c.d}, ${c.id}::uuid)`);
      }
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT s.id FROM form_submissions s WHERE ${Prisma.join(conds, ' AND ')}
         ORDER BY s.created_at DESC, s.id DESC LIMIT ${q.limit + 1}`;
      const rows = await tx.formSubmission.findMany({
        where: { id: { in: ids.slice(0, q.limit).map((r) => r.id) } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const last = rows.at(-1);
      const byEntity = new Map<string, string[]>();
      for (const r of rows)
        if (r.recordId && r.entityKey) byEntity.set(r.entityKey, [...(byEntity.get(r.entityKey) ?? []), r.recordId]);
      const seen = new Set<string>();
      for (const [entityKey, recIds] of byEntity)
        for (const id of await this.records.visibleTargets(tx, auth, authz, entityKey, recIds)) seen.add(id);
      const kept = rows.filter((r) => !r.recordId || (r.entityKey && seen.has(r.recordId)));
      const forms = await tx.formDefinition.findMany({
        where: { key: { in: [...new Set(kept.map((r) => r.formKey))] } },
        select: { key: true, labels: true },
      });
      const labels = new Map(forms.map((f) => [f.key, f.labels as z.infer<typeof LanguageLabels>]));
      return {
        data: (await this.views(tx, kept, auth)).map((v) => ({ ...v, formLabels: labels.get(v.formKey) ?? null })),
        nextCursor: ids.length > q.limit && last ? encodeCursor(last.createdAt, last.id) : null,
        hasMore: ids.length > q.limit,
      };
    });
  }

  async getSubmission(auth: AuthContext, authz: Authz, id: string) {
    const v = this.scope.visible(auth, PERM.formSubmissionView);
    return this.prisma.withTenant(auth.tenantId, async (tx) => {
      const rows = await tx.$queryRaw<{ id: string }[]>`
        SELECT s.id FROM form_submissions s WHERE s.id = ${id}::uuid AND ${this.scope.sql(v, Prisma.raw('s.submitted_by'))}`;
      if (!rows.length) throw new AppError('NOT_FOUND', 'Submission not found');
      const s = await tx.formSubmission.findUniqueOrThrow({ where: { id } });
      if (
        s.recordId &&
        (!s.entityKey ||
          !(await this.records.visibleTargets(tx, auth, authz, s.entityKey, [s.recordId])).has(s.recordId))
      ) {
        throw new AppError('NOT_FOUND', 'Submission not found');
      }
      return (await this.views(tx, [s], auth))[0]!;
    });
  }
}
