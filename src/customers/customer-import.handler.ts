import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { RequestContext } from '../common/context/request-context.js';
import { AppError } from '../common/errors/app-error.js';
import { isUniqueViolation } from '../common/prisma-errors.js';
import { Prisma, type Customer } from '../generated/prisma/client.js';
import { Geocoder, type GeocodeResult } from '../geo/geocoder.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import {
  cell,
  err,
  type AppliedRow,
  type ImportColumnDef,
  type ImportCtx,
  type ImportHandler,
  type RawRow,
  type RowError,
  type ValidatedRow,
} from '../imports/import-handler.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';
import {
  CUSTOMER_LISTS,
  CustomerWriter,
  diffCustomer,
  type CustomerFields,
  type WriterContext,
} from './customer-writer.service.js';
import { DuplicateIndex, normalizeCode, type DuplicateCandidate } from './duplicates.js';

type Norm = {
  code: string;
  fields: CustomerFields & { name: string; code: string };
  override: { reason: string } | null;
};
type State = {
  w: WriterContext;
  /** lower-case code → id of the TERRITORY nodes inside the uploader's scope */
  nodes: Map<string, string>;
  /** lower-case employee code → id of the ACTIVE employees inside the uploader's scope */
  users: Map<string, string>;
  /** normalized code → id of every live customer */
  codes: Map<string, string>;
  /** normalized codes of soft-deleted customers (taken: the code stays unique, review M4) */
  deletedCodes: Set<string>;
  /** ids of the live customers inside the uploader's scope (duplicate messages name only these, security H1) */
  visibleIds: Set<string>;
  seen: Map<string, number>;
  /** New rows of this file validated so far (in-file duplicates) */
  file: DuplicateIndex;
  geo: Map<string, GeocodeResult | null>;
};

/** Address key of a row (geocoding cache). */
const addressOf = (r: RawRow) => ({
  address: cell(r, 'address') || null,
  city: cell(r, 'city') || null,
  district: cell(r, 'district') || null,
  state: cell(r, 'state') || null,
  pinCode: cell(r, 'pin_code') || null,
});

const L = (en: string, hi: string, mr: string) => ({ en, hi, mr });
const CODE = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,63}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Coded columns → (customer field, master list) */
const CODED: [string, keyof typeof CUSTOMER_LISTS][] = [
  ['type', 'type'],
  ['category', 'category'],
  ['class', 'customerClass'],
  ['priority', 'priority'],
  ['visit_frequency', 'visitFrequency'],
  ['status', 'status'],
];
const TEXT: [string, keyof CustomerFields, number][] = [
  ['phone', 'phone', 20],
  ['email', 'email', 254],
  ['tax_id', 'taxId', 30],
  ['address', 'address', 500],
  ['address_line2', 'addressLine2', 200],
  ['city', 'city', 100],
  ['district', 'district', 100],
  ['state', 'state', 100],
  ['pin_code', 'pinCode', 12],
];
const MATCH_COLUMN: Record<string, string> = { phone: 'phone', taxId: 'tax_id', code: 'customer_code', name: 'name' };

/**
 * Error of a suspected duplicate. A candidate outside the uploader's scope is never named (security H1): "a customer
 * you cannot see" + what matched only.
 */
const dupError = (c: DuplicateCandidate, visible: (id: string) => boolean): RowError =>
  err(
    MATCH_COLUMN[c.matchedOn[0] ?? 'name'] ?? null,
    'DUPLICATE_SUSPECTED',
    visible(c.id)
      ? `Possible duplicate of ${c.code ?? c.name} (${c.matchedOn.join(', ')}${
          c.distanceM !== null ? `, ${c.distanceM} m` : ''
        }) — fill duplicate_override_reason to import it anyway`
      : `Possible duplicate of a customer outside your scope (${c.matchedOn.join(', ')}) — ask your manager, or ` +
          'fill duplicate_override_reason to import it anyway',
  );

