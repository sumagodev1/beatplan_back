import { describe, expect, it } from 'vitest';
import { SecretBox, sha256Hex } from './secret-box.js';

describe('SecretBox', () => {
  it('seals / opens; another key or tampering fails', () => {
    const a = new SecretBox('k'.repeat(40));
    const s = a.seal('ExponentPushToken[xyz]');
    expect(s.startsWith('v1.')).toBe(true);
    expect(a.open(s)).toBe('ExponentPushToken[xyz]');
    expect(a.seal('x')).not.toBe(a.seal('x'));
    expect(() => new SecretBox('j'.repeat(40)).open(s)).toThrow();
    // the first character of the text: always other bytes (two letters at the end are the same byte once in 256 runs)
    const [v, iv, tag, text] = s.split('.') as [string, string, string, string];
    expect(() => a.open([v, iv, tag, (text.startsWith('A') ? 'B' : 'A') + text.slice(1)].join('.'))).toThrow();
    expect(() => a.open('v2.a.b.c')).toThrow();
    expect(sha256Hex('a')).toHaveLength(64);
  });
});
