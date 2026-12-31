import { Prisma } from '../../../generated/prisma/client.js';
import { REPORTING_TREE, TERRITORY_TREE } from '../../../hierarchy/hierarchy-sql.js';
import { HANDED_OVER } from '../../../contracts/system-reason.js';
import { PERM } from '../../../rbac/permission-keys.js';
import { type DatasetDef, personOwner, type SourceContext } from '../builder-types.js';
import { checkInDistance } from './distance.js';
import { COMMON as C, contact, expr, field, L, LOCATION, minutesBetween } from './fields.js';

/**
 * The datasets of the platform (PHASE11_CONTRACT §5.2). Every source selects the live rows of the organization; the
 * owner columns carry the scope, `__id` / `__created` the ageing of records with a workflow (§5.5), `__custom` the
 * custom fields of the target.
 */
const t = (ctx: SourceContext) => Prisma.sql`${ctx.tenantId}::uuid`;

const attendanceDay: DatasetDef = {
  key: 'attendance_day',
  labels: L('Attendance days', 'उपस्थिति के दिन', 'उपस्थितीचे दिवस'),
  term: 'attendance',
  kind: 'CORE',
  module: 'attendance',
  viewKeys: [PERM.attendanceView],
  owner: personOwner(),
  source: (ctx) => Prisma.sql`SELECT d.*, d.id::text AS __key, d.user_id AS __user
      FROM attendance_days d WHERE d.tenant_id = ${t(ctx)} AND d.deleted_at IS NULL`,
  dateFields: ['date', 'check_in_at'],
  defaultPeriod: 'THIS_MONTH',
  fields: [
    field('date', C.date, 'date', 'date', 'NONE', { dateField: true }),
    field('employee', C.employee, 'user', 'user_id', 'NONE', { term: 'employee' }),
    field('status', C.status, 'master', 'status_code', 'NONE', { list: 'attendance_status' }),
    field('work_type', L('Work type', 'कार्य का प्रकार', 'कामाचा प्रकार'), 'master', 'work_type_code', 'NONE', {
      list: 'work_type',
    }),
    field('leave_type', L('Leave type', 'छुट्टी का प्रकार', 'रजेचा प्रकार'), 'master', 'leave_type_code', 'NONE', {
      list: 'leave_type',
    }),
    field('check_in_at', L('Check-in', 'चेक-इन', 'चेक-इन'), 'datetime', 'check_in_at', 'NONE', { dateField: true }),
    field('check_out_at', L('Check-out', 'चेक-आउट', 'चेक-आउट'), 'datetime'),
    field('late_minutes', L('Late by', 'देरी', 'उशीर'), 'duration'),
    field('early_exit_minutes', L('Left early by', 'जल्दी गए', 'लवकर गेले'), 'duration'),
    field('worked_minutes', L('Time worked', 'काम का समय', 'कामाचा वेळ'), 'duration'),
    field('break_minutes', L('Break time', 'विराम का समय', 'विश्रांतीचा वेळ'), 'duration'),
    field('auto_checked_out', L('Checked out by the system', 'सिस्टम ने चेक-आउट किया', 'सिस्टमने चेक-आउट केले'), 'boolean'),
    field(
      'check_in_lat',
      L('Check-in latitude', 'चेक-इन अक्षांश', 'चेक-इन अक्षांश'),
      'number',
      'check_in_lat',
      'LOCATION',
      LOCATION,
    ),
    field(
      'check_in_lng',
      L('Check-in longitude', 'चेक-इन देशांतर', 'चेक-इन रेखांश'),
      'number',
      'check_in_lng',
      'LOCATION',
      LOCATION,
    ),
    field(
      'check_in_accuracy_m',
      L('Check-in accuracy (m)', 'चेक-इन सटीकता (मी)', 'चेक-इन अचूकता (मी)'),
      'number',
      'check_in_accuracy_m',
      'LOCATION',
      LOCATION,
    ),
  ],
};

const attendanceCorrection: DatasetDef = {
  key: 'attendance_correction',
  labels: L('Attendance corrections', 'उपस्थिति सुधार', 'उपस्थिती दुरुस्ती'),
  kind: 'CORE',
  module: 'attendance',
  viewKeys: [PERM.attendanceView],
  owner: personOwner(),
  source: (ctx) => Prisma.sql`SELECT a.*, a.id::text AS __key, a.user_id AS __user, a.id AS __id,
        a.created_at AS __created
      FROM attendance_corrections a WHERE a.tenant_id = ${t(ctx)}`,
  dateFields: ['date', 'created_at'],
  defaultPeriod: 'THIS_MONTH',
  workflow: { entityKey: 'attendance_correction' },
  fields: [
    field('date', C.date, 'date', 'date', 'NONE', { dateField: true }),
    field('employee', C.employee, 'user', 'user_id', 'NONE', { term: 'employee' }),
    field('status', C.status, 'status', 'status', 'NONE', { workflow: 'attendance_correction' }),
    field('kind', C.type, 'text'),
    field('reason', L('Reason', 'कारण', 'कारण'), 'master', 'reason_code', 'NONE', {
      list: 'attendance_correction_reason',
    }),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
    field('decided_at', C.decidedAt, 'datetime'),
    field('decided_by', C.decidedBy, 'user'),
    expr('decision_minutes', L('Time to decide', 'निर्णय में लगा समय', 'निर्णयास लागलेला वेळ'), 'duration', (s) =>
      minutesBetween(Prisma.sql`${s}.created_at`, Prisma.sql`${s}.decided_at`),
    ),
  ],
};

