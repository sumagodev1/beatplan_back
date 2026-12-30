-- Phase 11 B4a (PHASE11_CONTRACT §2.8b, P11-C54): whose distance or tracked time an answer about several people showed
-- (a list, or a node figure that comes from one person). `subject_user_id` stays for an answer about one named person.
-- The table stays append-only: no new grant.
ALTER TABLE "location_access_audit" ADD COLUMN "subject_user_ids" UUID[] NOT NULL DEFAULT '{}';
CREATE INDEX "location_access_audit_subject_user_ids_idx" ON "location_access_audit" USING GIN ("subject_user_ids");
