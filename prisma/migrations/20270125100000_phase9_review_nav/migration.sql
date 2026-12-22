-- Phase 9 review (web round 7, PHASE9 §11.12): the WEB_EMPLOYEE "My attendance" item opens GET /me/attendance, which
-- accepts any of att.record.view / att.record.mark / att.correction.request — the item's permission set (any-of) now
-- matches. navigation_items is platform data (no tenant rows); every organization gets it.
UPDATE "navigation_items"
   SET "permission_keys" = ARRAY['att.record.view', 'att.record.mark', 'att.correction.request']::TEXT[],
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'me-attendance' AND "surface" = 'WEB_EMPLOYEE';
