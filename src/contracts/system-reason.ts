import { z } from 'zod';

/**
 * Written instead of the reason of an exit or transfer wherever the work itself keeps a history (customers, beats,
 * planned visits): the typed text is a personnel matter and stays in the transfer history and the audit (P11-C65).
 */
export const HANDED_OVER = 'HANDED_OVER';
/** Why the system wrote a history row; the clients have the text. HANDED_OVER: its owner left or was transferred. */
export const SystemReason = z.enum([HANDED_OVER]).optional();

/** A stored reason or remark as it is sent: the code never as text, so an older app shows nothing instead of a code. */
export const reasonOf = (stored: string | null): { text: string | null; system: { systemReason?: 'HANDED_OVER' } } =>
  stored === HANDED_OVER ? { text: null, system: { systemReason: HANDED_OVER } } : { text: stored, system: {} };
