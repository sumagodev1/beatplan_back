import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

type Kpi = { code: string; label: string; labels: Record<string, string>; version: number };
type Card = { id: string; widget: string; title: string; labels: Record<string, string> | null };
type Template = { version: number; changed: boolean; labels: Record<string, string>; widgets: Card[] };

/** Names of KPIs and cards with the words of the organization (P11-K73). */
describeDb('Phase 11 — KPI names and card titles follow the terminology', () => {
  let h: Harness;
  let A: Awaited<ReturnType<typeof seedTestTenant>>;
  let admin: WebSession;
  let other: WebSession;

  const get = async <T>(path: string, s = admin): Promise<T> => {
    const r = await h.http().get(`/api/v1${path}`).set(s.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as T;
  };
  const patch = async <T>(path: string, body: object): Promise<T> => {
    const r = await h.http().patch(`/api/v1${path}`).set(admin.headers).send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as T;
  };
  const rename = async (terms: Record<string, object>) => {
    const { version } = await get<{ version: number }>('/admin/terminology');
    const body = { terms, version, reason: 'test' };
    const r = await h.http().put('/api/v1/admin/terminology').set(admin.headers).send(body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  };
  const kpi = async (code: string, s = admin) =>
    (await get<Kpi[]>('/admin/kpi-definitions', s)).find((k) => k.code === code)!;
  const storedLabels = async (code: string) =>
    (await h.owner.kpiDefinition.findFirstOrThrow({ where: { tenantId: A.tenantId, code } })).labels;

  beforeAll(async () => {
    h = await createHarness();
    A = await seedTestTenant(h, 'KTA');
    const B = await seedTestTenant(h, 'KTB');
    admin = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    other = await webLogin(h, B.code, B.adminEmail, DEMO_PASSWORD);
    await rename({
      visit: { en: 'Doctor Call', hi: 'मुलाकात' },
      visits: { en: 'Doctor Calls', hi: 'मुलाकातें' },
      team: { en: 'Squad' },
    });
  });
  afterAll(() => h?.close());

  it('every answer with a KPI name or a title has the word; another organization keeps its own', async () => {
    // no Marathi word was given: the organization's English one, not the platform's (P11-B225)
    const labels = { en: 'Planned doctor calls', hi: 'नियोजित मुलाकातें', mr: 'नियोजित Doctor Calls' };
    expect((await kpi('planned_visits')).labels).toEqual(labels);
    expect((await kpi('planned_visits', other)).labels.en).toBe('Planned visits');
    expect(await storedLabels('planned_visits')).toMatchObject({ en: 'Planned visits', hi: 'नियोजित विज़िट' });

    const listed = (await get<{ items: Kpi[] }>('/kpis')).items.find((k) => k.code === 'planned_visits')!;
    expect([listed.label, listed.labels]).toEqual([labels.en, labels]);

    const body = { codes: ['planned_visits'], period: { preset: 'THIS_WEEK' } };
    for (const [path, more] of [
      ['values', {}],
      ['breakdown', { by: 'DAY' }],
    ] as const) {
      const r = await h
        .http()
        .post(`/api/v1/kpis/${path}`)
        .set(admin.headers)
        .send({ ...body, ...more });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(JSON.stringify(r.body.data)).toContain(labels.en);
      expect(JSON.stringify(r.body.data)).not.toContain('Planned visits');
    }

    // the figures beside the targets still come from the engine of Phase 8
    const now = new Date();
    const month = (n: number) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + n, 1));
    const [from, to] = [month(0), new Date(month(1).getTime() - 86_400_000)];
    await h.owner.planningPeriod.deleteMany({ where: { tenantId: A.tenantId, kind: 'MONTH', startDate: from } });
    await h.owner.planningPeriod.create({
      data: { tenantId: A.tenantId, kind: 'MONTH', startDate: from, endDate: to, status: 'OPEN' },
    });
    const beside = await get<{ kpis: Kpi[] }>(
      `/admin/targets/achievement?periodKind=MONTH&date=${from.toISOString().slice(0, 10)}`,
    );
    expect(beside.kpis.find((k) => k.code === 'planned_visits')!.labels).toEqual(labels);

    const mine = await get<{ title: string; widgets: Card[] }>('/dashboards/ORG_ADMIN');
    const titles = mine.widgets.map((w) => w.title);
    expect(titles).toEqual(expect.arrayContaining(['Doctor Calls', 'Doctor Calls over time', 'Squad performance']));
    expect(titles.join()).not.toMatch(/visit|[{}]/i);
    const t = await get<Template & { catalogue: Card[] }>('/admin/dashboards/MANAGER');
    expect([t.labels.en, t.changed]).toEqual(['My squad', false]);
    expect(t.catalogue.find((c) => c.widget === 'missed_today')!.labels!.en).toBe('Missed doctor calls');
  });

  it('a form saved as it was shown stores no word; a name of the organization stays through every renaming', async () => {
    const k = await kpi('planned_visits');
    const stored = await storedLabels('planned_visits');
    const save = (version: number, labels: object) =>
      patch<Kpi>('/admin/kpi-definitions/planned_visits', { version, labels, reason: 'test' });
    const same = await save(k.version, k.labels);
    expect(same.labels).toEqual(k.labels);
    expect(await storedLabels('planned_visits')).toEqual(stored);

    const own = await save(same.version, { ...k.labels, en: 'Visits in the plan' });
    expect(own.labels).toEqual({ ...k.labels, en: 'Visits in the plan' });

    const t = await get<Template>('/admin/dashboards/ORG_ADMIN');
    const after = await patch<Template>('/admin/dashboards/ORG_ADMIN', {
      version: t.version,
      reason: 'test',
      labels: t.labels,
      widgets: t.widgets,
    });
    expect([after.changed, after.widgets]).toEqual([false, t.widgets]);

    await rename({ visits: { en: 'Trips' } });
    expect((await kpi('planned_visits')).labels).toEqual({
      en: 'Visits in the plan',
      hi: 'नियोजित Trips',
      mr: 'नियोजित Trips',
    });
    expect((await kpi('missed_visits')).labels.en).toBe('Missed trips');
    // the words that were taken back count no more
    expect((await kpi('visit_adherence_pct')).labels.en).toBe('Visit adherence %');
    const again = await get<Template>('/admin/dashboards/ORG_ADMIN');
    expect(again.widgets.find((w) => w.widget === 'kpi_row')!.labels!.en).toBe('Trips');
  });
});
