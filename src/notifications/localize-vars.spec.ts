import { describe, expect, it } from 'vitest';
import { localizeVars } from './notification-pipeline.js';

describe('localizeVars (review L6)', () => {
  it('label values render in the recipient language, else English; scalars unchanged', () => {
    const data = { entityLabel: { en: 'Leave request', mr: 'रजा विनंती' }, n: 3, s: 'x', list: ['a'] };
    expect(localizeVars(data, 'mr')).toEqual({ entityLabel: 'रजा विनंती', n: 3, s: 'x', list: ['a'] });
    expect(localizeVars(data, 'hi').entityLabel).toBe('Leave request');
  });
});