const leaveRequest: DatasetDef = {
  key: 'leave_request',
  labels: L('Leave requests', 'छुट्टी के अनुरोध', 'रजेच्या विनंत्या'),
  term: 'leave',
  kind: 'CORE',
  module: 'attendance',
  viewKeys: [PERM.attendanceView],
  owner: personOwner(),
  source: (ctx) => Prisma.sql`SELECT l.*, l.id::text AS __key, l.user_id AS __user, l.id AS __id,
        l.created_at AS __created
      FROM leave_requests l WHERE l.tenant_id = ${t(ctx)}`,
  dateFields: ['from_date', 'to_date', 'created_at'],
  defaultPeriod: 'THIS_MONTH',
  workflow: { entityKey: 'leave_request' },
  fields: [
    field('from_date', L('From', 'से', 'पासून'), 'date', 'from_date', 'NONE', { dateField: true }),
    field('to_date', L('To', 'तक', 'पर्यंत'), 'date', 'to_date', 'NONE', { dateField: true }),
    field('employee', C.employee, 'user', 'user_id', 'NONE', { term: 'employee' }),
    field('type', L('Leave type', 'छुट्टी का प्रकार', 'रजेचा प्रकार'), 'master', 'type_code', 'NONE', {
      list: 'leave_type',
    }),
    field('days', L('Days', 'दिन', 'दिवस'), 'number'),
    field('status', C.status, 'status', 'status', 'NONE', { workflow: 'leave_request' }),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
    field('decided_at', C.decidedAt, 'datetime'),
    field('decided_by', C.decidedBy, 'user'),
  ],
};

const visit: DatasetDef = {
  key: 'visit',
  labels: L('Visits', 'विज़िट', 'भेटी'),
  term: 'visits',
  kind: 'CORE',
  module: 'visits',
  viewKeys: [PERM.visitView],
  owner: personOwner(),
  customTarget: 'visit',
  customPlaces: 'PERSON',
  source: (ctx) => Prisma.sql`SELECT v.*, v.id::text AS __key, v.user_id AS __user, v.id AS __id,
        v.created_at AS __created, v.custom_data AS __custom
      FROM visits v WHERE v.tenant_id = ${t(ctx)} AND v.deleted_at IS NULL`,
  dateFields: ['planned_date', 'check_in_at'],
  defaultPeriod: 'THIS_MONTH',
  workflow: { entityKey: 'visit' },
  fields: [
    field('planned_date', L('Visit date', 'विज़िट की तारीख', 'भेटीची तारीख'), 'date', 'planned_date', 'NONE', {
      dateField: true,
    }),
    field('employee', C.employee, 'user', 'user_id', 'NONE', { term: 'employee' }),
    field('customer', C.customer, 'customer', 'customer_id', 'NONE', { term: 'customer' }),
    field('status', C.status, 'status', 'status', 'NONE', { workflow: 'visit' }),
    field('source', L('Planned or not', 'नियोजित या नहीं', 'नियोजित की नाही'), 'status', 'source', 'NONE', {
      values: [
        { code: 'PLANNED', labels: L('Planned', 'नियोजित', 'नियोजित') },
        { code: 'UNPLANNED', labels: L('Unplanned', 'अनियोजित', 'अनियोजित') },
      ],
    }),
    field('outcome', L('Outcome', 'परिणाम', 'निकाल'), 'master', 'outcome', 'NONE', { list: 'visit_outcome' }),
    field('purpose', L('Purpose', 'उद्देश्य', 'उद्देश'), 'master', 'purpose_code', 'NONE', { list: 'visit_purpose' }),
    field('missed_reason', L('Reason missed', 'छूटने का कारण', 'चुकण्याचे कारण'), 'master', 'missed_reason', 'NONE', {
      list: 'missed_reason',
    }),
    field('check_in_at', L('Check-in', 'चेक-इन', 'चेक-इन'), 'datetime', 'check_in_at', 'NONE', { dateField: true }),
    field('check_out_at', L('Check-out', 'चेक-आउट', 'चेक-आउट'), 'datetime'),
    field('duration_min', L('Time spent', 'बिताया समय', 'घालवलेला वेळ'), 'duration'),
    field('productive', L('Productive', 'उत्पादक', 'उत्पादक'), 'boolean'),
    // P11-C70: the distance to the customer and the result of the radius are part of the visit, no location log;
    // limited by §4.2d for whoever may not see this person's positions (checkInDistance)
    expr(
      'check_in_distance_m',
      L('Distance from customer (m)', 'ग्राहक से दूरी (मी)', 'ग्राहकापासून अंतर (मी)'),
      'meters',
      (s, ctx) => checkInDistance(s, ctx),
    ),
    field('radius_result', L('Within the radius', 'दायरे के अंदर', 'त्रिज्येच्या आत'), 'text'),
    field(
      'check_in_lat',
      L('Check-in latitude', 'चेक-इन अक्षांश', 'चेक-इन अक्षांश'),
      'number',
      'check_in_lat',
      'LOCATION',
      LOCATION,
    ),
    field(
      'check_in_lng',
      L('Check-in longitude', 'चेक-इन देशांतर', 'चेक-इन रेखांश'),
      'number',
      'check_in_lng',
      'LOCATION',
      LOCATION,
    ),
    field(
      'check_in_accuracy_m',
      L('Check-in accuracy (m)', 'चेक-इन सटीकता (मी)', 'चेक-इन अचूकता (मी)'),
      'number',
      'check_in_accuracy_m',
      'LOCATION',
      LOCATION,
    ),
    field('created_at', C.created, 'datetime'),
  ],
};

