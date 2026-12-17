import { isUniqueViolation } from '../common/prisma-errors.js';
import { Injectable } from '@nestjs/common';
import { dayToDate } from '../common/dates.js';
import { AuditService } from '../common/audit/audit.service.js';
import { WEEKDAY_CODES } from '../contracts/beats.js';
import { Prisma } from '../generated/prisma/client.js';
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
import { MastersService } from '../masters/masters.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { ScopeService } from '../rbac/scope.service.js';

type BeatRef = { id: string; code: string; nextSeq: number; members: Map<string, number> };
type State = {
  beats: Map<string, BeatRef>;
  customers: Map<string, string>;
  nodes: Map<string, string>;
  users: Map<string, string>;
  frequency: Set<string>;
  priority: Set<string>;
  seen: Map<string, number>;
  /** in-file: (beat, sequence) → row */
  seqSeen: Map<string, number>;
  /** new beats of the file that got a name (validation) */
  named: Set<string>;
};
type Norm = {
  beat: string;
  beatName: string | null;
  customerId: string;
  sequence: number | null;
  territoryNodeId: string | null;
  preferredDays: number[] | null;
  frequency: string | null;
  priority: string | null;
  userId: string | null;
};

const L = (en: string, hi: string, mr: string) => ({ en, hi, mr });
const upper = (s: string) => s.trim().toUpperCase();

