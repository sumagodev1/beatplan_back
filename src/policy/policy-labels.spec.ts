import { POLICY_FIELDS, policyFieldRow } from '../../prisma/seed-policy.js';
import { POLICY_LABELS_HI_MR } from '../../prisma/seed-policy-labels.js';
import { roleTermKey, TERM_CATALOGUE } from '../../prisma/seed-masters.js';
import { ROLE_TEMPLATES } from '../../prisma/seed-rbac.js';

/** PHASE10_CONTRACT §7.1: every policy field has hi / mr labels; role templates are terminology terms. */
describe('Phase 10 B1 — policy labels hi / mr + role terms', () => {
  it('every policy field has a Hindi and a Marathi label (and no label for an unknown path)', () => {
    const paths = new Set(POLICY_FIELDS.map((f) => f.path));
    for (const f of POLICY_FIELDS) {
      const l = policyFieldRow(f, 0).labels as Record<string, string>;
      expect(l.en, f.path).toBeTruthy();
      expect(l.hi, f.path).toMatch(/[\u0900-\u097F]/);
      expect(l.mr, f.path).toMatch(/[\u0900-\u097F]/);
    }
    for (const p of Object.keys(POLICY_LABELS_HI_MR)) expect(paths.has(p), p).toBe(true);
  });
  it('attendance.startFieldWorkStep: bool, default false, overridable per role / employee', () => {
    const f = POLICY_FIELDS.find((x) => x.path === 'attendance.startFieldWorkStep')!;
    expect(f).toMatchObject({ kind: 'bool', default: false });
    expect(f.orgOnly ?? false).toBe(false);
  });
  it('one role_<template> term per organization role template, labels from the template', () => {
    for (const t of ROLE_TEMPLATES) {
      const term = TERM_CATALOGUE.find((x) => x.key === roleTermKey(t.key));
      if (t.platformOnly) expect(term, t.key).toBeUndefined();
      else expect(term, t.key).toMatchObject({ group: 'role', labels: t.labels });
    }
    expect(roleTermKey('FIELD_EMPLOYEE')).toBe('role_field_employee');
    expect(new Set(TERM_CATALOGUE.map((x) => x.key)).size).toBe(TERM_CATALOGUE.length);
  });
});
