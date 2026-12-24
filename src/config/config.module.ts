import { Global, Module } from '@nestjs/common';
import { setYearRange } from '../common/date-range.js';
import { loadConfig, type AppConfig } from './config.schema.js';

export const APP_CONFIG = Symbol('APP_CONFIG');

@Global()
@Module({
  providers: [
    {
      provide: APP_CONFIG,
      useFactory: (): AppConfig => {
        const c = loadConfig();
        // the contract's date types read the configured range (src/common/date-range.ts)
        setYearRange({ minYear: c.DATE_MIN_YEAR, maxYear: c.DATE_MAX_YEAR });
        return c;
      },
    },
  ],
  exports: [APP_CONFIG],
})
export class ConfigModule {}