function parseDays(v: string): number[] | null {
  const parts = v
    .split(/[;,| ]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: number[] = [];
  for (const p of parts) {
    const n = /^\d$/.test(p) ? Number(p) : WEEKDAY_CODES.indexOf(p.slice(0, 3).toUpperCase() as never) + 1;
    if (!(n >= 1 && n <= 7)) return null;
    out.push(n);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}

/**
 * Beat CSV / XLSX import (PHASE7_CONTRACT §5, kind BEAT): one row per beat + customer (key beat_code + customer_code).
 * A new beat code creates the beat (beat_name required on its first row); beat cells update the beat when filled
 * (empty cells never clear); sequence empty = appended; an employee code opens an assignment from today when they
 * do not cover the beat yet. Re-import of the same file is UNCHANGED.
 */
@Injectable()
export class BeatImportHandler implements ImportHandler<State> {
  readonly kind = 'BEAT' as const;
  readonly version = 1;
  readonly permission = PERM.beatManage;
  readonly keyColumn = 'beat_code+customer_code';
  readonly maxRows = 50_000;
  readonly columns: ImportColumnDef[] = [
    {
      key: 'beat_code',
      required: true,
      labels: L('Beat code', 'बीट कोड', 'बीट कोड'),
      format: null,
      example: 'NSK-B01',
    },
    {
      key: 'beat_name',
      required: false,
      labels: L('Beat name', 'बीट नाम', 'बीटचे नाव'),
      format: 'required for a new beat',
      example: 'Nashik Road Monday',
    },
    {
      key: 'customer_code',
      required: true,
      labels: L('Customer code', 'ग्राहक कोड', 'ग्राहक कोड'),
      format: null,
      example: 'CUS-00001',
    },
    {
      key: 'sequence',
      required: false,
      labels: L('Sequence', 'क्रम', 'क्रम'),
      format: '1, 2, 3 … (empty = last)',
      example: '1',
    },
    {
      key: 'territory_code',
      required: false,
      labels: L('Territory code', 'क्षेत्र कोड', 'क्षेत्र कोड'),
      format: null,
      example: 'NSK',
    },
    {
      key: 'preferred_days',
      required: false,
      labels: L('Preferred days', 'पसंदीदा दिन', 'प्राधान्य दिवस'),
      format: 'MON;THU',
      example: 'MON;THU',
    },
    {
      key: 'frequency',
      required: false,
      labels: L('Frequency', 'आवृत्ति', 'वारंवारता'),
      format: 'master:visit_frequency',
      example: 'WEEKLY',
    },
    {
      key: 'priority',
      required: false,
      labels: L('Priority', 'प्राथमिकता', 'प्राधान्य'),
      format: 'master:priority',
      example: 'HIGH',
    },
    {
      key: 'assigned_employee_code',
      required: false,
      labels: L('Assigned employee code', 'सौंपे गए कर्मचारी का कोड', 'नेमलेल्या कर्मचाऱ्याचा कोड'),
      format: null,
      example: 'EMP-1',
    },
  ];

  constructor(
    private readonly masters: MastersService,
    private readonly scope: ScopeService,
    private readonly audit: AuditService,
  ) {}

  async prepare(ctx: ImportCtx): Promise<State> {
    const tx = ctx.tx;
    const [beats, members, customers, nodes, users, frequency, priority, earlier] = await Promise.all([
      tx.beat.findMany({ where: { deletedAt: null }, select: { id: true, code: true } }),
      tx.beatCustomer.findMany({ select: { beatId: true, customerId: true, sequence: true } }),
      tx.$queryRaw<{ id: string; code: string }[]>`
        SELECT c.id::text, c.code FROM customers c
         WHERE c.deleted_at IS NULL AND c.code IS NOT NULL AND ${this.scope.customerSql(ctx.visible, 'c')}`,
      tx.$queryRaw<{ id: string; code: string }[]>`
        SELECT n.id::text, n.code FROM hierarchy_nodes n
         WHERE n.tree_key = ${TERRITORY_TREE} AND n.deleted_at IS NULL
           AND ${this.scope.nodeSql(ctx.visible, TERRITORY_TREE, Prisma.sql`n.id`)}`,
      tx.$queryRaw<{ id: string; code: string }[]>`
        SELECT u.id::text, u.employee_code AS code FROM users u
         WHERE u.status = 'ACTIVE' AND u.employee_code IS NOT NULL AND ${this.scope.sql(ctx.visible, Prisma.sql`u.id`)}`,
      this.masters.activeCodes(tx, 'visit_frequency'),
      this.masters.activeCodes(tx, 'priority'),
      tx.$queryRaw<{ key: string; row_no: number }[]>`
        SELECT row_key AS key, min(row_no)::int AS row_no FROM import_rows
         WHERE job_id = ${ctx.jobId}::uuid AND row_key IS NOT NULL AND status <> 'PENDING'
         GROUP BY row_key`,
    ]);
    const byBeat = new Map<string, BeatRef>();
    for (const b of beats) byBeat.set(upper(b.code), { id: b.id, code: b.code, nextSeq: 1, members: new Map() });
    const byId = new Map([...byBeat.values()].map((b) => [b.id, b]));
    for (const m of members) {
      const b = byId.get(m.beatId);
      if (!b) continue;
      b.members.set(m.customerId, m.sequence);
      b.nextSeq = Math.max(b.nextSeq, m.sequence + 1);
    }
    return {
      beats: byBeat,
      customers: new Map(customers.map((c) => [upper(c.code), c.id])),
      nodes: new Map(nodes.map((n) => [upper(n.code), n.id])),
      users: new Map(users.map((u) => [upper(u.code), u.id])),
      frequency: new Set(frequency ?? []),
      priority: new Set(priority ?? []),
      // review L7: rows processed by an earlier (crashed) run of this pass keep their in-file duplicate check
      seen: new Map(earlier.map((x) => [x.key, x.row_no])),
      seqSeen: new Map(),
      named: new Set(),
    };
  }

  private normalize(s: State, r: RawRow): { errors: RowError[]; n: Norm | null } {
    const errors: RowError[] = [];
    const beat = upper(cell(r, 'beat_code'));
    if (!beat) errors.push(err('beat_code', 'REQUIRED', 'Beat code is required'));
    else if (!/^[A-Za-z0-9][A-Za-z0-9_./-]{0,63}$/.test(beat))
      errors.push(err('beat_code', 'INVALID_FORMAT', 'Letters, digits, _ . / - (max 64)'));
    const beatName = cell(r, 'beat_name') || null;
    if (beatName && beatName.length > 200) errors.push(err('beat_name', 'TOO_LONG', 'At most 200 characters'));
    const cc = upper(cell(r, 'customer_code'));
    const customerId = cc ? (s.customers.get(cc) ?? null) : null;
    if (!cc) errors.push(err('customer_code', 'REQUIRED', 'Customer code is required'));
    else if (!customerId)
      errors.push(err('customer_code', 'NOT_FOUND', 'Unknown customer code (or outside your scope)'));
    const seqText = cell(r, 'sequence');
    const sequence = seqText ? Number(seqText) : null;
    if (seqText && !(Number.isInteger(sequence) && sequence! >= 1 && sequence! <= 10_000))
      errors.push(err('sequence', 'INVALID_NUMBER', 'A whole number from 1'));
    const ter = upper(cell(r, 'territory_code'));
    const territoryNodeId = ter ? (s.nodes.get(ter) ?? null) : null;
    if (ter && !territoryNodeId) errors.push(err('territory_code', 'NOT_FOUND', 'Unknown territory code'));
    const daysText = cell(r, 'preferred_days');
    const preferredDays = daysText ? parseDays(daysText) : null;
    if (daysText && !preferredDays)
      errors.push(err('preferred_days', 'INVALID_DAYS', 'Use MON;TUE … or 1;2 … (1 = Monday)'));
    const frequency = upper(cell(r, 'frequency')) || null;
    if (frequency && !s.frequency.has(frequency)) errors.push(err('frequency', 'NOT_IN_LIST', 'Not a visit frequency'));
    const priority = upper(cell(r, 'priority')) || null;
    if (priority && !s.priority.has(priority)) errors.push(err('priority', 'NOT_IN_LIST', 'Not a priority'));
    const emp = upper(cell(r, 'assigned_employee_code'));
    const userId = emp ? (s.users.get(emp) ?? null) : null;
    if (emp && !userId) errors.push(err('assigned_employee_code', 'NOT_FOUND', 'Unknown or inactive employee code'));
    if (errors.length || !customerId) return { errors, n: null };
    return {
      errors,
      n: {
        beat,
        beatName,
        customerId,
        sequence: seqText ? sequence : null,
        territoryNodeId,
        preferredDays,
        frequency,
        priority,
        userId,
      },
    };
  }

  validate(_ctx: ImportCtx, s: State, rows: RawRow[]): Promise<ValidatedRow[]> {
    return Promise.resolve(
      rows.map((r) => {
        const { errors, n } = this.normalize(s, r);
        let key: string | null = null;
        if (n) {
          key = `${n.beat}|${n.customerId}`;
          const first = s.seen.get(key);
          if (first !== undefined && first !== r.rowNo)
            errors.push(err(null, 'DUPLICATE_IN_FILE', `Same beat and customer as row ${first}`));
          else s.seen.set(key, r.rowNo);
          if (n.sequence !== null) {
            const sk = `${n.beat}|${n.sequence}`;
            const sf = s.seqSeen.get(sk);
            if (sf !== undefined && sf !== r.rowNo)
              errors.push(err('sequence', 'DUPLICATE_IN_FILE', `Same beat and sequence as row ${sf}`));
            else s.seqSeen.set(sk, r.rowNo);
          }
          if (!s.beats.has(n.beat) && !s.named.has(n.beat)) {
            if (n.beatName) s.named.add(n.beat);
            else errors.push(err('beat_name', 'REQUIRED', 'A new beat needs a name on its first row'));
          }
        }
        return { rowNo: r.rowNo, errors, rowKey: key };
      }),
    );
  }

  async apply(ctx: ImportCtx, s: State, rows: RawRow[]): Promise<AppliedRow[]> {
    const tx = ctx.tx;
    const out: AppliedRow[] = [];
    const touched = new Map<
      string,
      { created: boolean; added: string[]; moved: string[]; fields: string[]; assigned: string[] }
    >();
    const touch = (b: BeatRef) => {
      const t = touched.get(b.id) ?? { created: false, added: [], moved: [], fields: [], assigned: [] };
      touched.set(b.id, t);
      return t;
    };
    let sp = 0;
    for (const r of rows) {
      const { n } = this.normalize(s, r);
      if (!n) continue;
      // Review H3: each row in its own savepoint — a unique conflict (a beat code or a sequence taken meanwhile through
      // the API) fails THAT row; the in-memory state (beats, members, next sequence) changes only after RELEASE.
      const name = `beat_row${sp++}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
      try {
        const res = await this.applyRow(ctx, s, r, n);
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
        if (res.commit) {
          const { beat, created, member, change } = res.commit;
          if (created) s.beats.set(n.beat, beat);
          if (member) {
            beat.members.set(member.customerId, member.sequence);
            beat.nextSeq = Math.max(beat.nextSeq, member.sequence + 1);
          }
          const t = touch(beat);
          t.created ||= change.created;
          t.added.push(...change.added);
          t.moved.push(...change.moved);
          t.fields.push(...change.fields);
          t.assigned.push(...change.assigned);
        }
        out.push(res.row);
      } catch (e) {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
        if (!isUniqueViolation(e)) throw e;
        const msg = (e as { message?: unknown }).message;
        const text =
          (typeof msg === 'string' ? msg : '') + JSON.stringify((e as { meta?: unknown }).meta ?? {});
        out.push({
          rowNo: r.rowNo,
          status: 'FAILED',
          errors: [
            /sequence/i.test(text)
              ? err('sequence', 'SEQUENCE_TAKEN', 'This sequence was taken on the beat meanwhile; import again')
              : /beats_code/i.test(text)
                ? err('beat_code', 'DUPLICATE', 'A beat with this code was created meanwhile; import again')
                : err(null, 'DUPLICATE', 'Changed meanwhile; import again'),
          ],
        });
      }
    }
    // one version bump + history row + audit row per touched beat
    for (const [beatId, t] of touched) {
      const b = t.created
        ? await tx.beat.findUniqueOrThrow({ where: { id: beatId } })
        : await tx.beat.update({
            where: { id: beatId },
            data: { version: { increment: 1 }, updatedBy: ctx.actor.userId, updatedAt: new Date() },
          });
      const changes = { fields: t.fields, added: t.added, moved: t.moved, assigned: t.assigned, job: ctx.jobId };
      await tx.beatHistory.create({
        data: {
          tenantId: ctx.tenantId,
          beatId,
          version: b.version,
          action: t.created ? 'CREATED' : 'IMPORTED',
          changes,
          reason: `Import ${ctx.jobId}`,
          actorUserId: ctx.actor.userId,
        },
      });
      await this.audit.record(tx, {
        tenantId: ctx.tenantId,
        actorUserId: ctx.actor.userId,
        action: t.created ? 'beat.created' : 'beat.imported',
        entity: 'beat',
        entityId: beatId,
        before: null,
        after: changes,
        reason: `Import ${ctx.jobId}`,
      });
    }
    return out;
  }

  /** One row's writes (inside the caller's savepoint); state changes are returned, applied by the caller. */
  private async applyRow(
    ctx: ImportCtx,
    s: State,
    r: RawRow,
    n: Norm,
  ): Promise<{
    row: AppliedRow;
    commit: {
      beat: BeatRef;
      created: boolean;
      member: { customerId: string; sequence: number } | null;
      change: { created: boolean; added: string[]; moved: string[]; fields: string[]; assigned: string[] };
    } | null;
  }> {
    const tx = ctx.tx;
    const change = {
      created: false,
      added: [] as string[],
      moved: [] as string[],
      fields: [] as string[],
      assigned: [] as string[],
    };
    let b = s.beats.get(n.beat);
    let created = false;
    let status: AppliedRow['status'] = 'UNCHANGED';
    if (!b) {
      if (!n.beatName)
        return {
          row: { rowNo: r.rowNo, status: 'FAILED', errors: [err('beat_name', 'REQUIRED', 'A new beat needs a name')] },
          commit: null,
        };
      const row = await tx.beat.create({
        data: {
          tenantId: ctx.tenantId,
          code: n.beat,
          name: n.beatName,
          territoryNodeId: n.territoryNodeId,
          preferredDays: n.preferredDays ?? [],
          frequency: n.frequency,
          priority: n.priority,
          createdBy: ctx.actor.userId,
          updatedBy: ctx.actor.userId,
        },
      });
      b = { id: row.id, code: row.code, nextSeq: 1, members: new Map() };
      created = true;
      change.created = true;
      status = 'CREATED';
    } else {
      // beat cells: changed, non-empty ones only
      const cur = await tx.beat.findUniqueOrThrow({ where: { id: b.id } });
      const data: Prisma.BeatUpdateInput = {};
      if (n.beatName && n.beatName !== cur.name) data.name = n.beatName;
      if (n.territoryNodeId && n.territoryNodeId !== cur.territoryNodeId) data.territoryNodeId = n.territoryNodeId;
      if (n.preferredDays && JSON.stringify(n.preferredDays) !== JSON.stringify(cur.preferredDays))
        data.preferredDays = n.preferredDays;
      if (n.frequency && n.frequency !== cur.frequency) data.frequency = n.frequency;
      if (n.priority && n.priority !== cur.priority) data.priority = n.priority;
      if (Object.keys(data).length) {
        await tx.beat.update({ where: { id: b.id }, data: { ...data, updatedAt: new Date() } });
        change.fields.push(...Object.keys(data));
        status = 'UPDATED';
      }
    }
    // membership
    let member: { customerId: string; sequence: number } | null = null;
    const had = b.members.get(n.customerId);
    const wanted = n.sequence ?? had ?? b.nextSeq;
    if (had === undefined || had !== wanted) {
      const holder = [...b.members.entries()].find(([cid, seq]) => seq === wanted && cid !== n.customerId);
      if (holder)
        return {
          row: {
            rowNo: r.rowNo,
            status: 'FAILED',
            entityId: b.id,
            errors: [err('sequence', 'SEQUENCE_TAKEN', `Sequence ${wanted} is already used on this beat`)],
          },
          // a beat created by this row still exists (its first member failed): keep it in the state
          commit: created ? { beat: b, created, member: null, change } : null,
        };
      if (had === undefined) {
        await tx.beatCustomer.create({
          data: {
            tenantId: ctx.tenantId,
            beatId: b.id,
            customerId: n.customerId,
            sequence: wanted,
            addedBy: ctx.actor.userId,
          },
        });
        change.added.push(n.customerId);
      } else {
        await tx.beatCustomer.updateMany({
          where: { beatId: b.id, customerId: n.customerId },
          data: { sequence: wanted },
        });
        change.moved.push(n.customerId);
      }
      member = { customerId: n.customerId, sequence: wanted };
      if (status === 'UNCHANGED') status = 'UPDATED';
    }
    // assignment
    if (n.userId) {
      const [running] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id::text FROM beat_assignments WHERE beat_id = ${b.id}::uuid AND user_id = ${n.userId}::uuid
           AND (effective_to IS NULL OR effective_to >= ${ctx.today}::date)
           AND effective_to IS DISTINCT FROM effective_from - 1 LIMIT 1`;
      if (!running) {
        await tx.beatAssignment.create({
          data: {
            tenantId: ctx.tenantId,
            beatId: b.id,
            kind: 'USER',
            userId: n.userId,
            effectiveFrom: dayToDate(ctx.today),
            reason: `Import ${ctx.jobId}`,
            createdBy: ctx.actor.userId,
          },
        });
        change.assigned.push(n.userId);
        if (status === 'UNCHANGED') status = 'UPDATED';
      }
    }
    return { row: { rowNo: r.rowNo, status, entityId: b.id }, commit: { beat: b, created, member, change } };
  }
}
