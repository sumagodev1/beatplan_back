-- P11-B190: the title of the target shortfall notice uses the organization's own word for a target (terminology
-- `target`), in a form that fits any word; the Marathi text names the target after the achieved figure ("पैकी" does not
-- follow a duration). Only the default texts as seeded are changed; a text an administrator has edited stays as it is,
-- and so do the notices already written (their title and text are stored). Platform rows are written by migrations
-- only, so a new database and an upgraded one end the same.
UPDATE "notification_templates"
   SET "subject" = CASE "locale"
         WHEN 'en' THEN '{{term.target}} shortfall'
         WHEN 'hi' THEN '{{term.target}}: प्रगति कम'
         WHEN 'mr' THEN '{{term.target}}: प्रगती कमी'
       END,
       "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'target.shortfall' AND ("locale", "subject") IN (
   ('en', 'Target shortfall'),
   ('hi', 'लक्ष्य में कमी'),
   ('mr', 'लक्ष्यातील तूट'));
UPDATE "notification_templates"
   SET "body" = '{{name}} {{metric}}: आतापर्यंत {{achieved}}, {{term.target}} {{target}}', "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'target.shortfall' AND "channel" = 'IN_APP' AND "locale" = 'mr'
   AND "body" = '{{name}} {{metric}}: आतापर्यंत {{target}} पैकी {{achieved}}';
