/**
 * Default configurable masters (BUILD_GUIDE D.2, Appendix A2.1) and the terminology catalogue (F.3.6) — Phase 6.
 * DATA, not code: copied into every new organization by the STANDARD template (prisma/seed-catalogue.ts) and the demo /
 * test seed; organizations edit / reorder / deactivate them afterwards. Seeded values are `isSystem` (they cannot be
 * deleted, only deactivated). hi / mr labels are first drafts for the i18n review.
 */
import { ROLE_TEMPLATES } from './seed-rbac.js';

type L3 = { en: string; hi: string; mr: string };
/** Terminology key naming a system role template (Phase 10): `role_<template key in lower case>`. */
export const roleTermKey = (templateKey: string) => `role_${templateKey.toLowerCase()}`;
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });

export type MasterValueSeed = {
  code: string;
  sort: number;
  labels: L3;
  color?: string;
  metadata?: Record<string, unknown>;
};
export type MasterListSeed = {
  key: string;
  labels: L3;
  allowCustom?: boolean;
  values: MasterValueSeed[];
};

const v = (code: string, sort: number, labels: L3, extra: Omit<MasterValueSeed, 'code' | 'sort' | 'labels'> = {}) => ({
  code,
  sort,
  labels,
  ...extra,
});

const MOVE_KINDS = ['MISSED', 'PENDING', 'ABSENCE'];
const ALL_KINDS = [...MOVE_KINDS, 'PRESENT_NO_VISIT'];
const xa = (kinds: string[], o: { dateRequired?: boolean; userRequired?: boolean; reasonRequired?: boolean } = {}) => ({
  enabled: true,
  kinds,
  dateRequired: !!o.dateRequired,
  userRequired: !!o.userRequired,
  reasonRequired: !!o.reasonRequired,
});

/**
 * Phase 7 lists (PHASE7_CONTRACT §0: departments, designations, grades, employment types, holiday types, customer
 * types, priorities, customer statuses, verification reasons, duplicate-override reasons are master lists). Appended
 * after the Phase 6 lists so existing sort orders never move.
 */
