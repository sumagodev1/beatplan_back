/**
 * RBAC platform catalogue (Phase 4, docs/generated/PHASE4_CONTRACT.md §1–§3, §8). Sumago-maintained DATA, never read
 * by business logic as constants: the API reads the database rows. This file is the single source for
 *  - the migration that first creates the rows (scripts/gen-rbac-sql.ts prints the INSERTs), and
 *  - the idempotent seed (`seedRbacCatalogue`) used by `npm run prisma:seed` and the test harness.
 * Permission keys are the web catalogue (beatplan_front/src/data/permissions.ts) adopted as they are, plus
 * `customer.field.create` (MOBILE, DECISIONS_LOG 2026-12-15) and the PLATFORM keys of the Super Admin console.
 * Channels follow BUILD_GUIDE I.11.1. hi / mr labels are first drafts for the i18n review.
 */
import type { PrismaClient, RoleStatus } from '../src/generated/prisma/client.js';

export type Channel = 'WEB' | 'MOBILE' | 'BOTH' | 'PLATFORM';
type L3 = { en: string; hi: string; mr: string };
const L = (en: string, hi: string, mr: string): L3 => ({ en, hi, mr });

/** Bump when the catalogue content changes (stored on every row as catalogue_version). */
export const PERMISSION_CATALOGUE_VERSION = 1;

export const PERMISSION_GROUPS: { key: string; labels: L3 }[] = [
  { key: 'portal', labels: L('Portal access', 'पोर्टल एक्सेस', 'पोर्टल प्रवेश') },
  { key: 'org', labels: L('Organization configuration', 'संगठन कॉन्फ़िगरेशन', 'संस्था संरचना') },
  {
    key: 'employee',
    labels: L('Employees, roles & devices', 'कर्मचारी, भूमिकाएँ और डिवाइस', 'कर्मचारी, भूमिका आणि डिव्हाइस'),
  },
  { key: 'hierarchy', labels: L('Hierarchy engine', 'पदानुक्रम इंजन', 'पदानुक्रम इंजिन') },
  { key: 'studio', labels: L('Metadata studio', 'मेटाडेटा स्टूडियो', 'मेटाडेटा स्टुडिओ') },
  // Phase 6: holds the generated entity.<key>.<action> permissions of each organization (tenant_permissions)
  { key: 'records', labels: L('Custom records', 'कस्टम रिकॉर्ड', 'कस्टम नोंदी') },
  { key: 'customer', labels: L('Territory & customers', 'क्षेत्र और ग्राहक', 'क्षेत्र आणि ग्राहक') },
  { key: 'bpl', labels: L('Beat plans', 'बीट प्लान', 'बीट प्लॅन') },
  { key: 'gps', labels: L('GPS & live location', 'GPS और लाइव लोकेशन', 'GPS आणि थेट स्थान') },
  { key: 'att', labels: L('Attendance & leave', 'उपस्थिति और छुट्टी', 'उपस्थिती आणि रजा') },
  { key: 'visit', labels: L('Visits', 'विज़िट', 'भेटी') },
  { key: 'task', labels: L('Tasks & activities', 'कार्य और गतिविधियाँ', 'कामे आणि उपक्रम') },
  { key: 'exp', labels: L('Expenses & claims', 'खर्च और दावे', 'खर्च आणि दावे') },
  { key: 'approval', labels: L('Approvals', 'अनुमोदन', 'मंजुरी') },
  { key: 'report', labels: L('Insights & reports', 'इनसाइट और रिपोर्ट', 'माहिती आणि अहवाल') },
  { key: 'notify', labels: L('Notifications', 'सूचनाएँ', 'सूचना') },
  { key: 'integration', labels: L('Integrations', 'इंटीग्रेशन', 'एकत्रीकरण') },
  { key: 'audit', labels: L('Audit', 'ऑडिट', 'लेखापरीक्षण') },
  { key: 'platform', labels: L('Platform administration', 'प्लेटफ़ॉर्म प्रशासन', 'प्लॅटफॉर्म प्रशासन') },
  // Phase 8
  { key: 'target', labels: L('Targets & KPIs', 'लक्ष्य और KPI', 'लक्ष्य आणि KPI') },
];

type PermRow = {
  key: string;
  group: string;
  channel: Channel;
  /** Entitlement module (feature_catalogue key) or null = always-on core */
  module: string | null;
  labels: L3;
  sensitive?: boolean;
};

const P = (
  group: string,
  key: string,
  channel: Channel,
  module: string | null,
  labels: L3,
  sensitive = false,
): PermRow => ({ key, group, channel, module, labels, sensitive });

