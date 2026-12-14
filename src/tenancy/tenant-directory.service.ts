import { Injectable } from '@nestjs/common';
import type { Tenant } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Platform-level tenant lookups (the tenants table is a platform table without RLS). */
@Injectable()
export class TenantDirectoryService {
  constructor(private readonly prisma: PrismaService) {}

  findById(id: string): Promise<Tenant | null> {
    return this.prisma.client.tenant.findUnique({ where: { id } });
  }

  findByCode(code: string): Promise<Tenant | null> {
    return this.prisma.client.tenant.findUnique({ where: { code: code.toUpperCase() } });
  }
}