export const PHASE7_MASTERS: MasterListSeed[] = [
  {
    key: 'department',
    labels: L('Department', 'विभाग', 'विभाग'),
    values: [
      v('SALES', 1, L('Sales', 'बिक्री', 'विक्री')),
      v('MARKETING', 2, L('Marketing', 'मार्केटिंग', 'मार्केटिंग')),
      v('OPERATIONS', 3, L('Operations', 'संचालन', 'कामकाज')),
      v('SERVICE', 4, L('Service', 'सेवा', 'सेवा')),
      v('HR', 5, L('Human resources', 'मानव संसाधन', 'मनुष्यबळ')),
      v('FINANCE', 6, L('Finance', 'वित्त', 'वित्त')),
      v('ADMIN', 7, L('Administration', 'प्रशासन', 'प्रशासन')),
    ],
  },
  {
    key: 'designation',
    labels: L('Designation', 'पदनाम', 'पदनाम'),
    values: [
      v('SALES_EXECUTIVE', 1, L('Sales executive', 'सेल्स एग्जीक्यूटिव', 'सेल्स एक्झिक्युटिव्ह')),
      v('SENIOR_SALES_EXECUTIVE', 2, L('Senior sales executive', 'सीनियर सेल्स एग्जीक्यूटिव', 'वरिष्ठ सेल्स एक्झिक्युटिव्ह')),
      v('MERCHANDISER', 3, L('Merchandiser', 'मर्चेंडाइज़र', 'मर्चेंडायझर')),
      v('TEAM_LEADER', 4, L('Team leader', 'टीम लीडर', 'टीम लीडर')),
      v('AREA_MANAGER', 5, L('Area sales manager', 'एरिया सेल्स मैनेजर', 'एरिया सेल्स व्यवस्थापक')),
      v('REGIONAL_MANAGER', 6, L('Regional manager', 'क्षेत्रीय प्रबंधक', 'प्रादेशिक व्यवस्थापक')),
      v('ZONAL_HEAD', 7, L('Zonal head', 'ज़ोनल हेड', 'विभाग प्रमुख')),
      v('HR_EXECUTIVE', 8, L('HR executive', 'एचआर एग्जीक्यूटिव', 'एचआर एक्झिक्युटिव्ह')),
      v('ADMINISTRATOR', 9, L('Administrator', 'प्रशासक', 'प्रशासक')),
    ],
  },
  {
    key: 'grade',
    labels: L('Grade', 'ग्रेड', 'श्रेणी'),
    values: [
      v('G1', 1, L('Grade 1', 'ग्रेड 1', 'श्रेणी 1')),
      v('G2', 2, L('Grade 2', 'ग्रेड 2', 'श्रेणी 2')),
      v('G3', 3, L('Grade 3', 'ग्रेड 3', 'श्रेणी 3')),
      v('G4', 4, L('Grade 4', 'ग्रेड 4', 'श्रेणी 4')),
      v('G5', 5, L('Grade 5', 'ग्रेड 5', 'श्रेणी 5')),
    ],
  },
  {
    key: 'employment_type',
    labels: L('Employment type', 'रोज़गार का प्रकार', 'रोजगाराचा प्रकार'),
    values: [
      v('PERMANENT', 1, L('Permanent', 'स्थायी', 'कायम')),
      v('PROBATION', 2, L('Probation', 'परिवीक्षा', 'परिविक्षा')),
      v('CONTRACT', 3, L('Contract', 'अनुबंध', 'करार')),
      v('INTERN', 4, L('Intern', 'इंटर्न', 'इंटर्न')),
    ],
  },
  {
    key: 'holiday_type',
    labels: L('Holiday type', 'छुट्टी का प्रकार', 'सुट्टीचा प्रकार'),
    values: [
      v('NATIONAL', 1, L('National holiday', 'राष्ट्रीय अवकाश', 'राष्ट्रीय सुट्टी'), { color: '#DC2626' }),
      v('FESTIVAL', 2, L('Festival', 'त्योहार', 'सण'), { color: '#EA580C' }),
      v('REGIONAL', 3, L('Regional holiday', 'क्षेत्रीय अवकाश', 'प्रादेशिक सुट्टी'), { color: '#2563EB' }),
      v('COMPANY', 4, L('Company holiday', 'कंपनी अवकाश', 'कंपनी सुट्टी'), { color: '#0F766E' }),
    ],
  },
  {
    key: 'customer_type',
    labels: L('Customer type', 'ग्राहक का प्रकार', 'ग्राहकाचा प्रकार'),
    values: [
      v('RETAILER', 1, L('Retailer', 'रिटेलर', 'किरकोळ विक्रेता')),
      v('WHOLESALER', 2, L('Wholesaler', 'थोक विक्रेता', 'घाऊक विक्रेता')),
      v('DISTRIBUTOR', 3, L('Distributor', 'वितरक', 'वितरक')),
      v('MODERN_TRADE', 4, L('Modern trade', 'मॉडर्न ट्रेड', 'मॉडर्न ट्रेड')),
      v('INSTITUTION', 5, L('Institution', 'संस्थान', 'संस्था')),
      v('OTHER', 9, L('Other', 'अन्य', 'इतर')),
    ],
  },
  {
    key: 'priority',
    labels: L('Priority', 'प्राथमिकता', 'प्राधान्य'),
    values: [
      v('HIGH', 1, L('High', 'उच्च', 'उच्च'), { color: '#DC2626' }),
      v('MEDIUM', 2, L('Medium', 'मध्यम', 'मध्यम'), { color: '#D97706' }),
      v('LOW', 3, L('Low', 'निम्न', 'कमी'), { color: '#16A34A' }),
    ],
  },
  {
    key: 'customer_status',
    labels: L('Customer status', 'ग्राहक स्थिति', 'ग्राहक स्थिती'),
    values: [
      // metadata.active: counts as an active customer (beats, plans, duplicate checks). Never a hard-coded code list.
      v('ACTIVE', 1, L('Active', 'सक्रिय', 'सक्रिय'), { color: '#16A34A', metadata: { active: true } }),
      v('INACTIVE', 2, L('Inactive', 'निष्क्रिय', 'निष्क्रिय'), { color: '#6B7280', metadata: { active: false } }),
      v('CLOSED', 3, L('Closed / shut down', 'बंद', 'बंद'), { color: '#991B1B', metadata: { active: false } }),
    ],
  },
  {
    key: 'verification_reason',
    labels: L('Verification rejection reason', 'सत्यापन अस्वीकृति का कारण', 'पडताळणी नाकारण्याचे कारण'),
    values: [
      v('DUPLICATE', 1, L('Duplicate of an existing customer', 'मौजूदा ग्राहक का डुप्लिकेट', 'विद्यमान ग्राहकाची प्रत')),
      v('WRONG_LOCATION', 2, L('Wrong location', 'गलत स्थान', 'चुकीचे स्थान')),
      v('INCOMPLETE', 3, L('Incomplete details', 'अधूरी जानकारी', 'अपूर्ण माहिती')),
      v('NOT_ELIGIBLE', 4, L('Not eligible', 'पात्र नहीं', 'पात्र नाही')),
      v('OTHER', 9, L('Other', 'अन्य', 'इतर'), { metadata: { remarkRequired: true } }),
    ],
  },
  {
    key: 'duplicate_override_reason',
    labels: L('Duplicate override reason', 'डुप्लिकेट अनदेखी का कारण', 'प्रत दुर्लक्षित करण्याचे कारण'),
    values: [
      v(
        'DIFFERENT_BUSINESS',
        1,
        L('Different business at the same place', 'एक ही जगह अलग व्यवसाय', 'एकाच ठिकाणी वेगळा व्यवसाय'),
      ),
      v('NEW_BRANCH', 2, L('New branch of the same owner', 'उसी मालिक की नई शाखा', 'त्याच मालकाची नवी शाखा')),
      v('SHARED_PHONE', 3, L('Shared phone number', 'साझा फ़ोन नंबर', 'सामायिक फोन नंबर')),
      v('OTHER', 9, L('Other', 'अन्य', 'इतर'), { metadata: { remarkRequired: true } }),
    ],
  },
  {
    key: 'exit_reason',
    labels: L('Exit reason', 'नौकरी छोड़ने का कारण', 'नोकरी सोडण्याचे कारण'),
    values: [
      v('RESIGNED', 1, L('Resigned', 'इस्तीफ़ा', 'राजीनामा')),
      v('TERMINATED', 2, L('Terminated', 'सेवा समाप्त', 'सेवा समाप्त')),
      v('CONTRACT_ENDED', 3, L('Contract ended', 'अनुबंध समाप्त', 'करार संपला')),
      v('RETIRED', 4, L('Retired', 'सेवानिवृत्त', 'निवृत्त')),
      v('ABSCONDED', 5, L('Absconded', 'बिना सूचना अनुपस्थित', 'न कळवता गैरहजर')),
      v('OTHER', 9, L('Other', 'अन्य', 'इतर')),
    ],
  },
  {
    // A2.1 customer class (A / B / C), PHASE7_CONTRACT §0 — metadata.visitsPerMonth is a planning hint (Phase 8);
    // metadata.visitFrequency (a visit_frequency code) is the customer's default frequency when none is given
    // (A2.1 "A = weekly, B = fortnightly, C = monthly", P7-S1)
    key: 'customer_class',
    labels: L('Customer class', 'ग्राहक वर्ग', 'ग्राहक वर्ग'),
    values: [
      v('A', 1, L('A — key account', 'A — प्रमुख ग्राहक', 'A — प्रमुख ग्राहक'), {
        color: '#16A34A',
        metadata: { visitsPerMonth: 4, visitFrequency: 'WEEKLY' },
      }),
      v('B', 2, L('B — regular', 'B — नियमित', 'B — नियमित'), {
        color: '#2563EB',
        metadata: { visitsPerMonth: 2, visitFrequency: 'FORTNIGHTLY' },
      }),
      v('C', 3, L('C — occasional', 'C — कभी-कभी', 'C — अधूनमधून'), {
        color: '#6B7280',
        metadata: { visitsPerMonth: 1, visitFrequency: 'MONTHLY' },
      }),
    ],
  },
];

