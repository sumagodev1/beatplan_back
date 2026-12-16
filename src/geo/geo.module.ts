import { Global, Module } from '@nestjs/common';
import { GeoController } from './geo.controller.js';
import { TerritoryGeoService } from './territory-geo.service.js';

/** Territory boundaries, geofences, shared geo helpers (PHASE7_CONTRACT §3). */
@Global()
@Module({
  controllers: [GeoController],
  providers: [TerritoryGeoService],
  exports: [TerritoryGeoService],
})
export class GeoModule {}
