import { Injectable } from '@nestjs/common';
import { dateToDay, dayToDate } from '../common/dates.js';
import { withoutYearRange, yearRange } from '../common/date-range.js';
import { AppError } from '../common/errors/app-error.js';
import type { Tenant } from '../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../hierarchy/hierarchy-sql.js';
import type { Ctx } from '../hierarchy/hierarchy.service.js';
import {
  type AppliedRow,
  cell,
  dayCellError,
  err,
  type ImportColumnDef,
  type ImportCtx,
  type ImportHandler,
  parseDay,
  type RawRow,
  type RowError,
  type ValidatedRow,
} from '../imports/import-handler.js';
import { AuditService } from '../common/audit/audit.service.js';
import { AuthzService, GRANTING_ROLE_STATUSES, type EffectiveAuthz } from '../rbac/authz.service.js';
import { PERM } from '../rbac/permission-keys.js';
import { MOBILE_PATTERN } from '../contracts/auth.js';
import { ScopeService } from '../rbac/scope.service.js';
import { EmployeesService, PROFILE_LISTS } from './employees.service.js';
import { TeamsService } from './teams.service.js';

type State = {
  tenant: Tenant;
  actor: EffectiveAuthz;
  roles: Set<string>;
  lists: Map<string, Set<string>>;
  territory: Map<string, string>;
  reporting: Map<string, string>;
  teams: Map<string, string>;
  calendars: Map<string, string>;
  seenCode: Map<string, number>;
  seenMobile: Map<string, number>;
  /** mobile → employee code of existing non-exited users */
  mobiles: Map<string, string>;
  /** employee codes (lower case) of every existing person — a row for anyone else creates a person (review L8) */
  existingCodes: Set<string>;
  /**
   * employee code (lower case) → stored joining date outside today's year range (saved before the range existed):
   * sent back unchanged it is accepted (review of B0 #5), as the employee update does
   */
  storedOldJoining: Map<string, string>;
  canPlace: boolean;
  canCalendar: boolean;
};

type Norm = {
  code: string;
  name: string;
  mobile: string;
  email: string | null;
  roleKeys: string[];
  profile: {
    departmentCode?: string | null;
    designationCode?: string | null;
    gradeCode?: string | null;
    employmentTypeCode?: string | null;
    joiningDate?: string | null;
  };
  territoryNodeId: string | null;
  reportingNodeId: string | null;
  teamId: string | null;
  calendarId: string | null;
};

const L = (en: string, hi: string, mr: string) => ({ en, hi, mr });
// review L9: the one mobile rule of the API (contracts/auth.ts); per-country rules are a GAPS item
const MOBILE = MOBILE_PATTERN;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE = /^[A-Za-z0-9._-]{1,32}$/;
const PROFILE_COLUMNS = {
  department: 'departmentCode',
  designation: 'designationCode',
  grade: 'gradeCode',
  employment_type: 'employmentTypeCode',
} as const;

/**
 * Employee CSV / XLSX import (PHASE7_CONTRACT §2 / §11.2). Idempotent by employee_code: a new code creates the
 * person (POST /admin/employees rules: quota, grantable roles, unique mobile, hierarchy placement rules); an existing
 * code in the uploader's scope updates name / e-mail / profile / territory / team / calendar when they differ
 * (UNCHANGED otherwise). Roles are applied on creation only (role changes: users API). Every row runs in a SAVEPOINT,
 * so one refused row (quota, scope) is FAILED with its error and the rest of the chunk goes on.
 */
