import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { SharedCache } from '../prisma/shared-cache.js';

const TTL_MS = 30_000;

export type NavigationSurfaceRow = {
  key: string;
  accessPermissionKey: string;
  maxItems: number | null;
  overflowSurface: string | null;
};

type Gates = {
  gates: ReadonlyMap<string, readonly string[]>;
  surfaces: ReadonlyMap<string, NavigationSurfaceRow>;
};

/**
 * Reader of the platform any-of gates (`permission_gates`) and navigation surfaces (`navigation_surfaces`), cached
 * briefly like the catalogue (Sumago-maintained data; tenants never write it).
 */
@Injectable()
export class GatesService {
  private readonly cache: SharedCache<'gates', Gates>;

  constructor(prisma: PrismaService) {
    this.cache = new SharedCache(prisma, {
      ttlMs: TTL_MS,
      load: async (db) => {
        const gates = await db.permissionGate.findMany();
        const surfaces = await db.navigationSurface.findMany({ orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] });
        return {
          gates: new Map(gates.map((g) => [g.key, [...g.anyOf]])),
          surfaces: new Map(surfaces.map((s) => [s.key, s])),
        };
      },
    });
  }

  private load(): Promise<Gates> {
    return this.cache.get('gates');
  }

  /** All gates (key → any-of permission keys). An unknown gate is an empty set: nobody passes it (fail closed). */
  async gates(): Promise<ReadonlyMap<string, readonly string[]>> {
    return (await this.load()).gates;
  }

  async anyOf(gateKey: string): Promise<readonly string[]> {
    return (await this.gates()).get(gateKey) ?? [];
  }

  async surface(key: string): Promise<NavigationSurfaceRow | undefined> {
    return (await this.load()).surfaces.get(key);
  }

  invalidate(): void {
    this.cache.invalidate();
  }
}
