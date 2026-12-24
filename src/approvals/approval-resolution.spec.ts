import { describe, expect, it } from 'vitest';
import { excludedApprovers, namedApprovers } from './approval-routing.service.js';
import { parseRule, pickRule, type RuleDef } from './approval-rules.service.js';

const def = (over: Record<string, unknown>): RuleDef =>
  parseRule({ triggerActions: ['issue'], steps: [{ route: { type: 'LEVELS_UP', levels: 1 } }], ...over })!;
const cand = (key: string, over: Record<string, unknown>, entityKey = 'asset') => ({
  rule: { key, entityKey },
  def: def(over),
});
const today = '2026-12-16';

describe('approval rule resolution (pickRule, §5 / §11.6)', () => {
  it('the highest priority true rule matches; ties break on key; lower true rules are LOWER_PRIORITY', () => {
    const list = [
      cand('b_low', { priority: 1 }),
      cand('a_high', { priority: 10, condition: { '>': [{ var: 'amount' }, 100] } }),
      cand('z_tie', { priority: 1 }),
    ];
    const r = pickRule(list, { entityKey: 'asset', action: 'issue' }, { amount: 500 }, today);
    expect(r.matched?.rule.key).toBe('a_high');
    expect(r.candidates).toEqual([
      { ruleKey: 'a_high', matched: true, reason: 'MATCHED' },
      { ruleKey: 'b_low', matched: false, reason: 'LOWER_PRIORITY' },
      { ruleKey: 'z_tie', matched: false, reason: 'LOWER_PRIORITY' },
    ]);
  });

  it('SEC10-2 M3: at equal priority an organization-saved rule beats a seeded default, whatever the keys', () => {
    const seededDefault = cand('a_default', { priority: -1000 });
    const orgRule = { rule: { key: 'z_org', entityKey: 'asset', createdBy: 'u-1' }, def: def({ priority: -1000 }) };
    expect(
      pickRule([seededDefault, orgRule], { entityKey: 'asset', action: 'issue' }, {}, today).matched?.rule.key,
    ).toBe('z_org');
    // a seeded default below any organization priority never wins either
    const org0 = { rule: { key: 'b_org', entityKey: 'asset', createdBy: null }, def: def({ priority: 0 }) };
    expect(pickRule([seededDefault, org0], { entityKey: 'asset', action: 'issue' }, {}, today).matched?.rule.key).toBe(
      'b_org',
    );
  });

  it('condition false / empty array / throwing never matches; the next rule wins', () => {
    const list = [
      cand('a', { priority: 9, condition: { '>': [{ var: 'amount' }, 1000] } }),
      cand('b', { priority: 8, condition: { unknown_op: [1] } }),
      cand('d', { priority: 8, condition: { var: 'tags' } }),
      cand('c', { priority: 7, condition: { var: 'amount' } }),
    ];
    const r = pickRule(list, { entityKey: 'asset', action: 'issue' }, { amount: 5, tags: [] }, today);
    expect(r.matched?.rule.key).toBe('c');
    expect(r.candidates.map((c) => `${c.ruleKey}:${c.reason}`)).toEqual([
      'a:CONDITION_FALSE',
      'b:CONDITION_ERROR',
      'd:CONDITION_FALSE',
      'c:MATCHED',
    ]);
  });

  it('trigger: other entity or other action → TRIGGER_MISMATCH, unless the transition binds the rule', () => {
    const list = [cand('other', { priority: 5 }, 'vendor'), cand('bound', { triggerActions: ['close'] })];
    const free = pickRule(list, { entityKey: 'asset', action: 'issue' }, {}, today);
    expect(free.matched).toBeNull();
    expect(free.candidates.every((c) => c.reason === 'TRIGGER_MISMATCH')).toBe(true);
    const bound = pickRule(list, { entityKey: 'asset', action: 'issue', boundRule: 'bound' }, {}, today);
    expect(bound.matched?.rule.key).toBe('bound');
  });

  it('today comes from the caller (organization day), not the server clock', () => {
    const list = [cand('dated', { condition: { '==': [{ var: 'today' }, '2026-12-16'] } })];
    expect(pickRule(list, { entityKey: 'asset', action: 'issue' }, { today }, today).matched).not.toBeNull();
    const next = pickRule(list, { entityKey: 'asset', action: 'issue' }, { today: '2026-12-17' }, '2026-12-17');
    expect(next.matched).toBeNull();
  });

  it('no candidates → no match', () => {
    expect(pickRule([], { entityKey: 'asset', action: 'issue' }, {}, today)).toEqual({ matched: null, candidates: [] });
  });
});

describe('approver routing helpers', () => {
  it('self-approval FORBIDDEN excludes the requester; ALLOWED excludes nobody', () => {
    expect(excludedApprovers({ selfApproval: 'FORBIDDEN' }, 'u1')).toEqual(['u1']);
    expect(excludedApprovers({ selfApproval: 'ALLOWED' }, 'u1')).toEqual([]);
  });

  it('USERS route keeps the configured order, drops duplicates and excluded people', () => {
    expect(namedApprovers(['u3', 'u1', 'u2', 'u3', 'u1'], ['u1'])).toEqual(['u3', 'u2']);
    expect(namedApprovers(['u1'], ['u1'])).toEqual([]);
  });
});
