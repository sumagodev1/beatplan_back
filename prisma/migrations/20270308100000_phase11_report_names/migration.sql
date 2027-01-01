-- Phase 11: the word of the organization stands inside the name of a report (src/insights/term-labels.ts), it does not
-- replace the whole name ("Task Completion" became "Job"). Only the two rows as they were delivered; twice changes nothing.
UPDATE "report_definitions" SET "term" = NULL, "updated_at" = CURRENT_TIMESTAMP
 WHERE ("code", "term") IN (('RPT-15', 'task'), ('RPT-24', 'expense'));
