import type { Visible } from '../../rbac/scope.service.js';

type Lang = 'en' | 'hi' | 'mr';

/**
 * The line of `info` a file carries when the scope it was made with is narrower than the scope of the screen
 * (PHASE11_CONTRACT §6.1, P11-C84). It is decided by comparing the scopes, never by counting rows, so it says "can".
 * A CSV has no place for it: there the dialog and the list of exports say it.
 */
const LINE: Record<Lang, { label: string; value: string }> = {
  en: {
    label: 'Records',
    value:
      'This file can have fewer records than you see on the screen, because your permission to export covers a smaller area',
  },
  hi: {
    label: 'रिकॉर्ड',
    value: 'इस फ़ाइल में स्क्रीन से कम रिकॉर्ड हो सकते हैं, क्योंकि आपकी एक्सपोर्ट की अनुमति कम क्षेत्र के लिए है',
  },
  mr: {
    label: 'नोंदी',
    value: 'या फाइलमध्ये स्क्रीनपेक्षा कमी नोंदी असू शकतात, कारण तुमची एक्सपोर्टची परवानगी लहान क्षेत्रासाठी आहे',
  },
};

export function narrowerLine(locale: string): { label: string; value: string } {
  return LINE[locale as Lang] ?? LINE.en;
}

/**
 * Do the openings of a file cover less than those of the screen? The grants of an opening are already an intersection
 * without the grants another one implies, sorted (`intersectGrants`), so equal scopes give equal names; reporting and
 * territory scopes stay two conditions and are compared as such. One of several openings is enough on either side.
 */
export function narrowerThan(view: readonly Visible[], file: readonly Visible[]): boolean {
  const names = (open: readonly Visible[]) =>
    [...new Set(open.map((o) => JSON.stringify(o.grants.map((g) => [g.scope, g.maxDepth ?? null]))))].sort().join();
  return names(view) !== names(file);
}
