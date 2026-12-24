import type { PrismaClient } from '../src/generated/prisma/client.js';
import { STANDARD_TEMPLATE_BUNDLE } from './seed-catalogue.js';

/**
 * Seeded hierarchy trees (PHASE5_CONTRACT §1–§3). Everything is data: levels, nodes and placements below are seed
 * rows an Org Admin can change. Two shapes:
 *  - `compact` (test organizations): 3 levels in both trees, one node per seeded person, admin → manager → field — the
 *    same reporting lines the Phase 4 tests were written against;
 *  - `demo` (the DEMO organization): a realistic reporting tree Country → Zone → Region → Area → Team and a territory
 *    tree Country → State → City, with the demo people placed (names shared with the mobile mock).
 * Idempotent: when the seeded root node is missing (e.g. a tree built by the Phase 5 data migration) the organization's
 * hierarchy is wiped and rebuilt (dev / test databases only).
 */
export type SeedHierarchyShape = 'compact' | 'demo';

type LevelSeed = { key: string; en: string; hi: string; mr: string };
type NodeSeed = { slot: string; level: string; parent: string | null; code: string; name: string; user?: string };

const COMPACT: Record<string, { levels: LevelSeed[]; nodes: NodeSeed[] }> = {
  ORG_REPORTING: {
    levels: [
      { key: 'ORG', en: 'Organization', hi: 'संगठन', mr: 'संस्था' },
      { key: 'MANAGER', en: 'Manager', hi: 'प्रबंधक', mr: 'व्यवस्थापक' },
      { key: 'TEAM', en: 'Team', hi: 'टीम', mr: 'संघ' },
    ],
    nodes: [
      { slot: 'root', level: 'ORG', parent: null, code: 'HQ', name: 'Head Office', user: 'admin' },
      { slot: 'mgr', level: 'MANAGER', parent: 'root', code: 'MGR-1', name: 'Manager Desk', user: 'manager' },
      { slot: 'team', level: 'TEAM', parent: 'mgr', code: 'TEAM-1', name: 'Field Team 1', user: 'field' },
    ],
  },
  TERRITORY: {
    levels: [
      { key: 'COUNTRY', en: 'Country', hi: 'देश', mr: 'देश' },
      { key: 'STATE', en: 'State', hi: 'राज्य', mr: 'राज्य' },
      { key: 'CITY', en: 'City', hi: 'शहर', mr: 'शहर' },
    ],
    nodes: [
      { slot: 'root', level: 'COUNTRY', parent: null, code: 'IN', name: 'India', user: 'admin' },
      { slot: 'state', level: 'STATE', parent: 'root', code: 'MH', name: 'Maharashtra', user: 'manager' },
      { slot: 'city', level: 'CITY', parent: 'state', code: 'NSK', name: 'Nashik City', user: 'field' },
    ],
  },
};

