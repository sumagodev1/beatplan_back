import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { ImportRunner } from '../../src/imports/import-runner.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  login,
  seedTestTenant,
  type Session,
  webLogin,
  type WebSession,
} from '../support/harness.js';
import { readFileSync } from 'node:fs';

const openapi = JSON.parse(readFileSync(new URL('../../docs/openapi.json', import.meta.url), 'utf8')) as unknown;

/**
 * Phase 7 end-of-phase test-engineer gaps (BUILD_GUIDE M.2, PHASE7_CONTRACT §9):
 *  - FORCE RLS isolation + append-only grants for EVERY Phase 7 tenant table (table-driven, with real rows);
 *  - every Phase 7 route: 401 without a token, 403 for a web user without any Phase 7 permission;
 *  - organization B can never read / change organization A through the remaining id-routes (data re-checked);
 *  - Idempotency-Key replay on the Phase 7 create / transfer routes;
 *  - duplicate rules at the radius edge, threshold / fuzzy switch, inactive candidates ignored;
 *  - beat assignment windows in the future (?date, pull `assignments`, not-started end = cancel → tombstone);
 *  - beat_planning module switched off (admin + mobile refused, data kept, back on);
 *  - customer deactivation keeps visits whose state has no `cancel` transition (visitsKept).
 */

const api = '/api/v1';
type T = Awaited<ReturnType<typeof seedTestTenant>>;
type S = { headers: Record<string, string> };

const shift = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
/** A point `m` metres north of `lat` on the server's sphere (R = 6 371 000 m). */
const north = (lat: number, m: number) => lat + ((m / 6_371_000) * 180) / Math.PI;

const PHASE7_PATH =
  /admin\/(org-settings|org-profile|calendars|holidays|employees|teams|imports|territories|geofences|customers|beats|modules|users\/names)|mobile\/(beats|profile)/;

/** Every Phase 7 operation in the published contract (docs/openapi.json). */
function phase7Operations(): { method: string; path: string }[] {
  const out: { method: string; path: string }[] = [];
  for (const [p, item] of Object.entries((openapi as { paths: Record<string, Record<string, unknown>> }).paths)) {
    if (!PHASE7_PATH.test(p)) continue;
    // display formats (dates / currency / time zone) are readable by every signed-in web user by design (§11.9)
    if (p === '/api/v1/admin/org-settings/display') continue;
    for (const m of Object.keys(item)) {
      if (['get', 'post', 'put', 'patch', 'delete'].includes(m)) out.push({ method: m, path: p });
    }
  }
  return out;
}
const fill = (p: string) =>
  p
    .replace('{kind}', 'customer')
    .replace('{key}', 'customers')
    .replace(/\{[A-Za-z]+\}/g, () => randomUUID());

