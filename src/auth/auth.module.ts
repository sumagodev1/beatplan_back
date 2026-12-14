import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TenantDirectoryService } from '../tenancy/tenant-directory.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { ConsoleSmsAdapter } from './sms/console-sms.adapter.js';
import { SmsAdapter } from './sms/sms.adapter.js';
import { TokenService } from './token.service.js';

@Global()
@Module({
  imports: [JwtModule.register({})],
  controllers: [AuthController],
  providers: [
    AuthService,
    TokenService,
    TenantDirectoryService,
    // Only the console adapter exists today; config validation forbids it in production (see GAPS).
    { provide: SmsAdapter, useClass: ConsoleSmsAdapter },
  ],
  exports: [TokenService, TenantDirectoryService],
})
export class AuthModule {}
