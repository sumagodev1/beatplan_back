import { Global, Module } from '@nestjs/common';
import { PrismaService } from './prisma.service.js';
import { WriteTransactionAge } from './write-transaction-age.js';

@Global()
@Module({ providers: [PrismaService, WriteTransactionAge], exports: [PrismaService, WriteTransactionAge] })
export class PrismaModule {}
