/**
 * Default configurable masters (BUILD_GUIDE D.2, Appendix A2.1) and the terminology catalogue (F.3.6) — Phase 6.
 * DATA, not code: copied into every new organization by the STANDARD template (prisma/seed-catalogue.ts) and the demo /
 * test seed; organizations edit / reorder / deactivate them afterwards. Seeded values are `isSystem` (they cannot be
 * deleted, only deactivated). hi / mr labels are first drafts for the i18n review.
 */
type L3 = { en: string; hi: string; mr: string };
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
      v('ORDER', 1, L('Order taken', 'ऑर्डर मिला', 'ऑर्डर मिळाली')),
      v('COLLECTION', 2, L('Payment collected', 'भुगतान प्राप्त', 'पेमेंट मिळाले')),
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
      v('SALES', 1, L('Sales', 'बिक्री', 'विक्री')),
      v('VISIT', 2, L('Visit', 'विज़िट', 'भेट')),
      v('COLLECTION', 3, L('Collection', 'वसूली', 'वसुली')),
      v('NEW_CUSTOMER', 4, L('New customer', 'नया ग्राहक', 'नवीन ग्राहक')),
      v('COVERAGE', 5, L('Coverage', 'कवरेज', 'व्याप्ती')),
      v('ACTIVITY', 6, L('Activity', 'गतिविधि', 'उपक्रम')),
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
      v('PRESENT', 1, L('Present', 'उपस्थित', 'उपस्थित'), { color: '#16A34A' }),
      v('ABSENT', 2, L('Absent', 'अनुपस्थित', 'अनुपस्थित'), { color: '#DC2626' }),
      v('LATE', 3, L('Late', 'देर से', 'उशिरा'), { color: '#D97706' }),
      v('EARLY_EXIT', 4, L('Early exit', 'जल्दी निकले', 'लवकर निघाले'), { color: '#D97706' }),
      v('HALF_DAY', 5, L('Half-day', 'आधा दिन', 'अर्धा दिवस'), { color: '#CA8A04' }),
      v('LEAVE', 6, L('Leave', 'छुट्टी', 'रजा'), { color: '#2563EB' }),
      v('WEEKLY_OFF', 7, L('Weekly off', 'साप्ताहिक अवकाश', 'साप्ताहिक सुट्टी'), { color: '#64748B' }),
      v('HOLIDAY', 8, L('Holiday', 'अवकाश', 'सुट्टी'), { color: '#64748B' }),
      v('ON_DUTY', 9, L('On duty / field', 'ड्यूटी पर / फ़ील्ड', 'कामावर / फील्ड'), { color: '#0F766E' }),
    ],
  },
  {
    key: 'leave_type',
    labels: L('Leave type', 'छुट्टी का प्रकार', 'रजेचा प्रकार'),
    values: [
      v('CASUAL', 1, L('Casual', 'आकस्मिक', 'नैमित्तिक'), { metadata: { accrualPerMonth: 1, maxPerYear: 12 } }),
      v('SICK', 2, L('Sick', 'बीमारी', 'आजारपण'), { metadata: { accrualPerMonth: 0.5, maxPerYear: 6 } }),
      v('EARNED', 3, L('Earned', 'अर्जित', 'अर्जित'), {
        metadata: { accrualPerMonth: 1.25, maxPerYear: 15, carryForward: true },
      }),
      v('UNPAID', 4, L('Unpaid', 'अवैतनिक', 'बिनपगारी'), { metadata: { accrualPerMonth: 0, paid: false } }),
    ],
  },
  {
    key: 'expense_type',
    labels: L('Expense type', 'खर्च का प्रकार', 'खर्चाचा प्रकार'),
    values: [
      v('TA_DA', 1, L('TA / DA', 'टीए / डीए', 'टीए / डीए')),
      v('FUEL', 2, L('Fuel', 'ईंधन', 'इंधन')),
      v('LODGING', 3, L('Lodging', 'ठहरना', 'निवास')),
      v('CLIENT_MEALS', 4, L('Client meals', 'ग्राहक भोजन', 'ग्राहक भोजन')),
      v('MISC', 5, L('Miscellaneous', 'विविध', 'इतर')),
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
      v('INSTRUCTION', 5, L('Instruction', 'निर्देश', 'सूचना')),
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
  { key: 'attendance', group: 'people', labels: L('Attendance', 'उपस्थिति', 'उपस्थिती') },
  { key: 'leave', group: 'people', labels: L('Leave', 'छुट्टी', 'रजा') },
];