export const PERMISSIONS: PermRow[] = [
  // Portal access
  P(
    'portal',
    'portal.org.access',
    'WEB',
    null,
    L('Access Organization web portal', 'संगठन वेब पोर्टल एक्सेस', 'संस्था वेब पोर्टल वापरणे'),
  ),
  P(
    'portal',
    'portal.manager.access',
    'WEB',
    null,
    L('Access Manager web views', 'मैनेजर वेब व्यू एक्सेस', 'व्यवस्थापक वेब दृश्ये वापरणे'),
  ),
  P('portal', 'portal.employee.access', 'WEB', null, L('Access Employee web', 'कर्मचारी वेब एक्सेस', 'कर्मचारी वेब वापरणे')),
  P('portal', 'portal.mobile.access', 'MOBILE', null, L('Use the mobile app', 'मोबाइल ऐप का उपयोग', 'मोबाइल ॲप वापरणे')),
  // Organization configuration
  P(
    'org',
    'org.profile.view',
    'WEB',
    null,
    L('View company profile & settings', 'कंपनी प्रोफ़ाइल और सेटिंग देखें', 'कंपनी प्रोफाइल आणि सेटिंग्ज पाहणे'),
  ),
  P(
    'org',
    'org.profile.manage',
    'WEB',
    null,
    L('Edit company profile & localization', 'कंपनी प्रोफ़ाइल और स्थानीयकरण बदलें', 'कंपनी प्रोफाइल आणि स्थानिकीकरण बदलणे'),
    true,
  ),
  P(
    'org',
    'org.policy.manage',
    'WEB',
    null,
    L(
      'Manage GPS / attendance / visit policies',
      'GPS / उपस्थिति / विज़िट नीतियाँ प्रबंधित करें',
      'GPS / उपस्थिती / भेट धोरणे व्यवस्थापित करणे',
    ),
    true,
  ),
  P(
    'org',
    'org.calendar.manage',
    'WEB',
    null,
    L(
      'Manage shifts, weekly offs & holidays',
      'शिफ्ट, साप्ताहिक अवकाश और छुट्टियाँ प्रबंधित करें',
      'शिफ्ट, साप्ताहिक सुट्टी आणि सुट्ट्या व्यवस्थापित करणे',
    ),
  ),
  P(
    'org',
    'org.terminology.manage',
    'WEB',
    null,
    L('Manage terminology & masters', 'शब्दावली और मास्टर प्रबंधित करें', 'संज्ञा आणि मास्टर व्यवस्थापित करणे'),
  ),
  // Phase 6 (PHASE6_CONTRACT §6): masters, terminology and custom fields of core objects (core: no module)
  P('org', 'masters.list.view', 'WEB', null, L('View master lists', 'मास्टर सूचियाँ देखें', 'मास्टर याद्या पाहणे')),
  P(
    'org',
    'masters.list.manage',
    'WEB',
    null,
    L('Manage master lists', 'मास्टर सूचियाँ प्रबंधित करें', 'मास्टर याद्या व्यवस्थापित करणे'),
    true,
  ),
  P('org', 'terminology.term.manage', 'WEB', null, L('Manage terminology', 'शब्दावली प्रबंधित करें', 'संज्ञा व्यवस्थापित करणे')),
  P(
    'org',
    'org.custom_field.manage',
    'WEB',
    null,
    L('Manage custom fields', 'कस्टम फ़ील्ड प्रबंधित करें', 'कस्टम फील्ड व्यवस्थापित करणे'),
    true,
  ),
  P(
    'org',
    'config.version.view',
    'WEB',
    null,
    L('View configuration history', 'कॉन्फ़िगरेशन इतिहास देखें', 'संरचना इतिहास पाहणे'),
  ),
  P(
    'org',
    'config.version.rollback',
    'WEB',
    null,
    L('Roll back configuration', 'कॉन्फ़िगरेशन वापस लें', 'संरचना मागे घेणे'),
    true,
  ),
  // Employees, roles & devices
  P('employee', 'employee.record.view', 'WEB', null, L('View employees', 'कर्मचारी देखें', 'कर्मचारी पाहणे')),
  P('employee', 'employee.record.create', 'WEB', null, L('Create employees', 'कर्मचारी बनाएँ', 'कर्मचारी तयार करणे')),
  P('employee', 'employee.record.edit', 'WEB', null, L('Edit employees', 'कर्मचारी संपादित करें', 'कर्मचारी संपादित करणे')),
  P(
    'employee',
    'employee.record.deactivate',
    'WEB',
    null,
    L(
      'Deactivate & transfer dependencies',
      'निष्क्रिय करें और ज़िम्मेदारियाँ स्थानांतरित करें',
      'निष्क्रिय करणे आणि जबाबदाऱ्या हस्तांतरित करणे',
    ),
    true,
  ),
  P(
    'employee',
    'employee.record.import',
    'WEB',
    null,
    L('Bulk import employees', 'कर्मचारी बल्क इम्पोर्ट', 'कर्मचारी एकत्रित आयात'),
  ),
  P(
    'employee',
    'role.record.view',
    'WEB',
    null,
    L('View roles & permissions', 'भूमिकाएँ और अनुमतियाँ देखें', 'भूमिका आणि परवानग्या पाहणे'),
  ),
  P(
    'employee',
    'role.record.manage',
    'WEB',
    null,
    L('Create / edit / clone roles', 'भूमिकाएँ बनाएँ / संपादित / कॉपी करें', 'भूमिका तयार / संपादित / प्रत करणे'),
    true,
  ),
  P('employee', 'device.record.view', 'WEB', null, L('View devices', 'डिवाइस देखें', 'डिव्हाइस पाहणे')),
  P(
    'employee',
    'device.record.revoke',
    'WEB',
    null,
    L('Revoke device binding', 'डिवाइस बाइंडिंग रद्द करें', 'डिव्हाइस बंधन रद्द करणे'),
    true,
  ),
  P(
    'employee',
    'device.record.wipe',
    'WEB',
    null,
    L('Remote wipe device data', 'डिवाइस डेटा दूर से मिटाएँ', 'डिव्हाइस डेटा दूरून पुसणे'),
    true,
  ),
  // Hierarchy engine
  P('hierarchy', 'hierarchy.node.view', 'WEB', null, L('View hierarchy tree', 'पदानुक्रम ट्री देखें', 'पदानुक्रम वृक्ष पाहणे')),
  P(
    'hierarchy',
    'hierarchy.node.manage',
    'WEB',
    null,
    L('Create / edit / move nodes', 'नोड बनाएँ / संपादित / स्थानांतरित करें', 'नोड तयार / संपादित / हलवणे'),
  ),
  P(
    'hierarchy',
    'hierarchy.level.manage',
    'WEB',
    null,
    L('Manage hierarchy levels', 'पदानुक्रम स्तर प्रबंधित करें', 'पदानुक्रम स्तर व्यवस्थापित करणे'),
    true,
  ),
  P(
    'hierarchy',
    'hierarchy.assignment.manage',
    'WEB',
    null,
    L('Node-wise person & role assignment', 'नोड अनुसार व्यक्ति और भूमिका असाइनमेंट', 'नोडनिहाय व्यक्ती आणि भूमिका नेमणूक'),
  ),
  P(
    'hierarchy',
    'hierarchy.restructure.execute',
    'WEB',
    null,
    L('Execute restructures (insert / collapse levels)', 'पुनर्गठन करें (स्तर जोड़ें / हटाएँ)', 'पुनर्रचना करणे (स्तर जोडणे / काढणे)'),
    true,
  ),
  P(
    'hierarchy',
    'org.hierarchy.backdate',
    'WEB',
    null,
    L('Back-date hierarchy assignments', 'पदानुक्रम असाइनमेंट पिछली तारीख से करें', 'पदानुक्रम नेमणूक मागील तारखेपासून करणे'),
    true,
  ),
  // Metadata studio
  P(
    'studio',
    'studio.entity.manage',
    'WEB',
    'dynamic_entities',
    L('Dynamic Entity Builder', 'डायनामिक एंटिटी बिल्डर', 'डायनॅमिक एंटिटी बिल्डर'),
    true,
  ),
  P(
    'studio',
    'studio.form.manage',
    'WEB',
    'dynamic_entities',
    L('Dynamic Form Builder', 'डायनामिक फ़ॉर्म बिल्डर', 'डायनॅमिक फॉर्म बिल्डर'),
  ),
  P(
    'studio',
    'studio.workflow.manage',
    'WEB',
    'dynamic_entities',
    L('Dynamic Workflow Builder', 'डायनामिक वर्कफ़्लो बिल्डर', 'डायनॅमिक वर्कफ्लो बिल्डर'),
    true,
  ),
  P(
    'studio',
    'approval.rule.manage',
    'WEB',
    'approvals',
    L('Approval rules & routing', 'अनुमोदन नियम और रूटिंग', 'मंजुरी नियम आणि मार्ग'),
    true,
  ),
  P(
    'studio',
    'form.submission.view',
    'WEB',
    'dynamic_entities',
    L('View form submissions', 'फ़ॉर्म सबमिशन देखें', 'फॉर्म सबमिशन पाहणे'),
  ),
  P(
    'studio',
    'form.submission.create',
    'BOTH',
    'dynamic_entities',
    L('Fill in custom forms', 'कस्टम फ़ॉर्म भरें', 'कस्टम फॉर्म भरणे'),
  ),
  // Territory & customers
  P(
    'customer',
    'territory.node.view',
    'BOTH',
    null,
    L('View territories & map', 'क्षेत्र और नक्शा देखें', 'क्षेत्र आणि नकाशा पाहणे'),
  ),
  P(
    'customer',
    'territory.node.manage',
    'WEB',
    null,
    L(
      'Manage territories, polygons & geofences',
      'क्षेत्र, पॉलीगॉन और जियोफ़ेंस प्रबंधित करें',
      'क्षेत्र, बहुभुज आणि जिओफेन्स व्यवस्थापित करणे',
    ),
  ),
  P('customer', 'customer.record.view', 'BOTH', 'customers', L('View customers', 'ग्राहक देखें', 'ग्राहक पाहणे')),
  P('customer', 'customer.record.create', 'BOTH', 'customers', L('Create customers', 'ग्राहक बनाएँ', 'ग्राहक तयार करणे')),
  P(
    'customer',
    'customer.field.create',
    'MOBILE',
    'customers',
    L('Add customers from the field (mobile)', 'फ़ील्ड से ग्राहक जोड़ें (मोबाइल)', 'फील्डमधून ग्राहक जोडणे (मोबाइल)'),
  ),
  P(
    'customer',
    'customer.record.edit',
    'BOTH',
    'customers',
    L('Edit customers', 'ग्राहक संपादित करें', 'ग्राहक संपादित करणे'),
  ),
  P(
    'customer',
    'customer.record.verify',
    'WEB',
    'customers',
    L('Verify onboarded customers', 'जोड़े गए ग्राहकों का सत्यापन', 'जोडलेल्या ग्राहकांची पडताळणी'),
  ),
  P(
    'customer',
    'customer.record.export',
    'WEB',
    'customers',
    L('Export customers', 'ग्राहक एक्सपोर्ट करें', 'ग्राहक निर्यात करणे'),
    true,
  ),
  // Beat plans (Phase 8: the Phase 4 `bpl.plan.*` keys were renamed in place to the PHASE8_CONTRACT §7 keys —
  // migration 20270105100000 maps every role; LEGACY_PLAN_PERMISSION_MAP below)
  P('bpl', 'plan.record.view', 'BOTH', 'beat_planning', L('View plans', 'प्लान देखें', 'प्लॅन पाहणे')),
  P('bpl', 'plan.record.create', 'WEB', 'beat_planning', L('Create plans', 'प्लान बनाएँ', 'प्लॅन तयार करणे')),
  P('bpl', 'plan.record.submit', 'BOTH', 'beat_planning', L('Submit plans', 'प्लान जमा करें', 'प्लॅन सादर करणे')),
  P('bpl', 'plan.record.approve', 'BOTH', 'beat_planning', L('Approve plans', 'प्लान स्वीकृत करें', 'प्लॅन मंजूर करणे')),
  P(
    'bpl',
    'exception.record.action',
    'BOTH',
    'beat_planning',
    L(
      'Act on missed / pending work (reschedule, reassign, carry forward, cancel, escalate)',
      'छूटे / लंबित काम पर कार्रवाई (पुनर्निर्धारण, पुनः सौंपना, आगे बढ़ाना, रद्द, आगे भेजना)',
      'चुकलेल्या / प्रलंबित कामावर कृती (पुन्हा वेळ, पुन्हा सोपवणे, पुढे नेणे, रद्द, वरिष्ठांकडे)',
    ),
  ),
  // GPS
  P('gps', 'gps.live.view', 'BOTH', 'gps_tracking', L('View live map', 'लाइव नक्शा देखें', 'थेट नकाशा पाहणे')),
  P(
    'gps',
    'gps.timeline.view',
    'BOTH',
    'gps_tracking',
    L('View day timeline & route', 'दिन की टाइमलाइन और रूट देखें', 'दिवसाची टाइमलाइन आणि मार्ग पाहणे'),
  ),
  P('gps', 'gps.alert.view', 'BOTH', 'gps_tracking', L('View geofence alerts', 'जियोफ़ेंस अलर्ट देखें', 'जिओफेन्स सूचना पाहणे')),
  // Attendance & leave
  P('att', 'att.record.view', 'BOTH', 'attendance', L('View attendance', 'उपस्थिति देखें', 'उपस्थिती पाहणे')),
  P(
    'att',
    'att.record.mark',
    'MOBILE',
    'attendance',
    L('Mark own attendance', 'अपनी उपस्थिति दर्ज करें', 'स्वतःची उपस्थिती नोंदवणे'),
  ),
  P(
    'att',
    'att.correction.request',
    'BOTH',
    'attendance',
    L('Request missed-punch correction', 'छूटी पंच सुधार का अनुरोध', 'चुकलेल्या पंचच्या दुरुस्तीची विनंती'),
  ),
  P('att', 'att.correction.approve', 'BOTH', 'attendance', L('Approve corrections', 'सुधार स्वीकृत करें', 'दुरुस्ती मंजूर करणे')),
  P('att', 'leave.request.create', 'BOTH', 'attendance', L('Apply for leave', 'छुट्टी के लिए आवेदन', 'रजेसाठी अर्ज')),
  P('att', 'leave.request.approve', 'BOTH', 'attendance', L('Approve leave', 'छुट्टी स्वीकृत करें', 'रजा मंजूर करणे')),
  // Visits
  P('visit', 'visit.record.view', 'BOTH', 'visits', L('View visits', 'विज़िट देखें', 'भेटी पाहणे')),
  P('visit', 'visit.record.create', 'MOBILE', 'visits', L('Execute visits', 'विज़िट करें', 'भेटी करणे')),
  P(
    'visit',
    'visit.unplanned.create',
    'MOBILE',
    'visits',
    L('Unplanned (ad-hoc) visits', 'अनियोजित विज़िट', 'अनियोजित भेटी'),
  ),
  P('visit', 'visit.joint.create', 'MOBILE', 'visits', L('Joint visits', 'संयुक्त विज़िट', 'संयुक्त भेटी')),
  // Tasks
  P('task', 'task.record.view', 'BOTH', 'tasks', L('View tasks', 'कार्य देखें', 'कामे पाहणे')),
  P(
    'task',
    'task.record.create',
    'BOTH',
    'tasks',
    L('Create & assign tasks', 'कार्य बनाएँ और सौंपें', 'कामे तयार करणे व सोपवणे'),
  ),
  P('task', 'task.record.execute', 'MOBILE', 'tasks', L('Execute assigned tasks', 'सौंपे गए कार्य करें', 'सोपवलेली कामे करणे')),
  P('task', 'task.record.close', 'BOTH', 'tasks', L('Close / return tasks', 'कार्य बंद / वापस करें', 'कामे बंद / परत करणे')),
  // Phase 9 audit P9-B3: manual escalation to the next manager up the reporting chain
  P('task', 'task.record.escalate', 'BOTH', 'tasks', L('Escalate tasks', 'कार्य आगे भेजें', 'कामे वरिष्ठांकडे पाठवणे')),
  // Expenses
  P('exp', 'exp.claim.view', 'BOTH', 'expenses', L('View claims', 'दावे देखें', 'दावे पाहणे')),
  P('exp', 'exp.claim.submit', 'MOBILE', 'expenses', L('Submit claims', 'दावे जमा करें', 'दावे सादर करणे')),
  P('exp', 'exp.claim.approve', 'BOTH', 'expenses', L('Approve claims', 'दावे स्वीकृत करें', 'दावे मंजूर करणे')),
  P(
    'exp',
    'exp.claim.export',
    'WEB',
    'expenses',
    L('Payroll / accounting export', 'पेरोल / लेखा एक्सपोर्ट', 'वेतन / लेखा निर्यात'),
    true,
  ),
  P(
    'exp',
    'exp.policy.manage',
    'WEB',
    'expenses',
    L('Manage grade-wise expense policy', 'ग्रेड अनुसार खर्च नीति प्रबंधित करें', 'श्रेणीनिहाय खर्च धोरण व्यवस्थापित करणे'),
    true,
  ),
  // Approvals
  P('approval', 'approval.inbox.view', 'BOTH', 'approvals', L('Approvals inbox', 'अनुमोदन इनबॉक्स', 'मंजुरी इनबॉक्स')),
  P(
    'approval',
    'approval.request.act',
    'BOTH',
    'approvals',
    L('Approve / reject / return requests', 'अनुरोध स्वीकृत / अस्वीकृत / वापस करें', 'विनंत्या मंजूर / नामंजूर / परत करणे'),
  ),
  P('approval', 'approval.delegation.manage', 'BOTH', 'approvals', L('Delegate approvals', 'अनुमोदन सौंपें', 'मंजुरी सोपवणे')),
  P(
    'approval',
    'approval.request.bulk_act',
    // Phase 10 (simulator report C1): bulk approval is on the phone too
    'BOTH',
    'approvals',
    L('Bulk approve / reject', 'एक साथ स्वीकृत / अस्वीकृत करें', 'एकत्र मंजूर / नामंजूर करणे'),
  ),
  // Insights & reports
  P('report', 'dashboard.org.view', 'BOTH', null, L('Organization dashboard', 'संगठन डैशबोर्ड', 'संस्था डॅशबोर्ड')),
  P('report', 'dashboard.team.view', 'BOTH', null, L('Team dashboard', 'टीम डैशबोर्ड', 'टीम डॅशबोर्ड')),
  P('report', 'report.standard.view', 'WEB', 'reports', L('Standard reports', 'मानक रिपोर्ट', 'मानक अहवाल')),
  P(
    'report',
    'report.builder.use',
    'WEB',
    'report_builder',
    L('Dynamic Report Builder', 'डायनामिक रिपोर्ट बिल्डर', 'डायनॅमिक अहवाल बिल्डर'),
  ),
  P(
    'report',
    'report.export.run',
    'WEB',
    'reports',
    L('Export reports (audited)', 'रिपोर्ट एक्सपोर्ट (ऑडिट सहित)', 'अहवाल निर्यात (लेखापरीक्षित)'),
    true,
  ),
  // Notifications
  P('notify', 'notify.center.view', 'BOTH', 'notifications', L('Notification center', 'सूचना केंद्र', 'सूचना केंद्र')),
  P(
    'notify',
    'notify.template.manage',
    'WEB',
    'notifications',
    L('Events & templates', 'इवेंट और टेम्पलेट', 'इव्हेंट आणि साचे'),
  ),
  P(
    'notify',
    'notify.channel.manage',
    'WEB',
    'notifications',
    L('Email / SMS / WhatsApp / push channels', 'ईमेल / SMS / WhatsApp / पुश चैनल', 'ईमेल / SMS / WhatsApp / पुश चॅनेल'),
    true,
  ),
  // Integrations
  P('integration', 'integration.webhook.manage', 'WEB', 'integrations', L('Webhooks', 'वेबहुक', 'वेबहुक'), true),
  P('integration', 'integration.apikey.manage', 'WEB', 'integrations', L('API keys', 'API कुंजियाँ', 'API की'), true),
  // Audit
  P(
    'audit',
    'audit.log.view',
    'WEB',
    null,
    L('View immutable audit trail', 'अपरिवर्तनीय ऑडिट ट्रेल देखें', 'अपरिवर्तनीय लेखापरीक्षण नोंदी पाहणे'),
  ),
  // Platform console (PLATFORM: Web only, never assignable to tenant roles, never listed to tenants)
  P('platform', 'platform.tenant.view', 'PLATFORM', null, L('View organizations', 'संगठन देखें', 'संस्था पाहणे')),
  P(
    'platform',
    'platform.tenant.manage',
    'PLATFORM',
    null,
    L('Onboard & manage organizations', 'संगठन जोड़ें और प्रबंधित करें', 'संस्था जोडणे व व्यवस्थापित करणे'),
    true,
  ),
  P(
    'platform',
    'platform.subscription.manage',
    'PLATFORM',
    null,
    L('Plans, subscriptions & billing', 'प्लान, सदस्यता और बिलिंग', 'प्लॅन, सदस्यता आणि बिलिंग'),
    true,
  ),
  P(
    'platform',
    'platform.quota.manage',
    'PLATFORM',
    null,
    L('Quotas & entitlements', 'कोटा और अधिकार', 'कोटा आणि हक्क'),
    true,
  ),
  P(
    'platform',
    'platform.release.manage',
    'PLATFORM',
    null,
    L('App versions & maintenance', 'ऐप संस्करण और रखरखाव', 'ॲप आवृत्त्या आणि देखभाल'),
    true,
  ),
  P(
    'platform',
    'platform.settings.manage',
    'PLATFORM',
    null,
    L('System settings & templates', 'सिस्टम सेटिंग और टेम्पलेट', 'प्रणाली सेटिंग्ज आणि साचे'),
    true,
  ),
  P(
    'platform',
    'platform.user.manage',
    'PLATFORM',
    null,
    L('Platform users & roles', 'प्लेटफ़ॉर्म उपयोगकर्ता और भूमिकाएँ', 'प्लॅटफॉर्म वापरकर्ते आणि भूमिका'),
    true,
  ),
  P(
    'platform',
    'platform.support.access',
    'PLATFORM',
    null,
    L('Time-boxed support access', 'समय-सीमित सहायता एक्सेस', 'मर्यादित वेळेचा सहाय्य प्रवेश'),
    true,
  ),
  P(
    'platform',
    'platform.audit.view',
    'PLATFORM',
    null,
    L('Platform audit trail', 'प्लेटफ़ॉर्म ऑडिट ट्रेल', 'प्लॅटफॉर्म लेखापरीक्षण नोंदी'),
  ),
  // Added 2026-12-16 (Phase 4 audit P4-S12, S04-819): appended, so the sort order of the existing rows is unchanged.
  P(
    'audit',
    'audit.log.export',
    'WEB',
    null,
    L('Export the audit trail', 'ऑडिट ट्रेल निर्यात करें', 'लेखापरीक्षण नोंदी निर्यात करणे'),
    true,
  ), // Added 2026-12-16 (Phase 7, PHASE7_CONTRACT §7): appended so existing sort orders never move.
  P(
    'org',
    'org.calendar.view',
    'WEB',
    null,
    L('View calendars & holidays', 'कैलेंडर और छुट्टियाँ देखें', 'दिनदर्शिका आणि सुट्ट्या पाहणे'),
  ),
  P(
    'employee',
    'employee.record.transfer',
    'WEB',
    null,
    L('Transfer employees', 'कर्मचारी स्थानांतरित करें', 'कर्मचारी बदली करणे'),
    true,
  ),
  P('employee', 'team.record.view', 'WEB', null, L('View teams', 'टीमें देखें', 'टीम पाहणे')),
  P('employee', 'team.record.manage', 'WEB', null, L('Manage teams', 'टीमें प्रबंधित करें', 'टीम व्यवस्थापित करणे')),
  // Phase 7 (PHASE7_CONTRACT §7): customer import / reassign / deactivate / duplicate review (WEB, I.11.1)
  P(
    'customer',
    'customer.record.import',
    'WEB',
    'customers',
    L('Bulk import customers', 'ग्राहक बल्क इम्पोर्ट', 'ग्राहक एकत्रित आयात'),
    true,
  ),
  P(
    'customer',
    'customer.record.reassign',
    'WEB',
    'customers',
    L('Reassign customers', 'ग्राहक पुनः सौंपें', 'ग्राहक पुन्हा सोपवणे'),
  ),
  P(
    'customer',
    'customer.record.deactivate',
    'WEB',
    'customers',
    L('Deactivate customers', 'ग्राहक निष्क्रिय करें', 'ग्राहक निष्क्रिय करणे'),
    true,
  ),
  P(
    'customer',
    'customer.duplicate.review',
    'WEB',
    'customers',
    L('Review duplicate customers', 'डुप्लिकेट ग्राहकों की समीक्षा', 'प्रत ग्राहकांचे पुनरावलोकन'),
  ),
  P(
    'customer',
    'territory.boundary.manage',
    'WEB',
    null,
    L('Draw / import territory boundaries', 'क्षेत्र सीमाएँ बनाएँ / इम्पोर्ट करें', 'क्षेत्र सीमा काढणे / आयात करणे'),
    true,
  ),
  P('customer', 'geofence.record.view', 'BOTH', null, L('View geofences', 'जियोफ़ेंस देखें', 'जिओफेन्स पाहणे')),
  P(
    'customer',
    'geofence.record.manage',
    'WEB',
    null,
    L('Manage geofences', 'जियोफ़ेंस प्रबंधित करें', 'जिओफेन्स व्यवस्थापित करणे'),
  ),
  P('bpl', 'beat.record.view', 'BOTH', 'beat_planning', L('View beats', 'बीट देखें', 'बीट पाहणे')),
  P(
    'bpl',
    'beat.record.manage',
    'WEB',
    'beat_planning',
    L('Create & edit beats', 'बीट बनाएँ और संपादित करें', 'बीट तयार व संपादित करणे'),
  ),
  P('bpl', 'beat.assignment.manage', 'WEB', 'beat_planning', L('Assign beats', 'बीट सौंपें', 'बीट सोपवणे')),
  // Phase 7 audit close-out: organization module settings (OA-25, P7-B2) and Customer 360 notes (P7-S5)
  P(
    'org',
    'org.module.manage',
    'WEB',
    null,
    L(
      'Switch modules on / off within the subscription',
      'सदस्यता के भीतर मॉड्यूल चालू / बंद करें',
      'सदस्यतेमधील मॉड्यूल चालू / बंद करणे',
    ),
    true,
  ),
  P('customer', 'customer.note.create', 'WEB', 'customers', L('Add customer notes', 'ग्राहक नोट जोड़ें', 'ग्राहक टीप जोडणे')),
  // Phase 8 (PHASE8_CONTRACT §7): planning, targets, exceptions, replanning, issues, period closure — appended so the
  // sort order of the existing rows never moves
  P('bpl', 'plan.record.edit', 'WEB', 'beat_planning', L('Edit plans', 'प्लान संपादित करें', 'प्लॅन संपादित करणे')),
  P(
    'bpl',
    'plan.record.publish',
    'BOTH',
    'beat_planning',
    L('Publish daily plans', 'दैनिक प्लान प्रकाशित करें', 'दैनंदिन प्लॅन प्रकाशित करणे'),
  ),
  P(
    'bpl',
    'plan.change.request',
    'BOTH',
    'beat_planning',
    L('Request changes to approved plans', 'स्वीकृत प्लान में बदलाव का अनुरोध', 'मंजूर प्लॅनमध्ये बदलाची विनंती'),
  ),
  P(
    'bpl',
    'plan.change.approve',
    'BOTH',
    'beat_planning',
    L('Approve plan changes', 'प्लान बदलाव स्वीकृत करें', 'प्लॅन बदल मंजूर करणे'),
  ),
  P(
    'bpl',
    'plan.template.manage',
    'WEB',
    'beat_planning',
    L('Manage plan templates & recurrences', 'प्लान टेम्पलेट और आवर्तन', 'प्लॅन साचे आणि पुनरावृत्ती'),
  ),
  P(
    'target',
    'target.record.view',
    'BOTH',
    'targets',
    L('View targets & achievement', 'लक्ष्य और उपलब्धि देखें', 'लक्ष्य आणि साध्य पाहणे'),
  ),
  P('target', 'target.record.edit', 'WEB', 'targets', L('Set targets', 'लक्ष्य तय करें', 'लक्ष्य ठरवणे')),
  P(
    'target',
    'target.record.allocate',
    'WEB',
    'targets',
    L('Allocate targets down the tree', 'लक्ष्य नीचे बाँटें', 'लक्ष्य खाली वाटप करणे'),
  ),
  P('target', 'target.record.publish', 'WEB', 'targets', L('Publish targets', 'लक्ष्य प्रकाशित करें', 'लक्ष्य प्रकाशित करणे')),
  P(
    'bpl',
    'exception.record.view',
    'BOTH',
    'beat_planning',
    L('View missed / pending work', 'छूटा / लंबित काम देखें', 'चुकलेले / प्रलंबित काम पाहणे'),
  ),
  P(
    'bpl',
    'replan.record.manage',
    'BOTH',
    'beat_planning',
    L('Absence replanning', 'अनुपस्थिति पुनर्योजना', 'गैरहजेरी पुनर्नियोजन'),
  ),
  P('bpl', 'issue.record.view', 'BOTH', 'beat_planning', L('View issues', 'समस्याएँ देखें', 'अडचणी पाहणे')),
  P('bpl', 'issue.record.create', 'BOTH', 'beat_planning', L('Raise issues', 'समस्या उठाएँ', 'अडचण मांडणे')),
  P(
    'bpl',
    'issue.record.respond',
    'BOTH',
    'beat_planning',
    L('Respond to / escalate issues', 'समस्याओं का उत्तर / आगे भेजें', 'अडचणींना उत्तर / वरिष्ठांकडे'),
  ),
  P(
    'bpl',
    'period.record.close',
    'WEB',
    'beat_planning',
    L('Close planning weeks', 'योजना सप्ताह बंद करें', 'नियोजन आठवडा बंद करणे'),
  ),
  // Phase 9 (PHASE9_CONTRACT §10.5)
  P(
    'att',
    'leave.balance.manage',
    'WEB',
    'attendance',
    L(
      'Manage leave balances (opening, adjustments)',
      'छुट्टी शेष प्रबंधित करें (प्रारंभिक, समायोजन)',
      'रजा शिल्लक व्यवस्थापन (प्रारंभिक, समायोजन)',
    ),
  ),
  // Phase 10 (PHASE10_CONTRACT §11.9.1, J.3-12): create / edit / submit / withdraw my OWN daily plan on the phone. In no
  // template ("if permitted"): the Org Admin adds it to the roles whose people plan their own days.
  P(
    'bpl',
    'plan.own.create',
    'MOBILE',
    'beat_planning',
    L('Create own daily plan', 'अपना दैनिक प्लान बनाएँ', 'स्वतःचा दैनंदिन प्लॅन तयार करणे'),
  ),
  // Phase 11 (PHASE11_CONTRACT §8.4): insights
  P(
    'report',
    'kpi.definition.manage',
    'WEB',
    'reports',
    L('Manage KPI definitions', 'KPI परिभाषाएँ प्रबंधित करें', 'KPI व्याख्या व्यवस्थापन'),
    true,
  ),
  P(
    'report',
    'dashboard.template.manage',
    'WEB',
    null,
    L('Configure dashboards and standard reports', 'डैशबोर्ड और मानक रिपोर्ट कॉन्फ़िगर करें', 'डॅशबोर्ड आणि मानक अहवाल संरचना'),
    true,
  ),
  P('report', 'report.view.share', 'WEB', 'reports', L('Share report views', 'रिपोर्ट व्यू साझा करें', 'अहवाल दृश्ये शेअर करणे')),
  // Reads the data of standard reports marked openWithDataView without the module's own view key; never RPT-06, 07,
  // 21, never a sensitive column (GPS, phone) — §4.1. The Auditor's way to read field reports (P11-C11).
  P(
    'report',
    'report.data.view',
    'WEB',
    'reports',
    L('Read report data (read-only)', 'रिपोर्ट डेटा पढ़ें (केवल पढ़ना)', 'अहवाल माहिती वाचणे (फक्त वाचन)'),
    true,
  ),
];

