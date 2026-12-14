import { JwtService } from '@nestjs/jwt';
import type { AppConfig } from '../config/config.schema.js';
import {
  parsePlatformRefreshToken,
  parseRefreshToken,
  formatPlatformRefreshToken,
  TokenService,
} from './token.service.js';

const config = {
  JWT_ACCESS_SECRET: 't'.repeat(40),
  PLATFORM_JWT_ACCESS_SECRET: 'p'.repeat(40),
  JWT_ACCESS_TTL_SECONDS: 900,
  REFRESH_TOKEN_TTL_DAYS: 30,
  PLATFORM_REFRESH_TOKEN_TTL_DAYS: 7,
} as AppConfig;
const svc = new TokenService(new JwtService({}), config);
const ID = '0b6f7f7e-5d0e-4c3a-9c8e-1f2a3b4c5d6e';
const SID = '1b6f7f7e-5d0e-4c3a-9c8e-1f2a3b4c5d6e';

describe('token audiences (tenant vs platform boundary)', () => {
  it('a tenant token verifies only as tenant', async () => {
    const t = await svc.signAccess({ sub: ID, tid: ID, sid: SID });
    await expect(svc.verifyAccess(t)).resolves.toMatchObject({ sub: ID, tid: ID });
    await expect(svc.verifyPlatformAccess(t)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
  it('a platform token verifies only as platform', async () => {
    const p = await svc.signPlatformAccess({ sub: ID, sid: SID });
    await expect(svc.verifyPlatformAccess(p)).resolves.toMatchObject({ sub: ID, sid: SID });
    await expect(svc.verifyAccess(p)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
  it('a platform-audience token signed with the TENANT secret is still rejected (separate secrets)', async () => {
    const forged = await new JwtService({}).signAsync(
      { sid: SID, typ: 'platform_access' },
      { subject: ID, issuer: 'beatplan', audience: 'platform', secret: config.JWT_ACCESS_SECRET, expiresIn: 60 },
    );
    await expect(svc.verifyPlatformAccess(forged)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });
  it('refresh token formats never cross boundaries', () => {
    const plt = formatPlatformRefreshToken(ID, 'x'.repeat(43));
    expect(parsePlatformRefreshToken(plt)).toEqual({ tokenId: ID, secret: 'x'.repeat(43) });
    expect(parseRefreshToken(plt)).toBeNull();
    expect(parsePlatformRefreshToken(`${ID}.${ID}.${'x'.repeat(43)}`)).toBeNull();
  });
});
