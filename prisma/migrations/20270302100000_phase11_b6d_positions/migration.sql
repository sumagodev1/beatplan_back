-- Phase 11 B6d (PHASE11_CONTRACT §4.2d, P11-C72, P11-C73): place of other people at check-in.

-- 1. gps.checkInDistanceLimitM: the distance to the customer shown to people who may not see the person's positions.
INSERT INTO "policy_fields" ("path", "section", "kind", "options", "min_value", "max_value", "is_integer", "unit", "default_value", "labels", "legacy_key", "org_only", "is_future", "sort_order", "is_active", "updated_at") VALUES
  ('gps.checkInDistanceLimitM', 'gps', 'number', ARRAY[]::TEXT[], 100, 10000, true, 'm', '1000'::jsonb, '{"en":"Distance to the customer shown to people without location access, at most","hi":"लोकेशन की अनुमति के बिना लोगों को दिखने वाली ग्राहक से दूरी, अधिकतम","mr":"लोकेशनची परवानगी नसलेल्यांना दिसणारे ग्राहकापासूनचे अंतर, जास्तीत जास्त"}'::jsonb, NULL, true, false, 970, true, CURRENT_TIMESTAMP)
ON CONFLICT ("path") DO NOTHING;

-- 2. An organization whose check-in radius is above 1,000 m starts with its radius (a full 100) as the limit; the
--    limit is never below the radius. Organizations without an own radius keep the default. The radius is read as the
--    policy engine reads it: visit.radiusM, else the old flat key visitRadiusMeters (still written at onboarding).
UPDATE "tenants" t
   SET "policy_settings" = jsonb_set(
         COALESCE(t."policy_settings", '{}'::jsonb),
         '{gps}',
         COALESCE(t."policy_settings" -> 'gps', '{}'::jsonb)
           || jsonb_build_object('checkInDistanceLimitM', LEAST(10000, CEIL(r.radius / 100) * 100)::int),
         true)
  FROM (SELECT x.id,
               CASE WHEN jsonb_typeof(x."policy_settings" #> '{visit,radiusM}') = 'number'
                    THEN (x."policy_settings" #>> '{visit,radiusM}')::numeric
                    WHEN jsonb_typeof(x."policy_settings" -> 'visitRadiusMeters') = 'number'
                    THEN (x."policy_settings" ->> 'visitRadiusMeters')::numeric END AS radius
          FROM "tenants" x) r
 WHERE r.id = t.id
   AND r.radius > 1000
   AND (t."policy_settings" #> '{gps,checkInDistanceLimitM}') IS NULL;

-- 3. Phones hold visits and attendance days with the positions of other people: they reload both once, each person at
--    a time of its own within the day after this moment (sync-pull POSITIONS_SHAPE, §4.2d).
INSERT INTO "platform_settings" ("key", "value", "version", "updated_at")
VALUES ('sync.positionsReloadFrom', to_jsonb(to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')), 1, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

-- 4. RPT-12: the distance from the customer follows the viewer's right to exact places (§4.2d): column type METERS, cell
--    { value, over? }. Nothing else of the definition changes.
UPDATE "report_definitions" d
   SET "columns" = (SELECT jsonb_agg(CASE WHEN e->>'key' = 'distance_m' THEN jsonb_set(e, '{type}', '"METERS"') ELSE e END
                                     ORDER BY i)
                      FROM jsonb_array_elements(d."columns") WITH ORDINALITY x(e, i))
 WHERE d."code" = 'RPT-12' AND d."columns" @> '[{"key":"distance_m"}]'::jsonb;

-- 5. Exact places in form answers of somebody else shown by the form routes are logged (review of B6d).
ALTER TABLE "location_access_audit" DROP CONSTRAINT "location_access_audit_kind_check";
ALTER TABLE "location_access_audit" ADD CONSTRAINT "location_access_audit_kind_check"
  CHECK ("kind" IN ('LIVE_VIEW', 'TIMELINE_VIEW', 'DISTANCE_VIEW', 'DAY_DETAIL', 'EXPORT', 'VISIT_DETAIL', 'FORM_ANSWER'));