/** Error of a DUPLICATE_SUSPECTED thrown by the writer (candidates already redacted there). */
const redactedDup = (c: {
  id: string | null;
  code: string | null;
  name: string | null;
  matchedOn: string[];
  distanceM: number | null;
}): RowError =>
  err(
    MATCH_COLUMN[c.matchedOn[0] ?? 'name'] ?? null,
    'DUPLICATE_SUSPECTED',
    c.id
      ? `Possible duplicate of ${c.code ?? c.name} (${c.matchedOn.join(', ')}${c.distanceM !== null ? `, ${c.distanceM} m` : ''}) — fill duplicate_override_reason to import it anyway`
      : `Possible duplicate of a customer outside your scope (${c.matchedOn.join(', ')}) — ask your manager, or fill duplicate_override_reason to import it anyway`,
  );

/**
 * Customer CSV / XLSX import (PHASE7_CONTRACT §4 / §11.5). Idempotent by customer_code: a new code creates the
 * customer (bulk insert per chunk, same rules as the API through CustomerWriter), an existing code inside the
 * uploader's scope updates the non-empty cells that differ (UNCHANGED otherwise; empty cells never clear a value).
 * Missing lat / lng are geocoded from the address (Geocoder; mock in dev / test). Suspected duplicates (exact phone /
 * tax ID / code, similar name within the policy radius — existing customers AND earlier rows of the file) fail the row
 * with DUPLICATE_SUSPECTED unless duplicate_override_reason holds a duplicate_override_reason master code; then the
 * row is imported and the pair is queued for duplicate review.
 */
@Injectable()
export class CustomerImportHandler implements ImportHandler<State> {
  readonly kind = 'CUSTOMER' as const;
  readonly version = 1;
  readonly permission = PERM.customerImport;
  readonly keyColumn = 'customer_code';
  readonly maxRows = 60_000;
  readonly columns: ImportColumnDef[] = [
    {
      key: 'customer_code',
      required: true,
      labels: L('Customer code', 'ग्राहक कोड', 'ग्राहक कोड'),
      format: 'A-Z 0-9 _ . / -',
      example: 'CUS-10001',
    },
    { key: 'name', required: true, labels: L('Name', 'नाम', 'नाव'), format: null, example: 'Shree Ganesh Kirana' },
    {
      key: 'type',
      required: false,
      labels: L('Type', 'प्रकार', 'प्रकार'),
      format: 'master:customer_type',
      example: 'RETAILER',
    },
    {
      key: 'category',
      required: false,
      labels: L('Category', 'श्रेणी', 'श्रेणी'),
      format: 'master:customer_category',
      example: '',
    },
    { key: 'class', required: false, labels: L('Class', 'वर्ग', 'वर्ग'), format: 'master:customer_class', example: 'A' },
    {
      key: 'priority',
      required: false,
      labels: L('Priority', 'प्राथमिकता', 'प्राधान्य'),
      format: 'master:priority',
      example: '',
    },
    {
      key: 'visit_frequency',
      required: false,
      labels: L('Visit frequency', 'विज़िट आवृत्ति', 'भेटीची वारंवारता'),
      format: 'master:visit_frequency',
      example: 'WEEKLY',
    },
    {
      key: 'visit_every_days',
      required: false,
      labels: L('Visit every N days', 'हर N दिन विज़िट', 'दर N दिवसांनी भेट'),
      format: '1-365 (custom frequency)',
      example: '',
    },
    {
      key: 'status',
      required: false,
      labels: L('Status', 'स्थिति', 'स्थिती'),
      format: 'master:customer_status',
      example: '',
    },
    { key: 'phone', required: false, labels: L('Phone', 'फ़ोन', 'फोन'), format: null, example: '9822000101' },
    { key: 'email', required: false, labels: L('E-mail', 'ई-मेल', 'ई-मेल'), format: null, example: '' },
    {
      key: 'tax_id',
      required: false,
      labels: L('GSTIN / tax ID', 'जीएसटीआईएन / कर आईडी', 'जीएसटीआयएन / कर आयडी'),
      format: null,
      example: '',
    },
    { key: 'address', required: false, labels: L('Address', 'पता', 'पत्ता'), format: null, example: 'College Road' },
    {
      key: 'address_line2',
      required: false,
      labels: L('Address line 2', 'पता पंक्ति 2', 'पत्ता ओळ 2'),
      format: null,
      example: '',
    },
    { key: 'city', required: false, labels: L('City', 'शहर', 'शहर'), format: null, example: 'Nashik' },
    { key: 'district', required: false, labels: L('District', 'ज़िला', 'जिल्हा'), format: null, example: '' },
    { key: 'state', required: false, labels: L('State', 'राज्य', 'राज्य'), format: null, example: 'Maharashtra' },
    { key: 'pin_code', required: false, labels: L('PIN code', 'पिन कोड', 'पिन कोड'), format: null, example: '422005' },
    {
      key: 'lat',
      required: false,
      labels: L('Latitude', 'अक्षांश', 'अक्षांश'),
      format: '-90…90 (empty = geocode)',
      example: '',
    },
    { key: 'lng', required: false, labels: L('Longitude', 'देशांतर', 'रेखांश'), format: '-180…180', example: '' },
    {
      key: 'territory_code',
      required: false,
      labels: L('Territory code', 'क्षेत्र कोड', 'क्षेत्र कोड'),
      format: 'TERRITORY node code',
      example: '',
    },
    {
      key: 'assigned_employee_code',
      required: false,
      labels: L('Assigned employee code', 'सौंपा गया कर्मचारी कोड', 'नियुक्त कर्मचारी कोड'),
      format: 'employee code',
      example: '',
    },
    {
      key: 'duplicate_override_reason',
      required: false,
      labels: L('Duplicate override reason', 'डुप्लिकेट ओवरराइड कारण', 'प्रत ओव्हरराइड कारण'),
      format: 'master:duplicate_override_reason (import a suspected duplicate)',
      example: '',
    },
  ];

