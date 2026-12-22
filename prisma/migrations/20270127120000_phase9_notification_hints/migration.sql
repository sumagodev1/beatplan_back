-- PHASE9_CONTRACT §11.14: recipients hints of the platform catalogue follow the producers (platform table).
UPDATE "notification_template_catalogue"
   SET "recipients_hint" = 'owner''s manager when no approval rule applies (with a rule: approval.requested)', "updated_at" = CURRENT_TIMESTAMP
 WHERE "template_key" = 'plan.submitted';
UPDATE "notification_template_catalogue"
   SET "recipients_hint" = 'manager (VISIT_MISSED is sent as exception.missed)', "updated_at" = CURRENT_TIMESTAMP
 WHERE "template_key" = 'visit.missed';