const customer: DatasetDef = {
  key: 'customer',
  labels: L('Customers', 'ग्राहक', 'ग्राहक'),
  term: 'customers',
  kind: 'CORE',
  module: 'customers',
  viewKeys: [PERM.customerView],
  owner: { parts: [{ customer: { assigned: '__assigned', territory: '__territory', id: '__id' } }], join: 'ANY' },
  exportKeys: [PERM.customerExport],
  customTarget: 'customer',
  source: (ctx) => Prisma.sql`SELECT c.*, c.id::text AS __key, c.assigned_user_id AS __assigned,
        c.territory_node_id AS __territory, c.id AS __id, c.created_at AS __created, c.custom_data AS __custom
      FROM customers c WHERE c.tenant_id = ${t(ctx)} AND c.deleted_at IS NULL`,
  dateFields: ['created_at'],
  defaultPeriod: null,
  fields: [
    field('code', L('Code', 'कोड', 'कोड'), 'text'),
    field('name', L('Name', 'नाम', 'नाव'), 'text', 'name', 'NONE', { personal: true }),
    field('phone', L('Phone', 'फ़ोन', 'फोन'), 'text', 'phone', 'CONTACT', contact(PERM.customerView, 'customers')),
    field('email', L('E-mail', 'ई-मेल', 'ई-मेल'), 'text', 'email', 'CONTACT', contact(PERM.customerView, 'customers')),
    field('assigned', L('Assigned to', 'किसे सौंपा', 'कोणाकडे सोपवले'), 'user', 'assigned_user_id', 'NONE', {
      term: 'employee',
    }),
    field('territory', C.territory, 'node', 'territory_node_id', 'NONE', { term: 'territory', tree: TERRITORY_TREE }),
    field('type', L('Customer type', 'ग्राहक का प्रकार', 'ग्राहकाचा प्रकार'), 'master', 'customer_type', 'NONE', {
      list: 'customer_type',
    }),
    field('class', L('Class', 'श्रेणी', 'वर्ग'), 'master', 'customer_class', 'NONE', { list: 'customer_class' }),
    field('category', L('Category', 'वर्ग', 'प्रवर्ग'), 'master', 'category', 'NONE', { list: 'customer_category' }),
    field('priority', L('Priority', 'प्राथमिकता', 'प्राधान्य'), 'master', 'priority', 'NONE', { list: 'priority' }),
    field('status', C.status, 'master', 'status', 'NONE', { list: 'customer_status' }),
    field('verification', L('Verification', 'सत्यापन', 'पडताळणी'), 'status', 'verification_status', 'NONE', {
      workflow: 'customer_verification',
    }),
    // §5.2: the place of the customer's address belongs to customer.record.view
    field('city', L('City', 'शहर', 'शहर'), 'text'),
    field('district', L('District', 'ज़िला', 'जिल्हा'), 'text'),
    field('state', L('State', 'राज्य', 'राज्य'), 'text'),
    field('pin_code', L('Postal code', 'पिन कोड', 'पिन कोड'), 'text', 'pin_code', 'NONE', { term: 'pin_code' }),
    // the place of an address is no position of a person: no gps.timeline.view, no location log (P11-B131)
    field('lat', L('Latitude', 'अक्षांश', 'अक्षांश'), 'number', 'lat', 'NONE', { decimals: 6 }),
    field('lng', L('Longitude', 'देशांतर', 'रेखांश'), 'number', 'lng', 'NONE', { decimals: 6 }),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
  ],
};

