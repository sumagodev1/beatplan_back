/** SMS channel adapter (C.2 #45). Production adapter (MSG91-style) is a later phase — see docs/GAPS.md. */
export abstract class SmsAdapter {
  abstract sendOtp(input: { mobile: string; code: string; tenantName: string; ttlSeconds: number }): Promise<void>;
}
