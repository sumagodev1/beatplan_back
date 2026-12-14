import { Injectable } from '@nestjs/common';
import { logger, maskMobile } from '../../common/logging/logger.js';
import { SmsAdapter } from './sms.adapter.js';

/** DEVELOPMENT ONLY (config forbids it in production): prints the OTP to the server log instead of sending SMS. */
@Injectable()
export class ConsoleSmsAdapter extends SmsAdapter {
  sendOtp(input: { mobile: string; code: string; tenantName: string; ttlSeconds: number }): Promise<void> {
    logger.info(
      { to: maskMobile(input.mobile), devOtp: input.code, ttlSeconds: input.ttlSeconds },
      '[dev-sms] OTP issued',
    );
    return Promise.resolve();
  }
}