const employee: DatasetDef = {
  key: 'employee',
  labels: L('Employees', 'कर्मचारी', 'कर्मचारी'),
  term: 'employees',
  kind: 'CORE',
  module: null,
  viewKeys: [PERM.employeeView],
  owner: personOwner(),
  customTarget: 'user',
  source: (ctx) => Prisma.sql`SELECT u.*, u.status::text AS status_text, u.id::text AS __key, u.id AS __user,
        u.custom_data AS __custom
      FROM users u WHERE u.tenant_id = ${t(ctx)}`,
  dateFields: ['created_at'],
  defaultPeriod: null,
  fields: [
    field('employee', C.employee, 'user', '__user', 'NONE', { term: 'employee' }),
    field('employee_code', L('Employee code', 'कर्मचारी कोड', 'कर्मचारी कोड'), 'text'),
    field('name', L('Name', 'नाम', 'नाव'), 'text', 'full_name', 'NONE', { personal: true }),
    field('mobile', L('Mobile', 'मोबाइल', 'मोबाईल'), 'text', 'mobile', 'CONTACT', contact(PERM.employeeView, null)),
    field('email', L('E-mail', 'ई-मेल', 'ई-मेल'), 'text', 'email', 'CONTACT', contact(PERM.employeeView, null)),
    field('status', C.status, 'status', 'status_text', 'NONE', {
      values: [
        { code: 'ACTIVE', labels: L('Active', 'सक्रिय', 'सक्रिय') },
        { code: 'INACTIVE', labels: L('Inactive', 'निष्क्रिय', 'निष्क्रिय') },
        { code: 'LOCKED', labels: L('Locked', 'लॉक', 'लॉक') },
        { code: 'SUSPENDED', labels: L('Suspended', 'निलंबित', 'निलंबित') },
        { code: 'EXITED', labels: L('Left', 'छोड़ दिया', 'सोडून गेले') },
      ],
    }),
    field('manager', L('Reports to', 'किसे रिपोर्ट करते हैं', 'कोणाला अहवाल देतात'), 'user', 'reports_to_user_id', 'NONE', {
      term: 'manager',
    }),
    field('last_login_at', L('Last sign-in', 'अंतिम साइन-इन', 'शेवटचे साइन-इन'), 'datetime'),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
  ],
};

const task: DatasetDef = {
  key: 'task',
  labels: L('Tasks', 'कार्य', 'कामे'),
  term: 'tasks',
  kind: 'CORE',
  module: 'tasks',
  viewKeys: [PERM.taskView],
  owner: personOwner(),
  customTarget: 'task',
  customPlaces: 'NONE',
  source: (ctx) => Prisma.sql`SELECT k.*, k.id::text AS __key, k.assignee_user_id AS __user, k.id AS __id,
        k.created_at AS __created, k.custom_data AS __custom
      FROM tasks k WHERE k.tenant_id = ${t(ctx)} AND k.deleted_at IS NULL`,
  dateFields: ['due_at', 'created_at', 'closed_at'],
  defaultPeriod: 'THIS_MONTH',
  workflow: { entityKey: 'task' },
  fields: [
    field('title', C.title, 'text'),
    field('category', L('Category', 'श्रेणी', 'प्रवर्ग'), 'master', 'category_code', 'NONE', { list: 'task_category' }),
    field('priority', L('Priority', 'प्राथमिकता', 'प्राधान्य'), 'master', 'priority_code', 'NONE', { list: 'priority' }),
    field('assignee', L('Assigned to', 'किसे सौंपा', 'कोणाकडे सोपवले'), 'user', 'assignee_user_id', 'NONE', {
      term: 'employee',
    }),
    field('assigned_by', L('Assigned by', 'किसने सौंपा', 'कोणी सोपवले'), 'user', 'assigned_by_user_id'),
    field('customer', C.customer, 'customer', 'customer_id', 'NONE', { term: 'customer' }),
    field('status', C.status, 'status', 'status', 'NONE', { workflow: 'task' }),
    field('due_at', L('Due', 'नियत समय', 'देय वेळ'), 'datetime', 'due_at', 'NONE', { dateField: true }),
    expr(
      'overdue',
      L('Overdue', 'समय से पीछे', 'मुदत संपली'),
      'boolean',
      (s, ctx) =>
        // the organization's clock, never the database's own: the start of its day in its own time zone
        Prisma.sql`(${s}.closed_at IS NULL AND ${s}.due_at < (${ctx.today}::date::timestamp AT TIME ZONE ${ctx.timezone}))`,
    ),
    field('closed_at', L('Closed at', 'बंद होने का समय', 'बंद होण्याची वेळ'), 'datetime', 'closed_at', 'NONE', {
      dateField: true,
    }),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
  ],
};

