-- Phase 4 module 1 (docs/generated/PHASE4_CONTRACT.md §1): permission catalogue (platform data) and the data
-- migration of the Phase 1–3 legacy permission keys. Rows are generated from prisma/seed-rbac.ts
-- (npx tsx scripts/gen-rbac-sql.ts groups permissions legacy).

CREATE TABLE "permission_groups" (
    "key" TEXT NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "permission_groups_pkey" PRIMARY KEY ("key")
);

CREATE TABLE "permission_catalogue" (
    "key" TEXT NOT NULL,
    "group_key" TEXT NOT NULL,
    "module_key" TEXT,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "description_labels" JSONB NOT NULL DEFAULT '{}',
    "channel" TEXT NOT NULL,
    "sensitive" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "catalogue_version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "permission_catalogue_pkey" PRIMARY KEY ("key"),
    CONSTRAINT "permission_catalogue_channel_chk" CHECK ("channel" IN ('WEB', 'MOBILE', 'BOTH', 'PLATFORM')),
    CONSTRAINT "permission_catalogue_key_chk" CHECK ("key" ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$')
);
CREATE INDEX "permission_catalogue_group_key_idx" ON "permission_catalogue"("group_key");
ALTER TABLE "permission_catalogue" ADD CONSTRAINT "permission_catalogue_group_fk"
  FOREIGN KEY ("group_key") REFERENCES "permission_groups"("key") ON UPDATE CASCADE;

-- Sumago-maintained: the API role reads only (tenants never edit the catalogue).
REVOKE INSERT, UPDATE, DELETE ON TABLE "permission_groups" FROM beatplan_app;
REVOKE INSERT, UPDATE, DELETE ON TABLE "permission_catalogue" FROM beatplan_app;

INSERT INTO "permission_groups" ("key", "labels", "sort_order", "updated_at") VALUES
  ('portal', '{"en":"Portal access","hi":"पोर्टल एक्सेस","mr":"पोर्टल प्रवेश"}'::jsonb, 10, CURRENT_TIMESTAMP),
  ('org', '{"en":"Organization configuration","hi":"संगठन कॉन्फ़िगरेशन","mr":"संस्था संरचना"}'::jsonb, 20, CURRENT_TIMESTAMP),
  ('employee', '{"en":"Employees, roles & devices","hi":"कर्मचारी, भूमिकाएँ और डिवाइस","mr":"कर्मचारी, भूमिका आणि डिव्हाइस"}'::jsonb, 30, CURRENT_TIMESTAMP),
  ('hierarchy', '{"en":"Hierarchy engine","hi":"पदानुक्रम इंजन","mr":"पदानुक्रम इंजिन"}'::jsonb, 40, CURRENT_TIMESTAMP),
  ('studio', '{"en":"Metadata studio","hi":"मेटाडेटा स्टूडियो","mr":"मेटाडेटा स्टुडिओ"}'::jsonb, 50, CURRENT_TIMESTAMP),
  ('customer', '{"en":"Territory & customers","hi":"क्षेत्र और ग्राहक","mr":"क्षेत्र आणि ग्राहक"}'::jsonb, 60, CURRENT_TIMESTAMP),
  ('bpl', '{"en":"Beat plans","hi":"बीट प्लान","mr":"बीट प्लॅन"}'::jsonb, 70, CURRENT_TIMESTAMP),
  ('gps', '{"en":"GPS & live location","hi":"GPS और लाइव लोकेशन","mr":"GPS आणि थेट स्थान"}'::jsonb, 80, CURRENT_TIMESTAMP),
  ('att', '{"en":"Attendance & leave","hi":"उपस्थिति और छुट्टी","mr":"उपस्थिती आणि रजा"}'::jsonb, 90, CURRENT_TIMESTAMP),
  ('visit', '{"en":"Visits","hi":"विज़िट","mr":"भेटी"}'::jsonb, 100, CURRENT_TIMESTAMP),
  ('task', '{"en":"Tasks & activities","hi":"कार्य और गतिविधियाँ","mr":"कामे आणि उपक्रम"}'::jsonb, 110, CURRENT_TIMESTAMP),
  ('exp', '{"en":"Expenses & claims","hi":"खर्च और दावे","mr":"खर्च आणि दावे"}'::jsonb, 120, CURRENT_TIMESTAMP),
  ('approval', '{"en":"Approvals","hi":"अनुमोदन","mr":"मंजुरी"}'::jsonb, 130, CURRENT_TIMESTAMP),
  ('report', '{"en":"Insights & reports","hi":"इनसाइट और रिपोर्ट","mr":"माहिती आणि अहवाल"}'::jsonb, 140, CURRENT_TIMESTAMP),
  ('notify', '{"en":"Notifications","hi":"सूचनाएँ","mr":"सूचना"}'::jsonb, 150, CURRENT_TIMESTAMP),
  ('integration', '{"en":"Integrations","hi":"इंटीग्रेशन","mr":"एकत्रीकरण"}'::jsonb, 160, CURRENT_TIMESTAMP),
  ('audit', '{"en":"Audit","hi":"ऑडिट","mr":"लेखापरीक्षण"}'::jsonb, 170, CURRENT_TIMESTAMP),
  ('platform', '{"en":"Platform administration","hi":"प्लेटफ़ॉर्म प्रशासन","mr":"प्लॅटफॉर्म प्रशासन"}'::jsonb, 180, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO UPDATE SET "labels" = EXCLUDED."labels", "sort_order" = EXCLUDED."sort_order";
INSERT INTO "permission_catalogue" ("key", "group_key", "module_key", "labels", "description_labels", "channel", "sensitive", "sort_order", "catalogue_version", "updated_at") VALUES
  ('portal.org.access', 'portal', NULL, '{"en":"Access Organization web portal","hi":"संगठन वेब पोर्टल एक्सेस","mr":"संस्था वेब पोर्टल वापरणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 10, 1, CURRENT_TIMESTAMP),
  ('portal.manager.access', 'portal', NULL, '{"en":"Access Manager web views","hi":"मैनेजर वेब व्यू एक्सेस","mr":"व्यवस्थापक वेब दृश्ये वापरणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 20, 1, CURRENT_TIMESTAMP),
  ('portal.employee.access', 'portal', NULL, '{"en":"Access Employee web","hi":"कर्मचारी वेब एक्सेस","mr":"कर्मचारी वेब वापरणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 30, 1, CURRENT_TIMESTAMP),
  ('portal.mobile.access', 'portal', NULL, '{"en":"Use the mobile app","hi":"मोबाइल ऐप का उपयोग","mr":"मोबाइल ॲप वापरणे"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 40, 1, CURRENT_TIMESTAMP),
  ('org.profile.view', 'org', NULL, '{"en":"View company profile & settings","hi":"कंपनी प्रोफ़ाइल और सेटिंग देखें","mr":"कंपनी प्रोफाइल आणि सेटिंग्ज पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 50, 1, CURRENT_TIMESTAMP),
  ('org.profile.manage', 'org', NULL, '{"en":"Edit company profile & localization","hi":"कंपनी प्रोफ़ाइल और स्थानीयकरण बदलें","mr":"कंपनी प्रोफाइल आणि स्थानिकीकरण बदलणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 60, 1, CURRENT_TIMESTAMP),
  ('org.policy.manage', 'org', NULL, '{"en":"Manage GPS / attendance / visit policies","hi":"GPS / उपस्थिति / विज़िट नीतियाँ प्रबंधित करें","mr":"GPS / उपस्थिती / भेट धोरणे व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 70, 1, CURRENT_TIMESTAMP),
  ('org.calendar.manage', 'org', NULL, '{"en":"Manage shifts, weekly offs & holidays","hi":"शिफ्ट, साप्ताहिक अवकाश और छुट्टियाँ प्रबंधित करें","mr":"शिफ्ट, साप्ताहिक सुट्टी आणि सुट्ट्या व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 80, 1, CURRENT_TIMESTAMP),
  ('org.terminology.manage', 'org', NULL, '{"en":"Manage terminology & masters","hi":"शब्दावली और मास्टर प्रबंधित करें","mr":"संज्ञा आणि मास्टर व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 90, 1, CURRENT_TIMESTAMP),
  ('config.version.view', 'org', NULL, '{"en":"View configuration history","hi":"कॉन्फ़िगरेशन इतिहास देखें","mr":"संरचना इतिहास पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 100, 1, CURRENT_TIMESTAMP),
  ('config.version.rollback', 'org', NULL, '{"en":"Roll back configuration","hi":"कॉन्फ़िगरेशन वापस लें","mr":"संरचना मागे घेणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 110, 1, CURRENT_TIMESTAMP),
  ('employee.record.view', 'employee', NULL, '{"en":"View employees","hi":"कर्मचारी देखें","mr":"कर्मचारी पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 120, 1, CURRENT_TIMESTAMP),
  ('employee.record.create', 'employee', NULL, '{"en":"Create employees","hi":"कर्मचारी बनाएँ","mr":"कर्मचारी तयार करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 130, 1, CURRENT_TIMESTAMP),
  ('employee.record.edit', 'employee', NULL, '{"en":"Edit employees","hi":"कर्मचारी संपादित करें","mr":"कर्मचारी संपादित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 140, 1, CURRENT_TIMESTAMP),
  ('employee.record.deactivate', 'employee', NULL, '{"en":"Deactivate & transfer dependencies","hi":"निष्क्रिय करें और ज़िम्मेदारियाँ स्थानांतरित करें","mr":"निष्क्रिय करणे आणि जबाबदाऱ्या हस्तांतरित करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 150, 1, CURRENT_TIMESTAMP),
  ('employee.record.import', 'employee', NULL, '{"en":"Bulk import employees","hi":"कर्मचारी बल्क इम्पोर्ट","mr":"कर्मचारी एकत्रित आयात"}'::jsonb, '{}'::jsonb, 'WEB', false, 160, 1, CURRENT_TIMESTAMP),
  ('role.record.view', 'employee', NULL, '{"en":"View roles & permissions","hi":"भूमिकाएँ और अनुमतियाँ देखें","mr":"भूमिका आणि परवानग्या पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 170, 1, CURRENT_TIMESTAMP),
  ('role.record.manage', 'employee', NULL, '{"en":"Create / edit / clone roles","hi":"भूमिकाएँ बनाएँ / संपादित / कॉपी करें","mr":"भूमिका तयार / संपादित / प्रत करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 180, 1, CURRENT_TIMESTAMP),
  ('device.record.view', 'employee', NULL, '{"en":"View devices","hi":"डिवाइस देखें","mr":"डिव्हाइस पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 190, 1, CURRENT_TIMESTAMP),
  ('device.record.revoke', 'employee', NULL, '{"en":"Revoke device binding","hi":"डिवाइस बाइंडिंग रद्द करें","mr":"डिव्हाइस बंधन रद्द करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 200, 1, CURRENT_TIMESTAMP),
  ('device.record.wipe', 'employee', NULL, '{"en":"Remote wipe device data","hi":"डिवाइस डेटा दूर से मिटाएँ","mr":"डिव्हाइस डेटा दूरून पुसणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 210, 1, CURRENT_TIMESTAMP),
  ('hierarchy.node.view', 'hierarchy', NULL, '{"en":"View hierarchy tree","hi":"पदानुक्रम ट्री देखें","mr":"पदानुक्रम वृक्ष पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 220, 1, CURRENT_TIMESTAMP),
  ('hierarchy.node.manage', 'hierarchy', NULL, '{"en":"Create / edit / move nodes","hi":"नोड बनाएँ / संपादित / स्थानांतरित करें","mr":"नोड तयार / संपादित / हलवणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 230, 1, CURRENT_TIMESTAMP),
  ('hierarchy.level.manage', 'hierarchy', NULL, '{"en":"Manage hierarchy levels","hi":"पदानुक्रम स्तर प्रबंधित करें","mr":"पदानुक्रम स्तर व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 240, 1, CURRENT_TIMESTAMP),
  ('hierarchy.assignment.manage', 'hierarchy', NULL, '{"en":"Node-wise person & role assignment","hi":"नोड अनुसार व्यक्ति और भूमिका असाइनमेंट","mr":"नोडनिहाय व्यक्ती आणि भूमिका नेमणूक"}'::jsonb, '{}'::jsonb, 'WEB', false, 250, 1, CURRENT_TIMESTAMP),
  ('hierarchy.restructure.execute', 'hierarchy', NULL, '{"en":"Execute restructures (insert / collapse levels)","hi":"पुनर्गठन करें (स्तर जोड़ें / हटाएँ)","mr":"पुनर्रचना करणे (स्तर जोडणे / काढणे)"}'::jsonb, '{}'::jsonb, 'WEB', true, 260, 1, CURRENT_TIMESTAMP),
  ('studio.entity.manage', 'studio', 'dynamic_entities', '{"en":"Dynamic Entity Builder","hi":"डायनामिक एंटिटी बिल्डर","mr":"डायनॅमिक एंटिटी बिल्डर"}'::jsonb, '{}'::jsonb, 'WEB', true, 270, 1, CURRENT_TIMESTAMP),
  ('studio.form.manage', 'studio', 'dynamic_entities', '{"en":"Dynamic Form Builder","hi":"डायनामिक फ़ॉर्म बिल्डर","mr":"डायनॅमिक फॉर्म बिल्डर"}'::jsonb, '{}'::jsonb, 'WEB', false, 280, 1, CURRENT_TIMESTAMP),
  ('studio.workflow.manage', 'studio', 'dynamic_entities', '{"en":"Dynamic Workflow Builder","hi":"डायनामिक वर्कफ़्लो बिल्डर","mr":"डायनॅमिक वर्कफ्लो बिल्डर"}'::jsonb, '{}'::jsonb, 'WEB', true, 290, 1, CURRENT_TIMESTAMP),
  ('approval.rule.manage', 'studio', 'approvals', '{"en":"Approval rules & routing","hi":"अनुमोदन नियम और रूटिंग","mr":"मंजुरी नियम आणि मार्ग"}'::jsonb, '{}'::jsonb, 'WEB', true, 300, 1, CURRENT_TIMESTAMP),
  ('territory.node.view', 'customer', NULL, '{"en":"View territories & map","hi":"क्षेत्र और नक्शा देखें","mr":"क्षेत्र आणि नकाशा पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 310, 1, CURRENT_TIMESTAMP),
  ('territory.node.manage', 'customer', NULL, '{"en":"Manage territories, polygons & geofences","hi":"क्षेत्र, पॉलीगॉन और जियोफ़ेंस प्रबंधित करें","mr":"क्षेत्र, बहुभुज आणि जिओफेन्स व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 320, 1, CURRENT_TIMESTAMP),
  ('customer.record.view', 'customer', 'customers', '{"en":"View customers","hi":"ग्राहक देखें","mr":"ग्राहक पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 330, 1, CURRENT_TIMESTAMP),
  ('customer.record.create', 'customer', 'customers', '{"en":"Create customers","hi":"ग्राहक बनाएँ","mr":"ग्राहक तयार करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 340, 1, CURRENT_TIMESTAMP),
  ('customer.field.create', 'customer', 'customers', '{"en":"Add customers from the field (mobile)","hi":"फ़ील्ड से ग्राहक जोड़ें (मोबाइल)","mr":"फील्डमधून ग्राहक जोडणे (मोबाइल)"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 350, 1, CURRENT_TIMESTAMP),
  ('customer.record.edit', 'customer', 'customers', '{"en":"Edit customers","hi":"ग्राहक संपादित करें","mr":"ग्राहक संपादित करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 360, 1, CURRENT_TIMESTAMP),
  ('customer.record.verify', 'customer', 'customers', '{"en":"Verify onboarded customers","hi":"जोड़े गए ग्राहकों का सत्यापन","mr":"जोडलेल्या ग्राहकांची पडताळणी"}'::jsonb, '{}'::jsonb, 'WEB', false, 370, 1, CURRENT_TIMESTAMP),
  ('customer.record.export', 'customer', 'customers', '{"en":"Export customers","hi":"ग्राहक एक्सपोर्ट करें","mr":"ग्राहक निर्यात करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 380, 1, CURRENT_TIMESTAMP),
  ('bpl.plan.view', 'bpl', 'beat_planning', '{"en":"View beat plans","hi":"बीट प्लान देखें","mr":"बीट प्लॅन पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 390, 1, CURRENT_TIMESTAMP),
  ('bpl.plan.create', 'bpl', 'beat_planning', '{"en":"Create & edit beat plans","hi":"बीट प्लान बनाएँ और संपादित करें","mr":"बीट प्लॅन तयार व संपादित करणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 400, 1, CURRENT_TIMESTAMP),
  ('bpl.plan.submit', 'bpl', 'beat_planning', '{"en":"Submit beat plans","hi":"बीट प्लान जमा करें","mr":"बीट प्लॅन सादर करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 410, 1, CURRENT_TIMESTAMP),
  ('bpl.plan.approve', 'bpl', 'beat_planning', '{"en":"Approve beat plans","hi":"बीट प्लान स्वीकृत करें","mr":"बीट प्लॅन मंजूर करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 420, 1, CURRENT_TIMESTAMP),
  ('bpl.plan.reassign', 'bpl', 'beat_planning', '{"en":"Copy / reassign / reschedule plans","hi":"प्लान कॉपी / पुनः असाइन / पुनर्निर्धारित करें","mr":"प्लॅन प्रत / पुन्हा नेमणे / पुनर्नियोजित करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 430, 1, CURRENT_TIMESTAMP),
  ('gps.live.view', 'gps', 'gps_tracking', '{"en":"View live map","hi":"लाइव नक्शा देखें","mr":"थेट नकाशा पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 440, 1, CURRENT_TIMESTAMP),
  ('gps.timeline.view', 'gps', 'gps_tracking', '{"en":"View day timeline & route","hi":"दिन की टाइमलाइन और रूट देखें","mr":"दिवसाची टाइमलाइन आणि मार्ग पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 450, 1, CURRENT_TIMESTAMP),
  ('gps.alert.view', 'gps', 'gps_tracking', '{"en":"View geofence alerts","hi":"जियोफ़ेंस अलर्ट देखें","mr":"जिओफेन्स सूचना पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 460, 1, CURRENT_TIMESTAMP),
  ('att.record.view', 'att', 'attendance', '{"en":"View attendance","hi":"उपस्थिति देखें","mr":"उपस्थिती पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 470, 1, CURRENT_TIMESTAMP),
  ('att.record.mark', 'att', 'attendance', '{"en":"Mark own attendance","hi":"अपनी उपस्थिति दर्ज करें","mr":"स्वतःची उपस्थिती नोंदवणे"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 480, 1, CURRENT_TIMESTAMP),
  ('att.correction.request', 'att', 'attendance', '{"en":"Request missed-punch correction","hi":"छूटी पंच सुधार का अनुरोध","mr":"चुकलेल्या पंचच्या दुरुस्तीची विनंती"}'::jsonb, '{}'::jsonb, 'BOTH', false, 490, 1, CURRENT_TIMESTAMP),
  ('att.correction.approve', 'att', 'attendance', '{"en":"Approve corrections","hi":"सुधार स्वीकृत करें","mr":"दुरुस्ती मंजूर करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 500, 1, CURRENT_TIMESTAMP),
  ('leave.request.create', 'att', 'attendance', '{"en":"Apply for leave","hi":"छुट्टी के लिए आवेदन","mr":"रजेसाठी अर्ज"}'::jsonb, '{}'::jsonb, 'BOTH', false, 510, 1, CURRENT_TIMESTAMP),
  ('leave.request.approve', 'att', 'attendance', '{"en":"Approve leave","hi":"छुट्टी स्वीकृत करें","mr":"रजा मंजूर करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 520, 1, CURRENT_TIMESTAMP),
  ('visit.record.view', 'visit', 'visits', '{"en":"View visits","hi":"विज़िट देखें","mr":"भेटी पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 530, 1, CURRENT_TIMESTAMP),
  ('visit.record.create', 'visit', 'visits', '{"en":"Execute visits","hi":"विज़िट करें","mr":"भेटी करणे"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 540, 1, CURRENT_TIMESTAMP),
  ('visit.unplanned.create', 'visit', 'visits', '{"en":"Unplanned (ad-hoc) visits","hi":"अनियोजित विज़िट","mr":"अनियोजित भेटी"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 550, 1, CURRENT_TIMESTAMP),
  ('visit.joint.create', 'visit', 'visits', '{"en":"Joint visits","hi":"संयुक्त विज़िट","mr":"संयुक्त भेटी"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 560, 1, CURRENT_TIMESTAMP),
  ('task.record.view', 'task', 'tasks', '{"en":"View tasks","hi":"कार्य देखें","mr":"कामे पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 570, 1, CURRENT_TIMESTAMP),
  ('task.record.create', 'task', 'tasks', '{"en":"Create & assign tasks","hi":"कार्य बनाएँ और सौंपें","mr":"कामे तयार करणे व सोपवणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 580, 1, CURRENT_TIMESTAMP),
  ('task.record.execute', 'task', 'tasks', '{"en":"Execute assigned tasks","hi":"सौंपे गए कार्य करें","mr":"सोपवलेली कामे करणे"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 590, 1, CURRENT_TIMESTAMP),
  ('task.record.close', 'task', 'tasks', '{"en":"Close / return tasks","hi":"कार्य बंद / वापस करें","mr":"कामे बंद / परत करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 600, 1, CURRENT_TIMESTAMP),
  ('exp.claim.view', 'exp', 'expenses', '{"en":"View claims","hi":"दावे देखें","mr":"दावे पाहणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 610, 1, CURRENT_TIMESTAMP),
  ('exp.claim.submit', 'exp', 'expenses', '{"en":"Submit claims","hi":"दावे जमा करें","mr":"दावे सादर करणे"}'::jsonb, '{}'::jsonb, 'MOBILE', false, 620, 1, CURRENT_TIMESTAMP),
  ('exp.claim.approve', 'exp', 'expenses', '{"en":"Approve claims","hi":"दावे स्वीकृत करें","mr":"दावे मंजूर करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 630, 1, CURRENT_TIMESTAMP),
  ('exp.claim.export', 'exp', 'expenses', '{"en":"Payroll / accounting export","hi":"पेरोल / लेखा एक्सपोर्ट","mr":"वेतन / लेखा निर्यात"}'::jsonb, '{}'::jsonb, 'WEB', true, 640, 1, CURRENT_TIMESTAMP),
  ('exp.policy.manage', 'exp', 'expenses', '{"en":"Manage grade-wise expense policy","hi":"ग्रेड अनुसार खर्च नीति प्रबंधित करें","mr":"श्रेणीनिहाय खर्च धोरण व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'WEB', true, 650, 1, CURRENT_TIMESTAMP),
  ('approval.inbox.view', 'approval', 'approvals', '{"en":"Approvals inbox","hi":"अनुमोदन इनबॉक्स","mr":"मंजुरी इनबॉक्स"}'::jsonb, '{}'::jsonb, 'BOTH', false, 660, 1, CURRENT_TIMESTAMP),
  ('approval.request.act', 'approval', 'approvals', '{"en":"Approve / reject / return requests","hi":"अनुरोध स्वीकृत / अस्वीकृत / वापस करें","mr":"विनंत्या मंजूर / नामंजूर / परत करणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 670, 1, CURRENT_TIMESTAMP),
  ('approval.delegation.manage', 'approval', 'approvals', '{"en":"Delegate approvals","hi":"अनुमोदन सौंपें","mr":"मंजुरी सोपवणे"}'::jsonb, '{}'::jsonb, 'BOTH', false, 680, 1, CURRENT_TIMESTAMP),
  ('dashboard.org.view', 'report', NULL, '{"en":"Organization dashboard","hi":"संगठन डैशबोर्ड","mr":"संस्था डॅशबोर्ड"}'::jsonb, '{}'::jsonb, 'BOTH', false, 690, 1, CURRENT_TIMESTAMP),
  ('dashboard.team.view', 'report', NULL, '{"en":"Team dashboard","hi":"टीम डैशबोर्ड","mr":"टीम डॅशबोर्ड"}'::jsonb, '{}'::jsonb, 'BOTH', false, 700, 1, CURRENT_TIMESTAMP),
  ('report.standard.view', 'report', 'reports', '{"en":"Standard reports","hi":"मानक रिपोर्ट","mr":"मानक अहवाल"}'::jsonb, '{}'::jsonb, 'WEB', false, 710, 1, CURRENT_TIMESTAMP),
  ('report.builder.use', 'report', 'report_builder', '{"en":"Dynamic Report Builder","hi":"डायनामिक रिपोर्ट बिल्डर","mr":"डायनॅमिक अहवाल बिल्डर"}'::jsonb, '{}'::jsonb, 'WEB', false, 720, 1, CURRENT_TIMESTAMP),
  ('report.export.run', 'report', 'reports', '{"en":"Export reports (audited)","hi":"रिपोर्ट एक्सपोर्ट (ऑडिट सहित)","mr":"अहवाल निर्यात (लेखापरीक्षित)"}'::jsonb, '{}'::jsonb, 'WEB', true, 730, 1, CURRENT_TIMESTAMP),
  ('notify.center.view', 'notify', 'notifications', '{"en":"Notification center","hi":"सूचना केंद्र","mr":"सूचना केंद्र"}'::jsonb, '{}'::jsonb, 'BOTH', false, 740, 1, CURRENT_TIMESTAMP),
  ('notify.template.manage', 'notify', 'notifications', '{"en":"Events & templates","hi":"इवेंट और टेम्पलेट","mr":"इव्हेंट आणि साचे"}'::jsonb, '{}'::jsonb, 'WEB', false, 750, 1, CURRENT_TIMESTAMP),
  ('notify.channel.manage', 'notify', 'notifications', '{"en":"Email / SMS / WhatsApp / push channels","hi":"ईमेल / SMS / WhatsApp / पुश चैनल","mr":"ईमेल / SMS / WhatsApp / पुश चॅनेल"}'::jsonb, '{}'::jsonb, 'WEB', true, 760, 1, CURRENT_TIMESTAMP),
  ('integration.webhook.manage', 'integration', 'integrations', '{"en":"Webhooks","hi":"वेबहुक","mr":"वेबहुक"}'::jsonb, '{}'::jsonb, 'WEB', true, 770, 1, CURRENT_TIMESTAMP),
  ('integration.apikey.manage', 'integration', 'integrations', '{"en":"API keys","hi":"API कुंजियाँ","mr":"API की"}'::jsonb, '{}'::jsonb, 'WEB', true, 780, 1, CURRENT_TIMESTAMP),
  ('audit.log.view', 'audit', NULL, '{"en":"View immutable audit trail","hi":"अपरिवर्तनीय ऑडिट ट्रेल देखें","mr":"अपरिवर्तनीय लेखापरीक्षण नोंदी पाहणे"}'::jsonb, '{}'::jsonb, 'WEB', false, 790, 1, CURRENT_TIMESTAMP),
  ('platform.tenant.view', 'platform', NULL, '{"en":"View organizations","hi":"संगठन देखें","mr":"संस्था पाहणे"}'::jsonb, '{}'::jsonb, 'PLATFORM', false, 800, 1, CURRENT_TIMESTAMP),
  ('platform.tenant.manage', 'platform', NULL, '{"en":"Onboard & manage organizations","hi":"संगठन जोड़ें और प्रबंधित करें","mr":"संस्था जोडणे व व्यवस्थापित करणे"}'::jsonb, '{}'::jsonb, 'PLATFORM', true, 810, 1, CURRENT_TIMESTAMP),
  ('platform.subscription.manage', 'platform', NULL, '{"en":"Plans, subscriptions & billing","hi":"प्लान, सदस्यता और बिलिंग","mr":"प्लॅन, सदस्यता आणि बिलिंग"}'::jsonb, '{}'::jsonb, 'PLATFORM', true, 820, 1, CURRENT_TIMESTAMP),
  ('platform.quota.manage', 'platform', NULL, '{"en":"Quotas & entitlements","hi":"कोटा और अधिकार","mr":"कोटा आणि हक्क"}'::jsonb, '{}'::jsonb, 'PLATFORM', true, 830, 1, CURRENT_TIMESTAMP),
  ('platform.release.manage', 'platform', NULL, '{"en":"App versions & maintenance","hi":"ऐप संस्करण और रखरखाव","mr":"ॲप आवृत्त्या आणि देखभाल"}'::jsonb, '{}'::jsonb, 'PLATFORM', true, 840, 1, CURRENT_TIMESTAMP),
  ('platform.settings.manage', 'platform', NULL, '{"en":"System settings & templates","hi":"सिस्टम सेटिंग और टेम्पलेट","mr":"प्रणाली सेटिंग्ज आणि साचे"}'::jsonb, '{}'::jsonb, 'PLATFORM', true, 850, 1, CURRENT_TIMESTAMP),
  ('platform.user.manage', 'platform', NULL, '{"en":"Platform users & roles","hi":"प्लेटफ़ॉर्म उपयोगकर्ता और भूमिकाएँ","mr":"प्लॅटफॉर्म वापरकर्ते आणि भूमिका"}'::jsonb, '{}'::jsonb, 'PLATFORM', true, 860, 1, CURRENT_TIMESTAMP),
  ('platform.support.access', 'platform', NULL, '{"en":"Time-boxed support access","hi":"समय-सीमित सहायता एक्सेस","mr":"मर्यादित वेळेचा सहाय्य प्रवेश"}'::jsonb, '{}'::jsonb, 'PLATFORM', true, 870, 1, CURRENT_TIMESTAMP),
  ('platform.audit.view', 'platform', NULL, '{"en":"Platform audit trail","hi":"प्लेटफ़ॉर्म ऑडिट ट्रेल","mr":"प्लॅटफॉर्म लेखापरीक्षण नोंदी"}'::jsonb, '{}'::jsonb, 'PLATFORM', false, 880, 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- ── Legacy keys → catalogue keys (one-time data migration; nothing keeps the old keys) ──
CREATE TEMP TABLE "_phase4_legacy_permission_map" ("old_key" TEXT NOT NULL, "new_key" TEXT NOT NULL);
INSERT INTO "_phase4_legacy_permission_map" ("old_key", "new_key") VALUES
  ('attendance.self.mark', 'att.record.mark'),
  ('attendance.self.mark', 'portal.mobile.access'),
  ('visit.self.execute', 'visit.record.create'),
  ('customer.self.create', 'customer.field.create'),
  ('sync.self.use', 'portal.mobile.access'),
  ('team.view', 'portal.manager.access'),
  ('team.view', 'employee.record.view'),
  ('team.view', 'dashboard.team.view'),
  ('visit.team.view', 'visit.record.view'),
  ('org.admin', 'portal.org.access'),
  ('org.admin', 'org.profile.view'),
  ('org.admin', 'org.profile.manage'),
  ('org.admin', 'org.policy.manage'),
  ('org.admin', 'config.version.view'),
  ('org.admin', 'role.record.view'),
  ('org.admin', 'role.record.manage'),
  ('org.admin', 'employee.record.view'),
  ('org.admin', 'employee.record.create'),
  ('org.admin', 'employee.record.edit'),
  ('org.admin', 'employee.record.deactivate'),
  ('org.admin', 'audit.log.view'),
  ('device.manage', 'device.record.view'),
  ('device.manage', 'device.record.revoke'),
  ('device.manage', 'device.record.wipe'),
  ('session.manage', 'device.record.view'),
  ('session.manage', 'device.record.revoke'),
  ('user.view', 'employee.record.view');

CREATE FUNCTION pg_temp.phase4_map_keys(keys TEXT[]) RETURNS TEXT[] LANGUAGE sql STABLE AS $$
  SELECT COALESCE(array_agg(DISTINCT k ORDER BY k), ARRAY[]::TEXT[]) FROM (
    SELECT COALESCE(m."new_key", k0) AS k
      FROM unnest(keys) AS k0
      LEFT JOIN "_phase4_legacy_permission_map" m ON m."old_key" = k0
  ) s
$$;
CREATE FUNCTION pg_temp.phase4_map_roles_json(roles JSONB) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(
           CASE WHEN jsonb_typeof(r -> 'permissionKeys') = 'array'
                THEN jsonb_set(r, '{permissionKeys}', to_jsonb(pg_temp.phase4_map_keys(
                       ARRAY(SELECT jsonb_array_elements_text(r -> 'permissionKeys')))))
                ELSE r END ORDER BY ord), '[]'::jsonb)
    FROM jsonb_array_elements(roles) WITH ORDINALITY AS t(r, ord)
$$;

-- roles and tenant_config_snapshots are FORCE-RLS tenant tables: the owner lifts FORCE for this data migration only.
ALTER TABLE "roles" NO FORCE ROW LEVEL SECURITY;
UPDATE "roles" SET "permission_keys" = pg_temp.phase4_map_keys("permission_keys"), "version" = "version" + 1
 WHERE "permission_keys" && ARRAY(SELECT "old_key" FROM "_phase4_legacy_permission_map");
ALTER TABLE "roles" FORCE ROW LEVEL SECURITY;

ALTER TABLE "tenant_config_snapshots" NO FORCE ROW LEVEL SECURITY;
UPDATE "tenant_config_snapshots"
   SET "snapshot_data" = jsonb_set("snapshot_data", '{roles}', pg_temp.phase4_map_roles_json("snapshot_data" -> 'roles'))
 WHERE jsonb_typeof("snapshot_data" -> 'roles') = 'array';
ALTER TABLE "tenant_config_snapshots" FORCE ROW LEVEL SECURITY;

UPDATE "tenant_templates"
   SET "bundle" = jsonb_set("bundle", '{roles}', pg_temp.phase4_map_roles_json("bundle" -> 'roles'))
 WHERE jsonb_typeof("bundle" -> 'roles') = 'array';

DROP TABLE "_phase4_legacy_permission_map";