/**
 * Phase 8 rename of the Phase 4 beat-plan keys (migration 20270105100000): each old key → the PHASE8_CONTRACT §7 keys
 * that grant the same functions. Roles, templates, snapshots and navigation are mapped; nothing keeps the old keys.
 */
export const LEGACY_PLAN_PERMISSION_MAP: Record<string, string[]> = {
  'bpl.plan.view': ['plan.record.view'],
  'bpl.plan.create': ['plan.record.create', 'plan.record.edit', 'plan.template.manage'],
  'bpl.plan.submit': ['plan.record.submit', 'plan.change.request'],
  'bpl.plan.approve': ['plan.record.approve', 'plan.change.approve'],
  'bpl.plan.reassign': ['exception.record.action'],
};

/**
 * One-time data migration of the Phase 1–3 seed keys (applied by migration 20261215100000; nothing keeps the old keys).
 * Each legacy key maps to the catalogue keys that grant the same functions.
 */
export const LEGACY_PERMISSION_MAP: Record<string, string[]> = {
  'attendance.self.mark': ['att.record.mark', 'portal.mobile.access'],
  'visit.self.execute': ['visit.record.create'],
  'customer.self.create': ['customer.field.create'],
  'sync.self.use': ['portal.mobile.access'],
  'team.view': ['portal.manager.access', 'employee.record.view', 'dashboard.team.view'],
  'visit.team.view': ['visit.record.view'],
  'org.admin': [
    'portal.org.access',
    'org.profile.view',
    'org.profile.manage',
    'org.policy.manage',
    'config.version.view',
    'role.record.view',
    'role.record.manage',
    'employee.record.view',
    'employee.record.create',
    'employee.record.edit',
    'employee.record.deactivate',
    'audit.log.view',
  ],
  'device.manage': ['device.record.view', 'device.record.revoke', 'device.record.wipe'],
  'session.manage': ['device.record.view', 'device.record.revoke'],
  'user.view': ['employee.record.view'],
};

// ───────────────────────────── Role templates (I.11) ─────────────────────────────

const FIELD = [
  'portal.mobile.access',
  'att.record.mark',
  'visit.record.create',
  'visit.unplanned.create',
  'customer.field.create',
  'task.record.execute',
  'exp.claim.submit',
];
const TEAM = [
  'portal.manager.access',
  'dashboard.team.view',
  'employee.record.view',
  'customer.record.view',
  'plan.record.view',
  'plan.record.approve',
  'exception.record.action',
  'gps.live.view',
  'gps.timeline.view',
  'gps.alert.view',
  'att.record.view',
  'att.correction.approve',
  'leave.request.approve',
  'visit.record.view',
  'visit.joint.create',
  'task.record.view',
  'task.record.create',
  'task.record.close',
  'task.record.escalate',
  'exp.claim.view',
  'exp.claim.approve',
  'approval.inbox.view',
  'approval.request.act',
  'approval.request.bulk_act',
  'notify.center.view',
  'hierarchy.node.view',
  'territory.node.view',
  // Phase 7: beats, teams, geofences and the customer verification queue of the team
  'beat.record.view',
  'team.record.view',
  'geofence.record.view',
  'customer.record.verify',
  'org.calendar.view',
  // Phase 8 (PHASE8_CONTRACT §7): plan the team's work, act on exceptions, allocate targets, close weeks
  'plan.record.create',
  'plan.record.edit',
  'plan.record.submit',
  'plan.record.publish',
  'plan.change.request',
  'plan.change.approve',
  'plan.template.manage',
  'target.record.view',
  'target.record.allocate',
  'exception.record.view',
  'replan.record.manage',
  'issue.record.view',
  'issue.record.create',
  'issue.record.respond',
  'period.record.close',
];
/**
 * Organization Admin (I.11, UI review H1): every tenant WEB / BOTH key — configuration plus the views and approval
 * actions behind each organization-portal screen (dashboard, field operations, customers, territories, approvals,
 * studio …), so a held manage key always comes with its view. Left out: the other portals (manager / employee web)
 * and a field worker's own requests (plan submit, attendance correction, leave). The BOTH keys make the calculated
 * channel Web + Mobile — I.11 "Web (+ Mobile if approval permissions given)": the Org Admin is the approval fallback
 * (BUILD_GUIDE approval_rules / Approvals), so it holds approval permissions (DECISIONS_LOG 2026-12-15).
 */
const ORG_ADMIN_LEFT_OUT = new Set([
  'portal.manager.access',
  'portal.employee.access',
  'att.correction.request',
  'leave.request.create',
]);
const ORG_ADMIN = PERMISSIONS.filter(
  (p) => (p.channel === 'WEB' || p.channel === 'BOTH') && !ORG_ADMIN_LEFT_OUT.has(p.key),
).map((p) => p.key);
const VIEWER = [
  'portal.org.access',
  'org.profile.view',
  'config.version.view',
  'employee.record.view',
  'role.record.view',
  'device.record.view',
  'hierarchy.node.view',
  'report.standard.view',
  'audit.log.view',
  'team.record.view',
  'org.calendar.view',
  // Phase 11 (§8.4, P11-C11): field reports without the modules' view keys; still Web only, still no export
  'report.data.view',
];

