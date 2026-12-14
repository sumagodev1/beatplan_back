import type { Branding, BrandingInput } from '../contracts/tenants.js';

/** Platform default brand (deep teal, DECISIONS_LOG 2026-12-14) used when an organization has no colour. */
export const DEFAULT_PRIMARY_COLOR = '#0F5C57';

const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/** tenants.branding_settings JSON → contract shape (unknown keys dropped, missing values null). */
export function readBranding(json: unknown): Branding {
  const b = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  return {
    primaryColor: str(b.primaryColor) ?? DEFAULT_PRIMARY_COLOR,
    secondaryColor: str(b.secondaryColor),
    logoUrl: str(b.logoUrl),
    appName: str(b.appName),
  };
}

/** Applies a (partial) input on top of the stored branding; `null` clears an optional field. */
export function mergeBranding(current: unknown, input: Partial<BrandingInput>): Branding {
  const base = readBranding(current);
  return {
    primaryColor: input.primaryColor ?? base.primaryColor,
    secondaryColor: input.secondaryColor === undefined ? base.secondaryColor : input.secondaryColor,
    logoUrl: input.logoUrl === undefined ? base.logoUrl : input.logoUrl,
    appName: input.appName === undefined ? base.appName : input.appName,
  };
}

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

/** WCAG 2.x relative luminance of #RRGGBB. */
export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG contrast ratio (1–21). */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la > lb ? [la, lb] : [lb, la];
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

/** WCAG AA for normal text. */
export const WCAG_AA_NORMAL = 4.5;

export type ContrastWarning = { pair: string; ratio: number; required: number };

/**
 * Contrast checks shown to the Super Admin (I.1 "colours with WCAG AA contrast check"). Warnings, not errors: the
 * clients derive text colours and keep their own contrast guards.
 */
export function contrastWarnings(b: Branding): ContrastWarning[] {
  const out: ContrastWarning[] = [];
  const check = (pair: string, x: string, y: string) => {
    const ratio = contrastRatio(x, y);
    if (ratio < WCAG_AA_NORMAL) out.push({ pair, ratio, required: WCAG_AA_NORMAL });
  };
  check('primaryColor/white', b.primaryColor, '#FFFFFF');
  if (b.secondaryColor) check('secondaryColor/white', b.secondaryColor, '#FFFFFF');
  return out;
}
