-- Phase 4 §6 — policy engine (Organization → Role → Employee) + role template descriptions.

-- Role template one-line descriptions (platform data).
ALTER TABLE "role_templates" ADD COLUMN "description_labels" JSONB NOT NULL DEFAULT '{}';
UPDATE "role_templates" SET "description_labels" = '{"en":"Sumago platform owner: organizations, plans, releases, support.","hi":"सुमागो प्लेटफ़ॉर्म स्वामी: संगठन, प्लान, रिलीज़, सहायता।","mr":"सुमागो प्लॅटफॉर्म मालक: संस्था, प्लॅन, रिलीज, सहाय्य."}'::jsonb WHERE "key" = 'SUPER_ADMIN';
UPDATE "role_templates" SET "description_labels" = '{"en":"Partner who manages assigned organizations.","hi":"पार्टनर जो सौंपे गए संगठनों को संभालता है।","mr":"नेमून दिलेल्या संस्था सांभाळणारा भागीदार."}'::jsonb WHERE "key" = 'PARTNER_ADMIN';
UPDATE "role_templates" SET "description_labels" = '{"en":"Sets up the organization: employees, roles, policies, devices.","hi":"संगठन सेट करता है: कर्मचारी, भूमिकाएँ, नीतियाँ, डिवाइस।","mr":"संस्था सेट करतो: कर्मचारी, भूमिका, धोरणे, उपकरणे."}'::jsonb WHERE "key" = 'ORG_ADMIN';
UPDATE "role_templates" SET "description_labels" = '{"en":"Sees the whole organization''s performance and reports.","hi":"पूरे संगठन का प्रदर्शन और रिपोर्ट देखता है।","mr":"संपूर्ण संस्थेची कामगिरी आणि अहवाल पाहतो."}'::jsonb WHERE "key" = 'BUSINESS_HEAD';
UPDATE "role_templates" SET "description_labels" = '{"en":"Manages managers and teams in a region.","hi":"क्षेत्र के मैनेजरों और टीमों को संभालता है।","mr":"विभागातील व्यवस्थापक आणि टीम सांभाळतो."}'::jsonb WHERE "key" = 'REGIONAL_MANAGER';
UPDATE "role_templates" SET "description_labels" = '{"en":"Plans and approves the team''s work; can also work in the field.","hi":"टीम का काम योजना और स्वीकृत करता है; फ़ील्ड में भी काम कर सकता है।","mr":"टीमच्या कामाचे नियोजन व मंजुरी; फील्डमध्येही काम करू शकतो."}'::jsonb WHERE "key" = 'MANAGER';
UPDATE "role_templates" SET "description_labels" = '{"en":"Field worker who also follows a small team.","hi":"फ़ील्ड कर्मचारी जो छोटी टीम भी देखता है।","mr":"छोटी टीम पाहणारा फील्ड कर्मचारी."}'::jsonb WHERE "key" = 'TEAM_LEADER';
UPDATE "role_templates" SET "description_labels" = '{"en":"Works in the field with the mobile app only.","hi":"केवल मोबाइल ऐप से फ़ील्ड में काम करता है।","mr":"फक्त मोबाइल ॲपवरून फील्डमध्ये काम करतो."}'::jsonb WHERE "key" = 'FIELD_EMPLOYEE';
UPDATE "role_templates" SET "description_labels" = '{"en":"Dealer or distributor with access to own orders and customers.","hi":"डीलर या वितरक, अपने ऑर्डर और ग्राहकों तक पहुँच।","mr":"डीलर किंवा वितरक, स्वतःच्या ऑर्डर व ग्राहकांपर्यंत प्रवेश."}'::jsonb WHERE "key" = 'DEALER';
UPDATE "role_templates" SET "description_labels" = '{"en":"Read-only access to records and audit logs.","hi":"रिकॉर्ड और ऑडिट लॉग केवल पढ़ने के लिए।","mr":"नोंदी व ऑडिट लॉग फक्त वाचण्यासाठी."}'::jsonb WHERE "key" = 'AUDITOR';