@Injectable()
export class EmployeeImportHandler implements ImportHandler<State> {
  readonly kind = 'EMPLOYEE' as const;
  readonly version = 1;
  readonly permission = PERM.employeeImport;
  readonly keyColumn = 'employee_code';
  readonly maxRows = 20_000;
  readonly columns: ImportColumnDef[] = [
    {
      key: 'employee_code',
      required: true,
      labels: L('Employee code', 'कर्मचारी कोड', 'कर्मचारी कोड'),
      format: 'A-Z 0-9 . _ -',
      example: 'EMP0101',
    },
    { key: 'name', required: true, labels: L('Name', 'नाम', 'नाव'), format: null, example: 'Asha Patil' },
    {
      key: 'mobile',
      required: true,
      labels: L('Mobile', 'मोबाइल', 'मोबाइल'),
      format: '10 digits',
      example: '9822000101',
    },
    { key: 'email', required: false, labels: L('E-mail', 'ई-मेल', 'ई-मेल'), format: null, example: '' },
    {
      key: 'roles',
      required: true,
      labels: L('Roles', 'भूमिकाएँ', 'भूमिका'),
      format: 'role keys, comma separated (new people)',
      example: 'TEAM',
    },
    {
      key: 'department',
      required: false,
      labels: L('Department', 'विभाग', 'विभाग'),
      format: 'master:department',
      example: 'SALES',
    },
    {
      key: 'designation',
      required: false,
      labels: L('Designation', 'पदनाम', 'पदनाम'),
      format: 'master:designation',
      example: 'SO',
    },
    { key: 'grade', required: false, labels: L('Grade', 'ग्रेड', 'श्रेणी'), format: 'master:grade', example: '' },
    {
      key: 'employment_type',
      required: false,
      labels: L('Employment type', 'रोज़गार प्रकार', 'रोजगार प्रकार'),
      format: 'master:employment_type',
      example: 'PERMANENT',
    },
    {
      key: 'joining_date',
      required: false,
      labels: L('Joining date', 'कार्यग्रहण तिथि', 'रुजू दिनांक'),
      format: 'YYYY-MM-DD',
      example: '2026-04-01',
    },
    {
      key: 'territory_code',
      required: false,
      labels: L('Territory code', 'क्षेत्र कोड', 'क्षेत्र कोड'),
      format: 'TERRITORY node code (primary)',
      example: '',
    },
    {
      key: 'reporting_node_code',
      required: false,
      labels: L('Reporting position code', 'रिपोर्टिंग पद कोड', 'अहवाल पद कोड'),
      format: 'ORG_REPORTING node code',
      example: '',
    },
    { key: 'team_code', required: false, labels: L('Team code', 'टीम कोड', 'टीम कोड'), format: null, example: '' },
    {
      key: 'calendar_code',
      required: false,
      labels: L('Calendar code', 'कैलेंडर कोड', 'दिनदर्शिका कोड'),
      format: 'empty = organization default',
      example: '',
    },
  ];

  constructor(
    private readonly employees: EmployeesService,
    private readonly teams: TeamsService,
    private readonly authz: AuthzService,
    private readonly scope: ScopeService,
    private readonly audit: AuditService,
  ) {}