export const MASTER_DEFAULTS: MasterListSeed[] = [
  {
    key: 'customer_category',
    labels: L('Customer category', 'ग्राहक श्रेणी', 'ग्राहक श्रेणी'),
    values: [
      v('A', 1, L('Category A (key)', 'श्रेणी A (मुख्य)', 'श्रेणी A (मुख्य)'), {
        color: '#0F766E',
        metadata: { visitFrequency: 'WEEKLY' },
      }),
      v('B', 2, L('Category B', 'श्रेणी B', 'श्रेणी B'), { color: '#2563EB', metadata: { visitFrequency: 'FORTNIGHTLY' } }),
      v('C', 3, L('Category C', 'श्रेणी C', 'श्रेणी C'), { color: '#9333EA', metadata: { visitFrequency: 'MONTHLY' } }),
    ],
  },
  {
    key: 'visit_outcome',
    labels: L('Visit outcome', 'विज़िट परिणाम', 'भेटीचा परिणाम'),
    values: [
      // metadata.productive (Phase 8 KPI "Productive visit %"): the outcome counts as a productive visit
      v('ORDER', 1, L('Order taken', 'ऑर्डर मिला', 'ऑर्डर मिळाली'), { metadata: { productive: true } }),
      v('COLLECTION', 2, L('Payment collected', 'भुगतान प्राप्त', 'पेमेंट मिळाले'), { metadata: { productive: true } }),
      v('NO_ORDER', 3, L('No order', 'कोई ऑर्डर नहीं', 'ऑर्डर नाही')),
      v('OTHER', 9, L('Other', 'अन्य', 'इतर')),
    ],
  },
  {
    key: 'missed_reason',
    labels: L('Missed-visit reason', 'छूटी विज़िट का कारण', 'चुकलेल्या भेटीचे कारण'),
    values: [
      v('SHOP_CLOSED', 1, L('Shop closed', 'दुकान बंद', 'दुकान बंद')),
      // Code kept from Phase 1 (mobile builds send it); A2.1 label "Customer unavailable".
      v('OWNER_ABSENT', 2, L('Customer unavailable', 'ग्राहक उपलब्ध नहीं', 'ग्राहक उपलब्ध नाही')),
      v('CUSTOMER_REFUSED', 3, L('Customer refused', 'ग्राहक ने मना किया', 'ग्राहकाने नकार दिला')),
      v('EMPLOYEE_ISSUE', 4, L('Employee issue', 'कर्मचारी की समस्या', 'कर्मचाऱ्याची अडचण')),
      v('VEHICLE_ISSUE', 5, L('Vehicle issue', 'वाहन की समस्या', 'वाहनाची अडचण')),
      v('ROUTE_ISSUE', 6, L('Route issue', 'रास्ते की समस्या', 'मार्गाची अडचण')),
      v('MANAGER_INSTRUCTION', 7, L('Manager instruction', 'मैनेजर का निर्देश', 'व्यवस्थापकाची सूचना')),
      v('EMERGENCY', 8, L('Emergency', 'आपातकाल', 'आणीबाणी')),
      // Phase 1 code kept (existing data and mobile builds)
      v('TIME_SHORTAGE', 10, L('Not enough time', 'समय कम', 'वेळ अपुरी')),
      v('OTHER', 99, L('Other', 'अन्य', 'इतर'), { metadata: { remarkRequired: true } }),
    ],
  },
  {
    key: 'pending_visit_action',
    labels: L('Pending-visit action', 'लंबित विज़िट कार्रवाई', 'प्रलंबित भेट कृती'),
    values: [
      v('RESCHEDULE', 1, L('Reschedule', 'पुनर्निर्धारित करें', 'पुन्हा वेळ ठरवा')),
      v('REASSIGN', 2, L('Reassign', 'पुनः सौंपें', 'पुन्हा सोपवा')),
      v('CARRY_FORWARD', 3, L('Carry forward', 'आगे बढ़ाएँ', 'पुढे न्या')),
      v('CANCEL', 4, L('Cancel', 'रद्द करें', 'रद्द करा')),
      v('ESCALATE', 5, L('Escalate', 'आगे भेजें', 'वरिष्ठांकडे पाठवा')),
    ],
  },
  {
    key: 'task_category',
    labels: L('Task category', 'कार्य श्रेणी', 'कामाची श्रेणी'),
    values: [
      v('COLLECTION_FOLLOW_UP', 1, L('Collection follow-up', 'वसूली फ़ॉलो-अप', 'वसुली पाठपुरावा'), {
        metadata: { evidence: { photo: false, gps: true } },
      }),
      v('SURVEY', 2, L('Survey', 'सर्वेक्षण', 'सर्वेक्षण'), { metadata: { evidence: { photo: true, gps: true } } }),
      v('MERCHANDISING', 3, L('Merchandising', 'मर्चेंडाइज़िंग', 'मर्चेंडायझिंग'), {
        metadata: { evidence: { photo: true, gps: true } },
      }),
      v('NEW_OUTLET_ONBOARDING', 4, L('New outlet onboarding', 'नया आउटलेट जोड़ना', 'नवीन आउटलेट जोडणे'), {
        metadata: { evidence: { photo: true, gps: true } },
      }),
      v('COMPLAINT_FOLLOW_UP', 5, L('Complaint follow-up', 'शिकायत फ़ॉलो-अप', 'तक्रार पाठपुरावा'), {
        metadata: { evidence: { photo: false, gps: true } },
      }),
      v('STOCK_CHECKING', 6, L('Stock checking', 'स्टॉक जाँच', 'साठा तपासणी'), {
        metadata: { evidence: { photo: true, gps: true } },
      }),
      v('TRAINING', 7, L('Training', 'प्रशिक्षण', 'प्रशिक्षण'), { metadata: { evidence: { photo: false, gps: false } } }),
      v('INTERNAL_COORDINATION', 8, L('Internal coordination', 'आंतरिक समन्वय', 'अंतर्गत समन्वय'), {
        metadata: { evidence: { photo: false, gps: false } },
      }),
    ],
  },
  {
    key: 'visit_purpose',
    labels: L('Visit purpose', 'विज़िट का उद्देश्य', 'भेटीचा उद्देश'),
    values: [
      v('ORDER', 1, L('Order', 'ऑर्डर', 'ऑर्डर')),
      v('COLLECTION', 2, L('Collection', 'वसूली', 'वसुली')),
      v('SURVEY', 3, L('Survey', 'सर्वेक्षण', 'सर्वेक्षण')),
      v('SERVICE', 4, L('Service', 'सेवा', 'सेवा')),
      v('MERCHANDISING', 5, L('Merchandising', 'मर्चेंडाइज़िंग', 'मर्चेंडायझिंग')),
      v('COMPLAINT', 6, L('Complaint', 'शिकायत', 'तक्रार')),
      v('RELATIONSHIP', 7, L('Relationship / discussion', 'संबंध / चर्चा', 'संबंध / चर्चा')),
      v('NEW_CUSTOMER', 8, L('New customer onboarding', 'नया ग्राहक जोड़ना', 'नवीन ग्राहक जोडणे')),
    ],
  },
  {
    key: 'target_type',
    labels: L('Target type', 'लक्ष्य प्रकार', 'लक्ष्य प्रकार'),
    values: [
      // Phase 8 (PHASE8_CONTRACT §4): unit CURRENCY / COUNT / PERCENT, aggregation SUM (children add up to at most the
      // parent) / AVG (each child at most 100 %), kpiKey = the KPI definition that measures Planned / Actual.
      v('SALES', 1, L('Sales', 'बिक्री', 'विक्री'), {
        metadata: { unit: 'CURRENCY', aggregation: 'SUM', kpiKey: 'sales_value' },
      }),
      v('VISIT', 2, L('Visit', 'विज़िट', 'भेट'), {
        metadata: { unit: 'COUNT', aggregation: 'SUM', kpiKey: 'completed_visits' },
      }),
      v('COLLECTION', 3, L('Collection', 'वसूली', 'वसुली'), {
        metadata: { unit: 'CURRENCY', aggregation: 'SUM', kpiKey: 'collection_value' },
      }),
      v('NEW_CUSTOMER', 4, L('New customer', 'नया ग्राहक', 'नवीन ग्राहक'), {
        metadata: { unit: 'COUNT', aggregation: 'SUM', kpiKey: 'new_customers' },
      }),
      v('COVERAGE', 5, L('Coverage', 'कवरेज', 'व्याप्ती'), {
        metadata: { unit: 'PERCENT', aggregation: 'AVG', kpiKey: 'coverage_pct' },
      }),
      v('ACTIVITY', 6, L('Activity', 'गतिविधि', 'उपक्रम'), {
        metadata: { unit: 'COUNT', aggregation: 'SUM', kpiKey: 'activities_done' },
      }),
    ],
  },
  {
    key: 'visit_frequency',
    labels: L('Visit frequency', 'विज़िट आवृत्ति', 'भेटीची वारंवारता'),
    values: [
      v('WEEKLY', 1, L('Weekly', 'साप्ताहिक', 'साप्ताहिक'), { metadata: { everyNDays: 7 } }),
      v('FORTNIGHTLY', 2, L('Fortnightly', 'पाक्षिक', 'पाक्षिक'), { metadata: { everyNDays: 14 } }),
      v('MONTHLY', 3, L('Monthly', 'मासिक', 'मासिक'), { metadata: { everyNDays: 30 } }),
      v('CUSTOM', 4, L('Custom (every N days)', 'कस्टम (हर N दिन)', 'कस्टम (दर N दिवसांनी)'), {
        metadata: { everyNDays: null, custom: true },
      }),
    ],
  },
  {
    key: 'attendance_status',
    labels: L('Attendance status', 'उपस्थिति स्थिति', 'उपस्थिती स्थिती'),
    values: [
      // Phase 9 (§3.1): metadata.kind = the technical meaning the status computation reads (organizations rename,
      // recolour or add codes; a code without a kind is never computed, only set by a correction)
      v('PRESENT', 1, L('Present', 'उपस्थित', 'उपस्थित'), { color: '#16A34A', metadata: { kind: 'PRESENT' } }),
      v('ABSENT', 2, L('Absent', 'अनुपस्थित', 'अनुपस्थित'), { color: '#DC2626', metadata: { kind: 'ABSENT' } }),
      v('LATE', 3, L('Late', 'देर से', 'उशिरा'), { color: '#D97706', metadata: { kind: 'LATE' } }),
      v('EARLY_EXIT', 4, L('Early exit', 'जल्दी निकले', 'लवकर निघाले'), {
        color: '#D97706',
        metadata: { kind: 'EARLY_EXIT' },
      }),
      v('HALF_DAY', 5, L('Half-day', 'आधा दिन', 'अर्धा दिवस'), { color: '#CA8A04', metadata: { kind: 'HALF_DAY' } }),
      v('LEAVE', 6, L('Leave', 'छुट्टी', 'रजा'), { color: '#2563EB', metadata: { kind: 'LEAVE' } }),
      v('WEEKLY_OFF', 7, L('Weekly off', 'साप्ताहिक अवकाश', 'साप्ताहिक सुट्टी'), {
        color: '#64748B',
        metadata: { kind: 'WEEKLY_OFF' },
      }),
      v('HOLIDAY', 8, L('Holiday', 'अवकाश', 'सुट्टी'), { color: '#64748B', metadata: { kind: 'HOLIDAY' } }),
      v('ON_DUTY', 9, L('On duty / field', 'ड्यूटी पर / फ़ील्ड', 'कामावर / फील्ड'), {
        color: '#0F766E',
        metadata: { kind: 'ON_DUTY' },
      }),
    ],
  },
  {
    key: 'leave_type',
    labels: L('Leave type', 'छुट्टी का प्रकार', 'रजेचा प्रकार'),
    values: [
      // Phase 9 §4: accrual / carry-forward / half-day / document / negative-balance rules are data
      v('CASUAL', 1, L('Casual', 'आकस्मिक', 'नैमित्तिक'), {
        metadata: { accrualPerMonth: 1, maxPerYear: 12, carryForward: false, paid: true, halfDayAllowed: true },
      }),
      v('SICK', 2, L('Sick', 'बीमारी', 'आजारपण'), {
        metadata: {
          accrualPerMonth: 0.5,
          maxPerYear: 6,
          carryForward: false,
          paid: true,
          halfDayAllowed: true,
          documentAfterDays: 2,
        },
      }),
      v('EARNED', 3, L('Earned', 'अर्जित', 'अर्जित'), {
        metadata: {
          accrualPerMonth: 1.25,
          maxPerYear: 15,
          carryForward: true,
          carryForwardMax: 30,
          paid: true,
          halfDayAllowed: false,
        },
      }),
      v('UNPAID', 4, L('Unpaid', 'अवैतनिक', 'बिनपगारी'), {
        metadata: { accrualPerMonth: 0, paid: false, halfDayAllowed: true, allowNegative: true },
      }),
    ],
  },
  {
    key: 'expense_type',
    labels: L('Expense type', 'खर्च का प्रकार', 'खर्चाचा प्रकार'),
    values: [
      // Phase 9 (§8): distanceBased → GPS distance suggestion; receiptRequired → NO_RECEIPT without a receipt
      v('TA_DA', 1, L('TA / DA', 'टीए / डीए', 'टीए / डीए'), {
        metadata: { distanceBased: true, receiptRequired: false },
      }),
      v('FUEL', 2, L('Fuel', 'ईंधन', 'इंधन'), { metadata: { distanceBased: true, receiptRequired: false } }),
      v('LODGING', 3, L('Lodging', 'ठहरना', 'निवास'), { metadata: { distanceBased: false, receiptRequired: true } }),
      v('CLIENT_MEALS', 4, L('Client meals', 'ग्राहक भोजन', 'ग्राहक भोजन'), {
        metadata: { distanceBased: false, receiptRequired: true },
      }),
      v('MISC', 5, L('Miscellaneous', 'विविध', 'इतर'), { metadata: { distanceBased: false, receiptRequired: false } }),
    ],
  },
  {
    // Phase 9 (§8): expense export profiles — column lists of the export file (data, editable)
    key: 'expense_export_profile',
    labels: L('Expense export profile', 'खर्च निर्यात प्रोफ़ाइल', 'खर्च निर्यात प्रोफाइल'),
    values: [
      v('PAYROLL', 1, L('Payroll', 'पेरोल', 'पगार'), {
        metadata: {
          level: 'CLAIM',
          columns: [
            'employeeCode',
            'employeeName',
            'claimNumber',
            'periodFrom',
            'periodTo',
            'approvedAmount',
            'currency',
          ],
        },
      }),
      v('ACCOUNTING', 2, L('Accounting', 'लेखांकन', 'लेखा'), {
        metadata: {
          level: 'ITEM',
          columns: [
            'claimNumber',
            'employeeCode',
            'employeeName',
            'date',
            'typeCode',
            'amount',
            'approvedAmount',
            'distanceKm',
            'description',
            'currency',
          ],
        },
      }),
    ],
  },
  {
    key: 'issue_type',
    labels: L('Issue / coordination type', 'समस्या / समन्वय प्रकार', 'अडचण / समन्वय प्रकार'),
    values: [
      v('VISIT_PROBLEM', 1, L('Visit problem', 'विज़िट समस्या', 'भेटीतील अडचण')),
      v('CUSTOMER_ISSUE', 2, L('Customer issue', 'ग्राहक समस्या', 'ग्राहक अडचण')),
      v('ROUTE_ISSUE', 3, L('Route issue', 'रास्ते की समस्या', 'मार्गाची अडचण')),
      v('STOCK_ISSUE', 4, L('Stock issue', 'स्टॉक समस्या', 'साठ्याची अडचण')),
      // Phase 10 (D-13): an open INSTRUCTION issue with a customer becomes a weekly plan visit (source ISSUE)
      v('INSTRUCTION', 5, L('Instruction', 'निर्देश', 'सूचना'), { metadata: { plannable: true } }),
      v('ESCALATION', 6, L('Escalation', 'आगे भेजना', 'वरिष्ठांकडे पाठवणे')),
    ],
  },
  {
    key: 'notification_event',
    labels: L('Notification event', 'सूचना घटना', 'सूचना घटना'),
    values: [
      v('PLAN_NEW', 1, L('New plan', 'नया प्लान', 'नवीन प्लॅन')),
      v('PLAN_SUBMITTED', 2, L('Plan submitted', 'प्लान जमा', 'प्लॅन सादर')),
      v('PLAN_APPROVED', 3, L('Plan approved', 'प्लान स्वीकृत', 'प्लॅन मंजूर')),
      v('PLAN_REJECTED', 4, L('Plan rejected', 'प्लान अस्वीकृत', 'प्लॅन नामंजूर')),
      v('ASSIGNMENT_NEW', 5, L('New assignment', 'नया असाइनमेंट', 'नवीन नेमणूक')),
      v('REASSIGNMENT', 6, L('Reassignment', 'पुनः असाइनमेंट', 'पुनर्नेमणूक')),
      v('VISIT_MISSED', 7, L('Missed visit', 'छूटी विज़िट', 'चुकलेली भेट')),
      v('VISIT_PENDING', 8, L('Pending visit', 'लंबित विज़िट', 'प्रलंबित भेट')),
      v('CARRY_FORWARD', 9, L('Carry forward', 'आगे बढ़ाया', 'पुढे नेले')),
      v('ABSENCE_REPLANNING', 10, L('Absence replanning', 'अनुपस्थिति पुनर्योजना', 'गैरहजेरी पुनर्नियोजन')),
      v('TARGET_SHORTFALL', 11, L('Target shortfall', 'लक्ष्य में कमी', 'लक्ष्यातील तूट')),
      v('LEAVE_REQUEST', 12, L('Leave request / decision', 'छुट्टी अनुरोध / निर्णय', 'रजा विनंती / निर्णय')),
      v('ATTENDANCE_CORRECTION', 13, L('Attendance correction', 'उपस्थिति सुधार', 'उपस्थिती दुरुस्ती')),
      v(
        'APPROVAL_PENDING',
        14,
        L('Approval pending (SLA reminder)', 'अनुमोदन लंबित (SLA याद)', 'मंजुरी प्रलंबित (SLA आठवण)'),
        {
          metadata: { mandatory: false },
        },
      ),
      v('ESCALATION', 15, L('Escalation', 'एस्केलेशन', 'वरिष्ठांकडे पाठवणे'), { metadata: { mandatory: true } }),
      v('TASK_ASSIGNED', 16, L('Task assigned', 'कार्य सौंपा गया', 'काम सोपवले')),
      v('TASK_OVERDUE', 17, L('Task overdue', 'कार्य विलंबित', 'काम थकीत')),
      v('LATE_CHECK_IN', 18, L('Late check-in', 'देर से चेक-इन', 'उशिरा चेक-इन')),
      v('EMPLOYEE_OFFLINE', 19, L('Employee offline / GPS off', 'कर्मचारी ऑफ़लाइन / GPS बंद', 'कर्मचारी ऑफलाइन / GPS बंद')),
      v('EXPENSE', 20, L('Expense submitted / decided', 'खर्च जमा / निर्णय', 'खर्च सादर / निर्णय')),
      v('SUBSCRIPTION_EXPIRING', 21, L('Subscription expiring', 'सदस्यता समाप्त हो रही है', 'सदस्यता संपत आहे'), {
        metadata: { daysBefore: [30, 15, 7, 1], mandatory: true },
      }),
      v('ORG_SUSPENDED', 22, L('Organization suspended', 'संगठन निलंबित', 'संस्था निलंबित'), {
        metadata: { mandatory: true },
      }),
      v('NEW_DEVICE_LOGIN', 23, L('New device login', 'नए डिवाइस से लॉगिन', 'नवीन डिव्हाइसवरून लॉगिन'), {
        metadata: { mandatory: true },
      }),
      v('SECURITY_ALERT', 24, L('Security alert', 'सुरक्षा अलर्ट', 'सुरक्षा इशारा'), { metadata: { mandatory: true } }),
      v('ROLE_CHANGE', 25, L('Role change', 'भूमिका परिवर्तन', 'भूमिका बदल')),
      v('APP_UPDATE', 26, L('App update / force update', 'ऐप अपडेट / अनिवार्य अपडेट', 'ॲप अपडेट / सक्तीचे अपडेट'), {
        metadata: { mandatory: true },
      }),
      v('MAINTENANCE', 27, L('Maintenance', 'रखरखाव', 'देखभाल'), { metadata: { mandatory: true } }),
      v('APPROVAL_DECIDED', 28, L('Approval decided', 'अनुमोदन निर्णय', 'मंजुरी निर्णय')),
      // Phase 9 (§2): categories for the new producers
      v('ISSUE_UPDATE', 29, L('Issue updates', 'समस्या अपडेट', 'अडचण अद्यतने')),
      v('TASK_UPDATE', 30, L('Task updates', 'कार्य अपडेट', 'काम अद्यतने')),
      v('ATTENDANCE_ALERT', 31, L('Attendance alerts', 'उपस्थिति अलर्ट', 'उपस्थिती इशारे')),
      v('WORKFLOW_UPDATE', 32, L('Record updates', 'रिकॉर्ड अपडेट', 'नोंद अद्यतने')),
      // Phase 11 (§6.7, §8.1): in-app only by default (no push: nothing to do on the phone)
      v('EXPORT_READY', 33, L('Exports', 'एक्सपोर्ट', 'एक्सपोर्ट'), { metadata: { defaultChannels: ['IN_APP'] } }),
      v('PRODUCT_NOTICE', 34, L('Product notices', 'उत्पाद सूचनाएँ', 'उत्पादन सूचना'), {
        metadata: { defaultChannels: ['IN_APP'] },
      }),
    ],
  },
  ...PHASE7_MASTERS,
  // ── Phase 9 (§3.1 / §10.7): attendance ──
  {
    // statusKind = the attendance status kind of a normal day of this work type; geofenceAnchor overrides the policy
    key: 'work_type',
    labels: L('Work type', 'कार्य का प्रकार', 'कामाचा प्रकार'),
    values: [
      v('FIELD', 1, L('Field work', 'फ़ील्ड कार्य', 'फील्ड काम'), {
        metadata: { statusKind: 'ON_DUTY', geofenceAnchor: 'FIRST_CUSTOMER' },
      }),
      v('OFFICE', 2, L('Office', 'ऑफ़िस', 'ऑफिस'), { metadata: { statusKind: 'PRESENT', geofenceAnchor: 'OFFICE' } }),
    ],
  },
  {
    key: 'attendance_correction_reason',
    labels: L('Attendance correction reason', 'उपस्थिति सुधार का कारण', 'उपस्थिती दुरुस्तीचे कारण'),
    values: [
      v('FORGOT_CHECK_IN', 1, L('Forgot to check in', 'चेक-इन करना भूल गए', 'चेक-इन करायला विसरलो')),
      v('FORGOT_CHECK_OUT', 2, L('Forgot to check out', 'चेक-आउट करना भूल गए', 'चेक-आउट करायला विसरलो')),
      v('APP_PROBLEM', 3, L('App / device problem', 'ऐप / डिवाइस समस्या', 'ॲप / डिव्हाइस अडचण')),
      v('NO_NETWORK', 4, L('No network', 'नेटवर्क नहीं', 'नेटवर्क नाही')),
      v('WRONG_TIME', 5, L('Wrong time recorded', 'गलत समय दर्ज', 'चुकीची वेळ नोंदली')),
      v('OFFICIAL_DUTY', 6, L('On official duty', 'आधिकारिक ड्यूटी पर', 'अधिकृत कामावर')),
      v('OTHER', 7, L('Other', 'अन्य', 'इतर'), { metadata: { remarkRequired: true } }),
    ],
  },
  {
    // attendanceAnchor: geofences of this type are the OFFICE anchor of attendance (territory node or an ancestor)
    key: 'geofence_type',
    labels: L('Geofence type', 'जियोफ़ेंस प्रकार', 'जिओफेन्स प्रकार'),
    values: [
      v('OFFICE', 1, L('Office', 'ऑफ़िस', 'ऑफिस'), { metadata: { attendanceAnchor: true } }),
      v('CUSTOMER', 2, L('Customer', 'ग्राहक', 'ग्राहक')),
      v('TERRITORY', 3, L('Territory', 'क्षेत्र', 'क्षेत्र')),
      v('OTHER', 4, L('Other', 'अन्य', 'इतर')),
    ],
  },
  {
    // Phase 8 review (M9): exception actions — code = technical action; labels, order, active and metadata (enabled,
    // kinds, reasonRequired, dateRequired, userRequired) are organization data.
    key: 'exception_action',
    labels: L('Exception action', 'अपवाद कार्रवाई', 'अपवाद कृती'),
    values: [
      v('RESCHEDULE', 1, L('Reschedule', 'दूसरे दिन करें', 'दुसऱ्या दिवशी करा'), {
        metadata: xa(MOVE_KINDS, { dateRequired: true }),
      }),
      v('REASSIGN', 2, L('Reassign', 'दूसरे को सौंपें', 'दुसऱ्याला सोपवा'), {
        metadata: xa(MOVE_KINDS, { userRequired: true }),
      }),
      v('CARRY_FORWARD', 3, L('Carry forward', 'आगे बढ़ाएँ', 'पुढे न्या'), {
        metadata: xa(MOVE_KINDS, { dateRequired: true }),
      }),
      v('CANCEL', 4, L('Cancel the work', 'काम रद्द करें', 'काम रद्द करा'), {
        metadata: xa(MOVE_KINDS, { reasonRequired: true }),
      }),
      v('ESCALATE', 5, L('Escalate', 'ऊपर भेजें', 'वरिष्ठांकडे पाठवा'), { metadata: xa(ALL_KINDS) }),
      v('CLOSE', 6, L('Close', 'बंद करें', 'बंद करा'), { metadata: xa(ALL_KINDS, { reasonRequired: true }) }),
    ],
  },
  {
    // Phase 11 (§1.4): age groups of open work and open amounts, whole organization days; toDays null = no upper end
    key: 'ageing_bucket',
    labels: L('Age group', 'आयु वर्ग', 'कालावधी गट'),
    values: [
      v('D0_7', 1, L('0–7 days', '0–7 दिन', '0–7 दिवस'), { metadata: { fromDays: 0, toDays: 7 } }),
      v('D8_30', 2, L('8–30 days', '8–30 दिन', '8–30 दिवस'), { metadata: { fromDays: 8, toDays: 30 } }),
      v('D31_PLUS', 3, L('31 days and more', '31 दिन और अधिक', '31 दिवस आणि अधिक'), {
        metadata: { fromDays: 31, toDays: null },
      }),
    ],
  },
];

