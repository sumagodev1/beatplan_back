-- RPT-15 had two columns called "Due": the moment a task is due, and the number of tasks due. The number says so now.
-- Safe to run twice; an organization's own choice of columns names keys, not labels.
UPDATE "report_definitions" d
   SET "columns" = (SELECT jsonb_agg(CASE WHEN c.v ->> 'key' = 'is_due'
                             THEN jsonb_set(c.v, '{labels}', '{"en":"Due tasks","hi":"देय कार्य","mr":"देय कामे"}'::jsonb)
                             ELSE c.v END ORDER BY c.n)
                      FROM jsonb_array_elements(d."columns") WITH ORDINALITY AS c(v, n)),
       "updated_at" = CURRENT_TIMESTAMP
 WHERE d."code" = 'RPT-15';