const expenseClaim: DatasetDef = {
  key: 'expense_claim',
  exportKeys: [PERM.expClaimExport],
  labels: L('Expense claims', 'खर्च के दावे', 'खर्चाचे दावे'),
  term: 'claims',
  kind: 'CORE',
  module: 'expenses',
  viewKeys: [PERM.expClaimView],
  owner: personOwner(),
  customTarget: 'claim',
  customPlaces: 'PERSON',
  source: (ctx) => Prisma.sql`SELECT e.*, e.id::text AS __key, e.user_id AS __user, e.id AS __id,
        e.created_at AS __created, e.custom_data AS __custom
      FROM expense_claims e WHERE e.tenant_id = ${t(ctx)} AND e.deleted_at IS NULL`,
  dateFields: ['period_from', 'submitted_at', 'created_at'],
  defaultPeriod: 'THIS_MONTH',
  workflow: { entityKey: 'expense_claim' },
  relations: [
    {
      key: 'items',
      labels: L('Expense lines', 'खर्च की पंक्तियाँ', 'खर्चाच्या ओळी'),
      dataset: 'expense_item',
      parent: '__claim',
    },
  ],
  fields: [
    field('number', L('Claim number', 'दावा संख्या', 'दावा क्रमांक'), 'text'),
    field('employee', C.employee, 'user', 'user_id', 'NONE', { term: 'employee' }),
    field('period_from', L('Period from', 'अवधि से', 'कालावधी पासून'), 'date', 'period_from', 'NONE', {
      dateField: true,
    }),
    field('period_to', L('Period to', 'अवधि तक', 'कालावधी पर्यंत'), 'date'),
    field('status', C.status, 'status', 'status', 'NONE', { workflow: 'expense_claim' }),
    field('total_amount', L('Amount claimed', 'दावा राशि', 'दाव्याची रक्कम'), 'money'),
    field('approved_amount', L('Amount approved', 'स्वीकृत राशि', 'मान्य रक्कम'), 'money'),
    field('violation_count', L('Policy breaches', 'नीति उल्लंघन', 'धोरण उल्लंघने'), 'number'),
    field('submitted_at', L('Sent at', 'भेजने का समय', 'पाठवण्याची वेळ'), 'datetime', 'submitted_at', 'NONE', {
      dateField: true,
    }),
    field('decided_at', C.decidedAt, 'datetime'),
    field('paid_at', L('Paid at', 'भुगतान का समय', 'देय दिल्याची वेळ'), 'datetime'),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
  ],
};

const expenseItem: DatasetDef = {
  key: 'expense_item',
  exportKeys: [PERM.expClaimExport],
  labels: L('Expense lines', 'खर्च की पंक्तियाँ', 'खर्चाच्या ओळी'),
  kind: 'CORE',
  module: 'expenses',
  viewKeys: [PERM.expClaimView],
  owner: personOwner(),
  source: (ctx) => Prisma.sql`SELECT i.*, i.id::text AS __key, e.user_id AS __user, i.claim_id AS __claim,
        e.status AS claim_status
      FROM expense_items i JOIN expense_claims e ON e.id = i.claim_id AND e.tenant_id = i.tenant_id
     WHERE i.tenant_id = ${t(ctx)} AND e.deleted_at IS NULL`,
  dateFields: ['date'],
  defaultPeriod: 'THIS_MONTH',
  fields: [
    field('date', C.date, 'date', 'date', 'NONE', { dateField: true }),
    field('employee', C.employee, 'user', '__user', 'NONE', { term: 'employee' }),
    field('type', L('Expense type', 'खर्च का प्रकार', 'खर्चाचा प्रकार'), 'master', 'type_code', 'NONE', {
      list: 'expense_type',
    }),
    field('amount', C.amount, 'money'),
    field('approved_amount', L('Amount approved', 'स्वीकृत राशि', 'मान्य रक्कम'), 'money'),
    field('distance_km', L('Distance claimed', 'दावा की गई दूरी', 'मागणी केलेले अंतर'), 'km'),
    field('customer', C.customer, 'customer', 'customer_id', 'NONE', { term: 'customer' }),
    field('claim_status', L('Claim status', 'दावे की स्थिति', 'दाव्याची स्थिती'), 'status', 'claim_status', 'NONE', {
      workflow: 'expense_claim',
    }),
  ],
};

const plan: DatasetDef = {
  key: 'plan',
  labels: L('Plans', 'योजनाएँ', 'नियोजने'),
  term: 'beat_plan',
  kind: 'CORE',
  module: 'beat_planning',
  viewKeys: [PERM.planView],
  owner: { parts: [{ person: '__user' }, { node: '__node', tree: REPORTING_TREE }], join: 'ANY' },
  customTarget: 'plan',
  source: (ctx) => Prisma.sql`SELECT p.*, p.id::text AS __key, p.owner_user_id AS __user, p.node_id AS __node,
        p.id AS __id, p.created_at AS __created, p.custom_data AS __custom, pp.start_date AS period_start
      FROM plans p JOIN planning_periods pp ON pp.id = p.period_id AND pp.tenant_id = p.tenant_id
     WHERE p.tenant_id = ${t(ctx)} AND p.deleted_at IS NULL`,
  dateFields: ['period_start', 'submitted_at'],
  defaultPeriod: 'THIS_MONTH',
  workflow: { entityKey: 'plan' },
  relations: [
    {
      key: 'items',
      labels: L('Plan lines', 'योजना की पंक्तियाँ', 'नियोजनाच्या ओळी'),
      dataset: 'plan_item',
      parent: '__plan',
    },
  ],
  fields: [
    field('title', C.title, 'text'),
    field('period_start', L('Period starts', 'अवधि की शुरुआत', 'कालावधीची सुरुवात'), 'date', 'period_start', 'NONE', {
      dateField: true,
    }),
    field('kind', C.type, 'text'),
    field('owner', L('Owner', 'स्वामी', 'मालक'), 'user', 'owner_user_id', 'NONE', { term: 'employee' }),
    field('node', L('Team', 'टीम', 'टीम'), 'node', 'node_id', 'NONE', { term: 'team', tree: REPORTING_TREE }),
    field('status', C.status, 'status', 'status', 'NONE', { workflow: 'plan' }),
    field('submitted_at', L('Sent at', 'भेजने का समय', 'पाठवण्याची वेळ'), 'datetime', 'submitted_at', 'NONE', {
      dateField: true,
    }),
    field('approved_at', L('Approved at', 'स्वीकृति का समय', 'मान्यतेची वेळ'), 'datetime'),
    field('published_at', L('Published at', 'प्रकाशन का समय', 'प्रकाशनाची वेळ'), 'datetime'),
  ],
};