-- Policy field definitions (platform data, read-only for the API role).
CREATE TABLE "policy_fields" (
    "path" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "options" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "min_value" DOUBLE PRECISION,
    "max_value" DOUBLE PRECISION,
    "is_integer" BOOLEAN NOT NULL DEFAULT false,
    "unit" TEXT,
    "default_value" JSONB NOT NULL,
    "labels" JSONB NOT NULL DEFAULT '{}',
    "legacy_key" TEXT,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "policy_fields_pkey" PRIMARY KEY ("path"),
    CONSTRAINT "policy_fields_kind_check" CHECK ("kind" IN ('bool', 'number', 'select', 'time')),
    CONSTRAINT "policy_fields_path_check" CHECK ("path" ~ '^[a-z]+\.[A-Za-z]+$')
);
REVOKE INSERT, UPDATE, DELETE ON TABLE "policy_fields" FROM beatplan_app;
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "sort_order", "is_active", "updated_at") VALUES
  ('gps.mode', 'gps', 'select', ARRAY['DISABLED', 'CHECKIN_ONLY', 'PERIODIC', 'LIVE', 'GEOFENCE']::TEXT[], NULL, NULL, false, NULL, '"PERIODIC"'::jsonb, '{"en":"Tracking mode"}'::jsonb, NULL, 10, true, CURRENT_TIMESTAMP),
  ('gps.periodicMinutes', 'gps', 'number', ARRAY[]::TEXT[], 5, 60, true, 'min', '15'::jsonb, '{"en":"Periodic interval"}'::jsonb, NULL, 20, true, CURRENT_TIMESTAMP),
  ('gps.liveSeconds', 'gps', 'number', ARRAY[]::TEXT[], 30, 300, true, 'sec', '60'::jsonb, '{"en":"Live interval"}'::jsonb, NULL, 30, true, CURRENT_TIMESTAMP),
  ('gps.workWindowOnly', 'gps', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Track only inside work window"}'::jsonb, NULL, 40, true, CURRENT_TIMESTAMP),
  ('gps.mockLocationAction', 'gps', 'select', ARRAY['BLOCK', 'FLAG']::TEXT[], NULL, NULL, false, NULL, '"FLAG"'::jsonb, '{"en":"Mock location detected"}'::jsonb, NULL, 50, true, CURRENT_TIMESTAMP),
  ('attendance.selfieRequired', 'attendance', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Selfie at check-in"}'::jsonb, NULL, 60, true, CURRENT_TIMESTAMP),
  ('attendance.geofenceRequired', 'attendance', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Geofence check"}'::jsonb, NULL, 70, true, CURRENT_TIMESTAMP),
  ('attendance.geofenceAnchor', 'attendance', 'select', ARRAY['OFFICE', 'FIRST_CUSTOMER']::TEXT[], NULL, NULL, false, NULL, '"FIRST_CUSTOMER"'::jsonb, '{"en":"Geofence anchor"}'::jsonb, NULL, 80, true, CURRENT_TIMESTAMP),
  ('attendance.geofenceRadiusM', 'attendance', 'number', ARRAY[]::TEXT[], 50, 5000, true, 'm', '300'::jsonb, '{"en":"Geofence radius"}'::jsonb, NULL, 90, true, CURRENT_TIMESTAMP),
  ('attendance.offlineAllowed', 'attendance', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Offline attendance"}'::jsonb, 'allowOfflineAttendance', 100, true, CURRENT_TIMESTAMP),
  ('attendance.autoCheckoutTime', 'attendance', 'time', ARRAY[]::TEXT[], NULL, NULL, false, NULL, '"22:00"'::jsonb, '{"en":"Auto check-out at"}'::jsonb, NULL, 110, true, CURRENT_TIMESTAMP),
  ('attendance.lateGraceMin', 'attendance', 'number', ARRAY[]::TEXT[], 0, 120, true, 'min', '15'::jsonb, '{"en":"Late grace"}'::jsonb, NULL, 120, true, CURRENT_TIMESTAMP),
  ('attendance.halfDayMinHours', 'attendance', 'number', ARRAY[]::TEXT[], 1, 8, false, 'h', '4'::jsonb, '{"en":"Half-day below"}'::jsonb, NULL, 130, true, CURRENT_TIMESTAMP),
  ('attendance.fullDayMinHours', 'attendance', 'number', ARRAY[]::TEXT[], 4, 12, false, 'h', '8'::jsonb, '{"en":"Full day from"}'::jsonb, NULL, 140, true, CURRENT_TIMESTAMP),
  ('attendance.correctionWindowDays', 'attendance', 'number', ARRAY[]::TEXT[], 1, 31, true, 'days', '7'::jsonb, '{"en":"Correction window"}'::jsonb, NULL, 150, true, CURRENT_TIMESTAMP),
  ('visit.radiusM', 'visit', 'number', ARRAY[]::TEXT[], 25, 2000, true, 'm', '200'::jsonb, '{"en":"Check-in radius"}'::jsonb, 'visitRadiusMeters', 160, true, CURRENT_TIMESTAMP),
  ('visit.outOfRadiusAction', 'visit', 'select', ARRAY['BLOCK', 'FLAG']::TEXT[], NULL, NULL, false, NULL, '"FLAG"'::jsonb, '{"en":"Out of radius"}'::jsonb, NULL, 170, true, CURRENT_TIMESTAMP),
  ('visit.allowUnplanned', 'visit', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Allow unplanned visits"}'::jsonb, NULL, 180, true, CURRENT_TIMESTAMP),
  ('visit.unplannedNeedsApproval', 'visit', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Unplanned visits need approval"}'::jsonb, NULL, 190, true, CURRENT_TIMESTAMP),
  ('visit.minDurationMin', 'visit', 'number', ARRAY[]::TEXT[], 0, 120, true, 'min', '5'::jsonb, '{"en":"Minimum duration"}'::jsonb, NULL, 200, true, CURRENT_TIMESTAMP),
  ('visit.photoRequired', 'visit', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Photo required"}'::jsonb, NULL, 210, true, CURRENT_TIMESTAMP),
  ('visit.signatureRequired', 'visit', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Customer signature required"}'::jsonb, NULL, 220, true, CURRENT_TIMESTAMP),
  ('visit.customerOtp', 'visit', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'false'::jsonb, '{"en":"Customer OTP confirmation (future)"}'::jsonb, NULL, 230, true, CURRENT_TIMESTAMP),
  ('beat.approvalRequired', 'beat', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Plans need approval"}'::jsonb, NULL, 240, true, CURRENT_TIMESTAMP),
  ('beat.lockTime', 'beat', 'time', ARRAY[]::TEXT[], NULL, NULL, false, NULL, '"18:00"'::jsonb, '{"en":"Lock time"}'::jsonb, NULL, 250, true, CURRENT_TIMESTAMP),
  ('beat.lockDaysBefore', 'beat', 'number', ARRAY[]::TEXT[], 0, 7, true, 'days', '1'::jsonb, '{"en":"Lock days before start"}'::jsonb, NULL, 260, true, CURRENT_TIMESTAMP),
  ('beat.allowAdhoc', 'beat', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Allow ad-hoc stops"}'::jsonb, NULL, 270, true, CURRENT_TIMESTAMP),
  ('beat.maxStopsPerDay', 'beat', 'number', ARRAY[]::TEXT[], 1, 40, true, NULL, '12'::jsonb, '{"en":"Max stops per day"}'::jsonb, NULL, 280, true, CURRENT_TIMESTAMP),
  ('device.maxDevicesPerUser', 'device', 'number', ARRAY[]::TEXT[], 1, 5, true, NULL, '1'::jsonb, '{"en":"Devices per user"}'::jsonb, 'device.maxPerUser', 290, true, CURRENT_TIMESTAMP),
  ('device.bindingRequired', 'device', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Device binding"}'::jsonb, NULL, 300, true, CURRENT_TIMESTAMP),
  ('device.biometricUnlock', 'device', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Biometric unlock"}'::jsonb, NULL, 310, true, CURRENT_TIMESTAMP),
  ('customer.onboardingNeedsVerification', 'customer', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Mobile onboarding needs verification"}'::jsonb, NULL, 320, true, CURRENT_TIMESTAMP),
  ('customer.duplicateRadiusM', 'customer', 'number', ARRAY[]::TEXT[], 50, 1000, true, 'm', '200'::jsonb, '{"en":"Duplicate check radius"}'::jsonb, NULL, 330, true, CURRENT_TIMESTAMP),
  ('customer.fuzzyNameMatch', 'customer', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Fuzzy name matching"}'::jsonb, NULL, 340, true, CURRENT_TIMESTAMP),
  ('notification.quietHoursStart', 'notification', 'time', ARRAY[]::TEXT[], NULL, NULL, false, NULL, '"21:00"'::jsonb, '{"en":"Quiet hours from"}'::jsonb, NULL, 350, true, CURRENT_TIMESTAMP),
  ('notification.quietHoursEnd', 'notification', 'time', ARRAY[]::TEXT[], NULL, NULL, false, NULL, '"07:00"'::jsonb, '{"en":"Quiet hours to"}'::jsonb, NULL, 360, true, CURRENT_TIMESTAMP),
  ('notification.dailyDigestEmail', 'notification', 'bool', ARRAY[]::TEXT[], NULL, NULL, false, NULL, 'true'::jsonb, '{"en":"Daily digest email"}'::jsonb, NULL, 370, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- Role / employee overrides (tenant tables, FORCE RLS).
CREATE TABLE "role_policy_overrides" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "role_id" UUID NOT NULL,
    "policy" JSONB NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "role_policy_overrides_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "role_policy_overrides_tenant_id_role_id_key" ON "role_policy_overrides"("tenant_id", "role_id");
ALTER TABLE "role_policy_overrides" ADD CONSTRAINT "role_policy_overrides_role_fk" FOREIGN KEY ("tenant_id", "role_id") REFERENCES "roles"("tenant_id", "id");
ALTER TABLE "role_policy_overrides" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "role_policy_overrides" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "role_policy_overrides"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

CREATE TABLE "user_policy_overrides" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "policy" JSONB NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 1,
    "updated_by" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "user_policy_overrides_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "user_policy_overrides_tenant_id_user_id_key" ON "user_policy_overrides"("tenant_id", "user_id");
ALTER TABLE "user_policy_overrides" ADD CONSTRAINT "user_policy_overrides_user_fk" FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id");
ALTER TABLE "user_policy_overrides" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_policy_overrides" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "user_policy_overrides"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