const DEMO_TREES: Record<string, { levels: LevelSeed[]; nodes: NodeSeed[] }> = {
  ORG_REPORTING: {
    levels: [
      { key: 'COUNTRY', en: 'Country', hi: 'देश', mr: 'देश' },
      { key: 'ZONE', en: 'Zone', hi: 'ज़ोन', mr: 'विभाग' },
      // hi "मंडल" (not "क्षेत्र", which the apps use for Territory) — DECISIONS_LOG 2026-12-15
      { key: 'REGION', en: 'Region', hi: 'मंडल', mr: 'प्रदेश' },
      { key: 'AREA', en: 'Area', hi: 'एरिया', mr: 'परिसर' },
      { key: 'TEAM', en: 'Team', hi: 'टीम', mr: 'संघ' },
    ],
    nodes: [
      { slot: 'root', level: 'COUNTRY', parent: null, code: 'IN', name: 'India', user: 'admin' },
      { slot: 'west', level: 'ZONE', parent: 'root', code: 'WZ', name: 'West Zone' },
      { slot: 'north', level: 'ZONE', parent: 'root', code: 'NZ', name: 'North Zone' },
      { slot: 'mh', level: 'REGION', parent: 'west', code: 'MH', name: 'Maharashtra' },
      { slot: 'gj', level: 'REGION', parent: 'west', code: 'GJ', name: 'Gujarat' },
      { slot: 'dl', level: 'REGION', parent: 'north', code: 'DL', name: 'Delhi NCR' },
      { slot: 'nsk', level: 'AREA', parent: 'mh', code: 'NSK-A', name: 'Nashik Area', user: 'manager' },
      { slot: 'pune', level: 'AREA', parent: 'mh', code: 'PUN-A', name: 'Pune Area' },
      { slot: 'nskt1', level: 'TEAM', parent: 'nsk', code: 'NSK-T1', name: 'Nashik Team 1', user: 'field' },
      { slot: 'nskt2', level: 'TEAM', parent: 'nsk', code: 'NSK-T2', name: 'Nashik Team 2' },
      { slot: 'punt1', level: 'TEAM', parent: 'pune', code: 'PUN-T1', name: 'Pune Team 1' },
    ],
  },
  TERRITORY: {
    levels: [
      { key: 'COUNTRY', en: 'Country', hi: 'देश', mr: 'देश' },
      { key: 'STATE', en: 'State', hi: 'राज्य', mr: 'राज्य' },
      { key: 'CITY', en: 'City', hi: 'शहर', mr: 'शहर' },
    ],
    nodes: [
      { slot: 'root', level: 'COUNTRY', parent: null, code: 'IN', name: 'India' },
      { slot: 'mh', level: 'STATE', parent: 'root', code: 'MH', name: 'Maharashtra', user: 'manager' },
      { slot: 'nsk', level: 'CITY', parent: 'mh', code: 'NSK', name: 'Nashik City', user: 'field' },
      { slot: 'pune', level: 'CITY', parent: 'mh', code: 'PUN', name: 'Pune City' },
    ],
  },
};

/** Placements start here so "as of" questions about earlier days have an answer. */
const SEED_FROM = '2026-01-01';