const planItem: DatasetDef = {
  key: 'plan_item',
  labels: L('Plan lines', 'योजना की पंक्तियाँ', 'नियोजनाच्या ओळी'),
  kind: 'CORE',
  module: 'beat_planning',
  viewKeys: [PERM.planView],
  owner: { parts: [{ person: '__user' }, { node: '__node', tree: REPORTING_TREE }], join: 'ANY' },
  source: (ctx) => Prisma.sql`SELECT i.*, i.id::text AS __key, COALESCE(i.user_id, p.owner_user_id) AS __user,
        p.node_id AS __node, i.plan_id AS __plan
      FROM plan_items i JOIN plans p ON p.id = i.plan_id AND p.tenant_id = i.tenant_id
     WHERE i.tenant_id = ${t(ctx)} AND i.deleted_at IS NULL AND p.deleted_at IS NULL`,
  dateFields: ['date'],
  defaultPeriod: 'THIS_MONTH',
  fields: [
    field('date', C.date, 'date', 'date', 'NONE', { dateField: true }),
    field('item_type', C.type, 'status', 'item_type', 'NONE', {
      values: [
        { code: 'VISIT', labels: L('Visit', 'विज़िट', 'भेट') },
        { code: 'COMMITMENT', labels: L('Commitment', 'प्रतिबद्धता', 'वचनबद्धता') },
        { code: 'ACTIVITY', labels: L('Activity', 'गतिविधि', 'उपक्रम') },
      ],
    }),
    field('employee', C.employee, 'user', 'user_id', 'NONE', { term: 'employee' }),
    field('customer', C.customer, 'customer', 'customer_id', 'NONE', { term: 'customer' }),
    field('state', C.status, 'status', 'state', 'NONE', {
      values: [
        { code: 'PLANNED', labels: L('Planned', 'नियोजित', 'नियोजित') },
        { code: 'EXECUTED', labels: L('Done', 'पूरा', 'पूर्ण') },
        { code: 'MISSED', labels: L('Missed', 'छूटा', 'चुकले') },
        { code: 'PENDING', labels: L('Pending', 'लंबित', 'प्रलंबित') },
        { code: 'CARRIED_FORWARD', labels: L('Carried forward', 'आगे बढ़ाया', 'पुढे नेले') },
        { code: 'REASSIGNED', labels: L('Reassigned', 'दोबारा सौंपा', 'पुन्हा सोपवले') },
        { code: 'RESCHEDULED', labels: L('Rescheduled', 'समय बदला', 'वेळ बदलली') },
        { code: 'CANCELLED', labels: L('Cancelled', 'रद्द', 'रद्द') },
      ],
    }),
    field('purpose', L('Purpose', 'उद्देश्य', 'उद्देश'), 'master', 'purpose', 'NONE', { list: 'visit_purpose' }),
    field('source', L('Source', 'स्रोत', 'स्रोत'), 'text'),
    field('value', L('Value', 'मान', 'मूल्य'), 'number'),
  ],
};

const beat: DatasetDef = {
  key: 'beat',
  labels: L('Beats', 'बीट', 'बीट'),
  term: 'beats',
  kind: 'CORE',
  module: 'beat_planning',
  viewKeys: [PERM.beatView],
  owner: { parts: [{ node: '__node', tree: TERRITORY_TREE }], join: 'ANY' },
  source: (ctx) => Prisma.sql`SELECT b.*, b.id::text AS __key, b.territory_node_id AS __node
      FROM beats b WHERE b.tenant_id = ${t(ctx)} AND b.deleted_at IS NULL`,
  dateFields: ['created_at'],
  defaultPeriod: null,
  fields: [
    field('code', L('Code', 'कोड', 'कोड'), 'text'),
    field('name', L('Name', 'नाम', 'नाव'), 'text'),
    field('territory', C.territory, 'node', 'territory_node_id', 'NONE', { term: 'territory', tree: TERRITORY_TREE }),
    field('frequency', L('Frequency', 'आवृत्ति', 'वारंवारता'), 'master', 'frequency', 'NONE', { list: 'visit_frequency' }),
    field('priority', L('Priority', 'प्राथमिकता', 'प्राधान्य'), 'master', 'priority', 'NONE', { list: 'priority' }),
    field('active', L('Active', 'सक्रिय', 'सक्रिय'), 'boolean'),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
  ],
};