  async prepare(ctx: ImportCtx): Promise<State> {
    const { tx } = ctx;
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId } });
    const actor = await this.authz.resolve(tx, tenant, ctx.actor.userId);
    const [roles, nodes, teams, cals, mobiles, codes] = await Promise.all([
      tx.role.findMany({
        where: { deletedAt: null, status: { in: [...GRANTING_ROLE_STATUSES] } },
        select: { key: true },
      }),
      tx.hierarchyNode.findMany({
        where: { treeKey: { in: [TERRITORY_TREE, REPORTING_TREE] }, deletedAt: null, status: 'ACTIVE' },
        select: { id: true, code: true, treeKey: true },
      }),
      tx.team.findMany({ where: { deletedAt: null, active: true }, select: { id: true, code: true } }),
      tx.calendar.findMany({ where: { deletedAt: null, active: true }, select: { id: true, code: true } }),
      tx.user.findMany({ where: { status: { not: 'EXITED' } }, select: { mobile: true, employeeCode: true } }),
      tx.user.findMany({ select: { employeeCode: true } }),
    ]);
    const yr = yearRange();
    const oldJoining = await tx.employeeProfile.findMany({
      where: {
        OR: [
          { joiningDate: { lt: dayToDate(`${String(yr.minYear).padStart(4, '0')}-01-01`) } },
          { joiningDate: { gt: dayToDate(`${String(yr.maxYear).padStart(4, '0')}-12-31`) } },
        ],
      },
      select: { userId: true, joiningDate: true },
    });
    const codeOf = new Map(
      oldJoining.length
        ? (
            await tx.user.findMany({
              where: { id: { in: oldJoining.map((p) => p.userId) } },
              select: { id: true, employeeCode: true },
            })
          ).map((u) => [u.id, u.employeeCode.toLowerCase()])
        : [],
    );
    const lists = new Map<string, Set<string>>();
    for (const list of Object.values(PROFILE_LISTS))
      lists.set(
        list,
        new Set(
          (
            await tx.masterValue.findMany({
              where: { deletedAt: null, active: true, list: { key: list, deletedAt: null } },
              select: { code: true },
            })
          ).map((v) => v.code),
        ),
      );
    const byTree = (k: string) =>
      new Map(nodes.filter((n) => n.treeKey === k).map((n) => [n.code.toLowerCase(), n.id]));
    return {
      tenant,
      actor,
      roles: new Set(roles.map((r) => r.key)),
      lists,
      territory: byTree(TERRITORY_TREE),
      reporting: byTree(REPORTING_TREE),
      teams: new Map(teams.map((t) => [t.code.toLowerCase(), t.id])),
      calendars: new Map(cals.map((c) => [c.code.toLowerCase(), c.id])),
      seenCode: new Map(),
      seenMobile: new Map(),
      mobiles: new Map(mobiles.map((m) => [m.mobile, m.employeeCode.toLowerCase()])),
      existingCodes: new Set(codes.map((c) => c.employeeCode.toLowerCase())),
      storedOldJoining: new Map(
        oldJoining
          .filter((p) => p.joiningDate && codeOf.has(p.userId))
          .map((p) => [codeOf.get(p.userId)!, dateToDay(p.joiningDate!)]),
      ),
      canPlace: actor.permissions.has(PERM.hierarchyAssign),
      canCalendar: actor.permissions.has(PERM.calendarManage),
    };
  }

  private normalize(s: State, r: RawRow): { errors: RowError[]; n: Norm | null } {
    const errors: RowError[] = [];
    const code = cell(r, 'employee_code');
    if (!code) errors.push(err('employee_code', 'REQUIRED', 'Employee code is required'));
    else if (!CODE.test(code)) errors.push(err('employee_code', 'INVALID_FORMAT', 'Letters, digits, . _ - (up to 32)'));
    const name = cell(r, 'name');
    if (!name) errors.push(err('name', 'REQUIRED', 'Name is required'));
    else if (name.length > 200) errors.push(err('name', 'TOO_LONG', 'At most 200 characters'));
    const mobile = cell(r, 'mobile')
      .replace(/[\s-]/g, '')
      .replace(/^\+?91(?=\d{10}$)/, '');
    if (!mobile) errors.push(err('mobile', 'REQUIRED', 'Mobile is required'));
    else if (!MOBILE.test(mobile)) errors.push(err('mobile', 'INVALID_MOBILE', '10-digit Indian mobile number'));
    else {
      const owner = s.mobiles.get(mobile);
      if (owner && owner !== code.toLowerCase())
        errors.push(err('mobile', 'DUPLICATE', 'Another person already uses this mobile number'));
    }
    const email = cell(r, 'email') || null;
    if (email && (!EMAIL.test(email) || email.length > 254))
      errors.push(err('email', 'INVALID_EMAIL', 'Not an e-mail address'));
    const roleKeys = cell(r, 'roles')
      .split(/[,;|]/)
      .map((x) => x.trim())
      .filter(Boolean);
    const unknownRoles = roleKeys.filter((k) => !s.roles.has(k));
    if (unknownRoles.length)
      errors.push(err('roles', 'NOT_FOUND', `Unknown or inactive role: ${unknownRoles.join(', ')}`));
    // Review L8: a new person needs roles — flagged in the preview, not only when the row is applied
    if (!roleKeys.length && code && !s.existingCodes.has(code.toLowerCase()))
      errors.push(err('roles', 'REQUIRED', 'Roles are required for a new person'));
    const profile: Norm['profile'] = {};
    for (const [col, field] of Object.entries(PROFILE_COLUMNS) as [
      keyof typeof PROFILE_COLUMNS,
      keyof Norm['profile'],
    ][]) {
      const v = cell(r, col).toUpperCase();
      if (!v) continue;
      if (!s.lists.get(PROFILE_LISTS[field as keyof typeof PROFILE_LISTS])?.has(v))
        errors.push(err(col, 'NOT_IN_LIST', `Not a ${col.replace('_', ' ')} of the organization`));
      else profile[field] = v;
    }
    const jd = cell(r, 'joining_date');
    if (jd) {
      const d = parseDay(jd);
      const stored = code ? s.storedOldJoining.get(code.toLowerCase()) : undefined;
      if (d) profile.joiningDate = d;
      else if (stored && withoutYearRange(() => parseDay(jd)) === stored) profile.joiningDate = stored;
      else errors.push(dayCellError('joining_date', jd));
    }
    const ref = (col: string, m: Map<string, string>, what: string) => {
      const v = cell(r, col);
      if (!v) return null;
      const id = m.get(v.toLowerCase());
      if (!id) errors.push(err(col, 'NOT_FOUND', `Unknown ${what}`));
      return id ?? null;
    };
    const territoryNodeId = ref('territory_code', s.territory, 'territory code');
    const reportingNodeId = ref('reporting_node_code', s.reporting, 'reporting position code');
    const teamId = ref('team_code', s.teams, 'team code');
    const calendarId = ref('calendar_code', s.calendars, 'calendar code');
    if ((territoryNodeId || reportingNodeId) && !s.canPlace)
      errors.push(
        err(
          territoryNodeId ? 'territory_code' : 'reporting_node_code',
          'FORBIDDEN',
          'You may not place people (hierarchy.assignment.manage)',
        ),
      );
    if (calendarId && !s.canCalendar)
      errors.push(err('calendar_code', 'FORBIDDEN', 'You may not set calendars (org.calendar.manage)'));
    if (errors.length) return { errors, n: null };
    return {
      errors,
      n: { code, name, mobile, email, roleKeys, profile, territoryNodeId, reportingNodeId, teamId, calendarId },
    };
  }

  validate(_ctx: ImportCtx, s: State, rows: RawRow[]): Promise<ValidatedRow[]> {
    return Promise.resolve(
      rows.map((r) => {
        const { errors, n } = this.normalize(s, r);
        if (n) {
          const k = n.code.toLowerCase();
          const first = s.seenCode.get(k);
          if (first !== undefined && first !== r.rowNo)
            errors.push(err('employee_code', 'DUPLICATE_IN_FILE', `Same employee code as row ${first}`));
          else s.seenCode.set(k, r.rowNo);
          const fm = s.seenMobile.get(n.mobile);
          if (fm !== undefined && fm !== r.rowNo)
            errors.push(err('mobile', 'DUPLICATE_IN_FILE', `Same mobile as row ${fm}`));
          else s.seenMobile.set(n.mobile, r.rowNo);
        }
        return { rowNo: r.rowNo, errors, rowKey: cell(r, 'employee_code').toLowerCase() || null };
      }),
    );
  }

  async apply(ctx: ImportCtx, s: State, rows: RawRow[]): Promise<AppliedRow[]> {
    const { tx } = ctx;
    const hctx: Ctx = { tx, auth: ctx.actor, tenant: s.tenant, today: ctx.today };
    const codes = rows.map((r) => cell(r, 'employee_code'));
    const existing = await tx.user.findMany({ where: { employeeCode: { in: codes, mode: 'insensitive' } } });
    const byCode = new Map(existing.map((u) => [u.employeeCode.toLowerCase(), u]));
    const out: AppliedRow[] = [];
    let i = 0;
    for (const r of rows) {
      const { n } = this.normalize(s, r);
      if (!n) continue;
      const sp = `r${i++}`;
      await tx.$executeRawUnsafe(`SAVEPOINT ${sp}`);
      try {
        const cur = byCode.get(n.code.toLowerCase());
        const res = cur ? await this.update(ctx, hctx, s, cur.id, n) : await this.create(hctx, s, n);
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${sp}`);
        out.push({ rowNo: r.rowNo, ...res });
      } catch (e) {
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${sp}`);
        if (!(e instanceof AppError)) throw e;
        out.push({ rowNo: r.rowNo, status: 'FAILED', errors: [rowError(e)] });
      }
    }
    return out;
  }

  private async create(hctx: Ctx, s: State, n: Norm): Promise<Omit<AppliedRow, 'rowNo'>> {
    if (!n.roleKeys.length)
      throw new AppError('VALIDATION_FAILED', 'Roles are required for a new person', [
        { path: 'roles', code: 'REQUIRED' },
      ]);
    const { user } = await this.employees.createIn(
      hctx,
      s.tenant,
      {
        employeeCode: n.code,
        name: n.name,
        mobile: n.mobile,
        ...(n.email ? { email: n.email } : {}),
        roleKeys: n.roleKeys,
        profile: n.profile,
        ...(n.reportingNodeId ? { placement: { nodeId: n.reportingNodeId } } : {}),
        ...(n.territoryNodeId ? { territories: { primaryNodeId: n.territoryNodeId, additionalNodeIds: [] } } : {}),
        ...(n.teamId ? { teamId: n.teamId } : {}),
        ...(n.calendarId ? { calendarId: n.calendarId } : {}),
        reason: 'Employee import',
      },
      { actor: s.actor, listCache: s.lists, roleSource: 'IMPORT' },
    );
    s.mobiles.set(n.mobile, n.code.toLowerCase());
    return { status: 'CREATED', entityId: user.id };
  }

  private async update(
    ctx: ImportCtx,
    hctx: Ctx,
    s: State,
    userId: string,
    n: Norm,
  ): Promise<Omit<AppliedRow, 'rowNo'>> {
    const { tx } = ctx;
    if (!(await this.scope.isVisible(tx, ctx.visible, userId)))
      throw new AppError('FORBIDDEN', 'This person is outside your data scope', { reason: 'OUT_OF_SCOPE' });
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    const reason = `Employee import ${ctx.jobId}`;
    const changes: string[] = [];
    if (user.status === 'EXITED') throw new AppError('INVALID_TRANSITION', 'The person has exited', { from: 'EXITED' });
    const userData: { name?: string; email?: string | null; mobile?: string } = {};
    if (user.name !== n.name) userData.name = n.name;
    if ((user.email ?? null) !== n.email && n.email !== null) userData.email = n.email;
    if (user.mobile !== n.mobile) userData.mobile = n.mobile;
    if (Object.keys(userData).length) {
      await tx.user.update({ where: { id: userId }, data: { ...userData, version: { increment: 1 } } });
      changes.push(...Object.keys(userData));
      if (userData.mobile) s.mobiles.set(n.mobile, n.code.toLowerCase());
    }
    const p = await tx.employeeProfile.findUnique({ where: { tenantId_userId: { tenantId: ctx.tenantId, userId } } });
    const prof: Norm['profile'] = {};
    const curP: Record<string, string | null> = {
      departmentCode: p?.departmentCode ?? null,
      designationCode: p?.designationCode ?? null,
      gradeCode: p?.gradeCode ?? null,
      employmentTypeCode: p?.employmentTypeCode ?? null,
      joiningDate: p?.joiningDate ? dateToDay(p.joiningDate) : null,
    };
    for (const [k, v] of Object.entries(n.profile))
      if (v !== undefined && curP[k] !== v) Object.assign(prof, { [k]: v });
    if (Object.keys(prof).length || !p) {
      await this.employees.upsertProfile(tx, ctx.tenantId, userId, prof);
      if (Object.keys(prof).length) changes.push('profile');
    }
    if (n.territoryNodeId) {
      const cur = await tx.nodeUserAssignment.findFirst({
        where: { userId, treeKey: TERRITORY_TREE, isPrimary: true, effectiveTo: null },
      });
      if (cur?.nodeId !== n.territoryNodeId) {
        const extra = await tx.nodeUserAssignment.findMany({
          where: { userId, treeKey: TERRITORY_TREE, isPrimary: false, effectiveTo: null },
          select: { nodeId: true },
        });
        await this.employees.setTerritoriesIn(
          hctx,
          userId,
          { primaryNodeId: n.territoryNodeId, additionalNodeIds: extra.map((x) => x.nodeId) },
          ctx.today,
          reason,
          false,
        );
        changes.push('territory');
      }
    }
    if (n.reportingNodeId) {
      const cur = await tx.nodeUserAssignment.findFirst({
        where: { userId, treeKey: REPORTING_TREE, isPrimary: true, effectiveTo: null },
      });
      if (cur?.nodeId !== n.reportingNodeId) {
        if (cur) await this.employeesHierarchyTransfer(hctx, userId, n.reportingNodeId, reason);
        else await this.employeesHierarchyAssign(hctx, userId, n.reportingNodeId, reason);
        changes.push('reporting');
      }
    }
    if (n.teamId) {
      const cur = await tx.teamMembership.findFirst({
        where: {
          userId,
          isPrimary: true,
          effectiveFrom: { lte: dayToDate(ctx.today) },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(ctx.today) } }],
        },
      });
      if (cur?.teamId !== n.teamId) {
        await this.teams.applyMembers(tx, ctx.actor, n.teamId, [{ userId, isPrimary: true }], [], ctx.today);
        changes.push('team');
      }
    }
    if (n.calendarId) {
      const cur = await tx.employeeCalendar.findFirst({
        where: {
          userId,
          effectiveFrom: { lte: dayToDate(ctx.today) },
          OR: [{ effectiveTo: null }, { effectiveTo: { gte: dayToDate(ctx.today) } }],
        },
      });
      if (cur?.calendarId !== n.calendarId) {
        await this.employees.setCalendarIn(tx, ctx.actor, userId, n.calendarId, ctx.today, reason);
        changes.push('calendar');
      }
    }
    if (!changes.length) return { status: 'UNCHANGED', entityId: userId };
    await this.audit.record(tx, {
      tenantId: ctx.tenantId,
      actorUserId: ctx.actor.userId,
      action: 'employee.imported',
      entity: 'user',
      entityId: userId,
      reason,
      metadata: { jobId: ctx.jobId, changes },
    });
    return { status: 'UPDATED', entityId: userId };
  }

  private employeesHierarchyTransfer(hctx: Ctx, userId: string, nodeId: string, reason: string) {
    return this.employees.hierarchyRef.transferIn(hctx, userId, { treeKey: REPORTING_TREE, toNodeId: nodeId, reason });
  }

  private employeesHierarchyAssign(hctx: Ctx, userId: string, nodeId: string, reason: string) {
    return this.employees.hierarchyRef.assignIn(hctx, { nodeId, userId, isPrimary: true, reason });
  }
}

/** AppError → one row error (first field issue when there is one). */
function rowError(e: AppError): RowError {
  const d = e.details;
  if (Array.isArray(d) && d.length) {
    const f = d[0] as { path?: string; message?: string; code?: string; reason?: string };
    return err(f.path ?? null, f.code ?? f.reason ?? e.code, `${e.message}${f.message ? `: ${f.message}` : ''}`);
  }
  const reason = (d as { reason?: string } | null)?.reason;
  return err(null, reason ?? e.code, e.message);
}
