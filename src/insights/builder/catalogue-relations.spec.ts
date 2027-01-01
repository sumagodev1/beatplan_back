import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '../../generated/prisma/client.js';
import type { Tx } from '../../prisma/prisma.service.js';
import { loadDatasets } from './catalogue.js';

describe('relations of entity records (§5.5)', () => {
  it('a record dataset lists the records of other entities that refer to it, by a reference field or a relation', async () => {
    const entities = [
      { key: 'asset', labels: { en: 'Assets' }, definition: { schema: { schemaVersion: 1, fields: [] } } },
      {
        key: 'work_order',
        labels: { en: 'Work orders' },
        definition: {
          schema: {
            schemaVersion: 1,
            fields: [
              { key: 'asset_ref', type: 'lookup', lookup: { entity: 'asset' } },
              { key: 'many', type: 'lookup', lookup: { entity: 'asset', multiple: true } },
              { key: 'colour', type: 'lookup', lookup: { master: 'colours' } },
            ],
          },
          relations: [
            { key: 'serviced', labels: { en: 'Serviced assets' }, target: 'asset', cardinality: 'MANY' },
            { key: 'shop', labels: { en: 'Shop' }, target: 'customer', cardinality: 'ONE' },
          ],
        },
      },
    ];
    const tx = { $queryRaw: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce(entities) } as unknown as Tx;
    const all = await loadDatasets(tx);
    const asset = all.find((d) => d.key === 'record:asset')!;
    expect(asset.relations?.map((r) => [r.key, r.dataset])).toEqual([
      ['work_order.asset_ref', 'record:work_order'],
      ['work_order.serviced', 'record:work_order'],
    ]);
    const [byField, byLink] = asset.relations!;
    const f = byField!.parentSql!(Prisma.sql`s`);
    expect([f.sql.includes('asset_ref'), f.values]).toEqual([false, ['asset_ref']]);
    const l = byLink!.parentSql!(Prisma.sql`s`);
    expect(l.sql).toContain('entity_relations');
    expect(l.values).toEqual(['work_order', 'serviced', 'asset']);
    expect(all.find((d) => d.key === 'record:work_order')!.relations).toBeUndefined();
  });
});