export type RoleTemplateSeed = {
  key: string;
  labels: L3;
  /** One-line description shown next to the template in the role editor */
  descriptionLabels: L3;
  /** OWN | REPORTING_SUBTREE | TERRITORY_SUBTREE | ORG (tenant) — PLATFORM / PARTNER are platform-only templates */
  dataScope: string;
  permissionKeys: string[];
  /** Depth limit of a subtree scope (1 = direct reports only, CR-002); omitted = whole subtree */
  scopeMaxDepth?: number | null;
  /** Listed only to the platform console (Super Admin / Partner templates) */
  platformOnly: boolean;
  sortOrder: number;
};

export const ROLE_TEMPLATES: RoleTemplateSeed[] = [
  {
    key: 'SUPER_ADMIN',
    labels: L('Super Admin', 'सुपर एडमिन', 'सुपर ॲडमिन'),
    descriptionLabels: L(
      'Sumago platform owner: organizations, plans, releases, support.',
      'सुमागो प्लेटफ़ॉर्म स्वामी: संगठन, प्लान, रिलीज़, सहायता।',
      'सुमागो प्लॅटफॉर्म मालक: संस्था, प्लॅन, रिलीज, सहाय्य.',
    ),
    dataScope: 'PLATFORM',
    permissionKeys: PERMISSIONS.filter((p) => p.channel === 'PLATFORM').map((p) => p.key),
    platformOnly: true,
    sortOrder: 10,
  },
  {
    key: 'PARTNER_ADMIN',
    labels: L('Partner Admin', 'पार्टनर एडमिन', 'भागीदार ॲडमिन'),
    descriptionLabels: L(
      'Partner who manages assigned organizations.',
      'पार्टनर जो सौंपे गए संगठनों को संभालता है।',
      'नेमून दिलेल्या संस्था सांभाळणारा भागीदार.',
    ),
    dataScope: 'PARTNER',
    permissionKeys: ['portal.org.access', 'org.profile.view', 'employee.record.view', 'report.standard.view'],
    platformOnly: true,
    sortOrder: 20,
  },
  {
    key: 'ORG_ADMIN',
    labels: L('Organization Admin', 'संगठन एडमिन', 'संस्था ॲडमिन'),
    descriptionLabels: L(
      'Sets up the organization: employees, roles, policies, devices.',
      'संगठन सेट करता है: कर्मचारी, भूमिकाएँ, नीतियाँ, डिवाइस।',
      'संस्था सेट करतो: कर्मचारी, भूमिका, धोरणे, उपकरणे.',
    ),
    dataScope: 'ORG',
    permissionKeys: ORG_ADMIN,
    platformOnly: false,
    sortOrder: 30,
  },
  {
    key: 'BUSINESS_HEAD',
    labels: L('Business Head', 'बिज़नेस हेड', 'व्यवसाय प्रमुख'),
    descriptionLabels: L(
      "Sees the whole organization's performance and reports.",
      'पूरे संगठन का प्रदर्शन और रिपोर्ट देखता है।',
      'संपूर्ण संस्थेची कामगिरी आणि अहवाल पाहतो.',
    ),
    dataScope: 'ORG',
    permissionKeys: [
      ...TEAM,
      'portal.org.access',
      'dashboard.org.view',
      'report.standard.view',
      'report.builder.use',
      'report.export.run',
      'customer.record.export',
      // Phase 8: the Business Head sets and publishes the organization's targets (P.2 step 1)
      'target.record.edit',
      'target.record.publish',
      // Phase 11 (§8.4): shares saved report views with roles
      'report.view.share',
      // I.11 "Web + Mobile": the BOTH keys calculate Mobile, so the template holds the mobile access key too
      // (Phase 4 audit P4-B2 — a calculated channel always comes with its access key).
      'portal.mobile.access',
    ],
    platformOnly: false,
    sortOrder: 40,
  },
  {
    key: 'REGIONAL_MANAGER',
    labels: L('Regional / Area Manager', 'क्षेत्रीय / एरिया मैनेजर', 'प्रादेशिक / क्षेत्र व्यवस्थापक'),
    descriptionLabels: L(
      'Manages managers and teams in a region.',
      'क्षेत्र के मैनेजरों और टीमों को संभालता है।',
      'विभागातील व्यवस्थापक आणि टीम सांभाळतो.',
    ),
    dataScope: 'TERRITORY_SUBTREE',
    permissionKeys: [...TEAM, 'report.standard.view', 'portal.mobile.access'],
    platformOnly: false,
    sortOrder: 50,
  },
  {
    key: 'MANAGER',
    labels: L('Manager', 'मैनेजर', 'व्यवस्थापक'),
    descriptionLabels: L(
      "Plans and approves the team's work; can also work in the field.",
      'टीम का काम योजना और स्वीकृत करता है; फ़ील्ड में भी काम कर सकता है।',
      'टीमच्या कामाचे नियोजन व मंजुरी; फील्डमध्येही काम करू शकतो.',
    ),
    dataScope: 'REPORTING_SUBTREE',
    permissionKeys: [...TEAM, ...FIELD, 'report.standard.view'],
    platformOnly: false,
    sortOrder: 60,
  },
  {
    key: 'TEAM_LEADER',
    labels: L('Team Leader', 'टीम लीडर', 'टीम लीडर'),
    descriptionLabels: L(
      'Field worker who also follows a small team.',
      'फ़ील्ड कर्मचारी जो छोटी टीम भी देखता है।',
      'छोटी टीम पाहणारा फील्ड कर्मचारी.',
    ),
    dataScope: 'REPORTING_SUBTREE',
    // I.11 "REPORTING_SUBTREE (direct)": direct reports only (CR-002 max_depth 1).
    scopeMaxDepth: 1,
    // I.11 "Mobile + Web": the team views (BOTH keys) calculate Web, so the template holds the manager web access key
    // (Phase 4 audit P4-B2).
    permissionKeys: [
      ...FIELD,
      'portal.manager.access',
      'dashboard.team.view',
      'visit.record.view',
      'att.record.view',
      'task.record.create',
      // Phase 9 (§10.5): the Team Leader closes / returns the team's submitted tasks
      'task.record.close',
      // Phase 9 audit P9-B3: and escalates the team's tasks (the assignee escalates with task.record.execute)
      'task.record.escalate',
      // Phase 8: the Team Leader publishes the daily plans of the team (P.2 step 4) and follows its exceptions / issues
      'plan.record.view',
      'plan.record.publish',
      'exception.record.view',
      'issue.record.view',
      'issue.record.create',
      'issue.record.respond',
    ],
    platformOnly: false,
    sortOrder: 70,
  },
  {
    key: 'FIELD_EMPLOYEE',
    labels: L('Field Employee', 'फ़ील्ड कर्मचारी', 'फील्ड कर्मचारी'),
    descriptionLabels: L(
      'Works in the field with the mobile app only.',
      'केवल मोबाइल ऐप से फ़ील्ड में काम करता है।',
      'फक्त मोबाइल ॲपवरून फील्डमध्ये काम करतो.',
    ),
    dataScope: 'OWN',
    permissionKeys: FIELD,
    platformOnly: false,
    sortOrder: 80,
  },
  {
    key: 'DEALER',
    labels: L('Dealer / Distributor', 'डीलर / वितरक', 'डीलर / वितरक'),
    descriptionLabels: L(
      'Dealer or distributor with access to own orders and customers.',
      'डीलर या वितरक, अपने ऑर्डर और ग्राहकों तक पहुँच।',
      'डीलर किंवा वितरक, स्वतःच्या ऑर्डर व ग्राहकांपर्यंत प्रवेश.',
    ),
    dataScope: 'OWN',
    permissionKeys: [
      'portal.employee.access',
      'portal.mobile.access',
      'customer.record.view',
      'plan.record.view',
      'visit.record.view',
      'notify.center.view',
    ],
    platformOnly: false,
    sortOrder: 90,
  },
  {
    key: 'AUDITOR',
    labels: L('Auditor / Viewer', 'ऑडिटर / दर्शक', 'लेखापरीक्षक / दर्शक'),
    descriptionLabels: L(
      'Read-only access to records and audit logs.',
      'रिकॉर्ड और ऑडिट लॉग केवल पढ़ने के लिए।',
      'नोंदी व ऑडिट लॉग फक्त वाचण्यासाठी.',
    ),
    dataScope: 'ORG',
    permissionKeys: VIEWER,
    platformOnly: false,
    sortOrder: 100,
  },
  {
    // PHASE6_CONTRACT §6 / GAPS "Configurator role": builds entities, forms, workflows, approval rules, masters,
    // terminology and custom fields without touching people or business records.
    key: 'CONFIGURATOR',
    labels: L('Configurator', 'कॉन्फ़िगरेटर', 'कॉन्फिगरेटर'),
    descriptionLabels: L(
      'Sets up entities, forms, workflows, approval rules, masters and terminology.',
      'एंटिटी, फ़ॉर्म, वर्कफ़्लो, अनुमोदन नियम, मास्टर और शब्दावली सेट करता है।',
      'एंटिटी, फॉर्म, वर्कफ्लो, मंजुरी नियम, मास्टर आणि संज्ञा सेट करतो.',
    ),
    dataScope: 'ORG',
    permissionKeys: [
      'portal.org.access',
      'org.profile.view',
      'config.version.view',
      'studio.entity.manage',
      'studio.form.manage',
      'studio.workflow.manage',
      'approval.rule.manage',
      'masters.list.view',
      'masters.list.manage',
      'terminology.term.manage',
      'org.custom_field.manage',
      'hierarchy.node.view',
      'role.record.view',
    ],
    platformOnly: false,
    sortOrder: 110,
  },
];

/** System roles every organization starts with (STANDARD tenant template, demo seed): copies of these templates. */
export const SYSTEM_ROLE_TEMPLATE_KEYS = ['FIELD_EMPLOYEE', 'MANAGER', 'ORG_ADMIN'] as const;

// ───────────────────────────── A2.4 example roles (demo data) ─────────────────────────────

export type DemoRoleSeed = {
  key: string;
  name: string;
  dataScope: 'OWN' | 'REPORTING_SUBTREE' | 'TERRITORY_SUBTREE' | 'ORG';
  scopeMaxDepth?: number | null;
  permissionKeys: string[];
  /** BUILD_GUIDE A2.4 "Expected Channel" — asserted by tests against the calculated channel */
  expectedChannel: 'WEB' | 'MOBILE' | 'BOTH';
};

/** Views + approvals of a senior head (A2.4: plan approval, dashboards, reports). */
const HEAD = [
  'portal.manager.access',
  'portal.mobile.access',
  'dashboard.org.view',
  'dashboard.team.view',
  'employee.record.view',
  'plan.record.view',
  'plan.record.approve',
  // Phase 8: target cascade (A2.4 "target cascade" closes GAPS row "Target cascade … permission keys")
  'target.record.view',
  'target.record.edit',
  'target.record.allocate',
  'target.record.publish',
  'report.standard.view',
  'report.export.run',
  'approval.inbox.view',
  'approval.request.act',
  'notify.center.view',
];

/**
 * BUILD_GUIDE A2.4 example roles, created in the demo organization (prisma/seed-demo.ts seedDemoRoles) and tested for
 * their calculated channel (test/integration/phase4-audit-closeout.int-spec.ts). Custom roles, not templates. Keys the
 * catalogue does not have yet (target cascade, orders, collections, stock feedback) come with their modules (Phase 6 /
 * 13); the channel already matches A2.4 with the keys below. Every role that calculates a channel holds that channel's
 * access key (P4-B2 rule).
 */
export const DEMO_ROLES: DemoRoleSeed[] = [
  { key: 'NATIONAL_HEAD', name: 'National Head', dataScope: 'ORG', permissionKeys: HEAD, expectedChannel: 'BOTH' },
  {
    key: 'ZONAL_HEAD',
    name: 'Zonal Head',
    dataScope: 'TERRITORY_SUBTREE',
    permissionKeys: HEAD,
    expectedChannel: 'BOTH',
  },
  {
    key: 'CLUSTER_MANAGER',
    name: 'Cluster Manager',
    dataScope: 'REPORTING_SUBTREE',
    permissionKeys: [
      'portal.manager.access',
      'portal.mobile.access',
      'dashboard.team.view',
      'employee.record.view',
      'plan.record.view',
      'plan.record.create',
      'plan.record.edit',
      'plan.record.approve',
      'exception.record.action',
      'target.record.view',
      'target.record.allocate',
      'gps.live.view',
      'gps.timeline.view',
      'report.standard.view',
      'approval.inbox.view',
      'approval.request.act',
      'notify.center.view',
    ],
    expectedChannel: 'BOTH',
  },
  {
    key: 'SENIOR_SALES_EXECUTIVE',
    name: 'Senior Sales Executive',
    dataScope: 'OWN',
    permissionKeys: [...FIELD, 'visit.joint.create'],
    expectedChannel: 'MOBILE',
  },
  {
    key: 'SALES_EXECUTIVE',
    name: 'Sales Executive',
    dataScope: 'OWN',
    permissionKeys: FIELD,
    expectedChannel: 'MOBILE',
  },
  {
    key: 'MERCHANDISER',
    name: 'Merchandiser',
    dataScope: 'OWN',
    permissionKeys: ['portal.mobile.access', 'att.record.mark', 'visit.record.create', 'task.record.execute'],
    expectedChannel: 'MOBILE',
  },
  {
    key: 'MIS_ANALYST',
    name: 'MIS Analyst',
    dataScope: 'ORG',
    permissionKeys: [
      'portal.org.access',
      'portal.mobile.access',
      'dashboard.org.view',
      'report.standard.view',
      'report.builder.use',
      'report.export.run',
      'notify.center.view',
      // Phase 11 (§8.4)
      'report.view.share',
      'report.data.view',
    ],
    expectedChannel: 'BOTH',
  },
  {
    key: 'HR_ADMIN',
    name: 'HR Administrator',
    dataScope: 'ORG',
    permissionKeys: [
      'portal.org.access',
      'portal.mobile.access',
      'employee.record.view',
      'employee.record.create',
      'employee.record.edit',
      'employee.record.deactivate',
      'employee.record.import',
      'employee.record.transfer',
      'team.record.view',
      'team.record.manage',
      'org.calendar.view',
      'att.record.view',
      'att.correction.approve',
      'leave.request.approve',
      'leave.balance.manage',
      'approval.inbox.view',
      'approval.request.act',
      'notify.center.view',
    ],
    expectedChannel: 'BOTH',
  },
];

