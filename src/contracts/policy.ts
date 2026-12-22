import { z } from 'zod';
import { LanguageLabels } from './common.js';

/** PHASE4_CONTRACT §6 — policy document `{ section: { field: value } }` (sections/fields from GET /admin/policies). */
export const PolicyDocument = z
  .record(z.string(), z.record(z.string(), z.union([z.boolean(), z.number(), z.string()])))
  .meta({ id: 'PolicyDocument' });

export const PolicyWriteRequest = z
  .object({
    policy: z.record(z.string(), z.unknown()),
    reason: z.string().trim().min(1).max(500),
    /** Organization: config version from GET; overrides: their version (0 = none yet) */
    version: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'PolicyWriteRequest' });

export const PolicyFieldView = z
  .object({
    path: z.string(),
    section: z.string(),
    kind: z.enum(['bool', 'number', 'select', 'time']),
    options: z.array(z.string()),
    min: z.number().nullable(),
    max: z.number().nullable(),
    integer: z.boolean(),
    unit: z.string().nullable(),
    /** organization-level only: never accepted in role or employee overrides */
    orgOnly: z.boolean(),
    /** Announced, not built yet (A2.6 + visit.customerOtp): show it off and "Coming later", not editable */
    future: z.boolean(),
    default: z.union([z.boolean(), z.number(), z.string()]),
    labels: LanguageLabels,
  })
  .meta({ id: 'PolicyFieldView' });

/** 'DEFAULT' | 'ORG' | 'ROLE:<roleKey>' | 'USER' per path */
export const PolicySources = z.record(z.string(), z.string()).meta({ id: 'PolicySources' });

export const OrgPolicyResponse = z
  .object({
    policy: PolicyDocument,
    effective: PolicyDocument,
    sources: PolicySources,
    fields: z.array(PolicyFieldView),
    version: z.number().int(),
  })
  .meta({ id: 'OrgPolicyResponse' });
export const PolicyOverrideResponse = z
  .object({ policy: PolicyDocument, version: z.number().int() })
  .meta({ id: 'PolicyOverrideResponse' });
export const EffectivePolicyResponse = z
  .object({ effective: PolicyDocument, sources: PolicySources })
  .meta({ id: 'EffectivePolicyResponse' });
