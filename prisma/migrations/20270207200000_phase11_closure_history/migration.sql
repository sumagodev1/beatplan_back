-- Phase 11 B2 (PHASE11_CONTRACT §2.8, §8.1): closure of the hierarchy per day.
-- A row is valid on day D when valid_from <= D and (valid_to IS NULL OR valid_to > D); a row with
-- valid_to = valid_from is an empty period and never valid. A day uses the structure at its END in the organization's
-- time zone, like the existing "as of" reads of hierarchy_node_history.

CREATE TABLE "hierarchy_closure_history" (
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "ancestor_id" UUID NOT NULL,
    "descendant_id" UUID NOT NULL,
    "depth" INTEGER NOT NULL,
    "valid_from" DATE NOT NULL,
    "valid_to" DATE,
    -- depth is part of the key: one pair can change its depth twice on one day (an empty period and the new row)
    CONSTRAINT "hierarchy_closure_history_pkey"
      PRIMARY KEY ("tenant_id", "tree_key", "ancestor_id", "descendant_id", "valid_from", "depth"),
    CONSTRAINT "hierarchy_closure_history_depth_ck" CHECK ("depth" >= 0),
    CONSTRAINT "hierarchy_closure_history_period_ck" CHECK ("valid_to" IS NULL OR "valid_to" >= "valid_from")
);
CREATE INDEX "hierarchy_closure_history_descendant_idx"
  ON "hierarchy_closure_history"("tenant_id", "tree_key", "descendant_id", "valid_from");
CREATE INDEX "hierarchy_closure_history_ancestor_idx"
  ON "hierarchy_closure_history"("tenant_id", "tree_key", "ancestor_id", "valid_from", "valid_to");
-- the open rows (the day-to-day maintenance compares them with the live closure)
CREATE INDEX "hierarchy_closure_history_open_idx"
  ON "hierarchy_closure_history"("tenant_id", "tree_key", "descendant_id") WHERE "valid_to" IS NULL;
ALTER TABLE "hierarchy_closure_history" ADD CONSTRAINT "hierarchy_closure_history_tree_fk"
  FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key");
ALTER TABLE "hierarchy_closure_history" ADD CONSTRAINT "hierarchy_closure_history_ancestor_fk"
  FOREIGN KEY ("tenant_id", "ancestor_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");
ALTER TABLE "hierarchy_closure_history" ADD CONSTRAINT "hierarchy_closure_history_descendant_fk"
  FOREIGN KEY ("tenant_id", "descendant_id") REFERENCES "hierarchy_nodes"("tenant_id", "id");

ALTER TABLE "hierarchy_closure_history" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hierarchy_closure_history" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "hierarchy_closure_history"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);

-- Append-only for the API role: rows are only added and their valid_to changed; never deleted.
-- (the default privileges of the schema grant UPDATE and DELETE on new tables: taken back here)
REVOKE UPDATE, DELETE ON TABLE "hierarchy_closure_history" FROM beatplan_app;
GRANT SELECT, INSERT ON TABLE "hierarchy_closure_history" TO beatplan_app;
GRANT UPDATE ("valid_to") ON TABLE "hierarchy_closure_history" TO beatplan_app;

