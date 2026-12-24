import { dayToDate, todayIn } from '../common/dates.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { KpiDirection, KpiFormula, KpiThresholds, Weights } from '../insights/kpi/catalogue.js';

/**
 * Phase 8 planning defaults (seed data, PHASE8_CONTRACT §2): the approval rules that route submitted plans and plan
 * change requests to the approval engine. Organizations change or deactivate them in the approval rules studio.
 * Copied into every new organization (templates.apply) and seed tenant; back-filled for existing organizations by
 * migration 20270105100000 (scripts/gen-phase8-sql.ts prints the rows).
 */
type L3 = { en: string; hi: string; mr: string };
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });

/** Core (non dynamic-entity) objects the approval engine routes (approval_requests.record_id has no entity record). */
export const CORE_APPROVAL_ENTITIES = [
  'plan',
  'plan_change',
  'target',
  'carry_forward',
  // Phase 9
  'attendance_correction',
  'leave_request',
  'visit',
  'task',
  'expense_claim',
  'customer_verification',
] as const;
export type CoreApprovalEntity = (typeof CORE_APPROVAL_ENTITIES)[number];
export const isCoreApprovalEntity = (k: string): k is CoreApprovalEntity =>
  (CORE_APPROVAL_ENTITIES as readonly string[]).includes(k);

/**
 * Display of a plan change request in the approval engine (simulator B2, P8-S5): terminology keys, so the text is seed
 * data (TERM_CATALOGUE, organizations rename it in Terminology). The request has its own life (PENDING → APPROVED /
 * REJECTED / CANCELLED), not the plan's workflow states.
 */
export const PLAN_CHANGE_DISPLAY = {
  entityTerm: 'plan_change',
  actionTerms: { request: 'plan_change_request' } as Record<string, string>,
  stateTerms: {
    PENDING: 'plan_change_pending',
    APPROVED: 'plan_change_approved',
    REJECTED: 'plan_change_rejected',
    CANCELLED: 'plan_change_cancelled',
  } as Record<string, string>,
};

