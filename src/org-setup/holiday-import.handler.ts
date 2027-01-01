import { Injectable } from '@nestjs/common';
import { dateToDay, dayToDate } from '../common/dates.js';
import { TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import {
  type AppliedRow,
  cell,
  dayCellError,
  err,
  type ImportColumnDef,
  type ImportCtx,
  type ImportHandler,
  parseBool,
  parseDay,
  type RawRow,
  type RowError,
  type ValidatedRow,
} from '../imports/import-handler.js';
import { MastersService } from '../masters/masters.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { TenantConfigService } from '../tenants/tenant-config.service.js';
import { sameText } from '../common/like.js';

type State = {
  types: Set<string>;
  calendars: Map<string, string>;
  nodes: Map<string, string>;
  seen: Map<string, number>;
};
type Norm = {
  date: string;
  name: string;
  typeCode: string;
  optional: boolean;
  calendarId: string | null;
  territoryNodeId: string | null;
  labels: { en?: string; hi?: string; mr?: string };
  key: string;
};

const L = (en: string, hi: string, mr: string) => ({ en, hi, mr });

/** Holiday CSV / XLSX import (PHASE7_CONTRACT §1). Re-import is idempotent by date + name + calendar + territory. */
@Injectable()
export class HolidayImportHandler implements ImportHandler<State> {
  readonly kind = 'HOLIDAY' as const;
  readonly version = 1;
  readonly permission = PERM.calendarManage;
  readonly keyColumn = 'date+name+calendar_code+territory_code';
  readonly maxRows = 5000;
  readonly columns: ImportColumnDef[] = [
    { key: 'date', required: true, labels: L('Date', 'तारीख', 'तारीख'), format: 'YYYY-MM-DD', example: '2027-01-26' },
    { key: 'name', required: true, labels: L('Name', 'नाम', 'नाव'), format: null, example: 'Republic Day' },
    {
      key: 'type',
      required: true,
      labels: L('Type', 'प्रकार', 'प्रकार'),
      format: 'master:holiday_type',
      example: 'NATIONAL',
    },
    {
      key: 'optional',
      required: false,
      labels: L('Optional', 'वैकल्पिक', 'ऐच्छिक'),
      format: 'yes/no',
      example: 'no',
    },
    {
      key: 'calendar_code',
      required: false,
      labels: L('Calendar code', 'कैलेंडर कोड', 'दिनदर्शिका कोड'),
      format: 'empty = every calendar',
      example: '',
    },
    {
      key: 'territory_code',
      required: false,
      labels: L('Territory code', 'क्षेत्र कोड', 'क्षेत्र कोड'),
      format: 'empty = every territory',
      example: '',
    },
    {
      key: 'name_hi',
      required: false,
      labels: L('Name (Hindi)', 'नाम (हिंदी)', 'नाव (हिंदी)'),
      format: null,
      example: 'गणतंत्र दिवस',
    },
    {
      key: 'name_mr',
      required: false,
      labels: L('Name (Marathi)', 'नाम (मराठी)', 'नाव (मराठी)'),
      format: null,
      example: 'प्रजासत्ताक दिन',
    },
  ];

  constructor(
    private readonly masters: MastersService,
    private readonly config: TenantConfigService,
  ) {}

  async prepare(ctx: ImportCtx): Promise<State> {
    const [types, cals, nodes] = await Promise.all([
      this.masters.activeCodes(ctx.tx, 'holiday_type'),
      ctx.tx.calendar.findMany({ where: { deletedAt: null }, select: { id: true, code: true } }),
      ctx.tx.hierarchyNode.findMany({
        where: { treeKey: TERRITORY_TREE, deletedAt: null },
        select: { id: true, code: true },
      }),
    ]);
    return {
      types: new Set(types ?? []),
      calendars: new Map(cals.map((c) => [c.code.toLowerCase(), c.id])),
      nodes: new Map(nodes.map((n) => [n.code.toLowerCase(), n.id])),
      seen: new Map(),
    };
  }

  private normalize(s: State, r: RawRow): { errors: RowError[]; n: Norm | null } {
    const errors: RowError[] = [];
    const date = parseDay(cell(r, 'date'));
    if (!cell(r, 'date')) errors.push(err('date', 'REQUIRED', 'Date is required'));
    else if (!date) errors.push(dayCellError('date', cell(r, 'date')));
    const name = cell(r, 'name');
    if (!name) errors.push(err('name', 'REQUIRED', 'Name is required'));
    else if (name.length > 120) errors.push(err('name', 'TOO_LONG', 'At most 120 characters'));
    const typeCode = cell(r, 'type').toUpperCase();
    if (!typeCode) errors.push(err('type', 'REQUIRED', 'Type is required'));
    else if (!s.types.has(typeCode)) errors.push(err('type', 'NOT_IN_LIST', 'Not a holiday type of the organization'));
    const optional = parseBool(cell(r, 'optional'), false);
    if (optional === null) errors.push(err('optional', 'INVALID_BOOLEAN', 'Use yes or no'));
    const cal = cell(r, 'calendar_code');
    const calendarId = cal ? (s.calendars.get(cal.toLowerCase()) ?? null) : null;
    if (cal && !calendarId) errors.push(err('calendar_code', 'NOT_FOUND', 'Unknown calendar code'));
    const ter = cell(r, 'territory_code');
    const territoryNodeId = ter ? (s.nodes.get(ter.toLowerCase()) ?? null) : null;
    if (ter && !territoryNodeId) errors.push(err('territory_code', 'NOT_FOUND', 'Unknown territory code'));
    if (errors.length || !date) return { errors, n: null };
    const key = `${date}|${name.toLowerCase()}|${cal.toLowerCase()}|${ter.toLowerCase()}`;
    const labels = {
      en: name,
      ...(cell(r, 'name_hi') ? { hi: cell(r, 'name_hi') } : {}),
      ...(cell(r, 'name_mr') ? { mr: cell(r, 'name_mr') } : {}),
    };
    return {
      errors,
      n: { date, name, typeCode, optional: optional ?? false, calendarId, territoryNodeId, labels, key },
    };
  }

  validate(_ctx: ImportCtx, s: State, rows: RawRow[]): Promise<ValidatedRow[]> {
    return Promise.resolve(
      rows.map((r) => {
        const { errors, n } = this.normalize(s, r);
        if (n) {
          const first = s.seen.get(n.key);
          if (first !== undefined && first !== r.rowNo)
            errors.push(err(null, 'DUPLICATE_IN_FILE', `Same holiday as row ${first}`));
          else s.seen.set(n.key, r.rowNo);
        }
        return { rowNo: r.rowNo, errors, rowKey: n?.key ?? null };
      }),
    );
  }

  async apply(ctx: ImportCtx, s: State, rows: RawRow[]): Promise<AppliedRow[]> {
    const out: AppliedRow[] = [];
    let changed = 0;
    for (const r of rows) {
      const { n } = this.normalize(s, r);
      if (!n) continue;
      const existing = await ctx.tx.holiday.findFirst({
        where: {
          deletedAt: null,
          date: dayToDate(n.date),
          calendarId: n.calendarId,
          territoryNodeId: n.territoryNodeId,
          name: sameText(n.name),
        },
      });
      if (!existing) {
        const h = await ctx.tx.holiday.create({
          data: {
            tenantId: ctx.tenantId,
            date: dayToDate(n.date),
            name: n.name,
            labels: n.labels,
            typeCode: n.typeCode,
            optional: n.optional,
            calendarId: n.calendarId,
            territoryNodeId: n.territoryNodeId,
            createdBy: ctx.actor.userId,
          },
        });
        changed++;
        out.push({ rowNo: r.rowNo, status: 'CREATED', entityId: h.id });
        continue;
      }
      const same =
        existing.typeCode === n.typeCode &&
        existing.optional === n.optional &&
        JSON.stringify(existing.labels) === JSON.stringify(n.labels) &&
        dateToDay(existing.date) === n.date;
      if (same) {
        out.push({ rowNo: r.rowNo, status: 'UNCHANGED', entityId: existing.id });
        continue;
      }
      await ctx.tx.holiday.update({
        where: { id: existing.id },
        data: {
          typeCode: n.typeCode,
          optional: n.optional,
          labels: n.labels,
          version: { increment: 1 },
          updatedAt: new Date(),
        },
      });
      changed++;
      out.push({ rowNo: r.rowNo, status: 'UPDATED', entityId: existing.id });
    }
    if (changed)
      await this.config.bump(ctx.tx, ctx.tenantId, {
        changeType: 'holiday.imported',
        reason: `Holiday import ${ctx.jobId}`,
        actor: { type: 'TENANT_USER', id: ctx.actor.userId },
      });
    return out;
  }
}
