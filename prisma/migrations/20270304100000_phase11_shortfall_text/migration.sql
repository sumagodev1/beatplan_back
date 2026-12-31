-- P11-B190: the title of the target shortfall notice uses the organization's own word for a target (terminology
-- `target`). Only the default titles as seeded are changed; a text an administrator has edited stays as it is, and so
-- do the notices already written (their title is stored).
UPDATE "notification_templates"
   SET "subject" = CASE "locale"
         WHEN 'en' THEN '{{term.target}} shortfall'
         WHEN 'hi' THEN '{{term.target}} में कमी'
         WHEN 'mr' THEN 'मागे पडलेले {{term.target}}'
       END,
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'target.shortfall' AND ("locale", "subject") IN (
   ('en', 'Target shortfall'),
   ('hi', 'लक्ष्य में कमी'),
   ('mr', 'लक्ष्यातील तूट'));
