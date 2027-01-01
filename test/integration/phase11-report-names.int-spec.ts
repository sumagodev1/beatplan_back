import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { ExportRunner } from '../../src/insights/exports/export-runner.js';
import { RPT, rptFix } from '../fixtures/rpt-fix.js';
import { createHarness, describeDb, type Harness, type WebSession } from '../support/harness.js';
import { readPdf } from '../support/pdf.js';

const WORDS: Record<string, { en: string; hi: string; mr: string }> = {
  customer: { en: 'Outlet', hi: 'दुकान', mr: 'दुकान' },
  employee: { en: 'Field Officer', hi: 'अधिकारी', mr: 'अधिकारी' },
  visits: { en: 'Doctor Calls', hi: 'मुलाकातें', mr: 'फेऱ्या' },
  beat: { en: 'Route', hi: 'रूट', mr: 'मार्ग' },
  task: { en: 'Job', hi: 'जॉब', mr: 'जॉब' },
  claims: { en: 'Bills', hi: 'बिल', mr: 'बिले' },
};
const NAMES: Record<string, { en: string; hi: string; mr: string }> = {
  'RPT-05': { en: 'Field Officer Activity', hi: 'अधिकारी गतिविधि', mr: 'अधिकारी कामकाज' },
  'RPT-08': { en: 'Route Plan Adherence', hi: 'रूट प्लान पालन', mr: 'मार्ग प्लॅन पालन' },
  'RPT-09': {
    en: 'Planned vs Actual Doctor Calls',
    hi: 'नियोजित बनाम वास्तविक मुलाकातें',
    mr: 'नियोजित विरुद्ध प्रत्यक्ष फेऱ्या',
  },
  'RPT-10': { en: 'Outlet Coverage', hi: 'दुकान कवरेज', mr: 'दुकान कव्हरेज' },
  'RPT-11': { en: 'Missed Doctor Calls', hi: 'छूटा हुआ काम (मुलाकातें)', mr: 'चुकलेले काम (फेऱ्या)' },
  'RPT-15': { en: 'Job Completion', hi: 'जॉब पूर्णता', mr: 'जॉब पूर्णता' },
  'RPT-24': { en: 'Bills', hi: 'बिल', mr: 'बिले' },
  // a word nobody renamed: the name as it was delivered
  'RPT-01': { en: 'Daily Attendance', hi: 'दैनिक उपस्थिति', mr: 'दैनंदिन उपस्थिती' },
  'RPT-16': { en: 'Team Performance', hi: 'टीम प्रदर्शन', mr: 'संघ कामगिरी' },
};
const LANGUAGES = ['en', 'hi', 'mr'] as const;
type Named = { code: string; title: string };