export const DEFAULT_PLAN_APPROVAL_RULES: {
  key: string;
  labels: L3;
  entityKey: CoreApprovalEntity;
  definition: Record<string, unknown>;
  /** default ACTIVE; INACTIVE = shipped for the organization to switch on */
  status?: 'ACTIVE' | 'INACTIVE';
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
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 24,
          reminderHours: [12],
          escalation: 'NEXT_LEVEL',
        },
      ],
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
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 48,
          reminderHours: [24],
          escalation: 'NEXT_LEVEL',
        },
      ],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  {
    // Phase 10 (§11.9.6): a daily plan a person made for themselves on the phone; daily plans a manager makes are
    // published by the manager and never reach this rule (ownPlan false)
    key: 'plan_daily_own',
    labels: L(
      'Own daily plan — reporting manager approves',
      'अपना दैनिक प्लान — रिपोर्टिंग मैनेजर स्वीकृत करें',
      'स्वतःचा दैनंदिन प्लॅन — रिपोर्टिंग व्यवस्थापक मंजूर करतात',
    ),
    entityKey: 'plan',
    definition: {
      triggerActions: ['submit'],
      condition: { and: [{ '==': [{ var: 'kind' }, 'DAY'] }, { '==': [{ var: 'ownPlan' }, true] }] },
      // SEC10-2 M3: the floor — an organization's own matching rule always decides first
      priority: -1000,
      treeKey: 'ORG_REPORTING',
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 4,
          reminderHours: [2],
          escalation: 'NEXT_LEVEL',
        },
      ],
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
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 8,
          reminderHours: [4],
          escalation: 'NEXT_LEVEL',
        },
      ],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  // Phase 9 (§3.4)
  {
    key: 'attendance_correction_manager',
    labels: L(
      'Attendance correction — reporting manager approves',
      'उपस्थिति सुधार — रिपोर्टिंग मैनेजर स्वीकृत करें',
      'उपस्थिती दुरुस्ती — रिपोर्टिंग व्यवस्थापक मंजूर करतात',
    ),
    entityKey: 'attendance_correction',
    definition: {
      triggerActions: ['request'],
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 24,
          reminderHours: [12],
          escalation: 'NEXT_LEVEL',
        },
      ],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  // Phase 9 (§4)
  {
    key: 'leave_manager',
    labels: L(
      'Leave — reporting manager approves',
      'छुट्टी — रिपोर्टिंग मैनेजर स्वीकृत करें',
      'रजा — रिपोर्टिंग व्यवस्थापक मंजूर करतात',
    ),
    entityKey: 'leave_request',
    definition: {
      triggerActions: ['request'],
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 24,
          reminderHours: [12],
          escalation: 'NEXT_LEVEL',
        },
      ],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  // Phase 9 (§6.2): unplanned visits when the organization policy visit.unplannedNeedsApproval is on
  {
    key: 'visit_unplanned_manager',
    labels: L(
      'Unplanned visit — reporting manager approves',
      'अनियोजित विज़िट — रिपोर्टिंग मैनेजर स्वीकृत करें',
      'अनियोजित भेट — रिपोर्टिंग व्यवस्थापक मंजूर करतात',
    ),
    entityKey: 'visit',
    definition: {
      triggerActions: ['unplanned'],
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 24,
          reminderHours: [12],
          escalation: 'NEXT_LEVEL',
        },
      ],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  // Phase 9 (§8, P.2 step 9): expense claims — above 5000 two levels (manager, then the manager's manager)
  {
    key: 'expense_claim_over_5000',
    labels: L(
      'Expense claim above 5000 — two levels approve',
      '5000 से अधिक व्यय दावा — दो स्तर स्वीकृत करें',
      '5000 पेक्षा जास्त खर्च दावा — दोन स्तर मंजूर करतात',
    ),
    entityKey: 'expense_claim',
    definition: {
      triggerActions: ['submit'],
      condition: { '>': [{ var: 'totalAmount' }, 5000] },
      priority: 10,
      treeKey: 'ORG_REPORTING',
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 48,
          reminderHours: [24],
          escalation: 'NEXT_LEVEL',
        },
        {
          route: { type: 'LEVELS_UP', levels: 2 },
          mode: 'ANY',
          slaHours: 48,
          reminderHours: [24],
          escalation: 'NEXT_LEVEL',
        },
      ],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  {
    key: 'expense_claim_manager',
    labels: L(
      'Expense claim — reporting manager approves',
      'व्यय दावा — रिपोर्टिंग मैनेजर स्वीकृत करें',
      'खर्च दावा — रिपोर्टिंग व्यवस्थापक मंजूर करतात',
    ),
    entityKey: 'expense_claim',
    definition: {
      triggerActions: ['submit'],
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 48,
          reminderHours: [24],
          escalation: 'NEXT_LEVEL',
        },
      ],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
  {
    // Phase 9 (§9): onboarding verification through the inbox — off by default (POST /admin/customers/:id/verify)
    key: 'customer_verification_manager',
    status: 'INACTIVE',
    labels: L(
      'New customer — reporting manager verifies',
      'नया ग्राहक — रिपोर्टिंग मैनेजर सत्यापित करें',
      'नवीन ग्राहक — रिपोर्टिंग व्यवस्थापक पडताळणी करतात',
    ),
    entityKey: 'customer_verification',
    definition: {
      triggerActions: ['request'],
      priority: 0,
      treeKey: 'ORG_REPORTING',
      steps: [
        {
          route: { type: 'LEVELS_UP', levels: 1 },
          mode: 'ANY',
          slaHours: 48,
          reminderHours: [24],
          escalation: 'NEXT_LEVEL',
        },
      ],
      delegationAllowed: true,
      selfApproval: 'FORBIDDEN',
    },
  },
];

type Db = Pick<
  Prisma.TransactionClient,
  'approvalRule' | 'approvalRuleVersion' | 'kpiDefinition' | 'kpiVersion' | 'tenant'