export const demoRoleChannel = (r: DemoRoleSeed) => seedChannelOf(r.permissionKeys);

// ───────────────────────────── Role state machine (§3) ─────────────────────────────

export const ROLE_STATUS_TRANSITIONS: { from: string; to: string; action: string; labels: L3 }[] = [
  // Edits that keep the state (review L3: same-state edits are rows too, never an implicit skip).
  ...(['DRAFT', 'PENDING_CHANNEL_CONFIRMATION', 'ACTIVE', 'RECONFIRMATION_REQUIRED', 'INACTIVE'] as const).map(
    (st) => ({
      from: st,
      to: st,
      action: 'permissions_changed',
      labels: L('Edited', 'संपादित', 'संपादित'),
    }),
  ),
  // Plan / module change recalculated the channel (review M8).
  {
    from: 'ACTIVE',
    to: 'RECONFIRMATION_REQUIRED',
    action: 'modules_changed',
    labels: L('Plan changed, channel to reconfirm', 'प्लान बदला, चैनल की पुनः पुष्टि', 'प्लॅन बदलला, चॅनेल पुन्हा पुष्टी'),
  },
  {
    from: 'RECONFIRMATION_REQUIRED',
    to: 'ACTIVE',
    action: 'modules_changed',
    labels: L('Plan changed, channel back to confirmed', 'प्लान बदला, चैनल पुष्टि पर वापस', 'प्लॅन बदलला, चॅनेल पुष्टीवर परत'),
  },
  {
    from: 'DRAFT',
    to: 'PENDING_CHANNEL_CONFIRMATION',
    action: 'permissions_changed',
    labels: L('Permissions added', 'अनुमतियाँ जोड़ी गईं', 'परवानग्या जोडल्या'),
  },
  {
    from: 'PENDING_CHANNEL_CONFIRMATION',
    to: 'DRAFT',
    action: 'permissions_changed',
    labels: L('All permissions removed', 'सभी अनुमतियाँ हटाई गईं', 'सर्व परवानग्या काढल्या'),
  },
  {
    from: 'ACTIVE',
    to: 'RECONFIRMATION_REQUIRED',
    action: 'permissions_changed',
    labels: L('Login channel changed', 'लॉगिन चैनल बदला', 'लॉगिन चॅनेल बदलले'),
  },
  {
    from: 'RECONFIRMATION_REQUIRED',
    to: 'ACTIVE',
    action: 'permissions_changed',
    labels: L('Channel back to the confirmed one', 'चैनल पुष्टि किए गए पर वापस', 'चॅनेल पुष्टी केलेल्यावर परत'),
  },
  {
    from: 'PENDING_CHANNEL_CONFIRMATION',
    to: 'ACTIVE',
    action: 'confirm_channel',
    labels: L('Channel confirmed', 'चैनल की पुष्टि', 'चॅनेलची पुष्टी'),
  },
  {
    from: 'RECONFIRMATION_REQUIRED',
    to: 'ACTIVE',
    action: 'confirm_channel',
    labels: L('Channel reconfirmed', 'चैनल की पुनः पुष्टि', 'चॅनेलची पुन्हा पुष्टी'),
  },
  { from: 'DRAFT', to: 'INACTIVE', action: 'deactivate', labels: L('Deactivated', 'निष्क्रिय', 'निष्क्रिय') },
  {
    from: 'PENDING_CHANNEL_CONFIRMATION',
    to: 'INACTIVE',
    action: 'deactivate',
    labels: L('Deactivated', 'निष्क्रिय', 'निष्क्रिय'),
  },
  { from: 'ACTIVE', to: 'INACTIVE', action: 'deactivate', labels: L('Deactivated', 'निष्क्रिय', 'निष्क्रिय') },
  {
    from: 'RECONFIRMATION_REQUIRED',
    to: 'INACTIVE',
    action: 'deactivate',
    labels: L('Deactivated', 'निष्क्रिय', 'निष्क्रिय'),
  },
  { from: 'INACTIVE', to: 'ACTIVE', action: 'activate', labels: L('Activated', 'सक्रिय', 'सक्रिय') },
  {
    from: 'INACTIVE',
    to: 'PENDING_CHANNEL_CONFIRMATION',
    action: 'activate',
    labels: L('Activated, channel to confirm', 'सक्रिय, चैनल की पुष्टि बाकी', 'सक्रिय, चॅनेल पुष्टी बाकी'),
  },
  {
    from: 'INACTIVE',
    to: 'DRAFT',
    action: 'activate',
    labels: L('Activated as draft', 'ड्राफ़्ट के रूप में सक्रिय', 'मसुदा म्हणून सक्रिय'),
  },
];

// ───────────────────────────── Permission gates + navigation surfaces (review M5) ─────────────────────────────

/**
 * Any-of permission sets (PHASE4_CONTRACT §11) — ONE source for sync push / pull and the mobile navigation. The code
 * names gates by key only (src/rbac/permission-keys.ts GATE); the first key is the one reported in details.permission.
 */
export const PERMISSION_GATES: { key: string; anyOf: string[]; description: string }[] = [
  {
    key: 'mobile.customers',
    anyOf: ['customer.record.view', 'customer.field.create', 'visit.record.create'],
    description: 'Outlets list / customers pull',
  },
  { key: 'mobile.visits', anyOf: ['visit.record.view', 'visit.record.create'], description: 'Today / visits pull' },
  { key: 'mobile.attendance', anyOf: ['att.record.view', 'att.record.mark'], description: 'Attendance / pull' },
  {
    key: 'mobile.customer.create',
    anyOf: ['customer.field.create', 'customer.record.create'],
    description: 'Add outlet (push CREATE)',
  },
  {
    key: 'mobile.customer.edit',
    anyOf: ['customer.record.edit', 'customer.field.create'],
    description: 'Edit outlet (push UPDATE / DELETE / ACTION)',
  },
  {
    key: 'mobile.visit.create',
    anyOf: ['visit.record.create', 'visit.unplanned.create'],
    description: 'Start a visit (push CREATE)',
  },
  { key: 'mobile.visit.edit', anyOf: ['visit.record.create'], description: 'Visit steps (push UPDATE / ACTION)' },
  { key: 'mobile.attendance.mark', anyOf: ['att.record.mark'], description: 'Mark attendance (push)' },
  // Phase 7: the Beat screen (assigned beats with their customer sequence, read-only)
  { key: 'mobile.beats', anyOf: ['beat.record.view', 'visit.record.create'], description: 'Beat tab (assigned beats)' },
  // Phase 8 (PHASE8_CONTRACT §3): a field worker sees their own plans / targets and raises issues without holding the
  // manager keys (which would make their role Web + Mobile); `visit.record.create` marks the field worker.
  { key: 'mobile.plans', anyOf: ['plan.record.view', 'visit.record.create'], description: 'My plans (pull + read)' },
  {
    key: 'mobile.targets',
    anyOf: ['target.record.view', 'visit.record.create'],
    description: 'My targets and achievement (read-only)',
  },
  {
    key: 'mobile.issues',
    anyOf: ['issue.record.create', 'issue.record.view', 'visit.record.create'],
    description: 'Raise issues to my manager and read the replies',
  },
  {
    key: 'mobile.plan.own',
    anyOf: ['plan.own.create'],
    description: 'Create, edit, submit and withdraw my own daily plan (online; PHASE10_CONTRACT §11.9.1)',
  },
  {
    key: 'mobile.plan.change',
    anyOf: ['plan.change.request', 'visit.record.create'],
    description: 'Propose a change to my approved plan (online; organization policy planning.fieldCanProposeChanges)',
  },
  // Phase 9 (PHASE9_CONTRACT §10.5): field roles keep only MOBILE keys — the gates open the new field functions
  {
    key: 'mobile.attendance.correction',
    anyOf: ['att.correction.request', 'att.record.mark'],
    description: 'Request an attendance correction (online or sync attendance_correction)',
  },
  {
    key: 'mobile.leave',
    anyOf: ['leave.request.create', 'att.record.mark'],
    description: 'Leave: balances, apply / withdraw (online or sync leave_request), leave pull dataset',
  },
  {
    key: 'mobile.tracking',
    anyOf: ['att.record.mark'],
    description: 'GPS tracking: config, consent, sample batches (only inside the work window)',
  },
  {
    key: 'mobile.tasks',
    anyOf: ['task.record.view', 'task.record.execute'],
    description: 'Tasks assigned to me (pull dataset tasks)',
  },
  {
    key: 'mobile.expenses',
    anyOf: ['exp.claim.view', 'exp.claim.submit'],
    description: 'My expense claims, policy and GPS distance (pull dataset expenses)',
  },
  {
    key: 'mobile.expense.submit',
    anyOf: ['exp.claim.submit'],
    description: 'Create / edit / submit / withdraw my expense claims (sync entity expense_claim)',
  },
  {
    key: 'mobile.task.execute',
    anyOf: ['task.record.execute'],
    description: 'Accept / start / submit my tasks, progress notes (sync entity task)',
  },
  // Phase 10 (PHASE10_CONTRACT §7.3): offline custom records (`*` = any organization entity key; the sync handler
  // and the pull check entity.<key>.<action> of the record's own entity) and standalone form submissions
  {
    key: 'mobile.records',
    anyOf: ['entity.*.view', 'entity.*.create', 'entity.*.update'],
    description: 'Custom records on the phone: pull dataset entity_records, sync entity entity_record',
  },
  {
    key: 'mobile.forms',
    anyOf: ['form.submission.create'],
    description: 'Fill custom forms on the phone (sync entity form_submission)',
  },
  // PHASE5_CONTRACT §11: which keys open a hierarchy tree for node reads / node writes (hierarchy.tree.<KEY>.<action>).
  // A tree without a gate is opened by hierarchy.node.view / hierarchy.node.manage alone (ORG_REPORTING).
  {
    key: 'hierarchy.tree.TERRITORY.view',
    anyOf: ['hierarchy.node.view', 'territory.node.view'],
    description: 'Territory tree reads (/admin/hierarchy trees, levels, nodes, traversal, history, quotas)',
  },
  {
    key: 'hierarchy.tree.TERRITORY.manage',
    anyOf: ['hierarchy.node.manage', 'territory.node.manage'],
    description: 'Territory tree node writes (create, edit, move, delete)',
  },
];

/** Navigation surfaces: portal permission that opens the surface + item cap (mobile: 4 tabs, rest → drawer). */
export const NAVIGATION_SURFACES: {
  key: 'WEB_ORG' | 'WEB_MANAGER' | 'WEB_EMPLOYEE' | 'MOBILE_TAB' | 'MOBILE_DRAWER';
  access: string;
  maxItems?: number;
  overflow?: string;
}[] = [
  { key: 'WEB_ORG', access: 'portal.org.access' },
  { key: 'WEB_MANAGER', access: 'portal.manager.access' },
  { key: 'WEB_EMPLOYEE', access: 'portal.employee.access' },
  { key: 'MOBILE_TAB', access: 'portal.mobile.access', maxItems: 4, overflow: 'MOBILE_DRAWER' },
  { key: 'MOBILE_DRAWER', access: 'portal.mobile.access' },
];

// ───────────────────────────── Navigation (§8) ─────────────────────────────

type NavSeed = {
  key: string;
  surface: 'WEB_ORG' | 'WEB_MANAGER' | 'WEB_EMPLOYEE' | 'MOBILE_TAB' | 'MOBILE_DRAWER';
  parent?: string;
  labels: L3;
  icon?: string;
  route?: string;
  perms?: string[];
  /** Shared any-of set (PERMISSION_GATES key) — replaces `perms` (single source with sync push / pull). */
  gate?: string;
  module?: string;
  /** Capped surface (mobile tabs): the item always keeps its slot (Phase 10, §7.1) */
  pinned?: boolean;
};
const N = (
  surface: NavSeed['surface'],
  key: string,
  labels: L3,
  o: Omit<NavSeed, 'surface' | 'key' | 'labels'> = {},
): NavSeed => ({ surface, key, labels, ...o });

