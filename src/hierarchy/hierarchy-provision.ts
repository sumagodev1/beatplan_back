import type { Tx } from '../prisma/prisma.service.js';
import { REPORTING_TREE, TERRITORY_TREE } from './hierarchy-sql.js';

/** Default trees of a new organization (seed data; labels are tenant-editable data afterwards). */
export const DEFAULT_TREES = [
  { key: REPORTING_TREE, sort: 10, labels: { en: 'Reporting structure', hi: 'रिपोर्टिंग संरचना', mr: 'अहवाल रचना' } },
  { key: TERRITORY_TREE, sort: 20, labels: { en: 'Territory', hi: 'क्षेत्र', mr: 'क्षेत्र' } },
] as const;

/**
 * Creates both trees and their levels for a new organization (onboarding, PHASE5 §1), in the caller's transaction.
 * Levels per tree: as many as the template's default levels (capped by the plan depth) or the level quotas, whichever
 * is deeper; names from the quota, else the template, else "Level N". Version 1 history row per tree.
 */
export async function provisionTrees(
  tx: Tx,
  tenantId: string,
  opts: {
    maxLevels: number;
    templateLevels: { treeKey: string; levelOrder: number; name: string }[];
    quotas: { treeKey: string; levelOrder: number; levelName?: string | null }[];
  },
): Promise<void> {
  for (const t of DEFAULT_TREES) {
    await tx.hierarchyTree.create({
      data: { tenantId, key: t.key, labels: t.labels, isSystem: true, sortOrder: t.sort },
    });
    const tpl = opts.templateLevels.filter((l) => l.treeKey === t.key);
    const qs = opts.quotas.filter((q) => q.treeKey === t.key);
    const count = Math.max(
      Math.min(opts.maxLevels, Math.max(0, ...tpl.map((l) => l.levelOrder))),
      Math.max(0, ...qs.map((q) => q.levelOrder)),
    );
    for (let n = 1; n <= count; n++) {
      const name =
        qs.find((q) => q.levelOrder === n)?.levelName ?? tpl.find((l) => l.levelOrder === n)?.name ?? `Level ${n}`;
      await tx.hierarchyLevel.create({
        data: { tenantId, treeKey: t.key, levelOrder: n * 10, key: `L${n}`, labels: { en: name }, settings: {} },
      });
    }
    await tx.hierarchyVersion.create({
      data: {
        tenantId,
        treeKey: t.key,
        version: 1,
        action: 'tree.created',
        summary: `Created with ${count} levels`,
        reason: 'Onboarding',
      },
    });
  }
}
