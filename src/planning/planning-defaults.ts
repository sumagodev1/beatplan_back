import type { Prisma } from '../generated/prisma/client.js';

/**
 * Phase 8 planning defaults (seed data, PHASE8_CONTRACT §2): the approval rules that route submitted plans and plan
 * change requests to the approval engine. Organizations change or deactivate them in the approval rules studio.
 * Copied into every new organization (templates.apply) and seed tenant; back-filled for existing organizations by
 * migration 20270105100000 (scripts/gen-phase8-sql.ts prints the rows).
 */
type L3 = { en: string; hi: string; mr: string };
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });

/** Core (non dynamic-entity) objects the approval engine routes (approval_requests.record_id has no entity record). */
export const CORE_APPROVAL_ENTITIES = ['plan', 'plan_change', 'target', 'carry_forward'] as const;
export type CoreApprovalEntity = (typeof CORE_APPROVAL_ENTITIES)[number];
export const isCoreApprovalEntity = (k: string): k is CoreApprovalEntity =>
  (CORE_APPROVAL_ENTITIES as readonly string[]).includes(k);

export const DEFAULT_PLAN_APPROVAL_RULES: {
  key: string;
  labels: L3;
  entityKey: CoreApprovalEntity;
  definition: Record<string, unknown>;
}[] = [
  {
    key: 'plan_weekly_manager',
    labels: L(
      'Weekly plan — reporting manager approves',
      'साप्ताहिक प्लान — रिपोर्टिंग मैनेजर स्वीकृत करें',
      'साप्ताहिक प्लॅन — रिपोर्टिंग व्यवस्थापक मंजूर करतात',
    ),
    entityKey: 'plan',
    definition: {
      triggerActions: ['submit'],
      condition: { '==': [{ var: 'kind' }, 'WEEK'] },
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY', slaHours: 24, reminderHours: [12], escalation: 'NEXT_LEVEL' }],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  {
    key: 'plan_monthly_manager',
    labels: L(
      'Monthly commitments — reporting manager approves',
      'मासिक प्रतिबद्धता — रिपोर्टिंग मैनेजर स्वीकृत करें',
      'मासिक बांधिलकी — रिपोर्टिंग व्यवस्थापक मंजूर करतात',
    ),
    entityKey: 'plan',
    definition: {
      triggerActions: ['submit'],
      condition: { '==': [{ var: 'kind' }, 'MONTH'] },
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY', slaHours: 48, reminderHours: [24], escalation: 'NEXT_LEVEL' }],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  {
    key: 'plan_change_manager',
    labels: L(
      'Plan change — reporting manager approves',
      'प्लान बदलाव — रिपोर्टिंग मैनेजर स्वीकृत करें',
      'प्लॅन बदल — रिपोर्टिंग व्यवस्थापक मंजूर करतात',
    ),
    entityKey: 'plan_change',
    definition: {
      triggerActions: ['request'],
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [{ route: { type: 'LEVELS_UP', levels: 1 }, mode: 'ANY', slaHours: 8, reminderHours: [4], escalation: 'NEXT_LEVEL' }],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
];

type Db = Pick<Prisma.TransactionClient, 'approvalRule' | 'approvalRuleVersion'>;

/** Creates the default plan approval rules (ACTIVE, version 1) when the organization has no rule with the key. */
export async function applyPlanningDefaults(db: Db, tenantId: string): Promise<void> {
  for (const r of DEFAULT_PLAN_APPROVAL_RULES) {
    const existing = await db.approvalRule.findFirst({ where: { tenantId, key: r.key }, select: { id: true } });
    if (existing) continue;
    const def = r.definition as Prisma.InputJsonValue;
    const rule = await db.approvalRule.create({
      data: {
        tenantId,
        key: r.key,
        labels: r.labels,
        entityKey: r.entityKey,
        status: 'ACTIVE',
        publishedVersion: 1,
        draft: def,
        draftDirty: false,
      },
    });
    await db.approvalRuleVersion.create({
      data: { tenantId, ruleId: rule.id, ruleKey: r.key, version: 1, definition: def, reason: 'Sumago default (Phase 8)' },
    });
  }
}