/** Mirrors beatplan_front src/app/nav.ts (ORG / MGR / EMP) and the mobile 4 tabs + drawer (Phase 2). */
export const NAVIGATION: NavSeed[] = [
  // Organization portal
  N('WEB_ORG', 'org.overview', L('Overview', 'अवलोकन', 'आढावा')),
  N('WEB_ORG', 'org-dash', L('Dashboard', 'डैशबोर्ड', 'डॅशबोर्ड'), {
    parent: 'org.overview',
    icon: 'LayoutDashboard',
    route: '/org',
    perms: ['dashboard.org.view'],
  }),
  N('WEB_ORG', 'org-approvals', L('Approvals', 'अनुमोदन', 'मंजुरी'), {
    parent: 'org.overview',
    icon: 'Inbox',
    route: '/org/approvals',
    perms: ['approval.inbox.view', 'approval.request.act'],
    module: 'approvals',
  }),
  N('WEB_ORG', 'org-approval-delegations', L('Approval delegations', 'अनुमोदन प्रतिनिधिमंडल', 'मंजुरी प्रतिनिधित्व'), {
    parent: 'org.overview',
    icon: 'UserCheck',
    route: '/org/approvals/delegations',
    perms: ['approval.delegation.manage'],
    module: 'approvals',
  }),
  N('WEB_ORG', 'org-notifications', L('Notifications', 'सूचनाएँ', 'सूचना'), {
    parent: 'org.overview',
    icon: 'Bell',
    route: '/org/notifications',
    perms: ['notify.center.view', 'notify.template.manage', 'notify.channel.manage'],
    module: 'notifications',
  }),
  N('WEB_ORG', 'org-notification-templates', L('Notification settings', 'सूचना सेटिंग', 'सूचना सेटिंग्ज'), {
    parent: 'org.overview',
    icon: 'BellRing',
    route: '/org/notifications/settings',
    perms: ['notify.template.manage', 'notify.channel.manage'],
    module: 'notifications',
  }),
  N('WEB_ORG', 'org.field', L('Field operations', 'फ़ील्ड संचालन', 'फील्ड कामकाज')),
  N('WEB_ORG', 'org-beat', L('Beat plans', 'बीट प्लान', 'बीट प्लॅन'), {
    parent: 'org.field',
    icon: 'Route',
    route: '/org/beat-plans',
    perms: ['plan.record.view'],
    module: 'beat_planning',
  }),
  N('WEB_ORG', 'org-targets', L('Targets', 'लक्ष्य', 'लक्ष्य'), {
    parent: 'org.field',
    icon: 'Target',
    route: '/org/targets',
    perms: ['target.record.view', 'target.record.edit'],
    module: 'targets',
  }),
  N('WEB_ORG', 'org-exceptions', L('Exceptions centre', 'अपवाद केंद्र', 'अपवाद केंद्र'), {
    parent: 'org.field',
    icon: 'AlertTriangle',
    route: '/org/exceptions',
    perms: ['exception.record.view', 'exception.record.action'],
    module: 'beat_planning',
  }),
  N('WEB_ORG', 'org-issues', L('Issues', 'समस्याएँ', 'अडचणी'), {
    parent: 'org.field',
    icon: 'MessageSquareWarning',
    route: '/org/issues',
    perms: ['issue.record.view'],
    module: 'beat_planning',
  }),
  // Phase 8 review (§11.9): daily plan publish has its own item
  N('WEB_ORG', 'org-daily', L('Daily plan publish', 'दैनिक योजना प्रकाशन', 'दैनिक योजना प्रकाशन'), {
    parent: 'org.field',
    icon: 'CalendarCheck',
    route: '/org/beat-plans/daily',
    perms: ['plan.record.publish'],
    module: 'beat_planning',
  }),
  N('WEB_ORG', 'org-week-closure', L('Week closure', 'सप्ताह समापन', 'आठवडा समाप्ती'), {
    parent: 'org.field',
    icon: 'CalendarCheck2',
    route: '/org/week-closure',
    perms: ['plan.record.view', 'period.record.close', 'exception.record.view'],
    module: 'beat_planning',
  }),
  N('WEB_ORG', 'org-tracking', L('Live tracking', 'लाइव ट्रैकिंग', 'थेट ट्रॅकिंग'), {
    parent: 'org.field',
    icon: 'MapPin',
    route: '/org/tracking',
    perms: ['gps.live.view', 'gps.timeline.view'],
    module: 'gps_tracking',
  }),
  N('WEB_ORG', 'org-tracking-compliance', L('Tracking compliance', 'ट्रैकिंग अनुपालन', 'ट्रॅकिंग अनुपालन'), {
    parent: 'org.field',
    icon: 'ShieldCheck',
    route: '/org/tracking/compliance',
    perms: ['gps.live.view', 'gps.alert.view'],
    module: 'gps_tracking',
  }),
  N('WEB_ORG', 'org-attendance', L('Attendance & leave', 'उपस्थिति और छुट्टी', 'उपस्थिती आणि रजा'), {
    parent: 'org.field',
    icon: 'CalendarCheck',
    route: '/org/attendance',
    perms: ['att.record.view'],
    module: 'attendance',
  }),
  N('WEB_ORG', 'org-leave', L('Leave', 'छुट्टी', 'रजा'), {
    parent: 'org.field',
    icon: 'CalendarOff',
    route: '/org/leave',
    perms: ['leave.request.approve', 'leave.balance.manage'],
    module: 'attendance',
  }),
  N('WEB_ORG', 'org-visits', L('Visits', 'विज़िट', 'भेटी'), {
    parent: 'org.field',
    icon: 'ClipboardCheck',
    route: '/org/visits',
    perms: ['visit.record.view'],
    module: 'visits',
  }),
  N('WEB_ORG', 'org-tasks', L('Tasks', 'कार्य', 'कामे'), {
    parent: 'org.field',
    icon: 'ListTodo',
    route: '/org/tasks',
    perms: ['task.record.view'],
    module: 'tasks',
  }),
  N('WEB_ORG', 'org-expenses', L('Expenses & claims', 'खर्च और दावे', 'खर्च आणि दावे'), {
    parent: 'org.field',
    icon: 'Receipt',
    route: '/org/expenses',
    perms: ['exp.claim.view'],
    module: 'expenses',
  }),
  N('WEB_ORG', 'org-expense-policies', L('Expense policies', 'खर्च नीतियाँ', 'खर्च धोरणे'), {
    parent: 'org.field',
    icon: 'FileCog',
    route: '/org/expenses/policies',
    perms: ['exp.policy.manage'],
    module: 'expenses',
  }),
  N('WEB_ORG', 'org.customers', L('Customers & territory', 'ग्राहक और क्षेत्र', 'ग्राहक आणि क्षेत्र')),
  N('WEB_ORG', 'org-customers', L('Customers', 'ग्राहक', 'ग्राहक'), {
    parent: 'org.customers',
    icon: 'Store',
    route: '/org/customers',
    perms: ['customer.record.view'],
    module: 'customers',
  }),
  N('WEB_ORG', 'org-territories', L('Territories', 'क्षेत्र', 'क्षेत्रे'), {
    parent: 'org.customers',
    icon: 'Waypoints',
    route: '/org/territories',
    // Phase 5: the territory TREE is part of the hierarchy (TERRITORY tree in the tree builder); territory.node.view
    // stays for the Phase 9 territory screens (map, outlet mapping)
    perms: ['hierarchy.node.view', 'territory.node.view'],
  }),
  N('WEB_ORG', 'org-territory-map', L('Territory map', 'क्षेत्र नक्शा', 'क्षेत्र नकाशा'), {
    parent: 'org.customers',
    icon: 'Map',
    route: '/org/territories/map',
    perms: ['territory.node.view'],
  }),
  // Phase 7 screens (A2.7: OA-09 geofences, OA-12 verification + duplicate review, OA-13 beats)
  N('WEB_ORG', 'org-geofences', L('Geofences', 'जियोफ़ेंस', 'जिओफेन्स'), {
    parent: 'org.customers',
    icon: 'CircleDot',
    route: '/org/territories/geofences',
    perms: ['geofence.record.view', 'geofence.record.manage'],
  }),
  N('WEB_ORG', 'org-customer-verification', L('Customer verification', 'ग्राहक सत्यापन', 'ग्राहक पडताळणी'), {
    parent: 'org.customers',
    icon: 'BadgeCheck',
    route: '/org/customers/verification',
    perms: ['customer.record.verify'],
    module: 'customers',
  }),
  N('WEB_ORG', 'org-customer-duplicates', L('Duplicate review', 'डुप्लिकेट समीक्षा', 'प्रत पुनरावलोकन'), {
    parent: 'org.customers',
    icon: 'Copy',
    route: '/org/customers/duplicates',
    perms: ['customer.duplicate.review'],
    module: 'customers',
  }),
  N('WEB_ORG', 'org-beats', L('Beats', 'बीट', 'बीट'), {
    parent: 'org.customers',
    icon: 'Route',
    route: '/org/beats',
    perms: ['beat.record.view', 'beat.record.manage'],
    module: 'beat_planning',
  }),
  N('WEB_ORG', 'org.people', L('People & hierarchy', 'लोग और पदानुक्रम', 'लोक आणि पदानुक्रम')),
  N('WEB_ORG', 'org-employees', L('Employees', 'कर्मचारी', 'कर्मचारी'), {
    parent: 'org.people',
    icon: 'Users',
    route: '/org/employees',
    perms: ['employee.record.view'],
  }),
  N('WEB_ORG', 'org-teams', L('Teams', 'टीमें', 'टीम'), {
    parent: 'org.people',
    icon: 'UsersRound',
    route: '/org/teams',
    perms: ['team.record.view', 'team.record.manage'],
  }),
  N('WEB_ORG', 'org-imports', L('Bulk import', 'बल्क इम्पोर्ट', 'एकत्रित आयात'), {
    parent: 'org.people',
    icon: 'Upload',
    route: '/org/imports',
    perms: ['employee.record.import', 'customer.record.import', 'org.calendar.manage', 'beat.record.manage'],
  }),
  N('WEB_ORG', 'org-hierarchy', L('Hierarchy builder', 'पदानुक्रम बिल्डर', 'पदानुक्रम बिल्डर'), {
    parent: 'org.people',
    icon: 'Network',
    route: '/org/hierarchy',
    perms: ['hierarchy.node.view'],
  }),
  N('WEB_ORG', 'org-assign', L('Node assignments', 'नोड असाइनमेंट', 'नोड नेमणुका'), {
    parent: 'org.people',
    icon: 'UserCog',
    route: '/org/hierarchy/assignments',
    perms: ['hierarchy.assignment.manage', 'hierarchy.node.view'],
  }),
  N('WEB_ORG', 'org-restructure', L('Restructuring', 'पुनर्गठन', 'पुनर्रचना'), {
    parent: 'org.people',
    icon: 'GitFork',
    route: '/org/hierarchy/restructure',
    perms: ['hierarchy.restructure.execute'],
  }),
  N('WEB_ORG', 'org-roles', L('Roles', 'भूमिकाएँ', 'भूमिका'), {
    parent: 'org.people',
    icon: 'ShieldCheck',
    route: '/org/roles',
    perms: ['role.record.view'],
  }),
  N('WEB_ORG', 'org-perms', L('Permissions', 'अनुमतियाँ', 'परवानग्या'), {
    parent: 'org.people',
    icon: 'KeyRound',
    route: '/org/permissions',
    perms: ['role.record.view'],
  }),
  N('WEB_ORG', 'org-devices', L('Devices', 'डिवाइस', 'डिव्हाइस'), {
    parent: 'org.people',
    icon: 'Cpu',
    route: '/org/devices',
    perms: ['device.record.view'],
  }),
  N('WEB_ORG', 'org.studio', L('Metadata studio', 'मेटाडेटा स्टूडियो', 'मेटाडेटा स्टुडिओ')),
  N('WEB_ORG', 'org-entities', L('Entity builder', 'एंटिटी बिल्डर', 'एंटिटी बिल्डर'), {
    parent: 'org.studio',
    icon: 'Database',
    route: '/org/studio/entities',
    perms: ['studio.entity.manage'],
    module: 'dynamic_entities',
  }),
  N('WEB_ORG', 'org-forms', L('Form builder', 'फ़ॉर्म बिल्डर', 'फॉर्म बिल्डर'), {
    parent: 'org.studio',
    icon: 'FormInput',
    route: '/org/studio/forms',
    perms: ['studio.form.manage'],
    module: 'dynamic_entities',
  }),
  N('WEB_ORG', 'org-workflows', L('Workflow builder', 'वर्कफ़्लो बिल्डर', 'वर्कफ्लो बिल्डर'), {
    parent: 'org.studio',
    icon: 'Workflow',
    route: '/org/studio/workflows',
    perms: ['studio.workflow.manage'],
    module: 'dynamic_entities',
  }),
  N('WEB_ORG', 'org-rules', L('Approval rules', 'अनुमोदन नियम', 'मंजुरी नियम'), {
    parent: 'org.studio',
    icon: 'GitBranch',
    route: '/org/studio/approval-rules',
    perms: ['approval.rule.manage'],
    module: 'approvals',
  }),
  N('WEB_ORG', 'org-masters', L('Master lists', 'मास्टर सूचियाँ', 'मास्टर याद्या'), {
    parent: 'org.studio',
    icon: 'ListTree',
    route: '/org/studio/masters',
    perms: ['masters.list.view', 'masters.list.manage'],
  }),
  N('WEB_ORG', 'org-terminology', L('Terminology', 'शब्दावली', 'संज्ञा'), {
    parent: 'org.studio',
    icon: 'Languages',
    route: '/org/studio/terminology',
    perms: ['terminology.term.manage'],
  }),
  N('WEB_ORG', 'org-custom-fields', L('Custom fields', 'कस्टम फ़ील्ड', 'कस्टम फील्ड'), {
    parent: 'org.studio',
    icon: 'SlidersHorizontal',
    route: '/org/studio/custom-fields',
    perms: ['org.custom_field.manage'],
  }),
  N('WEB_ORG', 'org-form-submissions', L('Form submissions', 'फ़ॉर्म सबमिशन', 'फॉर्म सबमिशन'), {
    parent: 'org.studio',
    icon: 'ClipboardList',
    route: '/org/studio/submissions',
    perms: ['form.submission.view'],
    module: 'dynamic_entities',
  }),
  // Records of the organization's own entities: one item per ACTIVE entity is added at request time under this
  // group by the navigation service (key `org-records-<entityKey>`, route /org/records/<entityKey>, entity.<key>.view).
  N('WEB_ORG', 'org.records', L('Records', 'रिकॉर्ड', 'नोंदी')),
  N('WEB_ORG', 'org.insights', L('Insights', 'इनसाइट', 'माहिती')),
  N('WEB_ORG', 'org-reports', L('Reports & analytics', 'रिपोर्ट और विश्लेषण', 'अहवाल आणि विश्लेषण'), {
    parent: 'org.insights',
    icon: 'FileBarChart',
    route: '/org/reports',
    // Phase 11 (§8.4): report.standard.view only (dashboard.org.view alone led to an empty page)
    perms: ['report.standard.view'],
    module: 'reports',
  }),
  N('WEB_ORG', 'org-builder', L('Report builder', 'रिपोर्ट बिल्डर', 'अहवाल बिल्डर'), {
    parent: 'org.insights',
    icon: 'BarChart3',
    route: '/org/reports/builder',
    perms: ['report.builder.use'],
    module: 'report_builder',
  }),
  // Phase 11 (PHASE11_CONTRACT §8.4, §7, §9): exports, calendar and map. Calendar and map open with any layer key (each
  // layer checks its own key, module and scope; layers without permission are left out).
  N('WEB_ORG', 'org-exports', L('Exports', 'एक्सपोर्ट', 'एक्सपोर्ट'), {
    parent: 'org.insights',
    icon: 'Download',
    route: '/org/reports/exports',
    perms: ['report.export.run'],
    module: 'reports',
  }),
  N('WEB_ORG', 'org-calendar-view', L('Calendar', 'कैलेंडर', 'दिनदर्शिका'), {
    parent: 'org.insights',
    icon: 'Calendar',
    route: '/org/calendar',
    perms: ['plan.record.view', 'visit.record.view', 'task.record.view', 'att.record.view'],
  }),
  N('WEB_ORG', 'org-map', L('Map', 'नक्शा', 'नकाशा'), {
    parent: 'org.insights',
    icon: 'Map',
    route: '/org/map',
    perms: [
      'customer.record.view',
      'visit.record.view',
      'plan.record.view',
      'territory.node.view',
      'beat.record.view',
      'geofence.record.view',
      'gps.live.view',
    ],
  }),
  N('WEB_ORG', 'org.admin', L('Administration', 'प्रशासन', 'प्रशासन')),
  N('WEB_ORG', 'org-subscription', L('Subscription & usage', 'सदस्यता और उपयोग', 'सदस्यता आणि वापर'), {
    parent: 'org.admin',
    icon: 'Gauge',
    route: '/org/subscription',
    perms: ['org.profile.view', 'org.profile.manage'],
  }),
  N('WEB_ORG', 'org-users', L('Users & licences', 'उपयोगकर्ता और लाइसेंस', 'वापरकर्ते आणि परवाने'), {
    parent: 'org.admin',
    icon: 'UserPlus',
    route: '/org/users',
    perms: ['employee.record.view'],
  }),
  N(
    'WEB_ORG',
    'org-calendars',
    L('Calendars, shifts & holidays', 'कैलेंडर, शिफ्ट और छुट्टियाँ', 'दिनदर्शिका, शिफ्ट आणि सुट्ट्या'),
    {
      parent: 'org.admin',
      icon: 'CalendarDays',
      route: '/org/settings/calendars',
      perms: ['org.calendar.view', 'org.calendar.manage'],
    },
  ),
  N('WEB_ORG', 'org-settings', L('Organization settings', 'संगठन सेटिंग', 'संस्था सेटिंग्ज'), {
    parent: 'org.admin',
    icon: 'Settings',
    route: '/org/settings',
    perms: ['org.profile.view', 'org.profile.manage', 'org.policy.manage'],
  }),
  N('WEB_ORG', 'org-modules', L('Module settings', 'मॉड्यूल सेटिंग', 'मॉड्यूल सेटिंग्ज'), {
    parent: 'org.admin',
    icon: 'ToggleRight',
    route: '/org/settings/modules',
    perms: ['org.module.manage'],
  }),
  N('WEB_ORG', 'org-integrations', L('Webhooks & API', 'वेबहुक और API', 'वेबहुक आणि API'), {
    parent: 'org.admin',
    icon: 'Plug',
    route: '/org/integrations',
    perms: ['integration.webhook.manage', 'integration.apikey.manage'],
    module: 'integrations',
  }),
  N('WEB_ORG', 'org-audit', L('Audit logs', 'ऑडिट लॉग', 'लेखापरीक्षण नोंदी'), {
    parent: 'org.admin',
    icon: 'ScrollText',
    route: '/org/audit',
    perms: ['audit.log.view'],
  }),
  N('WEB_ORG', 'org-config', L('Config history', 'कॉन्फ़िगरेशन इतिहास', 'संरचना इतिहास'), {
    parent: 'org.admin',
    icon: 'FileClock',
    route: '/org/config-history',
    perms: ['config.version.view'],
  }),
  // Phase 11 (§3.4, §2.3): dashboard templates and standard report settings; KPI definitions
  N('WEB_ORG', 'org-dashboards', L('Dashboards', 'डैशबोर्ड', 'डॅशबोर्ड'), {
    parent: 'org.admin',
    icon: 'LayoutTemplate',
    route: '/org/settings/dashboards',
    perms: ['dashboard.template.manage'],
  }),
  N('WEB_ORG', 'org-kpis', L('KPI definitions', 'KPI परिभाषाएँ', 'KPI व्याख्या'), {
    parent: 'org.admin',
    icon: 'Sigma',
    route: '/org/settings/kpis',
    perms: ['kpi.definition.manage'],
    module: 'reports',
  }),
  // Manager views
  N('WEB_MANAGER', 'mgr.team', L('My team', 'मेरी टीम', 'माझी टीम')),
  N('WEB_MANAGER', 'mgr-dash', L('Dashboard', 'डैशबोर्ड', 'डॅशबोर्ड'), {
    parent: 'mgr.team',
    icon: 'LayoutDashboard',
    route: '/mgr',
    perms: ['dashboard.team.view', 'portal.manager.access'],
  }),
  N('WEB_MANAGER', 'mgr-team', L('Team live status', 'टीम की लाइव स्थिति', 'टीमची थेट स्थिती'), {
    parent: 'mgr.team',
    icon: 'Activity',
    route: '/mgr/team',
    perms: ['gps.live.view'],
    module: 'gps_tracking',
  }),
  N('WEB_MANAGER', 'mgr-location', L('Team location', 'टीम लोकेशन', 'टीमचे स्थान'), {
    parent: 'mgr.team',
    icon: 'MapPin',
    route: '/mgr/location',
    perms: ['gps.live.view', 'gps.timeline.view'],
    module: 'gps_tracking',
  }),
  N('WEB_MANAGER', 'mgr-attendance', L('Attendance', 'उपस्थिति', 'उपस्थिती'), {
    parent: 'mgr.team',
    icon: 'CalendarCheck',
    route: '/mgr/attendance',
    perms: ['att.record.view'],
    module: 'attendance',
  }),
  N('WEB_MANAGER', 'mgr-leave', L('Leave', 'छुट्टी', 'रजा'), {
    parent: 'mgr.team',
    icon: 'CalendarOff',
    route: '/mgr/leave',
    perms: ['leave.request.approve'],
    module: 'attendance',
  }),
  N('WEB_MANAGER', 'mgr.work', L('Work', 'काम', 'काम')),
  N('WEB_MANAGER', 'mgr-approvals', L('Approvals inbox', 'अनुमोदन इनबॉक्स', 'मंजुरी इनबॉक्स'), {
    parent: 'mgr.work',
    icon: 'Inbox',
    route: '/mgr/approvals',
    perms: ['approval.inbox.view', 'approval.request.act'],
    module: 'approvals',
  }),
  // 'mgr-beat' (legacy beat plan approval) retired in the Phase 8 review: the plan builder / approvals replace it
  N('WEB_MANAGER', 'mgr-plan-builder', L('Plan builder', 'प्लान बिल्डर', 'प्लॅन बिल्डर'), {
    parent: 'mgr.work',
    icon: 'CalendarRange',
    route: '/mgr/plan-builder',
    perms: ['plan.record.create', 'plan.record.edit'],
    module: 'beat_planning',
  }),
  N('WEB_MANAGER', 'mgr-daily-publish', L('Daily plan publish', 'दैनिक प्लान प्रकाशन', 'दैनंदिन प्लॅन प्रकाशन'), {
    parent: 'mgr.work',
    icon: 'Send',
    route: '/mgr/daily-plans',
    perms: ['plan.record.publish'],
    module: 'beat_planning',
  }),
  N('WEB_MANAGER', 'mgr-targets', L('Team targets', 'टीम लक्ष्य', 'टीम लक्ष्य'), {
    parent: 'mgr.work',
    icon: 'Target',
    route: '/mgr/targets',
    perms: ['target.record.view', 'target.record.allocate'],
    module: 'targets',
  }),
  N('WEB_MANAGER', 'mgr-exceptions', L('Exceptions', 'अपवाद', 'अपवाद'), {
    parent: 'mgr.work',
    icon: 'AlertTriangle',
    route: '/mgr/exceptions',
    perms: ['exception.record.view', 'exception.record.action'],
    module: 'beat_planning',
  }),
  N('WEB_MANAGER', 'mgr-replanning', L('Absence replanning', 'अनुपस्थिति पुनर्योजना', 'गैरहजेरी पुनर्नियोजन'), {
    parent: 'mgr.work',
    icon: 'UserX',
    route: '/mgr/replanning',
    perms: ['replan.record.manage'],
    module: 'beat_planning',
  }),
  N('WEB_MANAGER', 'mgr-issues', L('Issues', 'समस्याएँ', 'अडचणी'), {
    parent: 'mgr.work',
    icon: 'MessageSquareWarning',
    route: '/mgr/issues',
    perms: ['issue.record.view', 'issue.record.respond'],
    module: 'beat_planning',
  }),
  N('WEB_MANAGER', 'mgr-week-closure', L('Week closure', 'सप्ताह समापन', 'आठवडा समाप्ती'), {
    parent: 'mgr.work',
    icon: 'CalendarCheck2',
    route: '/mgr/week-closure',
    perms: ['plan.record.view', 'period.record.close', 'exception.record.view'],
    module: 'beat_planning',
  }),
  N('WEB_MANAGER', 'mgr-visits', L('Visit monitoring', 'विज़िट निगरानी', 'भेटींचे निरीक्षण'), {
    parent: 'mgr.work',
    icon: 'ClipboardCheck',
    route: '/mgr/visits',
    perms: ['visit.record.view'],
    module: 'visits',
  }),
  N('WEB_MANAGER', 'mgr-tasks', L('Task assignment', 'कार्य असाइनमेंट', 'काम सोपवणी'), {
    parent: 'mgr.work',
    icon: 'ListTodo',
    route: '/mgr/tasks',
    perms: ['task.record.create', 'task.record.view'],
    module: 'tasks',
  }),
  N('WEB_MANAGER', 'mgr-expenses', L('Team expenses', 'टीम खर्च', 'टीम खर्च'), {
    parent: 'mgr.work',
    icon: 'Receipt',
    route: '/mgr/expenses',
    perms: ['exp.claim.view', 'exp.claim.approve'],
    module: 'expenses',
  }),
  // Phase 10 (web review H5): the team's custom records — same gate as the phone's Records hub (`*` = any entity)
  N('WEB_MANAGER', 'mgr-records', L('Records', 'रिकॉर्ड', 'नोंदी'), {
    parent: 'mgr.work',
    icon: 'Database',
    route: '/mgr/records',
    perms: ['entity.*.view'],
    module: 'dynamic_entities',
  }),
  N('WEB_MANAGER', 'mgr.performance', L('Performance', 'प्रदर्शन', 'कामगिरी')),
  N('WEB_MANAGER', 'mgr-perf', L('Employee performance', 'कर्मचारी प्रदर्शन', 'कर्मचारी कामगिरी'), {
    parent: 'mgr.performance',
    icon: 'TrendingUp',
    route: '/mgr/performance',
    perms: ['dashboard.team.view', 'report.standard.view'],
  }),
  N('WEB_MANAGER', 'mgr-reports', L('Team reports', 'टीम रिपोर्ट', 'टीम अहवाल'), {
    parent: 'mgr.performance',
    icon: 'FileBarChart',
    route: '/mgr/reports',
    perms: ['report.standard.view'],
    module: 'reports',
  }),
  // Phase 11 (§7): team calendar and map
  N('WEB_MANAGER', 'mgr-calendar', L('Team calendar', 'टीम कैलेंडर', 'टीम दिनदर्शिका'), {
    parent: 'mgr.performance',
    icon: 'Calendar',
    route: '/mgr/calendar',
    perms: ['plan.record.view', 'visit.record.view', 'task.record.view', 'att.record.view'],
  }),
  N('WEB_MANAGER', 'mgr-map', L('Team map', 'टीम नक्शा', 'टीम नकाशा'), {
    parent: 'mgr.performance',
    icon: 'Map',
    route: '/mgr/map',
    perms: [
      'customer.record.view',
      'visit.record.view',
      'plan.record.view',
      'territory.node.view',
      'beat.record.view',
      'geofence.record.view',
      'gps.live.view',
    ],
  }),
  // Employee web
  N('WEB_EMPLOYEE', 'me.work', L('My work', 'मेरा काम', 'माझे काम')),
  N('WEB_EMPLOYEE', 'me-dash', L('My dashboard', 'मेरा डैशबोर्ड', 'माझा डॅशबोर्ड'), {
    parent: 'me.work',
    icon: 'LayoutDashboard',
    route: '/me',
  }),
  N('WEB_EMPLOYEE', 'me-beat', L('My beat plan', 'मेरा बीट प्लान', 'माझा बीट प्लॅन'), {
    parent: 'me.work',
    icon: 'Route',
    route: '/me/beat-plan',
    perms: ['plan.record.view'],
    module: 'beat_planning',
  }),
  N('WEB_EMPLOYEE', 'me-targets', L('My targets', 'मेरे लक्ष्य', 'माझे लक्ष्य'), {
    parent: 'me.work',
    icon: 'Target',
    route: '/me/targets',
    perms: ['target.record.view'],
    module: 'targets',
  }),
  N('WEB_EMPLOYEE', 'me-visits', L('My visits', 'मेरी विज़िट', 'माझ्या भेटी'), {
    parent: 'me.work',
    icon: 'ClipboardCheck',
    route: '/me/visits',
    perms: ['visit.record.view'],
    module: 'visits',
  }),
  N('WEB_EMPLOYEE', 'me-tasks', L('My tasks', 'मेरे कार्य', 'माझी कामे'), {
    parent: 'me.work',
    icon: 'ListTodo',
    route: '/me/tasks',
    perms: ['task.record.view'],
    module: 'tasks',
  }),
  // Phase 11 (§7.1): my own calendar needs no key
  N('WEB_EMPLOYEE', 'me-calendar', L('My calendar', 'मेरा कैलेंडर', 'माझी दिनदर्शिका'), {
    parent: 'me.work',
    icon: 'Calendar',
    route: '/me/calendar',
  }),
  N('WEB_EMPLOYEE', 'me.me', L('Me', 'मैं', 'मी')),
  N('WEB_EMPLOYEE', 'me-attendance', L('My attendance', 'मेरी उपस्थिति', 'माझी उपस्थिती'), {
    parent: 'me.me',
    icon: 'CalendarCheck',
    route: '/me/attendance',
    perms: ['att.record.view', 'att.record.mark', 'att.correction.request'],
    module: 'attendance',
  }),
  N('WEB_EMPLOYEE', 'me-leave', L('Leave', 'छुट्टी', 'रजा'), {
    parent: 'me.me',
    icon: 'CalendarDays',
    route: '/me/leave',
    perms: ['leave.request.create'],
    module: 'attendance',
  }),
  N('WEB_EMPLOYEE', 'me-expenses', L('My expenses', 'मेरे खर्च', 'माझे खर्च'), {
    parent: 'me.me',
    icon: 'Receipt',
    route: '/me/expenses',
    perms: ['exp.claim.submit'],
    module: 'expenses',
  }),
  N('WEB_EMPLOYEE', 'me-profile', L('My profile', 'मेरी प्रोफ़ाइल', 'माझी प्रोफाइल'), {
    parent: 'me.me',
    icon: 'UserRound',
    route: '/me/profile',
  }),
  // Mobile (max 4 tabs; the rest is the drawer)
  // Phase 10 (PHASE10_CONTRACT §7.1): Home and Sync are pinned; a manager's Team + Approvals come before Today /
  // Outlets, so a manager gets Home · Team · Approvals · Sync and a field user Home · Today · Outlets · Sync (the rest
  // overflows to the top of the drawer).
  N('MOBILE_TAB', 'home', L('Home', 'होम', 'मुख्यपृष्ठ'), { icon: 'home', route: 'home', pinned: true }),
  N('MOBILE_TAB', 'team', L('Team', 'टीम', 'टीम'), {
    icon: 'people',
    route: 'team',
    perms: ['gps.live.view', 'att.record.view', 'visit.record.view'],
  }),
  N('MOBILE_TAB', 'approvals', L('Approvals', 'अनुमोदन', 'मंजुरी'), {
    icon: 'checkmark-done',
    route: 'approvals',
    perms: ['approval.inbox.view'],
    module: 'approvals',
  }),
  N('MOBILE_TAB', 'today', L('Today', 'आज', 'आज'), {
    icon: 'today',
    route: 'today',
    gate: 'mobile.visits',
    module: 'visits',
  }),
  N('MOBILE_TAB', 'outlets', L('Outlets', 'आउटलेट', 'आउटलेट'), {
    icon: 'storefront',
    route: 'outlets',
    gate: 'mobile.customers',
    module: 'customers',
  }),
  N('MOBILE_TAB', 'sync', L('Sync', 'सिंक', 'सिंक'), { icon: 'sync', route: 'sync', pinned: true }),
  N('MOBILE_DRAWER', 'profile', L('Profile', 'प्रोफ़ाइल', 'प्रोफाइल'), { icon: 'person', route: 'profile' }),
  // Phase 9 (§10.2): in-app notifications list (every signed-in user; /me/notifications needs no key)
  N('MOBILE_DRAWER', 'notifications', L('Notifications', 'सूचनाएँ', 'सूचना'), {
    icon: 'notifications',
    route: 'notifications',
  }),
  N('MOBILE_DRAWER', 'attendance', L('Attendance', 'उपस्थिति', 'उपस्थिती'), {
    icon: 'calendar',
    route: 'attendance',
    gate: 'mobile.attendance',
    module: 'attendance',
  }),
  N('MOBILE_DRAWER', 'approvals', L('Approvals', 'अनुमोदन', 'मंजुरी'), {
    icon: 'checkmark-done',
    route: 'approvals',
    perms: ['approval.inbox.view'],
    module: 'approvals',
  }),
  N('MOBILE_DRAWER', 'beats', L('My beats', 'मेरे बीट', 'माझे बीट'), {
    icon: 'map',
    route: 'beats',
    gate: 'mobile.beats',
    module: 'beat_planning',
  }),
  N('MOBILE_DRAWER', 'plans', L('My plan', 'मेरा प्लान', 'माझा प्लॅन'), {
    icon: 'calendar-outline',
    route: 'plans',
    gate: 'mobile.plans',
    module: 'beat_planning',
  }),
  N('MOBILE_DRAWER', 'targets', L('My targets', 'मेरे लक्ष्य', 'माझे लक्ष्य'), {
    icon: 'trophy',
    route: 'targets',
    gate: 'mobile.targets',
    module: 'targets',
  }),
  N('MOBILE_DRAWER', 'issues', L('Issues', 'समस्याएँ', 'अडचणी'), {
    icon: 'chatbubbles',
    route: 'issues',
    gate: 'mobile.issues',
    module: 'beat_planning',
  }),
  // Phase 10 (PHASE10_CONTRACT §1.4 / §7.1): field screens, records + forms, manager screens, device screens
  N('MOBILE_DRAWER', 'tasks', L('Tasks', 'कार्य', 'कामे'), {
    icon: 'checkbox',
    route: 'tasks',
    gate: 'mobile.tasks',
    module: 'tasks',
  }),
  N('MOBILE_DRAWER', 'expenses', L('Expenses', 'खर्च', 'खर्च'), {
    icon: 'receipt',
    route: 'expenses',
    gate: 'mobile.expenses',
    module: 'expenses',
  }),
  N('MOBILE_DRAWER', 'leave', L('Leave', 'छुट्टी', 'रजा'), {
    icon: 'airplane',
    route: 'leave',
    gate: 'mobile.leave',
    module: 'attendance',
  }),
  // one Records item (D-8): visible with the view key of any organization entity (`*` = any entity key)
  N('MOBILE_DRAWER', 'records', L('Records', 'रिकॉर्ड', 'नोंदी'), {
    icon: 'albums',
    route: 'records',
    perms: ['entity.*.view'],
    module: 'dynamic_entities',
  }),
  N('MOBILE_DRAWER', 'forms', L('Forms', 'फ़ॉर्म', 'फॉर्म'), {
    icon: 'document-text',
    route: 'forms',
    perms: ['form.submission.create'],
    module: 'dynamic_entities',
  }),
  N('MOBILE_DRAWER', 'team-exceptions', L('Team exceptions', 'टीम अपवाद', 'टीम अपवाद'), {
    icon: 'alert-circle',
    route: 'team-exceptions',
    perms: ['exception.record.view', 'exception.record.action'],
    module: 'beat_planning',
  }),
  N('MOBILE_DRAWER', 'team-tasks', L('Team tasks', 'टीम के कार्य', 'टीमची कामे'), {
    icon: 'list',
    route: 'team-tasks',
    perms: ['task.record.create', 'task.record.close'],
    module: 'tasks',
  }),
  N('MOBILE_DRAWER', 'map', L('My day map', 'मेरे दिन का नक्शा', 'माझ्या दिवसाचा नकाशा'), {
    icon: 'navigate',
    route: 'map',
    gate: 'mobile.tracking',
    module: 'gps_tracking',
  }),
  // Phase 11 (§10): my figures and my calendar need no key (own figures); team figures with a dashboard key
  N('MOBILE_DRAWER', 'my-figures', L('My figures', 'मेरे आँकड़े', 'माझे आकडे'), {
    icon: 'stats-chart',
    route: 'my-figures',
  }),
  N('MOBILE_DRAWER', 'team-figures', L('Team figures', 'टीम के आँकड़े', 'टीमचे आकडे'), {
    icon: 'bar-chart',
    route: 'team-figures',
    perms: ['dashboard.team.view', 'dashboard.org.view'],
  }),
  N('MOBILE_DRAWER', 'calendar', L('Calendar', 'कैलेंडर', 'दिनदर्शिका'), {
    icon: 'calendar-number',
    route: 'calendar',
  }),
  N('MOBILE_DRAWER', 'activity', L('My activity', 'मेरी गतिविधि', 'माझी कृती'), { icon: 'time', route: 'activity' }),
  N('MOBILE_DRAWER', 'permissions', L('App permissions', 'ऐप अनुमतियाँ', 'ॲप परवानग्या'), {
    icon: 'key',
    route: 'permissions',
  }),
  N('MOBILE_DRAWER', 'settings', L('Settings', 'सेटिंग्स', 'सेटिंग्ज'), { icon: 'settings', route: 'settings' }),
  N('MOBILE_DRAWER', 'language', L('Language', 'भाषा', 'भाषा'), { icon: 'language', route: 'language' }),
  N('MOBILE_DRAWER', 'security', L('Security', 'सुरक्षा', 'सुरक्षा'), { icon: 'shield', route: 'security' }),
  N('MOBILE_DRAWER', 'updates', L('Updates', 'अपडेट', 'अपडेट'), { icon: 'download', route: 'updates' }),
  N('MOBILE_DRAWER', 'about', L('About', 'जानकारी', 'माहिती'), { icon: 'info', route: 'about' }),
  N('MOBILE_DRAWER', 'logout', L('Log out', 'लॉग आउट', 'लॉग आउट'), { icon: 'logout', route: 'logout' }),
];

