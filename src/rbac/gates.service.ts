import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';

const TTL_MS = 30_000;

export type NavigationSurfaceRow = {
  key: string;
  accessPermissionKey: string;
  maxItems: number | null;
  overflowSurface: string | null;
};

/**
 * Reader of the platform any-of gates (`permission_gates`) and navigation surfaces (`navigation_surfaces`), cached
 * briefly like the catalogue (Sumago-maintained data; tenants never write it).
 */
@Injectable()
export class GatesService {
  private cache: {
    at: number;
    gates: ReadonlyMap<string, readonly string[]>;
    surfaces: ReadonlyMap<string, NavigationSurfaceRow>;
  } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private async load() {
    if (this.cache && Date.now() - this.cache.at < TTL_MS) return this.cache;
    const [gates, surfaces] = await Promise.all([
      this.prisma.client.permissionGate.findMany(),
      this.prisma.client.navigationSurface.findMany({ orderBy: [{ sortOrder: 'asc' }, { key: 'asc' }] }),
    ]);
    this.cache = {
      at: Date.now(),
      gates: new Map(gates.map((g) => [g.key, [...g.anyOf]])),
      surfaces: new Map(surfaces.map((s) => [s.key, s])),
    };
    return this.cache;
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
    this.cache = null;
  }
}
