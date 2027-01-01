import { describe, expect, it } from 'vitest';
import { cutName } from './view-name.js';

describe('the name of a copied view', () => {
  it('at most 120 long, nothing cut in half', () => {
    expect(cutName('Outlet onboarding')).toBe('Outlet onboarding');
    expect(cutName('x'.repeat(120))).toHaveLength(120);
    expect(cutName('x'.repeat(121))).toHaveLength(120);
    // the 120th place lies inside an emoji, a family, a joined syllable, a letter with its vowel sign
    for (const s of ['😀', '👨‍👩‍👧', 'क्षि', 'की'])
      for (let n = 120 - s.length + 1; n < 120; n++) expect(cutName(`${'x'.repeat(n)}${s}y`), s).toBe('x'.repeat(n));
    expect(cutName(`${'x'.repeat(118)}😀y`)).toBe(`${'x'.repeat(118)}😀`);
    expect(cutName(`${'x'.repeat(119)} y`)).toBe('x'.repeat(119));
  });

  it('a letter with endless signs on it still gives a name', () => {
    const cut = cutName(`e${'\u0301'.repeat(200)}`);
    expect([cut.length, cut[0]]).toEqual([120, 'e']);
  });
});