>;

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
        status: r.status ?? 'ACTIVE',
        publishedVersion: 1,
        draft: def,
        draftDirty: false,
      },
    });
    await db.approvalRuleVersion.create({
      data: {
        tenantId,
        ruleId: rule.id,
        ruleKey: r.key,
        version: 1,
        definition: def,
        reason: 'Sumago default (Phase 8)',
      },
    });
  }
  const tenant = await db.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } });
  // Phase 11 (§2.3): version 1 of a new organization already holds the formula; days before it use it as well, because
  // there is no earlier definition (insights/kpi/definitions.ts versionOn)
  const effectiveFrom = dayToDate(todayIn(tenant?.timezone ?? 'UTC'));
  for (const [i, k] of KPI_CATALOGUE.entries()) {
    const existing = await db.kpiDefinition.findFirst({ where: { tenantId, code: k.code }, select: { id: true } });
    if (existing) continue;
    const row = await db.kpiDefinition.create({
      data: {
        tenantId,
        code: k.code,
        labels: k.labels,
        unit: k.unit,
        aggregation: k.aggregation,
        definition: kpiDefinitionOf(k) as Prisma.InputJsonValue,
        active: k.active ?? true,
        sortOrder: (i + 1) * 10,
      },
    });
    await db.kpiVersion.create({
      data: {
        tenantId,
        kpiId: row.id,
        version: 1,
        definition: { unit: k.unit, aggregation: k.aggregation, ...kpiDefinitionOf(k) },
        effectiveFrom,
      },
    });
  }
}

/**
 * Standard KPI catalogue (BUILD_GUIDE I.7.1) as organization data. `definition.source` says how the KPI engine computes
 * it; `phase` marks KPIs whose data arrives in a later phase (value null until then). Target types point at a KPI
 * through master `target_type.metadata.kpiKey`.
 *
 * Phase 11 (PHASE11_CONTRACT §2.3, §2.5): `formula`, `direction` and `thresholds` are the new definition; the old keys
 * (`definition`) stay as they are — the engine of Phase 8 reads them until the values come from the facts (B4a).
 */
