import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC = 'beatplan:isPublic';
export const SKIP_DEVICE = 'beatplan:skipDevice';
export const IDEMPOTENT = 'beatplan:idempotent';

/** No auth / tenant / org-status / app-version / device checks (public config, auth bootstrap, health). */
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Authenticated route that runs before a device exists (device registration). */
export const SkipDevice = () => SetMetadata(SKIP_DEVICE, true);
/** Honour the Idempotency-Key header (replay the stored response for the same key + same body). */
export const Idempotent = () => SetMetadata(IDEMPOTENT, true);
