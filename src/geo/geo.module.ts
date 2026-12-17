import { Global, Module } from '@nestjs/common';
import { GeoController } from './geo.controller.js';
import { Geocoder, MockGeocoder } from './geocoder.js';
import { TerritoryGeoService } from './territory-geo.service.js';

/** Territory boundaries, geofences, shared geo helpers (PHASE7_CONTRACT §3). */
@Global()
@Module({
  controllers: [GeoController],
  // Geocoder: mock only until a provider is contracted (GAPS "Geocoding provider")
  providers: [TerritoryGeoService, { provide: Geocoder, useClass: MockGeocoder }],
  exports: [TerritoryGeoService, Geocoder],
})
export class GeoModule {}
