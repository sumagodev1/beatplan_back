import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';

export type GeocodeQuery = {
  address?: string | null;
  city?: string | null;
  district?: string | null;
  state?: string | null;
  pinCode?: string | null;
  country?: string | null;
};
export type GeocodeResult = { lat: number; lng: number; accuracyM: number; provider: string };

/**
 * Address → point (customer import / onboarding, PHASE7_CONTRACT §4). Production needs a geocoding provider and its
 * key (GAPS "Geocoding provider"); dev, test and DEMO use MockGeocoder.
 */
export abstract class Geocoder {
  abstract geocode(q: GeocodeQuery): Promise<GeocodeResult | null>;
}

/** Known places of the mock (PIN prefix or city name → centre). Test data only — never business data. */
const PLACES: { pin: string; names: string[]; lat: number; lng: number }[] = [
  { pin: '422', names: ['nashik', 'nasik'], lat: 19.9975, lng: 73.7898 },
  { pin: '411', names: ['pune', 'poona'], lat: 18.5204, lng: 73.8567 },
  { pin: '400', names: ['mumbai', 'bombay'], lat: 19.076, lng: 72.8777 },
  { pin: '440', names: ['nagpur'], lat: 21.1458, lng: 79.0882 },
  { pin: '431', names: ['aurangabad', 'chhatrapati sambhajinagar'], lat: 19.8762, lng: 75.3433 },
];

/**
 * Deterministic mock: the PIN code (first 3 digits) or the city picks a known centre; the full address hashes to an
 * offset of up to ± 0.03° (≈ 3 km), so the same address always lands on the same point. Unknown places → null.
 */
@Injectable()
export class MockGeocoder extends Geocoder {
  geocode(q: GeocodeQuery): Promise<GeocodeResult | null> {
    const pin = (q.pinCode ?? '').replace(/\D/g, '');
    const city = (q.city ?? q.district ?? '').trim().toLowerCase();
    const place =
      (pin.length >= 3 ? PLACES.find((p) => pin.startsWith(p.pin)) : undefined) ??
      (city ? PLACES.find((p) => p.names.includes(city)) : undefined);
    if (!place) return Promise.resolve(null);
    const key = [q.address, q.city, q.district, q.state, pin].map((x) => (x ?? '').trim().toLowerCase()).join('|');
    const h = createHash('sha256').update(key).digest();
    const off = (i: number) => (h.readUInt16BE(i) / 0xffff - 0.5) * 0.06;
    return Promise.resolve({
      lat: Math.round((place.lat + off(0)) * 1e6) / 1e6,
      lng: Math.round((place.lng + off(2)) * 1e6) / 1e6,
      accuracyM: pin.length >= 3 ? 2000 : 5000,
      provider: 'mock',
    });
  }
}