const approvalRequest: DatasetDef = {
  key: 'approval_request',
  labels: L('Approval requests', 'अनुमोदन अनुरोध', 'मान्यता विनंत्या'),
  term: 'approval',
  kind: 'CORE',
  module: 'approvals',
  viewKeys: [PERM.approvalInbox],
  owner: personOwner(),
  source: (ctx) => Prisma.sql`SELECT a.*, a.status::text AS status_text, a.id::text AS __key,
        a.requester_user_id AS __user
      FROM approval_requests a WHERE a.tenant_id = ${t(ctx)}`,
  dateFields: ['created_at', 'decided_at'],
  defaultPeriod: 'THIS_MONTH',
  fields: [
    field('title', C.title, 'text'),
    field('entity', L('Record kind', 'रिकॉर्ड का प्रकार', 'नोंदीचा प्रकार'), 'text', 'entity_key'),
    field('action', L('Action', 'कार्रवाई', 'कृती'), 'text'),
    field('requester', L('Requested by', 'अनुरोधकर्ता', 'विनंती करणारे'), 'user', 'requester_user_id', 'NONE', {
      term: 'employee',
    }),
    field('status', C.status, 'status', 'status_text', 'NONE', {
      values: [
        { code: 'PENDING', labels: L('Pending', 'लंबित', 'प्रलंबित') },
        { code: 'APPROVED', labels: L('Approved', 'स्वीकृत', 'मान्य') },
        { code: 'REJECTED', labels: L('Rejected', 'अस्वीकृत', 'नाकारले') },
        { code: 'RETURNED', labels: L('Returned', 'लौटाया', 'परत पाठवले') },
        { code: 'CANCELLED', labels: L('Cancelled', 'रद्द', 'रद्द') },
      ],
    }),
    field('current_step', L('Step', 'चरण', 'टप्पा'), 'number'),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
    field('decided_at', C.decidedAt, 'datetime', 'decided_at', 'NONE', { dateField: true }),
    expr('decision_minutes', L('Time to decide', 'निर्णय में लगा समय', 'निर्णयास लागलेला वेळ'), 'duration', (s) =>
      minutesBetween(Prisma.sql`${s}.created_at`, Prisma.sql`${s}.decided_at`),
    ),
  ],
};

const issue: DatasetDef = {
  key: 'issue',
  labels: L('Issues', 'समस्याएँ', 'समस्या'),
  kind: 'CORE',
  module: 'beat_planning',
  viewKeys: [PERM.issueView],
  owner: { parts: [{ person: '__user' }, { person: '__owner' }], join: 'ANY' },
  source: (ctx) => Prisma.sql`SELECT i.*, i.id::text AS __key, i.raised_by_user_id AS __user,
        i.owner_user_id AS __owner, i.id AS __id, i.created_at AS __created
      FROM issues i WHERE i.tenant_id = ${t(ctx)}`,
  dateFields: ['created_at', 'resolved_at'],
  defaultPeriod: 'THIS_MONTH',
  workflow: { entityKey: 'issue' },
  fields: [
    field('title', C.title, 'text'),
    field('type', C.type, 'master', 'type_code', 'NONE', { list: 'issue_type' }),
    field('status', C.status, 'status', 'status', 'NONE', { workflow: 'issue' }),
    field('raised_by', L('Raised by', 'उठाने वाले', 'उपस्थित करणारे'), 'user', 'raised_by_user_id'),
    field('owner', L('Owner', 'स्वामी', 'मालक'), 'user', 'owner_user_id'),
    field('customer', C.customer, 'customer', 'customer_id', 'NONE', { term: 'customer' }),
    field('escalation_level', L('Escalation level', 'एस्केलेशन स्तर', 'एस्केलेशन स्तर'), 'number'),
    field('sla_due_at', L('Due by', 'नियत समय', 'देय वेळ'), 'datetime'),
    field('resolved_at', L('Resolved at', 'समाधान का समय', 'निराकरणाची वेळ'), 'datetime', 'resolved_at', 'NONE', {
      dateField: true,
    }),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
  ],
};

const carryForward: DatasetDef = {
  key: 'carry_forward',
  labels: L('Carried-forward work', 'आगे बढ़ाया गया काम', 'पुढे नेलेले काम'),
  kind: 'CORE',
  module: 'beat_planning',
  viewKeys: [PERM.planView],
  // the row names both people: both must be in scope
  owner: { parts: [{ person: '__user' }, { person: '__from' }], join: 'ALL' },
  // what a hand-over wrote is a personnel matter (P11-C65): its reason is HANDED_OVER, as RPT-22 shows it (shownReason),
  // in the source, so a filter, a group and the value all see the same
  source: (ctx) => Prisma.sql`SELECT f.*, f.id::text AS __key, f.new_user_id AS __user, f.original_user_id AS __from,
        CASE WHEN f.remark = ${HANDED_OVER} THEN ${HANDED_OVER} ELSE f.reason_code END AS __reason
      FROM carry_forward_records f WHERE f.tenant_id = ${t(ctx)}`,
  dateFields: ['original_date', 'new_date', 'created_at'],
  defaultPeriod: 'THIS_MONTH',
  fields: [
    field('original_date', L('Original date', 'मूल तारीख', 'मूळ तारीख'), 'date', 'original_date', 'NONE', {
      dateField: true,
    }),
    field('new_date', L('New date', 'नई तारीख', 'नवीन तारीख'), 'date', 'new_date', 'NONE', { dateField: true }),
    field('from_employee', L('From', 'से', 'कडून'), 'user', 'original_user_id', 'NONE', { term: 'employee' }),
    field('to_employee', L('To', 'को', 'कडे'), 'user', 'new_user_id', 'NONE', { term: 'employee' }),
    field('customer', C.customer, 'customer', 'customer_id', 'NONE', { term: 'customer' }),
    field('decision', L('Decision', 'निर्णय', 'निर्णय'), 'master', 'decision', 'NONE', { list: 'pending_visit_action' }),
    field('reason', L('Reason', 'कारण', 'कारण'), 'master', '__reason', 'NONE', { list: 'missed_reason' }),
    field('chain_count', L('Times carried', 'कितनी बार आगे बढ़ाया', 'किती वेळा पुढे नेले'), 'number'),
    field('closed_at', L('Closed at', 'बंद होने का समय', 'बंद होण्याची वेळ'), 'datetime'),
    field('created_at', C.created, 'datetime', 'created_at', 'NONE', { dateField: true }),
  ],
};