export async function seedHierarchy(
  prisma: PrismaClient,
  tenantId: string,
  k: (s: string) => string,
  userIds: Record<string, string>,
  shape: SeedHierarchyShape,
): Promise<{ nodeIds: Record<string, Record<string, string>> }> {
  const spec = shape === 'demo' ? DEMO_TREES : COMPACT;
  const nodeIds: Record<string, Record<string, string>> = {};
  for (const [tree, t] of Object.entries(spec)) {
    nodeIds[tree] = Object.fromEntries(t.nodes.map((n) => [n.slot, k(`hnode:${shape}:${tree}:${n.slot}`)]));
  }
  const marker = nodeIds.ORG_REPORTING!.root!;
  const seeded = await prisma.hierarchyNode.findUnique({ where: { id: marker } });
  if (seeded) {
    // Re-seed refreshes the seeded level labels (e.g. a corrected translation) unless the organization renamed the
    // level (English label changed): seed data only, no tenant data migration.
    for (const [tree, t] of Object.entries(spec)) {
      for (const l of t.levels) {
        await prisma.$executeRaw`UPDATE hierarchy_levels
            SET labels = ${JSON.stringify({ en: l.en, hi: l.hi, mr: l.mr })}::jsonb
          WHERE id = ${k(`hlevel:${shape}:${tree}:${l.key}`)}::uuid AND labels ->> 'en' = ${l.en}`;
      }
    }
    return { nodeIds };
  }

  await prisma.$transaction(async (tx) => {
    // Wipe (dev / test only; the owner connection bypasses the append-only grants of the API role).
    for (const table of [
      'restructure_previews',
      'hierarchy_versions',
      'restructure_operations',
      'hierarchy_node_history',
      'node_user_assignments',
      'hierarchy_closure_history',
      'hierarchy_closure',
    ]) {
      await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE tenant_id = $1::uuid`, tenantId);
    }
    await tx.$executeRaw`UPDATE hierarchy_nodes SET parent_id = NULL WHERE tenant_id = ${tenantId}::uuid`;
    await tx.$executeRaw`DELETE FROM hierarchy_nodes WHERE tenant_id = ${tenantId}::uuid`;
    await tx.$executeRaw`DELETE FROM hierarchy_levels WHERE tenant_id = ${tenantId}::uuid`;
    await tx.$executeRaw`DELETE FROM hierarchy_trees WHERE tenant_id = ${tenantId}::uuid`;

    const from = new Date(`${SEED_FROM}T00:00:00.000Z`);
    const validFrom = new Date(`${SEED_FROM}T00:00:00.000+05:30`);
    // Trees (labels, rules) come from the standard template bundle — seed data, not code (review M7).
    for (const tree of STANDARD_TEMPLATE_BUNDLE.hierarchyTrees) {
      const t = spec[tree.key]!;
      await tx.hierarchyTree.create({
        data: {
          id: k(`htree:${tree.key}`),
          tenantId,
          key: tree.key,
          labels: tree.labels,
          settings: tree.settings,
          isSystem: true,
          sortOrder: tree.sortOrder,
        },
      });
      const levelIds: Record<string, string> = {};
      for (const [i, l] of t.levels.entries()) {
        levelIds[l.key] = k(`hlevel:${shape}:${tree.key}:${l.key}`);
        await tx.hierarchyLevel.create({
          data: {
            id: levelIds[l.key]!,
            tenantId,
            treeKey: tree.key,
            levelOrder: (i + 1) * 10,
            key: l.key,
            labels: { en: l.en, hi: l.hi, mr: l.mr },
            settings: {},
          },
        });
      }
      const ids = nodeIds[tree.key]!;
      const parentOf: Record<string, string | null> = {};
      for (const n of t.nodes) {
        const id = ids[n.slot]!;
        parentOf[id] = n.parent ? ids[n.parent]! : null;
        await tx.hierarchyNode.create({
          data: {
            id,
            tenantId,
            treeKey: tree.key,
            levelId: levelIds[n.level]!,
            parentId: parentOf[id],
            code: n.code,
            name: n.name,
            createdAt: validFrom,
          },
        });
        await tx.hierarchyNodeHistory.create({
          data: {
            tenantId,
            treeKey: tree.key,
            nodeId: id,
            parentId: parentOf[id],
            levelId: levelIds[n.level]!,
            code: n.code,
            name: n.name,
            status: 'ACTIVE',
            validFrom,
          },
        });
        // Closure: self + every ancestor.
        let anc: string | null = id;
        let depth = 0;
        while (anc) {
          await tx.hierarchyClosure.create({
            data: { tenantId, treeKey: tree.key, ancestorId: anc, descendantId: id, depth },
          });
          // Phase 11 (§2.8): the closure per day, from the seed day on (as the structure history)
          await tx.hierarchyClosureHistory.create({
            data: { tenantId, treeKey: tree.key, ancestorId: anc, descendantId: id, depth, validFrom: from },
          });
          anc = parentOf[anc] ?? null;
          depth++;
        }
        if (n.user && userIds[n.user]) {
          await tx.nodeUserAssignment.create({
            data: {
              tenantId,
              treeKey: tree.key,
              nodeId: id,
              userId: userIds[n.user]!,
              isPrimary: true,
              effectiveFrom: from,
            },
          });
        }
      }
      await tx.hierarchyVersion.create({
        data: {
          tenantId,
          treeKey: tree.key,
          version: 1,
          action: 'tree.seeded',
          summary: `Seeded (${shape}): ${t.levels.length} levels, ${t.nodes.length} nodes`,
          reason: 'Seed',
        },
      });
    }
  });
  return { nodeIds };
}