/**
 * Terminology catalogue (platform table terminology_terms): the term keys clients render through tenant terminology.
 * Organizations override the labels only (tenant_terminology); unknown keys are refused.
 */
export const TERM_CATALOGUE: { key: string; group: string; labels: L3 }[] = [
  { key: 'customer', group: 'field', labels: L('Customer', 'ग्राहक', 'ग्राहक') },
  { key: 'customers', group: 'field', labels: L('Customers', 'ग्राहक', 'ग्राहक') },
  { key: 'visit', group: 'field', labels: L('Visit', 'विज़िट', 'भेट') },
  { key: 'visits', group: 'field', labels: L('Visits', 'विज़िट', 'भेटी') },
  { key: 'beat', group: 'planning', labels: L('Beat', 'बीट', 'बीट') },
  { key: 'beats', group: 'planning', labels: L('Beats', 'बीट', 'बीट') },
  { key: 'beat_plan', group: 'planning', labels: L('Beat plan', 'बीट प्लान', 'बीट प्लॅन') },
  { key: 'territory', group: 'planning', labels: L('Territory', 'क्षेत्र', 'क्षेत्र') },
  { key: 'territories', group: 'planning', labels: L('Territories', 'क्षेत्र', 'क्षेत्रे') },
  { key: 'route', group: 'planning', labels: L('Route', 'रूट', 'मार्ग') },
  { key: 'target', group: 'planning', labels: L('Target', 'लक्ष्य', 'लक्ष्य') },
  { key: 'task', group: 'field', labels: L('Task', 'कार्य', 'काम') },
  { key: 'tasks', group: 'field', labels: L('Tasks', 'कार्य', 'कामे') },
  { key: 'claim', group: 'field', labels: L('Expense claim', 'खर्च दावा', 'खर्च दावा') },
  { key: 'claims', group: 'field', labels: L('Expense claims', 'खर्च दावे', 'खर्च दावे') },
  { key: 'order', group: 'field', labels: L('Order', 'ऑर्डर', 'ऑर्डर') },
  { key: 'employee', group: 'people', labels: L('Employee', 'कर्मचारी', 'कर्मचारी') },
  { key: 'employees', group: 'people', labels: L('Employees', 'कर्मचारी', 'कर्मचारी') },
  { key: 'manager', group: 'people', labels: L('Manager', 'मैनेजर', 'व्यवस्थापक') },
  { key: 'team', group: 'people', labels: L('Team', 'टीम', 'टीम') },
  { key: 'approval', group: 'people', labels: L('Approval', 'अनुमोदन', 'मंजुरी') },
  { key: 'attendance', group: 'people', labels: L('Attendance', 'उपस्थिति', 'हजेरी') },
  { key: 'leave', group: 'people', labels: L('Leave', 'छुट्टी', 'रजा') },
  // Phase 7 review: organizations rename the customer tax identifier (e.g. "GSTIN")
  { key: 'tax_id', group: 'field', labels: L('Tax ID', 'टैक्स आईडी', 'कर क्रमांक') },
  // 2026-12-17: postal code label of customer addresses (mobile + web)
  { key: 'pin_code', group: 'field', labels: L('Postal code', 'पिन कोड', 'पिन कोड') },
  // Phase 8 (P8-S5): plan change requests in the approval inbox — the request's own name, action and states
  { key: 'plan_change', group: 'planning', labels: L('Plan change', 'प्लान परिवर्तन', 'प्लॅन बदल') },
  {
    key: 'plan_change_request',
    group: 'planning',
    labels: L('Request change', 'परिवर्तन का अनुरोध', 'बदलाची विनंती'),
  },
  { key: 'plan_change_pending', group: 'planning', labels: L('Pending', 'लंबित', 'प्रलंबित') },
  { key: 'plan_change_approved', group: 'planning', labels: L('Approved', 'स्वीकृत', 'मंजूर') },
  { key: 'plan_change_rejected', group: 'planning', labels: L('Rejected', 'अस्वीकृत', 'नाकारले') },
  { key: 'plan_change_cancelled', group: 'planning', labels: L('Cancelled', 'रद्द', 'रद्द') },
  // simulator re-test: decision / status words in notifications when the record has no workflow of its own
  // (approval requests, organization status); `status_<code>` (PHASE9_CONTRACT §11.14)
  { key: 'status_pending', group: 'status', labels: L('Pending', 'लंबित', 'प्रलंबित') },
  { key: 'status_approved', group: 'status', labels: L('Approved', 'स्वीकृत', 'मंजूर') },
  { key: 'status_rejected', group: 'status', labels: L('Rejected', 'अस्वीकृत', 'नाकारले') },
  {
    key: 'status_returned',
    group: 'status',
    labels: L('Returned for changes', 'बदलाव के लिए लौटाया', 'बदलासाठी परत पाठवले'),
  },
  { key: 'status_cancelled', group: 'status', labels: L('Cancelled', 'रद्द', 'रद्द') },
  { key: 'status_paid', group: 'status', labels: L('Paid', 'भुगतान हुआ', 'पैसे दिले') },
  { key: 'status_active', group: 'status', labels: L('Active', 'सक्रिय', 'सक्रिय') },
  { key: 'status_suspended', group: 'status', labels: L('Suspended', 'निलंबित', 'निलंबित') },
  // Phase 10 (PHASE10_CONTRACT §7.1, GAPS "server role names not translated"): `role_<template key>` names the system
  // roles in hi / mr; an organization renames them like any term. Generated from the role templates (one source).
  ...ROLE_TEMPLATES.filter((t) => !t.platformOnly).map((t) => ({
    key: roleTermKey(t.key),
    group: 'role',
    labels: L(t.labels.en, t.labels.hi, t.labels.mr),
  })),
];

/**
 * Phase 9 (PHASE9_CONTRACT §2): channel metadata of the notification events — `{ enabled, urgent, mandatory
 * (platform floor), defaultChannels }`. Data: organizations change enabled / urgent / channels (admin API); a
 * platform-mandatory event cannot be disabled or muted.
 */
const URGENT_EVENTS = new Set(['ESCALATION', 'SECURITY_ALERT', 'NEW_DEVICE_LOGIN', 'ORG_SUSPENDED', 'MAINTENANCE']);
const EMAIL_EVENTS = new Set(['SECURITY_ALERT', 'NEW_DEVICE_LOGIN', 'ORG_SUSPENDED', 'SUBSCRIPTION_EXPIRING']);
export function notificationEventMetadata(code: string, base: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    urgent: URGENT_EVENTS.has(code),
    mandatory: false,
    defaultChannels: EMAIL_EVENTS.has(code) ? ['IN_APP', 'PUSH', 'EMAIL'] : ['IN_APP', 'PUSH'],
    ...base,
  };
}
for (const m of MASTER_DEFAULTS) {
  if (m.key !== 'notification_event') continue;
  m.values = m.values.map((x) => ({ ...x, metadata: notificationEventMetadata(x.code, x.metadata) }));
}