/** Channel of a set of catalogue rows (same rule as src/rbac/channel.ts; used for the seed's own consistency). */
function seedChannelOf(keys: string[]): 'WEB' | 'MOBILE' | 'BOTH' | 'NONE' {
  const byKey = new Map(PERMISSIONS.map((p) => [p.key, p.channel]));
  let web = false;
  let mobile = false;
  for (const k of keys) {
    const c = byKey.get(k);
    if (c === 'PLATFORM') return 'WEB';
    if (c === 'WEB' || c === 'BOTH') web = true;
    if (c === 'MOBILE' || c === 'BOTH') mobile = true;
  }
  return web && mobile ? 'BOTH' : web ? 'WEB' : mobile ? 'MOBILE' : 'NONE';
}

export const templateChannel = (t: RoleTemplateSeed) => seedChannelOf(t.permissionKeys);

/** permission_groups rows (sort order = seed position). Shared by the seed and docs/authz-seed.json. */
export const permissionGroupRows = () =>
  PERMISSION_GROUPS.map((g, i) => ({ key: g.key, labels: g.labels, sortOrder: (i + 1) * 10 }));

/** navigation_surfaces rows. Shared by the seed and docs/authz-seed.json. */
export const navigationSurfaceRows = () =>
  NAVIGATION_SURFACES.map((sf, i) => ({
    key: sf.key,
    accessPermissionKey: sf.access,
    maxItems: sf.maxItems ?? null,
    overflowSurface: sf.overflow ?? null,
    sortOrder: (i + 1) * 10,
  }));