/** P11-K73 for reports: the word an organization chose stands inside the name of a report, wherever the name is shown. */
describeDb('Phase 11 — names of reports with the words of the organization', () => {
  let h: Harness;
  let org: Awaited<ReturnType<typeof rptFix>>;
  let admin: WebSession;

  beforeAll(async () => {
    h = await createHarness({
      EXPORT_WORKERS: '0',
      EXPORT_SPOOL_DIR: mkdtempSync(path.join(tmpdir(), 'beatplan-report-names-')),
    });
    org = await rptFix(h, 'RPN');
    admin = await org.start();
    // the fixture comes with words of its own
    await h.owner.tenantTerminology.deleteMany({ where: { tenantId: org.tenantId } });
    for (const [key, labels] of Object.entries(WORDS))
      await h.owner.tenantTerminology.create({ data: { tenantId: org.tenantId, key, labels } });
  }, 240_000);
  afterAll(async () => {
    await h.close();
  });

  const get = async <T>(p: string) => {
    const r = await h.http().get(`/api/v1${p}`).set(admin.headers);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.data as T;
  };
  const post = (p: string, body: object = {}) =>
    h
      .http()
      .post(`/api/v1${p}`)
      .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
      .send(body);
  const speak = (language: string | null) =>
    h.owner.user.updateMany({ where: { tenantId: org.tenantId, email: org.f.T.adminEmail }, data: { language } });
  const ours = (list: Named[]) =>
    Object.fromEntries(list.filter((x) => NAMES[x.code]).map((x) => [x.code, x.title] as const));
  const expected = (l: (typeof LANGUAGES)[number]) =>
    Object.fromEntries(Object.entries(NAMES).map(([code, n]) => [code, n[l]]));
  const filters = { period: { from: RPT.from, to: RPT.to } };

  it('list, settings, page and run, in three languages; no braces anywhere', async () => {
    try {
      for (const l of LANGUAGES) {
        await speak(l);
        const list = await get<{ reports: Named[] }>('/reports');
        expect(JSON.stringify(list), l).not.toMatch(/\{\{/);
        expect(ours(list.reports), l).toEqual(expected(l));
        expect(ours(await get<Named[]>('/admin/reports')), l).toEqual(expected(l));
        for (const code of ['RPT-05', 'RPT-10', 'RPT-15']) {
          expect((await get<Named>(`/reports/${code}`)).title, `${l} ${code}`).toBe(NAMES[code]![l]);
          const r = await post(`/reports/${code}/run`, { filters });
          expect(r.status, JSON.stringify(r.body)).toBe(200);
          expect((r.body.data as Named).title, `${l} ${code}`).toBe(NAMES[code]![l]);
        }
      }
    } finally {
      await speak(null);
    }
  });

  it('files: name, heading, export list and notice, in the language of the file', async () => {
    const made: { id: string; format: string; l: (typeof LANGUAGES)[number] }[] = [];
    for (const l of LANGUAGES)
      for (const format of ['CSV', 'XLSX', 'PDF']) {
        const r = await post('/reports/exports', { source: { report: 'RPT-05' }, filters, format, locale: l });
        expect(r.status, JSON.stringify(r.body)).toBe(202);
        made.push({ id: (r.body.data as { id: string }).id, format, l });
      }
    await h.app.get(ExportRunner).drain();
    const listed = await get<{ id: string; title: string }[]>('/reports/exports');
    for (const { id, format, l } of made) {
      const name = NAMES['RPT-05']![l];
      const at = `${format} ${l}`;
      const job = await get<{ status: string; title: string; fileName: string }>(`/reports/exports/${id}`);
      expect([job.status, job.title], at).toEqual(['READY', name]);
      expect(job.fileName.startsWith(`${name} `), job.fileName).toBe(true);
      expect(listed.find((x) => x.id === id)?.title, at).toBe(name);
      const notices = await h.owner.outboxEvent.findMany({ where: { aggregateType: 'export_job', aggregateId: id } });
      expect(
        notices.map((n) => (n.payload as { data: { report: string } }).data.report),
        at,
      ).toEqual([name]);
      if (format === 'CSV') continue; // a CSV has its name only in the name of the file
      const link = (await post(`/reports/exports/${id}/download`).expect(200)).body.data.url as string;
      const file = (
        await h
          .http()
          .get(new URL(link, 'http://x').pathname)
          .buffer(true)
          .parse((res, done) => {
            const parts: Buffer[] = [];
            res.on('data', (c: Buffer) => parts.push(c));
            res.on('end', () => done(null, Buffer.concat(parts)));
          })
          .expect(200)
      ).body as Buffer;
      if (format === 'XLSX') {
        const all = Object.entries(unzipSync(file)).filter(([n]) => n.endsWith('.xml'));
        expect(all.map(([, x]) => strFromU8(x)).join('\n'), at).toContain(`>${name}<`);
        expect(strFromU8(unzipSync(file)['xl/workbook.xml']!), at).toContain(`name="${name}"`);
      } else if (l === 'en')
        // joined Devanagari letters do not come back in the order they were written
        expect(readPdf(file).pages[0]!.text.replace(/\s+/g, ' '), at).toContain(name);
    }
  });

  it('saved views: a supplied one follows the word, one of a person keeps its own name', async () => {
    const own = 'Customer Coverage of my area';
    const made = await post('/reports/views', {
      view: { name: own, source: 'STANDARD', report: 'RPT-10', query: { filters } },
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const names = async () => {
      const { views } = await get<{ views: { name: string }[] }>('/reports/views');
      // the page of the reports lists the same views
      const list = await get<{ views: { name: string }[] }>('/reports');
      expect(views.map((v) => v.name)).toEqual(expect.arrayContaining(list.views.map((v) => v.name)));
      return views.map((v) => v.name);
    };
    expect(await names()).toEqual(expect.arrayContaining([own, 'Outlet onboarding and verification']));
    await speak('mr');
    try {
      expect(await names()).toEqual(expect.arrayContaining([own, 'दुकान नोंदणी व पडताळणी']));
    } finally {
      await speak(null);
    }
  });

  it('a copy of the supplied view with a very long word: a name of at most 120 characters, whole characters', async () => {
    const word = (labels: object) =>
      h.owner.tenantTerminology.updateMany({ where: { tenantId: org.tenantId, key: 'customer' }, data: { labels } });
    // 120 UTF-16 units; the cut at 110 (second copy) falls into an emoji
    await word({ en: `${'x'.repeat(109)}😀${'y'.repeat(9)}` });
    try {
      const { views } = await get<{ views: { id: string; name: string }[] }>('/reports/views');
      const view = views.find((v) => v.name.endsWith('onboarding and verification'))!;
      expect(view.name.length).toBeGreaterThan(120);
      const copy = async () => {
        const r = await post(`/reports/views/${view.id}/copy`);
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        return (r.body.data as { view: { id: string; name: string } }).view;
      };
      const [one, two] = [await copy(), await copy()];
      expect([one.name, two.name]).toEqual([`${'x'.repeat(109)}😀${'y'.repeat(9)}`, `${'x'.repeat(109)} (2)`]);
      // the form can send back what was stored
      const r = await h
        .http()
        .patch(`/api/v1/reports/views/${one.id}`)
        .set({ ...admin.headers, 'Idempotency-Key': randomUUID() })
        .send({ version: 1, name: one.name });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    } finally {
      await word(WORDS.customer!);
    }
  });

  it('the word taken back: the names as they were delivered', async () => {
    await h.owner.tenantTerminology.deleteMany({ where: { tenantId: org.tenantId } });
    const titles = ours(await get<Named[]>('/admin/reports'));
    expect([titles['RPT-05'], titles['RPT-08'], titles['RPT-15'], titles['RPT-24']]).toEqual([
      'Employee Activity',
      'Beat Plan Adherence',
      'Task Completion',
      'Expense Claims',
    ]);
  });

  it('a word written only in English, read in Hindi or Marathi: in names as in columns, filters and KPIs', async () => {
    await h.owner.tenantTerminology.deleteMany({ where: { tenantId: org.tenantId } });
    for (const [key, en] of Object.entries({
      task: 'Job',
      customer: 'Outlet',
      visits: 'Doctor Calls',
      leave: 'Time off',
      territory: 'Zone',
    }))
      await h.owner.tenantTerminology.create({ data: { tenantId: org.tenantId, key, labels: { en } } });
    try {
      for (const l of ['hi', 'mr'] as const) {
        await speak(l);
        type Page = Named & { columns: { key: string; label: string }[] };
        const page = await get<Page>('/reports/RPT-15');
        const column = (key: string) => page.columns.find((x) => x.key === key)?.label;
        expect([page.title, column('task'), column('customer')], l).toEqual(['Job पूर्णता', 'Job', 'Outlet']);
        const titles = Object.fromEntries(
          (await get<{ reports: Named[] }>('/reports')).reports.map((x) => [x.code, x.title]),
        );
        expect([titles['RPT-04'], titles['RPT-15']], l).toEqual(['Time off', 'Job पूर्णता']);
        const kpis = await get<{ code: string; labels: Record<string, string> }[]>('/admin/kpi-definitions');
        expect(kpis.find((k) => k.code === 'planned_visits')!.labels[l], l).toBe('नियोजित Doctor Calls');
        // the file of the customer list
        const made = await post('/reports/exports', {
          source: { list: 'CUSTOMERS' },
          filters: {},
          format: 'CSV',
          locale: l,
        });
        expect(made.status, JSON.stringify(made.body)).toBe(202);
        await h.app.get(ExportRunner).drain();
        const { id } = made.body.data as { id: string };
        const link = (await post(`/reports/exports/${id}/download`).expect(200)).body.data.url as string;
        const file = await h.http().get(new URL(link, 'http://x').pathname).buffer(true).expect(200);
        expect(file.text.split('\n')[0], l).toContain('Zone');
      }
    } finally {
      await speak(null);
    }
  });
});
