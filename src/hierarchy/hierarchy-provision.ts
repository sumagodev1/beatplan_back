import type { Prisma } from '../generated/prisma/client.js';
import type { Tx } from '../prisma/prisma.service.js';
import { REPORTING_TREE, TERRITORY_TREE } from './hierarchy-sql.js';

/** Tree keys the data scopes read (REPORTING_SUBTREE / TERRITORY_SUBTREE): structural, always provisioned. */
export const SCOPE_TREE_KEYS = [REPORTING_TREE, TERRITORY_TREE] as const;

export type TemplateTree = {
  key: string;
  sortOrder?: number;
  labels?: Record<string, string>;
  settings?: Record<string, unknown>;
};

/** "Level {n}" style fallback labels of the template (data) for position `n`; {} when the template has none. */
export function fallbackLevelLabels(pattern: Record<string, string> | undefined, n: number): Record<string, string> {
  return Object.fromEntries(Object.entries(pattern ?? {}).map(([lang, p]) => [lang, p.replaceAll('{n}', String(n))]));
}

/**
 * Creates the trees and their levels for an organization (onboarding, PHASE5 §1; the nightly job for organizations
 * that have none), in the caller's transaction. Trees, labels and rules come from the template bundle (seed data,
 * code review M7); the two scope trees always exist (empty labels when the template lacks them — clients fall back to
 * i18n). Levels per tree: as many as the template's default levels (capped by the plan depth) or the level quotas,
 * whichever is deeper; names from the quota, else the template, else the template's fallback label. Version 1
 * history row per tree. Trees that already exist are left alone.
 */
export async function provisionTrees(
  tx: Tx,
  tenantId: string,
  opts: {
    maxLevels: number;
    templateLevels: { treeKey: string; levelOrder: number; name: string }[];
    quotas: { treeKey: string; levelOrder: number; levelName?: string | null }[];
    trees?: TemplateTree[];
    levelFallbackLabels?: Record<string, string>;
  },
): Promise<number> {
  const trees: TemplateTree[] = [...(opts.trees ?? [])];
  for (const [i, key] of SCOPE_TREE_KEYS.entries()) {
    if (!trees.some((t) => t.key === key)) trees.push({ key, sortOrder: (i + 1) * 10 });
  }
  const existing = new Set((await tx.hierarchyTree.findMany({ select: { key: true } })).map((t) => t.key));
  let created = 0;
  for (const t of trees) {
    if (existing.has(t.key)) continue;
    await tx.hierarchyTree.create({
      data: {
        tenantId,
        key: t.key,
        labels: t.labels ?? {},
        settings: (t.settings ?? {}) as Prisma.InputJsonValue,
        isSystem: true,
        sortOrder: t.sortOrder ?? 0,
      },
    });
    const tpl = opts.templateLevels.filter((l) => l.treeKey === t.key);
    const qs = opts.quotas.filter((q) => q.treeKey === t.key);
    const count = Math.max(
      Math.min(opts.maxLevels, Math.max(0, ...tpl.map((l) => l.levelOrder))),
      Math.max(0, ...qs.map((q) => q.levelOrder)),
    );
    for (let n = 1; n <= count; n++) {
      const name = qs.find((q) => q.levelOrder === n)?.levelName ?? tpl.find((l) => l.levelOrder === n)?.name ?? null;
      await tx.hierarchyLevel.create({
        data: {
          tenantId,
          treeKey: t.key,
          levelOrder: n * 10,
          key: `L${n}`,
          labels: name ? { en: name } : fallbackLevelLabels(opts.levelFallbackLabels, n),
          settings: {},
        },
      });
    }
    await tx.hierarchyVersion.create({
      data: {
        tenantId,
        treeKey: t.key,
        version: 1,
        action: 'tree.created',
        summary: `Created with ${count} levels`,
        params: { levels: count },
        reason: 'Onboarding',
      },
    });
    created++;
  }
  return created;
}
