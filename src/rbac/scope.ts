import type { DataScope } from '../generated/prisma/client.js';

/**
 * Pure data-scope helpers (unit tested). `managerOf` = userId → reportsToUserId (null = top). The interim scope source
 * (Phase 4 §5) until the Phase 5 hierarchy: REPORTING_SUBTREE = actor + everyone reporting to them, recursively;
 * TERRITORY_SUBTREE = the same until territories exist (documented); OWN = actor; ORG = everyone (null = no filter).
 */
export function subtreeOf(managerOf: ReadonlyMap<string, string | null>, root: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const [u, m] of managerOf) {
    if (!m) continue;
    const list = children.get(m) ?? [];
    list.push(u);
    children.set(m, list);
  }
  const out = new Set<string>([root]);
  const stack = [root];
  while (stack.length) {
    for (const c of children.get(stack.pop()!) ?? []) {
      if (!out.has(c)) {
        out.add(c);
        stack.push(c);
      }
    }
  }
  return out;
}

export function visibleUsers(
  scope: DataScope,
  actorId: string,
  managerOf: ReadonlyMap<string, string | null>,
): Set<string> | null {
  switch (scope) {
    case 'ORG':
      return null;
    case 'OWN':
      return new Set([actorId]);
    case 'REPORTING_SUBTREE':
    case 'TERRITORY_SUBTREE':
      return subtreeOf(managerOf, actorId);
  }
}

/** Would making `managerId` the manager of `userId` create a cycle (manager inside the user's own subtree)? */
export function wouldCycle(managerOf: ReadonlyMap<string, string | null>, userId: string, managerId: string): boolean {
  return managerId === userId || subtreeOf(managerOf, userId).has(managerId);
}
