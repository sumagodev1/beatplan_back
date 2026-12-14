import { createHmac, randomInt } from 'node:crypto';

export function hashOtp(code: string, pepper: string, challengeScope: string): string {
  return createHmac('sha256', pepper).update(`${challengeScope}:${code}`).digest('hex');
}

/** Random 6-digit code, or the configured fixed dev code (config refuses a fixed code in production). */
export function generateOtp(devFixedCode?: string): string {
  return devFixedCode ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
}