/**
 * navigation_items rows: order = position within (surface, parent), step 10; an item bound to a gate stores no
 * permission keys of its own (the gate's any-of set applies). Shared by the seed and docs/authz-seed.json.
 */
export function navigationRows() {
  const order = new Map<string, number>();
  return NAVIGATION.map((n) => {
    const scope = `${n.surface}:${n.parent ?? ''}`;
    const o = (order.get(scope) ?? 0) + 10;
    order.set(scope, o);
    return {
      key: n.key,
      surface: n.surface,
      parentKey: n.parent ?? null,
      labels: n.labels,
      icon: n.icon ?? null,
      route: n.route ?? null,
      order: o,
      permissionKeys: n.gate ? [] : (n.perms ?? []),
      gateKey: n.gate ?? null,
      moduleKey: n.module ?? null,
      pinned: n.pinned ?? false,
    };
  });
}

/** Upserts the whole RBAC catalogue (idempotent; Sumago-maintained rows are overwritten with the seed definition). */
export async function seedRbacCatalogue(prisma: PrismaClient) {
  for (const { key, ...data } of permissionGroupRows()) {
    await prisma.permissionGroup.upsert({ where: { key }, create: { key, ...data }, update: data });
  }
  for (const [i, p] of PERMISSIONS.entries()) {
    const data = {
      groupKey: p.group,
      moduleKey: p.module,
      labels: p.labels,
      descriptionLabels: {},
      channel: p.channel,
      sensitive: p.sensitive ?? false,
      isActive: true,
      sortOrder: (i + 1) * 10,
      catalogueVersion: PERMISSION_CATALOGUE_VERSION,
    };
    await prisma.permissionCatalogue.upsert({ where: { key: p.key }, create: { key: p.key, ...data }, update: data });
  }
  for (const t of ROLE_TEMPLATES) {
    const data = {
      labels: t.labels,
      descriptionLabels: t.descriptionLabels,
      dataScope: t.dataScope,
      scopeMaxDepth: t.scopeMaxDepth ?? null,
      permissionKeys: t.permissionKeys,
      calculatedChannel: templateChannel(t),
      platformOnly: t.platformOnly,
      sortOrder: t.sortOrder,
      isActive: true,
    };
    await prisma.roleTemplate.upsert({ where: { key: t.key }, create: { key: t.key, ...data }, update: data });
  }
  for (const tr of ROLE_STATUS_TRANSITIONS) {
    const where = {
      fromStatus_toStatus_action: {
        fromStatus: tr.from as RoleStatus,
        toStatus: tr.to as RoleStatus,
        action: tr.action,
      },
    };
    await prisma.roleStatusTransition.upsert({
      where,
      create: {
        fromStatus: tr.from as RoleStatus,
        toStatus: tr.to as RoleStatus,
        action: tr.action,
        labels: tr.labels,
      },
      update: { labels: tr.labels },
    });
  }
  for (const g of PERMISSION_GATES) {
    const data = { anyOf: g.anyOf, description: g.description };
    await prisma.permissionGate.upsert({ where: { key: g.key }, create: { key: g.key, ...data }, update: data });
  }
  for (const { key, ...data } of navigationSurfaceRows()) {
    await prisma.navigationSurface.upsert({ where: { key }, create: { key, ...data }, update: data });
  }
  for (const { key, ...rest } of navigationRows()) {
    const data = { ...rest, isActive: true };
    await prisma.navigationItem.upsert({
      where: { surface_key: { surface: rest.surface, key } },
      create: { key, ...data },
      update: data,
    });
  }
  // Rows removed from the seed are switched off (never deleted: roles / history may still name them) — review L10.
  await prisma.permissionCatalogue.updateMany({
    where: { key: { notIn: PERMISSIONS.map((p) => p.key) } },
    data: { isActive: false },
  });
  await prisma.roleTemplate.updateMany({
    where: { key: { notIn: ROLE_TEMPLATES.map((t) => t.key) } },
    data: { isActive: false },
  });
  for (const sf of NAVIGATION_SURFACES) {
    await prisma.navigationItem.updateMany({
      where: { surface: sf.key, key: { notIn: NAVIGATION.filter((n) => n.surface === sf.key).map((n) => n.key) } },
      data: { isActive: false },
    });
  }
}
