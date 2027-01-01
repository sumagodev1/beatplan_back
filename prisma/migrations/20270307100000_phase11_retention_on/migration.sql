-- Phase 11 (P11-C62): what the retention step must remember before it may delete.
-- node_months_day: the organization day on which it began to write the node months that are still whole once more, so late
-- corrections reach them; gps_emptied_before / facts_deleted_before: the location figures / facts of the days before this
-- one are gone, also after the organization sets a longer time. NULL = nothing was deleted: no release before this one
-- deleted anything (RETENTION.deletes was false), so there is nothing to fill in.
ALTER TABLE "kpi_fact_state"
  ADD COLUMN "node_months_day" DATE,
  ADD COLUMN "gps_emptied_before" DATE,
  ADD COLUMN "facts_deleted_before" DATE;

-- The time of the location figures also rules the tracking minutes and the results of ended distance and tracking targets
-- (§2.6, §2.7 v2.5): the setting says so now. A text that is no longer the seeded one stays.
UPDATE "policy_fields" SET "updated_at" = CURRENT_TIMESTAMP, "labels" = "labels"
    || CASE WHEN "labels" ->> 'en' = 'Keep daily distance summaries for'
            THEN '{"en":"Keep distance and tracking figures for"}'::jsonb ELSE '{}'::jsonb END
    || CASE WHEN "labels" ->> 'hi' = 'दैनिक दूरी सारांश इतने समय तक रखें'
            THEN '{"hi":"दूरी और ट्रैकिंग के आँकड़े इतने समय तक रखें"}'::jsonb ELSE '{}'::jsonb END
    || CASE WHEN "labels" ->> 'mr' = 'दैनिक अंतर सारांश इतका काळ ठेवा'
            THEN '{"mr":"अंतर आणि ट्रॅकिंगचे आकडे इतका काळ ठेवा"}'::jsonb ELSE '{}'::jsonb END
 WHERE "path" = 'gps.summaryRetentionMonths';