  constructor(
    private readonly writer: CustomerWriter,
    private readonly scope: ScopeService,
    private readonly geocoder: Geocoder,
  ) {}

  async prepare(ctx: ImportCtx): Promise<State> {
    const { tx } = ctx;
    const w = await this.writer.context(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.actor.userId,
      source: 'IMPORT',
      visible: ctx.visible,
      quiet: true,
    });
    const [nodes, users, all, inScope, earlier] = await Promise.all([
      tx.$queryRaw<{ id: string; code: string }[]>`
        SELECT n.id::text AS id, n.code FROM hierarchy_nodes n
         WHERE n.tree_key = ${TERRITORY_TREE} AND n.deleted_at IS NULL
           AND ${this.scope.nodeSql(ctx.visible, TERRITORY_TREE, Prisma.sql`n.id`)}`,
      tx.$queryRaw<{ id: string; code: string }[]>`
        SELECT u.id::text AS id, u.employee_code AS code FROM users u
         WHERE u.status = 'ACTIVE' AND ${this.scope.sql(ctx.visible, Prisma.sql`u.id`)}`,
      tx.$queryRaw<
        {
          id: string;
          name: string;
          code: string | null;
          phone: string | null;
          tax_id: string | null;
          lat: number | null;
          lng: number | null;
          acc: number | null;
          status: string;
          deleted: boolean;
        }[]
      >`SELECT id::text AS id, name, code, phone, tax_id, lat, lng, location_accuracy_m AS acc, status,
               deleted_at IS NOT NULL AS deleted
          FROM customers`,
      tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM customers c
        WHERE c.deleted_at IS NULL AND ${this.scope.customerSql(ctx.visible, 'c')}`,
      // review L7: keys of rows already processed by an earlier (crashed) run of this pass stay "seen"
      tx.$queryRaw<{ key: string; row_no: number }[]>`
        SELECT row_key AS key, min(row_no)::int AS row_no FROM import_rows
         WHERE job_id = ${ctx.jobId}::uuid AND row_key IS NOT NULL AND status <> 'PENDING'
         GROUP BY row_key`,
    ]);
    const active = new Set(this.writer.activeStatuses(w));
    w.index = new DuplicateIndex(w.rules.radiusM);
    const codes = new Map<string, string>();
    const deletedCodes = new Set<string>();
    for (const c of all) {
      const k = normalizeCode(c.code);
      if (c.deleted) {
        if (k) deletedCodes.add(k);
        continue;
      }
      if (k) codes.set(k, c.id);
      if (active.has(c.status)) w.index.add({ ...c, taxId: c.tax_id, locationAccuracyM: c.acc });
    }
    return {
      w,
      nodes: new Map(nodes.map((n) => [n.code.toLowerCase(), n.id])),
      users: new Map(users.map((u) => [u.code.toLowerCase(), u.id])),
      codes,
      deletedCodes,
      visibleIds: new Set(inScope.map((r) => r.id)),
      seen: new Map(earlier.map((r) => [r.key.toUpperCase(), r.row_no])),
      file: new DuplicateIndex(w.rules.radiusM),
      geo: new Map(),
    };
  }

  /**
   * Geocodes rows without coordinates but with an address — outside the chunk transaction, once per job (review
   * M10): the result is stored in the row (`_geo` ok / none, `_lat`, `_lng`, `_acc`) and reused by every later pass.
   */
  async enrich(s: State, rows: RawRow[]): Promise<Map<number, Record<string, string>>> {
    const out = new Map<number, Record<string, string>>();
    for (const r of rows) {
      if (r.data._geo !== undefined || cell(r, 'lat') || cell(r, 'lng')) continue;
      const a = addressOf(r);
      if (!a.address && !a.city && !a.pinCode) continue;
      const key = [a.address, a.city, a.district, a.state, a.pinCode].join('|');
      let g = s.geo.get(key);
      if (g === undefined) {
        g = await this.geocoder.geocode(a);
        s.geo.set(key, g);
      }
      out.set(
        r.rowNo,
        g ? { _geo: 'ok', _lat: String(g.lat), _lng: String(g.lng), _acc: String(g.accuracyM) } : { _geo: 'none' },
      );
    }
    return out;
  }

  private normalize(s: State, r: RawRow): { errors: RowError[]; n: Norm | null } {
    const errors: RowError[] = [];
    const code = cell(r, 'customer_code');
    if (!code) errors.push(err('customer_code', 'REQUIRED', 'Customer code is required'));
    else if (!CODE.test(code))
      errors.push(err('customer_code', 'INVALID_FORMAT', 'Letters, digits, _ . / - (up to 64)'));
    const name = cell(r, 'name');
    if (!name) errors.push(err('name', 'REQUIRED', 'Name is required'));
    else if (name.length > 200) errors.push(err('name', 'TOO_LONG', 'At most 200 characters'));
    const f: CustomerFields & { name: string; code: string } = { name, code };
    for (const [col, field] of CODED) {
      const v = cell(r, col).toUpperCase();
      if (!v) continue;
      const list = CUSTOMER_LISTS[field];
      if (!s.w.lists.get(list)?.get(v)?.active) errors.push(err(col, 'NOT_IN_LIST', `Not a value of ${list}`));
      else (f as Record<string, unknown>)[field] = v;
    }
    const every = cell(r, 'visit_every_days');
    if (every) {
      const n = Number(every);
      if (!Number.isInteger(n) || n < 1 || n > 365) errors.push(err('visit_every_days', 'OUT_OF_RANGE', '1 to 365'));
      else f.visitEveryDays = n;
    }
    if (
      f.visitFrequency &&
      s.w.lists.get('visit_frequency')?.get(f.visitFrequency)?.metadata.custom === true &&
      !f.visitEveryDays
    )
      errors.push(err('visit_every_days', 'REQUIRED', 'Required for a custom visit frequency'));
    for (const [col, field, max] of TEXT) {
      const v = cell(r, col);
      if (!v) continue;
      if (v.length > max) errors.push(err(col, 'TOO_LONG', `At most ${max} characters`));
      else (f as Record<string, unknown>)[field] = v;
    }
    if (f.email && !EMAIL.test(f.email)) errors.push(err('email', 'INVALID_EMAIL', 'Not an e-mail address'));
    const num = (col: string, lo: number, hi: number) => {
      const v = cell(r, col);
      if (!v) return null;
      const n = Number(v);
      if (!Number.isFinite(n) || n < lo || n > hi) {
        errors.push(err(col, 'OUT_OF_RANGE', `A number from ${lo} to ${hi}`));
        return null;
      }
      return n;
    };
    const lat = num('lat', -90, 90);
    const lng = num('lng', -180, 180);
    if ((cell(r, 'lat') === '') !== (cell(r, 'lng') === ''))
      errors.push(err(cell(r, 'lat') ? 'lng' : 'lat', 'LOCATION_INCOMPLETE', 'Give both latitude and longitude'));
    if (lat !== null && lng !== null) {
      f.lat = lat;
      f.lng = lng;
    } else if (!cell(r, 'lat') && !cell(r, 'lng') && r.data._geo === 'ok') {
      // geocoded by enrich() (outside the transaction); a coarse point never feeds the name-radius test (review M3)
      f.lat = Number(r.data._lat);
      f.lng = Number(r.data._lng);
      f.locationAccuracyM = Number(r.data._acc);
    }
    const tc = cell(r, 'territory_code');
    if (tc) {
      const id = s.nodes.get(tc.toLowerCase());
      if (!id) errors.push(err('territory_code', 'NOT_FOUND', 'Unknown territory code (or outside your scope)'));
      else f.territoryNodeId = id;
    }
    const ec = cell(r, 'assigned_employee_code');
    if (ec) {
      const id = s.users.get(ec.toLowerCase());
      if (!id)
        errors.push(err('assigned_employee_code', 'NOT_FOUND', 'Unknown active employee (or outside your scope)'));
      else f.assignedUserId = id;
    }
    const ov = cell(r, 'duplicate_override_reason').toUpperCase();
    if (ov && !s.w.lists.get('duplicate_override_reason')?.get(ov)?.active)
      errors.push(err('duplicate_override_reason', 'NOT_IN_LIST', 'Not a value of duplicate_override_reason'));
    if (errors.length) return { errors, n: null };
    return { errors, n: { code, fields: f, override: ov ? { reason: ov } : null } };
  }

  validate(_ctx: ImportCtx, s: State, rows: RawRow[]): Promise<ValidatedRow[]> {
    const out: ValidatedRow[] = [];
    for (const r of rows) {
      const { errors, n } = this.normalize(s, r);
      const key = normalizeCode(cell(r, 'customer_code'));
      if (n && key) {
        const first = s.seen.get(key);
        if (first !== undefined && first !== r.rowNo)
          errors.push(err('customer_code', 'DUPLICATE_IN_FILE', `Same customer code as row ${first}`));
        else {
          s.seen.set(key, r.rowNo);
          if (s.deletedCodes.has(key))
            errors.push(err('customer_code', 'DUPLICATE', 'Customer code already exists (a deleted customer)'));
          // New customers only: existing ones are checked at apply time when an identity field changes.
          else if (!s.codes.has(key)) {
            const probe = { ...n.fields, code: n.code };
            const found = new Map<string, DuplicateCandidate>();
            for (const c of [...s.w.index!.find(probe, s.w.rules), ...s.file.find(probe, s.w.rules)])
              found.set(normalizeCode(c.code) ?? c.id, c);
            if (found.size && !n.override) errors.push(dupError([...found.values()][0]!, this.seenBy(s)));
            s.file.add({ ...probe, id: `row:${r.rowNo}`, code: n.code });
          }
        }
      }
      out.push({ rowNo: r.rowNo, errors, rowKey: key ? key.toLowerCase() : null });
    }
    return Promise.resolve(out);
  }

  async apply(ctx: ImportCtx, s: State, rows: RawRow[]): Promise<AppliedRow[]> {
    const { tx } = ctx;
    const w: WriterContext = s.w;
    const reason = `Customer import ${ctx.jobId}`;
    const norms: { r: RawRow; n: Norm }[] = [];
    for (const r of rows) {
      const { n } = this.normalize(s, r);
      if (n) norms.push({ r, n });
    }
    const existingIds = norms.map((x) => s.codes.get(normalizeCode(x.n.code)!)).filter((x): x is string => !!x);
    const existing = existingIds.length ? await tx.customer.findMany({ where: { id: { in: existingIds } } }) : [];
    const byId = new Map(existing.map((c) => [c.id, c]));
    const visible = existingIds.length
      ? new Set(
          (
            await tx.$queryRaw<{ id: string }[]>`SELECT c.id::text AS id FROM customers c
              WHERE c.id = ANY(${existingIds}::uuid[]) AND ${this.scope.customerSql(ctx.visible, 'c')}`
          ).map((x) => x.id),
        )
      : new Set<string>();
    const result = new Map<number, AppliedRow>();

    // ── new customers: duplicates against the index (existing + earlier rows), then one bulk insert ──
    const fresh: { r: RawRow; n: Norm; id: string; found: DuplicateCandidate[] }[] = [];
    for (const { r, n } of norms) {
      if (s.codes.has(normalizeCode(n.code)!)) continue;
      if (s.deletedCodes.has(normalizeCode(n.code)!)) {
        result.set(r.rowNo, {
          rowNo: r.rowNo,
          status: 'FAILED',
          errors: [err('customer_code', 'DUPLICATE', 'Customer code already exists (a deleted customer)')],
        });
        continue;
      }
      const found = w.index!.find({ ...n.fields, code: n.code }, w.rules);
      if (found.length && !n.override) {
        result.set(r.rowNo, { rowNo: r.rowNo, status: 'FAILED', errors: [dupError(found[0]!, this.seenBy(s))] });
        continue;
      }
      const id = randomUUID();
      w.index!.add({ ...n.fields, id, code: n.code });
      fresh.push({ r, n, id, found });
    }
    if (fresh.length) {
      await tx.$executeRawUnsafe('SAVEPOINT cust_batch');
      try {
        await this.writer.createBatch(
          tx,
          { ...w, index: undefined },
          fresh.map((x) => ({ id: x.id, fields: x.n.fields, override: x.n.override, found: x.found })),
          reason,
        );
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT cust_batch');
        for (const x of fresh) {
          s.codes.set(normalizeCode(x.n.code)!, x.id);
          result.set(x.r.rowNo, { rowNo: x.r.rowNo, status: 'CREATED', entityId: x.id });
        }
      } catch (e) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT cust_batch');
        if (!(e instanceof AppError) && !isUniqueViolation(e)) throw e;
        // One bad row (e.g. a code taken concurrently): row by row, each in its own savepoint.
        let i = 0;
        for (const x of fresh) {
          const sp = `cust_row${i++}`;
          await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
          try {
            await this.writer.createBatch(
              tx,
              { ...w, index: undefined },
              [{ id: x.id, fields: x.n.fields, override: x.n.override, found: x.found }],
              reason,
            );
            await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${sp}`);
            s.codes.set(normalizeCode(x.n.code)!, x.id);
            result.set(x.r.rowNo, { rowNo: x.r.rowNo, status: 'CREATED', entityId: x.id });
          } catch (e2) {
            await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
            if (!(e2 instanceof AppError) && !isUniqueViolation(e2)) throw e2;
            result.set(x.r.rowNo, {
              rowNo: x.r.rowNo,
              status: 'FAILED',
              errors: [err('customer_code', 'DUPLICATE', 'Customer code already exists')],
            });
          }
        }
      }
    }

    // ── existing customers: update the non-empty cells that differ ──
    let j = 0;
    for (const { r, n } of norms) {
      const id = s.codes.get(normalizeCode(n.code)!);
      if (!id || result.has(r.rowNo)) continue;
      const before = byId.get(id);
      if (!before) continue;
      if (!visible.has(id)) {
        // security L2: the same answer as a code taken by anyone (no "exists but hidden" oracle)
        result.set(r.rowNo, {
          rowNo: r.rowNo,
          status: 'FAILED',
          errors: [err('customer_code', 'DUPLICATE', 'Customer code already exists')],
        });
        continue;
      }
      const patch = this.changes(before, n.fields);
      if (!Object.keys(patch).length) {
        result.set(r.rowNo, { rowNo: r.rowNo, status: 'UNCHANGED', entityId: id });
        continue;
      }
      // Security SEC2-M1: an import may switch a customer between active and inactive (which cancels open visits) only
      // with customer.record.deactivate covering that customer — the same rule as the deactivate / activate API.
      if (
        patch.status !== undefined &&
        patch.status !== null &&
        this.writer.isActiveStatus(w, before.status) !== this.writer.isActiveStatus(w, patch.status) &&
        !(await this.mayDeactivate(ctx, id))
      ) {
        result.set(r.rowNo, {
          rowNo: r.rowNo,
          status: 'FAILED',
          errors: [err('status', 'FORBIDDEN', 'You may not activate or deactivate this customer')],
        });
        continue;
      }
      const sp = `cust_upd${j++}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
      try {
        const after = await this.writer.update(tx, w, before, before.version, patch, {
          reason,
          override: n.override,
        });
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${sp}`);
        result.set(
          r.rowNo,
          after
            ? { rowNo: r.rowNo, status: 'UPDATED', entityId: id }
            : { rowNo: r.rowNo, status: 'FAILED', errors: [err(null, 'CONFLICT', 'Changed meanwhile; import again')] },
        );
      } catch (e) {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
        if (!(e instanceof AppError)) throw e;
        const cands = (e.details as { candidates?: Parameters<typeof redactedDup>[0][] } | null)?.candidates;
        const first = Array.isArray(e.details) ? (e.details[0] as { path?: string; code?: string }) : null;
        result.set(r.rowNo, {
          rowNo: r.rowNo,
          status: 'FAILED',
          errors: [
            e.code === 'DUPLICATE_SUSPECTED' && cands?.length
              ? redactedDup(cands[0]!)
              : err(first?.path ?? null, first?.code ?? e.code, e.message),
          ],
        });
      }
    }
    return norms.map(({ r }) => result.get(r.rowNo)).filter((x): x is AppliedRow => !!x);
  }

  /** The uploader holds customer.record.deactivate and the customer is inside that permission's scope (SEC2-M1). */
  private async mayDeactivate(ctx: ImportCtx, customerId: string): Promise<boolean> {
    if (!RequestContext.get()?.scopes?.has(PERM.customerDeactivate)) return false;
    return this.scope.isCustomerVisible(ctx.tx, this.scope.visible(ctx.actor, PERM.customerDeactivate), customerId);
  }

  /** Duplicate messages name a candidate only inside the uploader's scope; rows of this file are the uploader's. */
  private seenBy(s: State) {
    return (id: string) => id.startsWith('row:') || s.visibleIds.has(id);
  }

  /** Cells that differ from the stored customer (empty cells were dropped by normalize: they never clear). */
  private changes(before: Customer, f: CustomerFields): CustomerFields {
    const out: Record<string, unknown> = {};
    const probe = diffCustomer(before, { ...(f as Partial<Customer>) });
    for (const c of probe)
      if (c.field !== 'code' || normalizeCode(String(c.to)) !== normalizeCode(before.code))
        out[c.field] = (f as Record<string, unknown>)[c.field];
    if (out.locationAccuracyM !== undefined && out.lat === undefined && out.lng === undefined)
      delete out.locationAccuracyM;
    return out;
  }
}
