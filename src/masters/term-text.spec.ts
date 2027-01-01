import { describe, expect, it } from 'vitest';
import { wordOf, wordsOf } from './term-text.js';

describe('the order of words (P11-B225)', () => {
  const platform = { en: 'Customer', hi: 'ग्राहक', mr: 'ग्राहक' };

  it('the own word in the language, the own English one, the platform in the language, the platform in English', () => {
    expect(wordOf({ en: 'Outlet', hi: 'दुकान' }, platform, 'hi')).toBe('दुकान');
    expect(wordOf({ en: 'Outlet' }, platform, 'hi')).toBe('Outlet');
    expect(wordOf({ mr: 'दुकान' }, platform, 'hi')).toBe('ग्राहक');
    expect(wordOf(null, { en: 'Customer' }, 'hi')).toBe('Customer');
    expect(wordOf({ en: '', hi: '' }, platform, 'hi')).toBe('ग्राहक');
    expect(wordOf(null, null, 'hi')).toBeUndefined();
  });

  it('in every language that is known; no empty ones, and the given labels stay as they are', () => {
    const own = { en: 'Outlet' };
    expect(wordsOf(own, platform)).toEqual({ en: 'Outlet', hi: 'Outlet', mr: 'Outlet' });
    expect(own).toEqual({ en: 'Outlet' });
    expect(wordsOf({ hi: 'दुकान' }, { en: 'Customer' })).toEqual({ en: 'Customer', hi: 'दुकान' });
    expect(wordsOf(undefined, { en: 'Customer', hi: '' })).toEqual({ en: 'Customer', hi: 'Customer' });
  });
});
