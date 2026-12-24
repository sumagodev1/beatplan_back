-- Phase 10 (PHASE10_CONTRACT §11.9.4): the Marathi default of terminology key `attendance` is हजेरी (the phone and the
-- versioned consent text use it). Only the platform default changes, and only while it still holds the old seeded text
-- (a Super Admin edit stays); terms an organization saved itself live in their own rows and are untouched.
UPDATE "terminology_terms"
   SET "labels" = jsonb_set("labels", '{mr}', to_jsonb('हजेरी'::text)), "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'attendance' AND "labels" ->> 'mr' = 'उपस्थिती';
