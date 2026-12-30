-- Phase 11: planned work that goes back to waiting (its week plan was cancelled) waits under the day it was planned for
-- last. The history columns of a record stay closed to the application.
GRANT UPDATE ("new_date", "new_period_id") ON "carry_forward_records" TO beatplan_app;
