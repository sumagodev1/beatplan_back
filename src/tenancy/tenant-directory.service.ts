import { Injectable } from '@nestjs/common';
import type { Tenant } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';

/** Platform-level tenant lookups (tenants / tenant_domains are platform tables without RLS). */
@Injectable()
export class TenantDirectoryService {
  constructor(private readonly prisma: PrismaService) {}

  findById(id: string): Promise<Tenant | null> {
    return this.prisma.client.tenant.findUnique({ where: { id } });
  }

  findByCode(code: string): Promise<Tenant | null> {
    return this.prisma.client.tenant.findUnique({ where: { code: code.toUpperCase() } });
  }

  /** Discovery by e-mail (S05-033): only VERIFIED domains resolve. */
  async findByEmailDomain(email: string): Promise<Tenant | null> {
    const at = email.lastIndexOf('@');
    if (at < 1) return null;
    const domain = email
      .slice(at + 1)
      .trim()
      .toLowerCase();
    if (!domain) return null;
    const row = await this.prisma.client.tenantDomain.findFirst({
      where: { domain, status: 'VERIFIED', verifiedAt: { not: null } },
      select: { tenantId: true },
    });
    return row ? this.findById(row.tenantId) : null;
  }
}