export type KpiSeed = {
  code: string;
  labels: L3;
  unit: 'CURRENCY' | 'COUNT' | 'PERCENT' | 'DURATION' | 'DISTANCE';
  aggregation: 'SUM' | 'AVG' | 'RATIO';
  /** Phase 8 keys (source, field, outcome, …) */
  definition: Record<string, unknown>;
  formula: KpiFormula;
  direction: KpiDirection;
  thresholds?: KpiThresholds;
  /** default true; false = shipped switched off (P11-C28) */
  active?: boolean;
};
/** `kpi_definitions.definition` of a seeded KPI. */
export const kpiDefinitionOf = (k: KpiSeed): Record<string, unknown> => ({
  ...k.definition,
  formula: k.formula,
  direction: k.direction,
  ...(k.thresholds ? { thresholds: k.thresholds } : {}),
});
const sum = (measure: string): KpiFormula => ({ kind: 'SUM', numerator: { [measure]: 1 }, scale: 1 });
const ratio = (numerator: Weights, denominator: Weights, scale: number): KpiFormula => ({
  kind: 'RATIO',
  numerator,
  denominator,
  scale,
});
/** Default colours of percent KPIs (§1.4) */
const PCT: KpiThresholds = { good: 80, warn: 60 };
export const KPI_CATALOGUE: KpiSeed[] = [
  {
    code: 'attendance_pct',
    labels: L('Attendance %', 'उपस्थिति %', 'उपस्थिती %'),
    unit: 'PERCENT',
    aggregation: 'RATIO',
    definition: { source: 'ATTENDANCE', numerator: 'present_days', denominator: 'working_days', phase: 9 },
    formula: ratio({ attended_days: 1, half_days: 0 }, { working_day: 1 }, 100),
    direction: 'UP',
    thresholds: PCT,
  },
  {
    code: 'planned_visits',
    labels: L('Planned visits', 'नियोजित विज़िट', 'नियोजित भेटी'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'PLAN_ITEMS', itemType: 'VISIT', planStates: 'APPROVED_OR_RUNNING' },
    formula: sum('planned_visits'),
    direction: 'NONE',
  },
  {
    code: 'completed_visits',
    labels: L('Completed visits', 'पूर्ण विज़िट', 'पूर्ण भेटी'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'VISITS', category: 'DONE', plannedSource: 'PLANNED_VISITS' },
    formula: sum('completed_visits'),
    direction: 'UP',
  },
  {
    code: 'visit_adherence_pct',
    labels: L('Visit adherence %', 'विज़िट अनुपालन %', 'भेट अनुपालन %'),
    unit: 'PERCENT',
    aggregation: 'RATIO',
    definition: { source: 'RATIO', numerator: 'completed_planned_visits', denominator: 'planned_visits' },
    formula: ratio({ completed_planned_visits: 1 }, { planned_to_date: 1 }, 100),
    direction: 'UP',
    thresholds: PCT,
  },
  {
    code: 'productive_visit_pct',
    labels: L('Productive visit %', 'उत्पादक विज़िट %', 'उत्पादक भेटी %'),
    unit: 'PERCENT',
    aggregation: 'RATIO',
    definition: {
      source: 'RATIO',
      numerator: 'productive_visits',
      denominator: 'completed_visits',
      productive: 'visit_outcome.metadata.productive',
    },
    formula: ratio({ productive_visits: 1 }, { completed_visits: 1 }, 100),
    direction: 'UP',
    thresholds: PCT,
  },
  {
    code: 'coverage_pct',
    labels: L('Coverage %', 'कवरेज %', 'कव्हरेज %'),
    unit: 'PERCENT',
    aggregation: 'RATIO',
    definition: {
      source: 'RATIO',
      numerator: 'customers_visited',
      denominator: 'customers_in_scope',
      plannedSource: 'CUSTOMERS_PLANNED_PCT',
    },
    formula: ratio({ coverage_visited: 1 }, { coverage_due: 1 }, 100),
    direction: 'UP',
    thresholds: PCT,
  },
  {
    code: 'missed_visits',
    labels: L('Missed visits', 'छूटी विज़िट', 'चुकलेल्या भेटी'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'PLAN_ITEMS', state: 'MISSED' },
    formula: sum('missed_visits'),
    direction: 'DOWN',
  },
  {
    code: 'pending_visits',
    labels: L('Pending visits', 'लंबित विज़िट', 'प्रलंबित भेटी'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'PLAN_ITEMS', state: 'PENDING' },
    formula: sum('pending_visits'),
    direction: 'DOWN',
  },
  {
    code: 'carry_forward_count',
    labels: L('Carry-forward count', 'आगे बढ़ाई गई विज़िट', 'पुढे ढकललेल्या भेटी'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'PLAN_ITEMS', state: 'CARRIED_FORWARD' },
    formula: sum('carry_forward_count'),
    direction: 'DOWN',
  },
  {
    code: 'unplanned_visits',
    labels: L('Unplanned visits', 'अनियोजित विज़िट', 'अनियोजित भेटी'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'VISITS', category: 'DONE', planned: false },
    formula: sum('unplanned_visits'),
    direction: 'NONE',
  },
  {
    code: 'sales_value',
    labels: L('Sales value', 'बिक्री मूल्य', 'विक्री मूल्य'),
    unit: 'CURRENCY',
    aggregation: 'SUM',
    definition: { source: 'VISIT_FORM_FIELD', field: 'orderValue', laterSource: 'orders (Phase 13)' },
    formula: sum('field:orderValue'),
    direction: 'UP',
  },
  {
    code: 'order_count',
    labels: L('Order count', 'ऑर्डर संख्या', 'ऑर्डर संख्या'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'VISIT_OUTCOME', outcome: 'ORDER' },
    formula: sum('outcome:ORDER'),
    direction: 'UP',
  },
  {
    code: 'collection_value',
    labels: L('Collection value', 'वसूली राशि', 'वसुली रक्कम'),
    unit: 'CURRENCY',
    aggregation: 'SUM',
    definition: { source: 'VISIT_FORM_FIELD', field: 'collectionAmount', laterSource: 'collections (Phase 13)' },
    formula: sum('field:collectionAmount'),
    direction: 'UP',
  },
  {
    code: 'new_customers',
    labels: L('New customers', 'नए ग्राहक', 'नवीन ग्राहक'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'CUSTOMERS', verified: true },
    formula: sum('new_customers'),
    direction: 'UP',
  },
  {
    code: 'activities_done',
    labels: L('Activities done', 'पूर्ण गतिविधियाँ', 'पूर्ण उपक्रम'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'PLAN_ITEMS', itemType: 'ACTIVITY', state: 'EXECUTED', plannedSource: 'PLANNED_ACTIVITIES' },
    formula: sum('activities_done'),
    direction: 'UP',
  },
  {
    code: 'target_achievement_pct',
    labels: L('Target achievement %', 'लक्ष्य उपलब्धि %', 'लक्ष्य साध्य %'),
    unit: 'PERCENT',
    aggregation: 'RATIO',
    definition: { source: 'TARGET', numerator: 'actual', denominator: 'target' },
    formula: { kind: 'TARGET', numerator: { actual: 1 }, denominator: { target: 1 }, scale: 100 },
    direction: 'UP',
    thresholds: PCT,
  },
  {
    code: 'gap',
    labels: L('Gap', 'अंतर', 'तफावत'),
    unit: 'COUNT',
    aggregation: 'SUM',
    definition: { source: 'TARGET', formula: 'target - actual' },
    formula: { kind: 'TARGET', numerator: { target: 1, actual: -1 }, scale: 1 },
    direction: 'DOWN',
  },
  {
    code: 'task_completion_pct',
    labels: L('Task completion %', 'कार्य पूर्णता %', 'कार्य पूर्णता %'),
    unit: 'PERCENT',
    aggregation: 'RATIO',
    definition: { source: 'TASKS', phase: 9 },
    formula: ratio({ tasks_closed: 1 }, { tasks_due: 1 }, 100),
    direction: 'UP',
    thresholds: PCT,
  },
  {
    code: 'approval_turnaround',
    labels: L('Approval turnaround', 'स्वीकृति समय', 'मंजुरी वेळ'),
    unit: 'DURATION',
    aggregation: 'AVG',
    definition: { source: 'APPROVALS', phase: 11 },
    formula: ratio({ approval_minutes: 1 }, { approvals_decided: 1 }, 1),
    direction: 'DOWN',
  },
  {
    code: 'distance_travelled',
    labels: L('Distance travelled', 'तय दूरी', 'प्रवास अंतर'),
    unit: 'DISTANCE',
    aggregation: 'SUM',
    definition: { source: 'TRACKING', phase: 9 },
    formula: sum('distance_km'),
    direction: 'NONE',
  },
  {
    code: 'tracking_compliance_pct',
    labels: L('Tracking compliance %', 'ट्रैकिंग अनुपालन %', 'ट्रॅकिंग अनुपालन %'),
    unit: 'PERCENT',
    aggregation: 'RATIO',
    definition: { source: 'TRACKING', phase: 9 },
    formula: ratio({ tracked_minutes: 1 }, { expected_minutes: 1 }, 100),
    direction: 'UP',
    thresholds: PCT,
  },
  {
    code: 'expense_per_visit',
    labels: L('Expense per visit', 'प्रति विज़िट खर्च', 'प्रति भेट खर्च'),
    unit: 'CURRENCY',
    aggregation: 'RATIO',
    definition: { source: 'CLAIMS', phase: 9 },
    formula: ratio({ expense_approved: 1 }, { completed_visits: 1 }, 1),
    direction: 'DOWN',
  },
  {
    // P11-C21 / C28: an extra, editable definition; switched off until the product owner confirms the weights
    code: 'productivity_score',
    labels: L('Productivity score', 'उत्पादकता स्कोर', 'उत्पादकता गुण'),
    unit: 'PERCENT',
    aggregation: 'RATIO',
    definition: {},
    formula: {
      kind: 'COMPOSITE',
      components: {
        visit_adherence_pct: 35,
        productive_visit_pct: 25,
        attendance_pct: 25,
        task_completion_pct: 15,
      },
      scale: 1,
    },
    direction: 'UP',
    thresholds: PCT,
    active: false,
  },
];
