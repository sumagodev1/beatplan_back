-- P11-K78: the choice of cards belongs to a person of the same organization and goes with that person.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_dashboards_user_fk') THEN
    ALTER TABLE "user_dashboards" ADD CONSTRAINT "user_dashboards_user_fk"
      FOREIGN KEY ("tenant_id", "user_id") REFERENCES "users"("tenant_id", "id") ON DELETE CASCADE;
  END IF;
END
$$;