describeDb('Phase 7 test-engineer gaps', () => {
  let h: Harness;
  let A: T;
  let B: T;
  let admin: WebSession;
  let adminB: WebSession;
  let field: Session;

  const call = (m: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string, s: S, body?: object, key?: string) => {
    const r = h
      .http()
      [m](`${api}/admin${path}`)
      .set({ ...s.headers, 'Idempotency-Key': key ?? randomUUID() });
    return body === undefined ? r : r.send(body);
  };
  const get = (path: string, s: S = admin) => call('get', path, s);
  const send = (m: 'post' | 'put' | 'patch' | 'delete', path: string, body: object, s: S = admin, key?: string) =>
    call(m, path, s, body, key);
  const idle = () => h.app.get(ImportRunner).idle();
  const upload = (s: S, kind: string, csv: string, q = '') =>
    h
      .http()
      .post(`${api}/admin/imports/${kind}?fileName=a.csv${q}`)
      .set(s.headers)
      .set('Content-Type', 'text/csv')
      .send(Buffer.from(csv));
  const pull = async (dataset: string, s: Session, cursor?: string) => {
    const changes: { id: string; deleted?: boolean; record?: Record<string, unknown> }[] = [];
    let cur = cursor;
    for (let i = 0; i < 100; i++) {
      const r = (
        await h
          .http()
          .get(`${api}/mobile/sync/pull`)
          .query({ dataset, ...(cur ? { cursor: cur } : {}) })
          .set(s.headers)
          .expect(200)
      ).body.data;
      changes.push(...r.changes);
      cur = r.nextCursor;
      if (!r.hasMore) break;
    }
    return { changes, cursor: cur! };
  };
  const masterCode = async (tenantId: string, list: string) =>
    (
      await h.owner.masterValue.findFirstOrThrow({
        where: { tenantId, list: { key: list } },
        orderBy: { sortOrder: 'asc' },
      })
    ).code;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'TE7A');
    B = await seedTestTenant(h, 'TE7B');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    adminB = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    field = await login(h, A.code);
  });
  afterAll(async () => h.close());

  // ─────────────────────────── RLS for every Phase 7 table ───────────────────────────

  it('every Phase 7 tenant table holds rows of A, is invisible / unwritable from B, and history tables are append-only', async () => {
    const terr = A.nodeIds.TERRITORY!;
    // populate every table through the API (organization A)
    const cust = (
      await send('post', '/customers', {
        name: 'RLS Probe Traders',
        phone: '9440000001',
        lat: 19.97,
        lng: 73.77,
        assignedUserId: A.userId,
        contacts: [{ name: 'Owner', phone: '9440000002' }],
        reason: 'rls',
      }).expect(200)
    ).body.data;
    const reason = await masterCode(A.tenantId, 'duplicate_override_reason');
    await send('post', '/customers', {
      name: 'RLS Probe Two',
      phone: '9440000001',
      duplicateOverride: { reason, remark: 'two outlets' },
      reason: 'rls',
    }).expect(200);
    await send('post', `/customers/${cust.id}/notes`, { text: 'rls note' }).expect(200);
    const beat = (await send('post', '/beats', { name: 'RLS beat', customerIds: [cust.id], reason: 'rls' }).expect(200))
      .body.data;
    await send('post', `/beats/${beat.id}/assignments`, {
      kind: 'USER',
      targetId: A.userId,
      effectiveFrom: A.today,
      version: beat.version,
      reason: 'rls',
    }).expect(200);
    const square = {
      type: 'Polygon',
      coordinates: [
        [
          [73.7, 19.9],
          [73.9, 19.9],
          [73.9, 20.1],
          [73.7, 20.1],
          [73.7, 19.9],
        ],
      ],
    };
    const cur = (await get(`/territories/${terr.city}/boundary`).expect(200)).body.data as { version: number } | null;
    await send('put', `/territories/${terr.city}/boundary`, {
      format: 'GEOJSON',
      geometry: square,
      ...(cur ? { version: cur.version } : {}),
      reason: 'rls',
    }).expect(200);
    await send('post', '/geofences', {
      code: 'RLS-G',
      name: 'RLS fence',
      shape: 'CIRCLE',
      centerLat: 19.97,
      centerLng: 73.77,
      radiusM: 100,
      reason: 'rls',
    }).expect(200);
    const team = (await send('post', '/teams', { code: 'RLS-T', name: 'RLS team', reason: 'rls' }).expect(200)).body
      .data;
    await send('post', `/teams/${team.id}/members`, {
      add: [{ userId: A.managerId, isPrimary: false }],
      reason: 'x',
    }).expect(200);
    await send('post', `/teams/${team.id}/members`, { remove: [A.managerId], reason: 'same day' }).expect(200);
    const mods = (await get('/modules').expect(200)).body.data;
    const tgt = mods.modules.find((m: { key: string; enabled: boolean }) => m.enabled && m.key !== 'customers');
    await send('patch', `/modules/${tgt.key}`, { enabled: false, version: tgt.version, reason: 'rls' }).expect(200);
    await send('patch', `/modules/${tgt.key}`, { enabled: true, version: tgt.version + 1, reason: 'rls' }).expect(200);
    const hire = (
      await send('post', '/employees', {
        employeeCode: 'RLS-1',
        name: 'Rls Person',
        mobile: '9440000009',
        roleKeys: ['FIELD_EMPLOYEE'],
        reason: 'rls',
      }).expect(200)
    ).body.data;
    await send('post', `/employees/${hire.id}/exit`, { kind: 'DEACTIVATE', reason: 'rls', reassignments: [] }).expect(
      200,
    );
    await send('post', `/employees/${A.userId}/transfer`, { teamId: null, reassignments: [], reason: 'rls' }).expect(
      200,
    );
    const cal = (
      await send('post', '/calendars', {
        code: 'RLS-CAL',
        name: 'RLS calendar',
        weeklyOffs: [{ weekday: 7, weeks: [], halfDay: false }],
        reason: 'rls',
      }).expect(201)
    ).body.data;
    await send('post', `/calendars/${cal.id}/shifts`, {
      code: 'S1',
      name: 'Shift',
      startTime: '09:00',
      endTime: '17:00',
      reason: 'rls',
    }).expect(201);
    await send('put', `/employees/${A.managerId}/calendar`, {
      calendarId: cal.id,
      effectiveFrom: A.today,
      reason: 'rls',
    }).expect(200);
    const holidayType = await masterCode(A.tenantId, 'holiday_type');
    await send('post', '/holidays', {
      date: shift(A.today, 30),
      name: 'RLS Day',
      typeCode: holidayType,
      reason: 'x',
    }).expect(201);
    const up = await upload(admin, 'holiday', `date,name,type\n${shift(A.today, 40)},Imported Day,${holidayType}\n`);
    expect(up.status, JSON.stringify(up.body)).toBe(202);
    await idle();
    const s = (await get('/org-settings').expect(200)).body.data;
    await send('patch', '/org-settings', { distanceUnit: 'MI', version: s.version, reason: 'rls' }).expect(200);

    const populated = [
      'org_settings',
      'calendars',
      'shifts',
      'weekly_offs',
      'default_calendar_periods',
      'holidays',
      'employee_calendars',
      'import_jobs',
      'import_rows',
      'employee_profiles',
      'employee_status_history',
      'employee_transfer_history',
      'teams',
      'team_memberships',
      'team_membership_removals',
      'territory_boundaries',
      'territory_boundary_history',
      'geofences',
      'customer_contacts',
      'customer_assignments',
      'customer_history',
      'customer_notes',
      'duplicate_candidates',
      'beats',
      'beat_customers',
      'beat_assignments',
      'beat_history',
      'role_assignment_history',
      'tenant_module_settings',
    ];
    const isolatedOnly = ['export_jobs'];
    const appendOnly = [
      'employee_status_history',
      'employee_transfer_history',
      'customer_history',
      'customer_notes',
      'beat_history',
      'territory_boundary_history',
      'team_membership_removals',
      'role_assignment_history',
    ];
    const noDelete = [
      'beats',
      'beat_assignments',
      'customer_contacts',
      'customer_assignments',
      'duplicate_candidates',
      'employee_profiles',
      'teams',
      'tenant_module_settings',
      'territory_boundaries',
      'geofences',
    ];

    const empty: string[] = [];
    for (const t of populated) {
      const r = await h.owner.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id = $1::uuid`,
        A.tenantId,
      );
      if (!r[0] || r[0].n === 0) empty.push(t);
    }
    expect(empty, 'Phase 7 tables with no row for organization A after the flows').toEqual([]);

    const appDb = new pg.Client({ connectionString: h.appUrl });
    await appDb.connect();
    const inTx = async <R>(tenant: string | null, fn: () => Promise<R>): Promise<R> => {
      await appDb.query('BEGIN');
      try {
        if (tenant) await appDb.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [tenant]);
        return await fn();
      } finally {
        await appDb.query('ROLLBACK');
      }
    };
    try {
      const leaks: string[] = [];
      for (const t of [...populated, ...isolatedOnly]) {
        // B context: no A row is visible, none can be updated
        const seen = await inTx(B.tenantId, () =>
          appDb.query(`SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id = $1`, [A.tenantId]),
        );
        if (seen.rows[0].n !== 0) leaks.push(`${t}: ${seen.rows[0].n} rows of A visible to B`);
        const upd = await inTx(B.tenantId, () =>
          appDb
            .query(`UPDATE "${t}" SET tenant_id = tenant_id WHERE tenant_id = $1`, [A.tenantId])
            .then((r) => r.rowCount ?? 0)
            .catch((e: Error) => (/permission denied/.test(e.message) ? 0 : Promise.reject(e))),
        );
        if (upd !== 0) leaks.push(`${t}: B updated ${upd} rows of A`);
        // no tenant context at all: nothing visible (or refused)
        const none = await inTx(null, () =>
          appDb
            .query(`SELECT count(*)::int AS n FROM "${t}"`)
            .then((r) => r.rows[0].n as number)
            .catch(() => 0),
        );
        if (none !== 0) leaks.push(`${t}: ${none} rows visible without a tenant context`);
        // moving a row of B into A is refused (WITH CHECK)
        const move = await inTx(B.tenantId, () =>
          appDb
            .query(`UPDATE "${t}" SET tenant_id = $1 WHERE tenant_id = $2`, [A.tenantId, B.tenantId])
            .then((r) => (r.rowCount ?? 0) > 0)
            .catch(() => false),
        );
        if (move) leaks.push(`${t}: B moved its rows into A`);
      }
      expect(leaks).toEqual([]);

      const writable: string[] = [];
      for (const t of appendOnly) {
        for (const stmt of [`UPDATE "${t}" SET tenant_id = tenant_id`, `DELETE FROM "${t}"`]) {
          const ok = await inTx(A.tenantId, () =>
            appDb
              .query(stmt)
              .then(() => true)
              .catch((e: Error) => !/permission denied|immutable|append/i.test(e.message)),
          );
          if (ok) writable.push(`${t}: ${stmt.split(' ')[0]}`);
        }
      }
      for (const t of noDelete) {
        const ok = await inTx(A.tenantId, () =>
          appDb
            .query(`DELETE FROM "${t}" WHERE false`)
            .then(() => true)
            .catch((e: Error) => !/permission denied/.test(e.message)),
        );
        if (ok) writable.push(`${t}: DELETE`);
      }
      expect(writable, 'append-only / no-delete tables the API role can still change').toEqual([]);
    } finally {
      await appDb.end();
    }
  });

  // ─────────────────────────── every route: auth + permission ───────────────────────────

  it('every Phase 7 route answers 401 without a token', async () => {
    const ops = phase7Operations();
    expect(ops.length).toBeGreaterThan(70);
    const wrong: string[] = [];
    for (const { method, path } of ops) {
      const r = await h
        .http()
        [method as 'get'](fill(path))
        .set({ 'X-App-Platform': 'web', 'Content-Type': 'text/csv' })
        .send(method === 'get' ? undefined : 'a,b\n1,2\n');
      if (r.status !== 401) wrong.push(`${method.toUpperCase()} ${path} → ${r.status}`);
    }
    expect(wrong).toEqual([]);
  });

  it('every Phase 7 admin route answers 403 to a web user without any Phase 7 permission', async () => {
    const C = await seedTestTenant(h, 'TE7C');
    const adminC = await webLogin(h, C.code, C.adminEmail, DEMO_PASSWORD);
    const role = (
      await send(
        'post',
        '/roles',
        { key: 'AUDIT_ONLY', name: 'Audit only', dataScope: 'ORG', permissionKeys: ['audit.log.view'], reason: 'x' },
        adminC,
      ).expect(200)
    ).body.data;
    await send(
      'post',
      `/roles/${role.id}/confirm-channel`,
      { channel: role.calculatedChannel, reason: 'x', version: role.version },
      adminC,
    ).expect(200);
    const u = (await get(`/users/${C.managerId}`, adminC).expect(200)).body.data;
    const put = await send(
      'put',
      `/users/${C.managerId}/roles`,
      { roleIds: [role.id], reason: 'x', version: u.version },
      adminC,
    );
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const auditor = await webLogin(h, C.code, '9876543211');
    const wrong: string[] = [];
    for (const { method, path } of phase7Operations().filter((o) => o.path.includes('/admin/'))) {
      const isUpload = method === 'post' && path.endsWith('/imports/{kind}');
      const req = h
        .http()
        [method as 'get'](fill(path))
        .set({ ...auditor.headers, 'Idempotency-Key': randomUUID() });
      const r = isUpload
        ? await req.set('Content-Type', 'text/csv').send(Buffer.from('customer_code,name\nX,Y\n'))
        : method === 'get'
          ? await req
          : await req.send({ reason: 'x', version: 1 });
      if (r.status !== 403) wrong.push(`${method.toUpperCase()} ${path} → ${r.status} ${r.body?.error?.code ?? ''}`);
    }
    expect(wrong).toEqual([]);
  });

  // ─────────────────────────── A vs B: remaining id-routes ───────────────────────────

  it('organization B cannot read or change A through the remaining Phase 7 id-routes (A data unchanged)', async () => {
    const terr = A.nodeIds.TERRITORY!;
    const c = (
      await send('post', '/customers', {
        name: 'Cross Org Mart',
        phone: '9440001001',
        assignedUserId: A.userId,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const reason = await masterCode(A.tenantId, 'duplicate_override_reason');
    const dupCust = (
      await send('post', '/customers', {
        name: 'Cross Org Mart 2',
        phone: '9440001001',
        duplicateOverride: { reason },
        reason: 'x',
      }).expect(200)
    ).body.data;
    const review = (await get(`/customers/duplicates?customerId=${dupCust.id}`).expect(200)).body.data[0];
    expect(review).toBeDefined();
    const note = (await send('post', `/customers/${c.id}/notes`, { text: 'A only' }).expect(200)).body.data;
    const beat = (await send('post', '/beats', { name: 'Cross beat', customerIds: [c.id], reason: 'x' }).expect(200))
      .body.data;
    const asg = (
      await send('post', `/beats/${beat.id}/assignments`, {
        kind: 'USER',
        targetId: A.userId,
        effectiveFrom: A.today,
        version: beat.version,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const asgId = asg.assignees[0].id as string;
    const team = (await send('post', '/teams', { code: 'XO-T', name: 'Cross team', reason: 'x' }).expect(200)).body
      .data;
    const cal = (await get('/calendars').expect(200)).body.data[0];
    const shiftId = (cal.shifts?.[0]?.id ?? null) as string | null;
    const htype = await masterCode(A.tenantId, 'holiday_type');
    const hol = (
      await send('post', '/holidays', { date: shift(A.today, 50), name: 'A Day', typeCode: htype, reason: 'x' }).expect(
        201,
      )
    ).body.data;
    const gf = (
      await send('post', '/geofences', {
        code: 'XO-G',
        name: 'Cross fence',
        shape: 'CIRCLE',
        centerLat: 19.9,
        centerLng: 73.7,
        radiusM: 200,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const up = await upload(admin, 'holiday', `date,name,type\n${shift(A.today, 60)},A Import,${htype}\n`);
    const jobId = up.body.data.id as string;
    await idle();

    const verifyBody = { decision: 'APPROVE' };
    const probes: [string, string, object?][] = [
      ['get', `/employees/${A.userId}/role-history`],
      ['get', `/employees/${A.userId}/as-of?date=${A.today}`],
      ['get', `/employees/${A.userId}/territories`],
      ['put', `/employees/${A.userId}/territories`, { primaryNodeId: null, additionalNodeIds: [], reason: 'x' }],
      ['patch', `/employees/${A.userId}`, { name: 'Hacked', version: 1, reason: 'x' }],
      ['post', `/employees/${A.userId}/transfer`, { teamId: null, reassignments: [], reason: 'x' }],
      ['post', `/employees/${A.userId}/exit/preview`, { kind: 'EXIT', reassignments: [], reason: 'x' }],
      ['put', `/employees/${A.userId}/calendar`, { calendarId: null, effectiveFrom: A.today, reason: 'x' }],
      ['get', `/customers/${c.id}/notes`],
      ['post', `/customers/${c.id}/notes`, { text: 'B was here' }],
      ['post', `/customers/${c.id}/deactivate/preview`, {}],
      ['post', `/customers/${c.id}/deactivate`, { version: c.version, reason: 'x' }],
      ['post', `/customers/${c.id}/activate`, { version: c.version, reason: 'x' }],
      ['post', `/customers/${c.id}/verify`, verifyBody],
      ['post', '/customers/reassign', { customerIds: [c.id], assignedUserId: null, reason: 'x' }],
      ['post', `/customers/duplicates/${review.id}/resolve`, { resolution: 'NOT_DUPLICATE', reason: 'x' }],
      ['get', `/beats/${beat.id}/history`],
      ['post', `/beats/${beat.id}/impact`, { op: 'DEACTIVATE' }],
      ['patch', `/beats/${beat.id}`, { name: 'Hacked', version: asg.version, reason: 'x' }],
      [
        'put',
        `/beats/${beat.id}/customers`,
        { customerIds: [], version: asg.version, reason: 'x', confirmImpact: true },
      ],
      [
        'post',
        `/beats/${beat.id}/assignments`,
        { kind: 'USER', targetId: B.userId, effectiveFrom: A.today, version: asg.version, reason: 'x' },
      ],
      [
        'post',
        `/beats/${beat.id}/assignments/${asgId}/end`,
        { version: asg.version, reason: 'x', confirmImpact: true },
      ],
      ['patch', `/teams/${team.id}`, { name: 'Hacked', version: team.version, reason: 'x' }],
      ['get', `/teams/${team.id}/members`],
      ['post', `/teams/${team.id}/members`, { add: [{ userId: B.userId, isPrimary: false }], reason: 'x' }],
      ['get', `/calendars/${cal.id}/days?from=${A.today}&to=${A.today}`],
      ['patch', `/calendars/${cal.id}`, { name: 'Hacked', version: cal.version, reason: 'x' }],
      ['put', `/calendars/${cal.id}/weekly-offs`, { items: [], version: cal.version, reason: 'x' }],
      [
        'post',
        `/calendars/${cal.id}/shifts`,
        { code: 'X', name: 'X', startTime: '09:00', endTime: '10:00', reason: 'x' },
      ],
      ['delete', `/calendars/${cal.id}`, { version: cal.version, reason: 'x' }],
      ...(shiftId
        ? ([['patch', `/calendars/${cal.id}/shifts/${shiftId}`, { name: 'Hacked', version: 1, reason: 'x' }]] as [
            string,
            string,
            object,
          ][])
        : []),
      ['patch', `/holidays/${hol.id}`, { name: 'Hacked', version: hol.version, reason: 'x' }],
      ['delete', `/holidays/${hol.id}`, { version: hol.version, reason: 'x' }],
      ['patch', `/geofences/${gf.id}`, { name: 'Hacked', version: gf.version, reason: 'x' }],
      ['delete', `/geofences/${gf.id}`, { version: gf.version, reason: 'x' }],
      ['get', `/territories/${terr.city}/boundary`],
      [
        'put',
        `/territories/${terr.city}/boundary`,
        {
          format: 'GEOJSON',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [1, 1],
                [2, 1],
                [2, 2],
                [1, 1],
              ],
            ],
          },
          reason: 'x',
        },
      ],
      ['delete', `/territories/${terr.city}/boundary`, { version: 1, reason: 'x' }],
      ['post', `/imports/${jobId}/cancel`, {}],
    ];
    const crossed: string[] = [];
    for (const [m, path, body] of probes) {
      const r = await call(m as 'get', path, adminB, body);
      if (![400, 403, 404].includes(r.status)) crossed.push(`${m.toUpperCase()} ${path} → ${r.status}`);
    }
    expect(crossed).toEqual([]);
    // correction/resolve: B gets the same answer for A's employee as for an id that exists nowhere (no oracle);
    // the status itself is TE7-2 below
    const cr = (id: string) =>
      call('post', `/employees/${id}/correction/resolve`, adminB, { resolution: 'x', reason: 'x' });
    expect((await cr(A.userId)).status).toBe((await cr(randomUUID())).status);

    // A's data is untouched
    const after = (await get(`/customers/${c.id}`).expect(200)).body.data;
    expect(after).toMatchObject({ version: c.version, name: 'Cross Org Mart', active: true });
    expect((await get(`/customers/${c.id}/notes`).expect(200)).body.data.map((n: { id: string }) => n.id)).toEqual([
      note.id,
    ]);
    expect((await get(`/customers/duplicates?customerId=${dupCust.id}`).expect(200)).body.data[0].status).toBe('OPEN');
    const b2 = (await get(`/beats/${beat.id}`).expect(200)).body.data;
    expect(b2).toMatchObject({ version: asg.version, name: 'Cross beat' });
    expect(b2.assignees.map((x: { targetId: string }) => x.targetId)).toEqual([A.userId]);
    expect((await get(`/teams/${team.id}`).expect(200)).body.data).toMatchObject({
      version: team.version,
      memberCount: 0,
    });
    expect((await get(`/geofences/${gf.id}`).expect(200)).body.data.version).toBe(gf.version);
    expect((await get(`/imports/${jobId}`).expect(200)).body.data.status).toBe('PREVIEW_READY');
    const emp = (await get(`/employees/${A.userId}`).expect(200)).body.data;
    expect(emp.name).not.toBe('Hacked');
    const hols = (await get(`/holidays?from=${shift(A.today, 49)}&to=${shift(A.today, 51)}`).expect(200)).body.data;
    expect(hols.map((x: { name: string }) => x.name)).toEqual(['A Day']);
  });

  // TE7-2 (fixed): ORG-scope ScopeService.isVisible checks that the user exists in the organization, so
  // correction/resolve with an unknown / other-organization id is 404 (was 409 INVALID_TRANSITION).
  it('TE7-2: correction/resolve on an unknown or other-organization employee is 404', async () => {
    const r1 = await call('post', `/employees/${randomUUID()}/correction/resolve`, admin, {
      resolution: 'x',
      reason: 'x',
    });
    expect(r1.status).toBe(404);
    const r2 = await call('post', `/employees/${A.userId}/correction/resolve`, adminB, {
      resolution: 'x',
      reason: 'x',
    });
    expect(r2.status).toBe(404);
  });

  // ─────────────────────────── idempotency ───────────────────────────

  it('Idempotency-Key: a replayed customer / beat / employee create or transfer runs once; a reused key with another body is refused', async () => {
    const k1 = randomUUID();
    const body = { name: 'Idem Kirana', phone: '9440002001', assignedUserId: A.userId, reason: 'x' };
    const r1 = (await send('post', '/customers', body, admin, k1).expect(200)).body.data;
    const r2 = (await send('post', '/customers', body, admin, k1).expect(200)).body.data;
    expect(r2.id).toBe(r1.id);
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, name: 'Idem Kirana' } })).toBe(1);
    const other = await send('post', '/customers', { ...body, name: 'Idem Other' }, admin, k1);
    expect(other.status).toBe(409);
    expect(await h.owner.customer.count({ where: { tenantId: A.tenantId, name: 'Idem Other' } })).toBe(0);

    const k2 = randomUUID();
    const bb = { name: 'Idem beat', customerIds: [r1.id], reason: 'x' };
    const b1 = (await send('post', '/beats', bb, admin, k2).expect(200)).body.data;
    const b2 = (await send('post', '/beats', bb, admin, k2).expect(200)).body.data;
    expect(b2.id).toBe(b1.id);
    expect(await h.owner.beat.count({ where: { tenantId: A.tenantId, name: 'Idem beat' } })).toBe(1);
    const k2a = randomUUID();
    const ab = { kind: 'USER', targetId: A.userId, effectiveFrom: A.today, version: b1.version, reason: 'x' };
    await send('post', `/beats/${b1.id}/assignments`, ab, admin, k2a).expect(200);
    await send('post', `/beats/${b1.id}/assignments`, ab, admin, k2a).expect(200);
    expect(await h.owner.beatAssignment.count({ where: { beatId: b1.id } })).toBe(1);

    const k3 = randomUUID();
    const eb = {
      employeeCode: 'IDEM-1',
      name: 'Idem Person',
      mobile: '9440002009',
      roleKeys: ['FIELD_EMPLOYEE'],
      reason: 'x',
    };
    const e1 = (await send('post', '/employees', eb, admin, k3).expect(200)).body.data;
    const e2 = (await send('post', '/employees', eb, admin, k3).expect(200)).body.data;
    expect(e2.id).toBe(e1.id);
    expect(await h.owner.user.count({ where: { tenantId: A.tenantId, employeeCode: 'IDEM-1' } })).toBe(1);

    const team = (await send('post', '/teams', { code: 'IDEM-T', name: 'Idem team', reason: 'x' }).expect(200)).body
      .data;
    const k4 = randomUUID();
    const tb = { teamId: team.id, reassignments: [], reason: 'Idem transfer' };
    const t1 = (await send('post', `/employees/${e1.id}/transfer`, tb, admin, k4).expect(200)).body.data;
    const t2 = (await send('post', `/employees/${e1.id}/transfer`, tb, admin, k4).expect(200)).body.data;
    expect(t2.historyId).toBe(t1.historyId);
    expect(await h.owner.employeeTransferHistory.count({ where: { userId: e1.id } })).toBe(1);
    // transfer never touches roles (§11.9.1)
    const roles = (await get(`/employees/${e1.id}/role-history`).expect(200)).body.data;
    expect(roles).toHaveLength(1);
    expect(roles[0]).toMatchObject({ key: 'FIELD_EMPLOYEE', validTo: null, source: 'USER_CREATE' });
  });

  // ─────────────────────────── duplicate rules ───────────────────────────

  it('duplicates: radius edge (199.99 m flagged, 200.01 m not), inactive candidates ignored, threshold and fuzzy switch from module settings', async () => {
    const D = await seedTestTenant(h, 'TE7D');
    const ad = await webLogin(h, D.code, D.adminEmail, DEMO_PASSWORD);
    const mk = (b: object) => send('post', '/customers', { reason: 'x', ...b }, ad);
    const base = (await mk({ name: 'Shree Ganesh Traders', lat: 19.95, lng: 73.75 }).expect(200)).body.data;
    const inside = await mk({ name: 'Shree Ganesh Traders', lat: north(19.95, 199.99), lng: 73.75 }).expect(409);
    expect(inside.body.error.details.candidates[0]).toMatchObject({
      id: base.id,
      matchedOn: ['name'],
      outOfScope: false,
    });
    await mk({ name: 'Shree Ganesh Traders', lat: north(19.95, 200.01), lng: 73.75 }).expect(200);

    // an inactive customer never flags (exact phone)
    const gone = (await mk({ name: 'Om Sai Kirana', phone: '9555500002' }).expect(200)).body.data;
    await mk({ name: 'Other Shop', phone: '95555 00002' }).expect(409);
    await send('post', `/customers/${gone.id}/deactivate`, { version: gone.version, reason: 'closed' }, ad).expect(200);
    await mk({ name: 'Other Shop', phone: '9555500002' }).expect(200);

    // threshold raised → a near-identical name nearby no longer flags; fuzzy off → identical name nearby passes too
    const m0 = (await get('/modules', ad).expect(200)).body.data;
    const cm = m0.modules.find((m: { key: string }) => m.key === 'customers');
    const set = async (customer: object) => {
      const cur = (await get('/modules', ad).expect(200)).body.data;
      const mod = cur.modules.find((m: { key: string }) => m.key === 'customers');
      return send(
        'patch',
        '/modules/customers',
        { settings: { customer }, policyVersion: cur.policyVersion, version: mod.version, reason: 'x' },
        ad,
      ).expect(200);
    };
    expect(cm.enabled).toBe(true);
    const near = { lat: north(19.95, 50), lng: 73.75 };
    await mk({ name: 'Shree Ganesh Trader', ...near }).expect(409);
    await set({ duplicateNameThreshold: 0.99 });
    await mk({ name: 'Shree Ganesh Trader', ...near }).expect(200);
    await set({ fuzzyNameMatch: false });
    await mk({ name: 'Shree Ganesh Traders', ...near }).expect(200);
    const rules = (await send('post', '/customers/duplicates/check', { name: 'x' }, ad).expect(200)).body.data.rules;
    expect(rules).toMatchObject({ nameThreshold: 0.99, fuzzyName: false });
    // exact rules are unaffected by the fuzzy switch
    const ph = (await mk({ name: 'Phone Base', phone: '9555500077' }).expect(200)).body.data;
    const again = await mk({ name: 'Unrelated', phone: '9555500077' }).expect(409);
    expect(again.body.error.details.candidates[0]).toMatchObject({ id: ph.id, matchedOn: ['phone'] });
    // tax ID is matched case-insensitively
    const tx = (await mk({ name: 'Tax Base', taxId: '27AAAPL1234C1ZV' }).expect(200)).body.data;
    const t2 = await mk({ name: 'Tax Other', taxId: '27aaapl1234c1zv' }).expect(409);
    expect(t2.body.error.details.candidates[0]).toMatchObject({ id: tx.id, matchedOn: ['taxId'] });
  });

  // ─────────────────────────── beat assignment windows ───────────────────────────

  it('beat windows: a future assignment is offline-visible with its dates, ?date answers by day, ending it before start cancels it → tombstone', async () => {
    const c = (
      await send('post', '/customers', { name: 'Window Stores', assignedUserId: A.userId, reason: 'x' }).expect(200)
    ).body.data;
    const beat = (await send('post', '/beats', { name: 'Future beat', customerIds: [c.id], reason: 'x' }).expect(200))
      .body.data;
    const from = shift(A.today, 7);
    const to = shift(A.today, 10);
    const a = (
      await send('post', `/beats/${beat.id}/assignments`, {
        kind: 'USER',
        targetId: A.userId,
        effectiveFrom: from,
        effectiveTo: to,
        version: beat.version,
        reason: 'next week',
      }).expect(200)
    ).body.data;
    const onDay = async (d?: string): Promise<Record<string, unknown> | undefined> =>
      (
        (
          await h
            .http()
            .get(`${api}/mobile/beats${d ? `?date=${d}` : ''}`)
            .set(field.headers)
            .expect(200)
        ).body.data as Record<string, unknown>[]
      ).find((x) => x.id === beat.id);
    expect(await onDay()).toBeUndefined();
    expect(await onDay(shift(A.today, 6))).toBeUndefined();
    const mid = await onDay(shift(A.today, 8));
    expect(mid).toBeDefined();
    expect(mid!.assignment).toMatchObject({ effectiveFrom: from, effectiveTo: to, via: 'EMPLOYEE' });
    expect(mid!.customerIds).toEqual([c.id]);
    expect(await onDay(shift(A.today, 11))).toBeUndefined();

    const first = await pull('beats', field);
    const rec = first.changes.find((x) => x.id === beat.id);
    expect(rec?.deleted ?? false).toBe(false);
    expect(rec!.record).toMatchObject({
      assignments: [{ effectiveFrom: from, effectiveTo: to, via: 'EMPLOYEE' }],
      assignment: { effectiveFrom: from, effectiveTo: to },
      effectiveFrom: from,
    });

    // ending a not-started assignment cancels it (effectiveTo = start − 1) and the phone gets a tombstone
    const asgId = a.assignees[0].id as string;
    const ended = (
      await send('post', `/beats/${beat.id}/assignments/${asgId}/end`, {
        version: a.version,
        reason: 'plan changed',
        confirmImpact: true,
      }).expect(200)
    ).body.data;
    const hist = (await get(`/beats/${beat.id}`).expect(200)).body.data.assignmentHistory;
    expect(hist.find((x: { id: string }) => x.id === asgId)).toMatchObject({ effectiveTo: shift(from, -1) });
    const delta = await pull('beats', field, first.cursor);
    expect(delta.changes.find((x) => x.id === beat.id)).toMatchObject({ deleted: true });
    expect(await onDay(shift(A.today, 8))).toBeUndefined();
    expect(ended.version).toBe(a.version + 1);
  });

  // TE7-1 (fixed): a cancelled future assignment (effectiveTo = effectiveFrom − 1) counts as ended, so ending it again
  // is 409 details.reason = 'ENDED' (contract §11.6): no version bump, no second UNASSIGNED history row.
  it('TE7-1: ending an already cancelled (not-started) beat assignment again is 409 ENDED, no new history', async () => {
    const beat = (await send('post', '/beats', { name: 'Cancel twice', reason: 'x' }).expect(200)).body.data;
    const a = (
      await send('post', `/beats/${beat.id}/assignments`, {
        kind: 'USER',
        targetId: A.userId,
        effectiveFrom: shift(A.today, 7),
        version: beat.version,
        reason: 'x',
      }).expect(200)
    ).body.data;
    const asgId = a.assignees[0].id as string;
    const ended = (
      await send('post', `/beats/${beat.id}/assignments/${asgId}/end`, { version: a.version, reason: 'cancel' }).expect(
        200,
      )
    ).body.data;
    const rows = await h.owner.beatHistory.count({ where: { beatId: beat.id, action: 'UNASSIGNED' } });
    const again = await send('post', `/beats/${beat.id}/assignments/${asgId}/end`, {
      version: ended.version,
      reason: 'again',
    });
    expect(await h.owner.beatHistory.count({ where: { beatId: beat.id, action: 'UNASSIGNED' } })).toBe(rows);
    expect(again.status).toBe(409);
    expect(again.body.error.details.reason).toBe('ENDED');
  });

  // ─────────────────────────── module switch-off: beat_planning ───────────────────────────

  it('beat_planning switched off: admin + phone refused with MODULE_NOT_ENABLED, bootstrap drops it, beats kept; on again restores', async () => {
    const E = await seedTestTenant(h, 'TE7E');
    const ae = await webLogin(h, E.code, E.adminEmail, DEMO_PASSWORD);
    const fe = await login(h, E.code);
    const b = (
      await send('post', '/beats', { name: 'Kept beat', customerIds: [E.customerIds[0]], reason: 'x' }, ae).expect(200)
    ).body.data;
    await send(
      'post',
      `/beats/${b.id}/assignments`,
      { kind: 'USER', targetId: E.userId, effectiveFrom: E.today, version: b.version, reason: 'x' },
      ae,
    ).expect(200);
    const mods = (await get('/modules', ae).expect(200)).body.data;
    const bp = mods.modules.find((m: { key: string }) => m.key === 'beat_planning');
    expect(bp).toMatchObject({ inSubscription: true, enabled: true });
    expect(bp.settings.sections).toEqual(['beat', 'planning']);
    await send(
      'patch',
      '/modules/beat_planning',
      { enabled: false, version: bp.version, reason: 'Pause beats' },
      ae,
    ).expect(200);

    const admin403 = await get('/beats', ae).expect(403);
    expect(admin403.body.error.code).toBe('MODULE_NOT_ENABLED');
    expect((await get(`/beats/${b.id}`, ae).expect(403)).body.error.code).toBe('MODULE_NOT_ENABLED');
    expect((await upload(ae, 'beat', 'beat_code,customer_code\nB1,C1\n')).status).toBe(403);
    const m403 = await h.http().get(`${api}/mobile/beats`).set(fe.headers).expect(403);
    expect(m403.body.error.code).toBe('MODULE_NOT_ENABLED');
    const p403 = await h.http().get(`${api}/mobile/sync/pull`).query({ dataset: 'beats' }).set(fe.headers).expect(403);
    expect(p403.body.error.code).toBe('MODULE_NOT_ENABLED');
    const boot = (await h.http().get(`${api}/mobile/bootstrap`).set(fe.headers).expect(200)).body.data;
    expect(boot.modules).not.toContain('beat_planning');
    // customers stay available (another module) and the beats are kept
    await get('/customers', ae).expect(200);
    expect(await h.owner.beat.count({ where: { tenantId: E.tenantId, id: b.id, deletedAt: null } })).toBe(1);
    expect(await h.owner.beatAssignment.count({ where: { beatId: b.id } })).toBe(1);

    await send(
      'patch',
      '/modules/beat_planning',
      { enabled: true, version: bp.version + 1, reason: 'Back' },
      ae,
    ).expect(200);
    expect((await get(`/beats/${b.id}`, ae).expect(200)).body.data.assignees).toHaveLength(1);
    const mine = (await h.http().get(`${api}/mobile/beats`).set(fe.headers).expect(200)).body.data;
    expect(mine.map((x: { id: string }) => x.id)).toContain(b.id);
    // the other organization never saw the switch
    const bm = (await get('/modules', adminB).expect(200)).body.data.modules.find(
      (m: { key: string }) => m.key === 'beat_planning',
    );
    expect(bm).toMatchObject({ enabled: true, version: 0 });
  });

  // ─────────────────────────── deactivation: kept visits ───────────────────────────

  it('deactivation cancels OPEN visits that have a cancel transition (incl. RESCHEDULE_REQUESTED) and keeps UNPLANNED ones (visitsKept)', async () => {
    const c = (
      await send('post', '/customers', { name: 'Kept Visit Co', assignedUserId: A.userId, reason: 'x' }).expect(200)
    ).body.data;
    const mk = (status: string, day: string) =>
      h.owner.visit.create({
        data: {
          id: randomUUID(),
          tenantId: A.tenantId,
          customerId: c.id,
          userId: A.userId,
          plannedDate: new Date(`${day}T00:00:00.000Z`),
          status,
        },
      });
    const planned = await mk('PLANNED', shift(A.today, 1));
    const resched = await mk('RESCHEDULE_REQUESTED', shift(A.today, 2));
    const unplanned = await mk('UNPLANNED', A.today);
    const pv = (await send('post', `/customers/${c.id}/deactivate/preview`, {}).expect(200)).body.data;
    expect(pv).toMatchObject({ futureVisits: 3, cancellableVisits: 2 });
    const r = (
      await send('post', `/customers/${c.id}/deactivate`, { version: c.version, reason: 'Moved away' }).expect(200)
    ).body.data;
    expect(r.effects).toEqual({ visitsCancelled: 2, visitsKept: 1, beatsUpdated: 0 });
    const st = async (id: string) => (await h.owner.visit.findUniqueOrThrow({ where: { id } })).status;
    expect(await st(planned.id)).toBe('CANCELLED');
    expect(await st(resched.id)).toBe('CANCELLED');
    expect(await st(unplanned.id)).toBe('UNPLANNED');
    const cancelled = await h.owner.visit.findUniqueOrThrow({ where: { id: resched.id } });
    expect(cancelled.version).toBeGreaterThan(1);
    const audit = await h.owner.auditLog.findFirstOrThrow({
      where: { tenantId: A.tenantId, action: 'visit.cancel', entityId: resched.id },
    });
    expect(audit.reason).toBe('Customer deactivated: Moved away');
    // a second deactivation is refused / a no-op, never cancels again
    const twice = await send('post', `/customers/${c.id}/deactivate`, { version: r.version, reason: 'again' });
    expect([200, 409]).toContain(twice.status);
    if (twice.status === 200) expect(twice.body.data.effects.visitsCancelled).toBe(0);
  });
});