-- Rebuilds the closure history of one tree of the CURRENT organization (app.current_tenant_id) from
-- hierarchy_node_history, from day p_from on (NULL = the whole history): rows that began before p_from end at p_from,
-- rows that began on or after it become empty periods, then one row per unbroken run of days is written. The days are
-- the days on which a node history row starts or ends; on each, the closure of the node rows valid at the end of that
-- day (empty periods ignored) is computed. Runs as the caller (RLS applies); every statement also filters on the
-- organization itself, so a caller that bypasses RLS (the migration) reads and writes only that organization.
CREATE OR REPLACE FUNCTION hierarchy_closure_history_rebuild(p_tree TEXT, p_from DATE) RETURNS INTEGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant UUID := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
  v_tz TEXT;
  v_from DATE;
  v_rows INTEGER;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'hierarchy_closure_history_rebuild: no organization in app.current_tenant_id';
  END IF;
  SELECT COALESCE(t."timezone", 'UTC') INTO v_tz FROM "tenants" t WHERE t."id" = v_tenant;
  v_tz := COALESCE(v_tz, 'UTC');
  v_from := COALESCE(p_from, (
    SELECT min((h."valid_from" AT TIME ZONE v_tz)::date) FROM "hierarchy_node_history" h
     WHERE h."tenant_id" = v_tenant AND h."tree_key" = p_tree AND (h."valid_to" IS NULL OR h."valid_to" > h."valid_from")));
  IF v_from IS NULL THEN
    RETURN 0;
  END IF;

  UPDATE "hierarchy_closure_history" c
     SET "valid_to" = CASE WHEN c."valid_from" < v_from THEN v_from ELSE c."valid_from" END
   WHERE c."tenant_id" = v_tenant AND c."tree_key" = p_tree
     AND (c."valid_to" IS NULL OR (c."valid_to" > v_from AND c."valid_to" > c."valid_from"));

  WITH RECURSIVE ch AS (
    SELECT (h."valid_from" AT TIME ZONE v_tz)::date AS d FROM "hierarchy_node_history" h
     WHERE h."tenant_id" = v_tenant AND h."tree_key" = p_tree AND (h."valid_to" IS NULL OR h."valid_to" > h."valid_from")
    UNION
    SELECT (h."valid_to" AT TIME ZONE v_tz)::date FROM "hierarchy_node_history" h
     WHERE h."tenant_id" = v_tenant AND h."tree_key" = p_tree AND h."valid_to" > h."valid_from"
  ), days AS (
    SELECT x.d, row_number() OVER (ORDER BY x.d) AS i, lead(x.d) OVER (ORDER BY x.d) AS next_d,
           ((x.d + 1)::timestamp AT TIME ZONE v_tz) AS at
      FROM (SELECT v_from AS d UNION SELECT ch.d FROM ch WHERE ch.d > v_from) x
  ), hs AS MATERIALIZED (
    SELECT dy.i, h."node_id", h."parent_id"
      FROM days dy
      JOIN "hierarchy_node_history" h ON h."tenant_id" = v_tenant AND h."tree_key" = p_tree AND h."valid_from" < dy.at
                                     AND (h."valid_to" IS NULL OR h."valid_to" >= dy.at)
  ), r(i, anc, des, depth, up) AS (
    SELECT hs.i, hs."node_id", hs."node_id", 0, hs."parent_id" FROM hs
    UNION ALL
    SELECT r.i, p."node_id", r.des, r.depth + 1, p."parent_id"
      FROM r JOIN hs p ON p.i = r.i AND p."node_id" = r.up
     WHERE r.depth < 1000
  ), seg AS (
    SELECT r.anc, r.des, r.depth, r.i,
           r.i - row_number() OVER (PARTITION BY r.anc, r.des, r.depth ORDER BY r.i) AS g
      FROM r
  ), runs AS (
    SELECT seg.anc, seg.des, seg.depth, min(seg.i) AS i0, max(seg.i) AS i1 FROM seg GROUP BY seg.anc, seg.des, seg.depth, seg.g
  )
  INSERT INTO "hierarchy_closure_history"
    ("tenant_id", "tree_key", "ancestor_id", "descendant_id", "depth", "valid_from", "valid_to")
  SELECT v_tenant, p_tree, runs.anc, runs.des, runs.depth, d0.d, d1.next_d
    FROM runs JOIN days d0 ON d0.i = runs.i0 JOIN days d1 ON d1.i = runs.i1
  ON CONFLICT ("tenant_id", "tree_key", "ancestor_id", "descendant_id", "valid_from", "depth")
  DO UPDATE SET "valid_to" = EXCLUDED."valid_to";
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END
$$;
GRANT EXECUTE ON FUNCTION hierarchy_closure_history_rebuild(TEXT, DATE) TO beatplan_app;

-- Fill: every tree of every organization from its whole structure history (the trees are read per organization:
-- hierarchy_trees is FORCE RLS).
DO $$
DECLARE
  org UUID;
  tree TEXT;
BEGIN
  FOR org IN SELECT t."id" FROM "tenants" t ORDER BY t."id" LOOP
    PERFORM set_config('app.current_tenant_id', org::text, true);
    FOR tree IN SELECT tr."key" FROM "hierarchy_trees" tr WHERE tr."tenant_id" = org ORDER BY tr."key" LOOP
      PERFORM hierarchy_closure_history_rebuild(tree, NULL);
    END LOOP;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;