const target: DatasetDef = {
  key: 'target',
  labels: L('Targets', 'लक्ष्य', 'लक्ष्ये'),
  term: 'target',
  kind: 'CORE',
  module: 'targets',
  viewKeys: [PERM.targetView],
  owner: { parts: [{ node: '__node', tree: REPORTING_TREE }], join: 'ANY' },
  source: (ctx) => Prisma.sql`SELECT g.*, g.id::text AS __key, g.node_id AS __node, g.id AS __id,
        g.created_at AS __created, pp.start_date AS period_start
      FROM targets g JOIN planning_periods pp ON pp.id = g.period_id AND pp.tenant_id = g.tenant_id
     WHERE g.tenant_id = ${t(ctx)} AND g.deleted_at IS NULL`,
  dateFields: ['period_start'],
  defaultPeriod: 'THIS_MONTH',
  workflow: { entityKey: 'target' },
  fields: [
    field('period_start', L('Period starts', 'अवधि की शुरुआत', 'कालावधीची सुरुवात'), 'date', 'period_start', 'NONE', {
      dateField: true,
    }),
    field('node', L('Team', 'टीम', 'टीम'), 'node', 'node_id', 'NONE', { term: 'team', tree: REPORTING_TREE }),
    field('type', L('Target type', 'लक्ष्य का प्रकार', 'लक्ष्याचा प्रकार'), 'master', 'type_code', 'NONE', {
      list: 'target_type',
    }),
    field('value', L('Target', 'लक्ष्य', 'लक्ष्य'), 'number'),
    field('status', C.status, 'status', 'status', 'NONE', { workflow: 'target' }),
    field('published_at', L('Published at', 'प्रकाशन का समय', 'प्रकाशनाची वेळ'), 'datetime'),
  ],
};

const geofenceEvent: DatasetDef = {
  key: 'geofence_event',
  labels: L('Geofence events', 'जियोफ़ेंस घटनाएँ', 'जिओफेन्स घटना'),
  kind: 'CORE',
  module: 'gps_tracking',
  viewKeys: [PERM.geofenceView],
  owner: personOwner(),
  location: true,
  source: (ctx) => Prisma.sql`SELECT g.*, g.id::text AS __key, g.user_id AS __user
      FROM geofence_events g WHERE g.tenant_id = ${t(ctx)}`,
  dateFields: ['at'],
  defaultPeriod: 'THIS_WEEK',
  fields: [
    field('at', L('Time', 'समय', 'वेळ'), 'datetime', 'at', 'LOCATION', { ...LOCATION, dateField: true }),
    field('employee', C.employee, 'user', 'user_id', 'LOCATION', { ...LOCATION, term: 'employee' }),
    field('name', L('Geofence', 'जियोफ़ेंस', 'जिओफेन्स'), 'text', 'name', 'LOCATION', LOCATION),
    field('kind', L('Entered or left', 'प्रवेश या निकास', 'प्रवेश की बाहेर'), 'status', 'kind', 'LOCATION', {
      ...LOCATION,
      values: [
        { code: 'ENTER', labels: L('Entered', 'प्रवेश किया', 'प्रवेश केला') },
        { code: 'EXIT', labels: L('Left', 'बाहर निकले', 'बाहेर पडले') },
      ],
    }),
    field('customer', C.customer, 'customer', 'customer_id', 'LOCATION', { ...LOCATION, term: 'customer' }),
    field('lat', L('Latitude', 'अक्षांश', 'अक्षांश'), 'number', 'lat', 'LOCATION', LOCATION),
    field('lng', L('Longitude', 'देशांतर', 'रेखांश'), 'number', 'lng', 'LOCATION', LOCATION),
  ],
};

export const CORE_DATASETS: readonly DatasetDef[] = [
  attendanceDay,
  attendanceCorrection,
  leaveRequest,
  plan,
  planItem,
  visit,
  customer,
  beat,
  task,
  expenseClaim,
  expenseItem,
  approvalRequest,
  issue,
  carryForward,
  target,
  geofenceEvent,
  employee,
];
