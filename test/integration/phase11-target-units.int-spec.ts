import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NOTIFICATION_CATALOGUE } from '../../src/notifications/catalogue.js';
import {
  createHarness,
  DEMO_PASSWORD,
  describeDb,
  type Harness,
  seedTestTenant,
  webLogin,
  type WebSession,
} from '../support/harness.js';

/**
 * P11-B191 / P11-B190 (a24b on d053a55 and 6697402): a percentage target from before, and the texts of the shortfall
 * notice as the migration leaves them.
 */
describeDb('Phase 11 — target units and the shortfall texts', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => h?.close());

  it('a type typed COUNT on a percentage KPI: a draft above 100 keeps saving its note; a new value is at most 100', async () => {
    const A = await seedTestTenant(h, 'TUA');
    const s: WebSession = await webLogin(h, A.code, A.adminEmail, DEMO_PASSWORD);
    const send = (m: 'post' | 'patch', p: string, body: object) =>
      h
        .http()
        [m](`/api/v1${p}`)
        .set({ ...s.headers, 'Idempotency-Key': randomUUID() })
        .send(body);
    const list = await h.owner.masterList.findFirstOrThrow({ where: { tenantId: A.tenantId, key: 'target_type' } });
    const v = await h.owner.masterValue.findFirstOrThrow({ where: { listId: list.id, code: 'COVERAGE' } });
    await h.owner.masterValue.update({
      where: { id: v.id },
      data: { metadata: { ...(v.metadata as object), unit: 'COUNT' } },
    });
    const made = await send('post', '/admin/targets', { periodKind: 'MONTH', typeCode: 'COVERAGE', value: 80 });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    let t = made.body.data as { id: string; version: number; value: number; type: { unit: string } };
    // the KPI counts a percentage: the type says so, whatever was typed
    expect(t.type.unit).toBe('PERCENT');
    // a draft saved above 100 before P11-B191
    await h.owner.target.update({ where: { id: t.id }, data: { value: 120 } });
    const patch = async (body: object) => {
      const r = await send('patch', `/admin/targets/${t.id}`, { version: t.version, reason: 'note', ...body });
      if (r.status === 200) t = r.body.data as typeof t;
      return r;
    };
    expect((await patch({ notes: 'a' })).status).toBe(200);
    // the web sends the value along, unchanged
    const same = await patch({ value: 120, notes: 'b' });
    expect(same.status, JSON.stringify(same.body)).toBe(200);
    expect(t.value).toBe(120);
    const higher = await patch({ value: 110, notes: 'c' });
    expect(higher.status).toBe(400);
    expect(higher.body.error.details).toEqual([
      expect.objectContaining({ path: 'value', code: 'OUT_OF_RANGE', params: { max: 100 } }),
    ]);
    expect((await patch({ value: 95, notes: 'd' })).status).toBe(200);
  }, 120_000);

  it('the migration: the seeded texts become the catalogue, edited ones stay, a second run changes nothing', async () => {
    const o = h.owner;
    type Row = { channel: string; locale: string; subject: string; body: string };
    const rows = () =>
      o.$queryRaw<Row[]>`SELECT channel, locale, subject, body FROM notification_templates
                          WHERE key = 'target.shortfall' ORDER BY 1, 2`;
    const c = NOTIFICATION_CATALOGUE.find((x) => x.key === 'target.shortfall')!;
    const asCatalogue = (r: Row) =>
      r.subject === c.title[r.locale as 'en'] && (r.channel !== 'IN_APP' || r.body === c.body[r.locale as 'en']);
    const fresh = await rows();
    expect(fresh).toHaveLength(6);
    expect(fresh.filter((r) => !asCatalogue(r))).toEqual([]);

    const sql = readFileSync('prisma/migrations/20270304100000_phase11_shortfall_text/migration.sql', 'utf8');
    const parts = sql
      .replace(/^--.*$/gm, '')
      .split(/;\s*$/m)
      .map((x) => x.trim())
      .filter(Boolean);
    const run = async () => {
      const n: number[] = [];
      for (const q of parts) n.push(await o.$executeRawUnsafe(q));
      return n;
    };
    try {
      // the texts as seeded before, one title edited by an administrator, the Marathi text edited (a space more)
      await o.$executeRaw`UPDATE notification_templates
                             SET subject = CASE locale WHEN 'en' THEN 'Target shortfall' WHEN 'hi' THEN 'लक्ष्य में कमी'
                                                       ELSE 'लक्ष्यातील तूट' END
                           WHERE key = 'target.shortfall'`;
      await o.$executeRaw`UPDATE notification_templates SET subject = 'Edited'
                           WHERE key = 'target.shortfall' AND channel = 'PUSH' AND locale = 'hi'`;
      const seeded = '{{name}} {{metric}}: आतापर्यंत {{target}} पैकी {{achieved}}';
      await o.$executeRaw`UPDATE notification_templates SET body = ${`${seeded} `}
                           WHERE key = 'target.shortfall' AND channel = 'IN_APP' AND locale = 'mr'`;
      expect(await run()).toEqual([5, 0]);
      const after = await rows();
      expect(after.find((r) => r.channel === 'PUSH' && r.locale === 'hi')!.subject).toBe('Edited');
      expect(after.find((r) => r.channel === 'IN_APP' && r.locale === 'mr')!.body).toBe(`${seeded} `);
      // the seeded Marathi text is changed; a second run changes nothing
      await o.$executeRaw`UPDATE notification_templates SET body = ${seeded}
                           WHERE key = 'target.shortfall' AND channel = 'IN_APP' AND locale = 'mr'`;
      expect(await run()).toEqual([0, 1]);
      const once = await rows();
      expect(await run()).toEqual([0, 0]);
      expect(await rows()).toEqual(once);
    } finally {
      // the platform rows as the migrations leave them, for the other specs of this database
      for (const r of fresh)
        await o.$executeRaw`UPDATE notification_templates SET subject = ${r.subject}, body = ${r.body}
                             WHERE key = 'target.shortfall' AND channel = ${r.channel} AND locale = ${r.locale}`;
    }
    expect((await rows()).filter((r) => !asCatalogue(r))).toEqual([]);
  }, 120_000);
});
