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

-- Guard: one pair (ancestor, descendant) is never valid twice on one day (whatever the depth). Empty periods never
-- overlap anything. btree_gist exists since Phase 5.
ALTER TABLE "hierarchy_closure_history" ADD CONSTRAINT "hierarchy_closure_history_no_overlap"
  -- most selective columns first: a GiST index led by tenant / tree made every check walk the organization's entries
  EXCLUDE USING gist ("descendant_id" WITH =, "ancestor_id" WITH =, "tenant_id" WITH =, "tree_key" WITH =,
                      daterange("valid_from", "valid_to") WITH &&);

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

-- Statistics of the hierarchy tables the closure is computed from and written to, refreshed when they drifted (more
-- changed rows since the last ANALYZE than 1 000 or a fifth of the table): after a mass change (nodes imported, a fill
-- block, a whole-tree restructure) the plans of the closure rebuilds depend on them — stale ones made the live rebuild
-- of a 10 000-node tree take 26–31 s instead of 1 s and a fill block 3–4× slower — and the API role may not ANALYZE
-- (not the owner). SECURITY DEFINER, no parameters: it can only analyze these three tables. Called in its OWN short
-- transaction (ANALYZE keeps its lock until the transaction ends: inside a restructure another organization would wait
-- for the whole restructure, and a rolled-back preview would reset the change counter without keeping the statistics):
-- by the API before a restructure, a closure repair or the nightly job, and by the fill script before each block.
-- SKIP_LOCKED: a table another session is analyzing is skipped, never waited for.
CREATE OR REPLACE FUNCTION hierarchy_closure_analyze() RETURNS BOOLEAN
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  r RECORD;
  v_done BOOLEAN := false;
BEGIN
  FOR r IN
    SELECT c.oid::regclass AS t, c.reltuples, COALESCE(s.n_mod_since_analyze, 0) AS m
      FROM pg_class c LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
     WHERE c.oid IN ('public.hierarchy_nodes'::regclass, 'public.hierarchy_closure'::regclass,
                     'public.hierarchy_closure_history'::regclass)
  LOOP
    IF r.reltuples < 0 OR r.m > GREATEST(1000, r.reltuples * 0.2) THEN
      EXECUTE format('ANALYZE (SKIP_LOCKED) %s', r.t);
      v_done := true;
    END IF;
  END LOOP;
  RETURN v_done;
END
$$;
REVOKE ALL ON FUNCTION hierarchy_closure_analyze() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hierarchy_closure_analyze() TO beatplan_app;

-- One period of a closure row, as computed by hierarchy_closure_history_rebuild (hi NULL = still valid).
CREATE TYPE "hierarchy_closure_period" AS ("anc" UUID, "des" UUID, "depth" INTEGER, "lo" DATE, "hi" DATE);

-- Rebuilds the closure history of one tree of the CURRENT organization (app.current_tenant_id) from
-- hierarchy_node_history, from day p_from on (NULL = the whole history). A structure row is valid on day D when it is
-- valid at the END of D in the organization's time zone, so it covers the days [its start day, its end day); a closure
-- row of depth k is the intersection of the k + 1 structure rows of its chain, and touching periods of one
-- (ancestor, descendant, depth) are joined. The work is proportional to the number of structure rows, not to
-- days × nodes. Then only what differs is written: a row that began before p_from ends at p_from (or runs on when the
-- same row continues from p_from), a row from p_from on that is not computed again becomes an empty period, and the
-- new periods are added. p_nodes (NULL = all) limits the work to the rows whose DESCENDANT is one of these nodes
-- (blocks of the fill; the nodes below a back-dated change). Runs as the caller (RLS applies); every statement also
-- filters on the organization itself, so a caller that bypasses RLS reads and writes only that organization.
CREATE OR REPLACE FUNCTION hierarchy_closure_history_rebuild(p_tree TEXT, p_from DATE, p_nodes UUID[] DEFAULT NULL,
                                                             p_stored_above BOOLEAN DEFAULT false)
RETURNS INTEGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  v_tenant UUID := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
  v_tz TEXT;
  v_from DATE;
  v_runs "hierarchy_closure_period"[];
  v_rows INTEGER;
  v_n INTEGER;
  v_exact JSONB;
  v_start JSONB;
  -- with p_nodes: above a node that is not in p_nodes the stored rows hold (its days, also after a change of the time
  -- zone): a restructure and the repair rebuild the nodes below and keep the days of the nodes above them
  v_above BOOLEAN := COALESCE(p_stored_above, false) AND p_nodes IS NOT NULL;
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

  -- 1. the periods from v_from on
  WITH RECURSIVE rel(node_id) AS (
    -- with p_nodes: those nodes and every node that was ever above one of them (all their chains can reach)
    SELECT x FROM unnest(p_nodes) x
    UNION
    SELECT h."parent_id" FROM rel
      JOIN "hierarchy_node_history" h ON h."tenant_id" = v_tenant AND h."node_id" = rel.node_id
     WHERE h."tree_key" = p_tree AND h."parent_id" IS NOT NULL
  ), src AS (
    SELECT h."node_id", h."parent_id", h."valid_from", h."valid_to" FROM "hierarchy_node_history" h
     WHERE p_nodes IS NULL AND h."tenant_id" = v_tenant AND h."tree_key" = p_tree
    UNION ALL
    SELECT h."node_id", h."parent_id", h."valid_from", h."valid_to" FROM "hierarchy_node_history" h
      JOIN (SELECT DISTINCT rel.node_id FROM rel) rn ON rn.node_id = h."node_id"
     WHERE p_nodes IS NOT NULL AND h."tenant_id" = v_tenant AND h."tree_key" = p_tree
  ), hr AS MATERIALIZED (
    -- structure rows as day periods [lo, hi) from v_from on (hi 'infinity' = still valid); empty ones left out
    SELECT x.node_id, x.parent_id, GREATEST(x.lo, v_from) AS lo, x.hi FROM (
      SELECT src."node_id", src."parent_id", (src."valid_from" AT TIME ZONE v_tz)::date AS lo,
             COALESCE((src."valid_to" AT TIME ZONE v_tz)::date, 'infinity'::date) AS hi
        FROM src) x
     WHERE x.hi > x.lo AND x.hi > v_from
  ), r(anc, des, depth, lo, hi, up) AS (
    SELECT hr."node_id", hr."node_id", 0, hr.lo, hr.hi, hr."parent_id" FROM hr
     WHERE p_nodes IS NULL OR hr."node_id" IN (SELECT unnest(p_nodes))
    UNION ALL
    SELECT p."node_id", r.des, r.depth + 1, GREATEST(r.lo, p.lo), LEAST(r.hi, p.hi), p."parent_id"
      FROM r JOIN hr p ON p."node_id" = r.up AND p.lo < r.hi AND r.lo < p.hi
     WHERE r.depth < 1000 AND (NOT v_above OR p."node_id" = ANY(p_nodes))
  ), ext AS (
    -- v_above: the stored chain of a parent outside p_nodes, for the days it is the parent
    SELECT c."ancestor_id" AS anc, r.des, r.depth + 1 + c."depth" AS depth, GREATEST(r.lo, c."valid_from") AS lo,
           LEAST(r.hi, COALESCE(c."valid_to", 'infinity'::date)) AS hi
      FROM r JOIN "hierarchy_closure_history" c
           ON c."tenant_id" = v_tenant AND c."tree_key" = p_tree AND c."descendant_id" = r.up
          AND c."valid_from" < r.hi AND COALESCE(c."valid_to", 'infinity'::date) > r.lo
          AND (c."valid_to" IS NULL OR c."valid_to" > c."valid_from")
     WHERE v_above AND r.up IS NOT NULL AND NOT (r.up = ANY(p_nodes))
  ), allr AS (
    SELECT r.anc, r.des, r.depth, r.lo, r.hi FROM r UNION ALL SELECT ext.anc, ext.des, ext.depth, ext.lo, ext.hi FROM ext
  ), seg AS (
    SELECT r.anc, r.des, r.depth, r.lo, r.hi,
           CASE WHEN r.lo <= max(r.hi) OVER (PARTITION BY r.anc, r.des, r.depth ORDER BY r.lo, r.hi
                                              ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
                THEN 0 ELSE 1 END AS brk
      FROM allr r
  ), grp AS (
    SELECT seg.*, sum(seg.brk) OVER (PARTITION BY seg.anc, seg.des, seg.depth ORDER BY seg.lo, seg.hi) AS g FROM seg
  )
  SELECT array_agg(ROW(g.anc, g.des, g.depth, g.lo, g.hi)::"hierarchy_closure_period") INTO v_runs
    FROM (SELECT grp.anc, grp.des, grp.depth, min(grp.lo) AS lo, NULLIF(max(grp.hi), 'infinity'::date) AS hi
            FROM grp GROUP BY grp.anc, grp.des, grp.depth, grp.g) g;
  v_runs := COALESCE(v_runs, ARRAY[]::"hierarchy_closure_period"[]);

  -- Steps 2 and 3 compare the existing rows with the computed periods through two key maps (jsonb objects: a lookup
  -- per row, no join for the planner to get wrong — right after a mass change the statistics are old, the API role
  -- may not ANALYZE, and a nested loop over the array took 10 s for one block of 1 600 nodes).
  SELECT COALESCE(jsonb_object_agg(n.anc || '|' || n.des || '|' || n.depth || '|' || n.lo || '|' || COALESCE(n.hi::text, ''),
                                   true), '{}'::jsonb),
         COALESCE(jsonb_object_agg(n.anc || '|' || n.des || '|' || n.depth, n.hi) FILTER (WHERE n.lo = v_from), '{}'::jsonb)
    INTO v_exact, v_start
    FROM unnest(v_runs) n;

  -- 2. rows from v_from on that are not computed again exactly: empty periods (the API role never deletes)
  UPDATE "hierarchy_closure_history" c SET "valid_to" = c."valid_from"
    FROM (SELECT o.cid FROM (SELECT x.ctid AS cid, x.* FROM "hierarchy_closure_history" x
                   WHERE p_nodes IS NULL AND x."tenant_id" = v_tenant AND x."tree_key" = p_tree
                  UNION ALL
                  -- the rows of the given nodes through the (tenant, tree, descendant) index
                  SELECT x.ctid, x.* FROM (SELECT DISTINCT unnest(p_nodes) AS id) b
                    JOIN "hierarchy_closure_history" x
                      ON x."tenant_id" = v_tenant AND x."tree_key" = p_tree AND x."descendant_id" = b.id
                   WHERE p_nodes IS NOT NULL) o
           WHERE o."valid_from" >= v_from AND (o."valid_to" IS NULL OR o."valid_to" > o."valid_from")
             AND NOT v_exact ? (o."ancestor_id" || '|' || o."descendant_id" || '|' || o."depth" || '|' || o."valid_from"
                                || '|' || COALESCE(o."valid_to"::text, ''))) x
   WHERE c.ctid = x.cid;
  GET DIAGNOSTICS v_rows = ROW_COUNT;

  -- 3. rows that began before v_from and run into it: on with the same row from v_from, or end at v_from
  UPDATE "hierarchy_closure_history" c SET "valid_to" = x.nt
    FROM (SELECT o.cid, CASE WHEN v_start ? k.k THEN (v_start ->> k.k)::date ELSE v_from END AS nt
            FROM (SELECT x.ctid AS cid, x.* FROM "hierarchy_closure_history" x
                   WHERE p_nodes IS NULL AND x."tenant_id" = v_tenant AND x."tree_key" = p_tree
                  UNION ALL
                  -- the rows of the given nodes through the (tenant, tree, descendant) index
                  SELECT x.ctid, x.* FROM (SELECT DISTINCT unnest(p_nodes) AS id) b
                    JOIN "hierarchy_closure_history" x
                      ON x."tenant_id" = v_tenant AND x."tree_key" = p_tree AND x."descendant_id" = b.id
                   WHERE p_nodes IS NOT NULL) o
            CROSS JOIN LATERAL (SELECT o."ancestor_id" || '|' || o."descendant_id" || '|' || o."depth" AS k) k
           WHERE o."valid_from" < v_from AND (o."valid_to" IS NULL OR o."valid_to" > v_from)) x
   WHERE c.ctid = x.cid AND c."valid_to" IS DISTINCT FROM x.nt;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  v_rows := v_rows + v_n;

  -- 4. the new periods that no row holds yet (an empty period of the same key is reopened)
  INSERT INTO "hierarchy_closure_history"
    ("tenant_id", "tree_key", "ancestor_id", "descendant_id", "depth", "valid_from", "valid_to")
  SELECT v_tenant, p_tree, n.anc, n.des, n.depth, n.lo, n.hi FROM unnest(v_runs) n
   WHERE NOT EXISTS (
     SELECT 1 FROM "hierarchy_closure_history" o
      WHERE o."tenant_id" = v_tenant AND o."tree_key" = p_tree AND o."descendant_id" = n.des
        AND o."ancestor_id" = n.anc AND o."depth" = n.depth AND o."valid_from" <= n.lo
        AND (o."valid_to" IS NULL OR (n.hi IS NOT NULL AND o."valid_to" >= n.hi))
        AND (o."valid_to" IS NULL OR o."valid_to" > o."valid_from"))
  ON CONFLICT ("tenant_id", "tree_key", "ancestor_id", "descendant_id", "valid_from", "depth")
  DO UPDATE SET "valid_to" = EXCLUDED."valid_to";
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_rows + v_n;
END
$$;
REVOKE ALL ON FUNCTION hierarchy_closure_history_rebuild(TEXT, DATE, UUID[], BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION hierarchy_closure_history_rebuild(TEXT, DATE, UUID[], BOOLEAN) TO beatplan_app;
GRANT USAGE ON TYPE "hierarchy_closure_period" TO beatplan_app;

-- The fill of the trees that exist now is NOT done here: one migration transaction over every organization would hold
-- the oldest open write transaction of the server for minutes, and the mobile sync pull only returns rows older than
-- that (PHASE11_CONTRACT §13.B2). Each tree gets a progress row; scripts/closure-history-fill.mjs (part of
-- `npm run prisma:migrate`, after `prisma migrate deploy`) fills it in short transactions, block by block, and continues
-- where it stopped. Trees made later are written as they change and need no fill. A tree with a progress row whose
-- done_at is empty has no complete history yet.
CREATE TABLE "hierarchy_closure_history_fill" (
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    -- the blocks go by descendant node id; the last node id of the last block that was committed
    "next_after" UUID,
    "blocks" INTEGER NOT NULL DEFAULT 0,
    "rows" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT now(),
    "done_at" TIMESTAMPTZ(3),
    CONSTRAINT "hierarchy_closure_history_fill_pkey" PRIMARY KEY ("tenant_id", "tree_key")
);
ALTER TABLE "hierarchy_closure_history_fill" ADD CONSTRAINT "hierarchy_closure_history_fill_tree_fk"
  FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key") ON DELETE CASCADE;
ALTER TABLE "hierarchy_closure_history_fill" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hierarchy_closure_history_fill" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "hierarchy_closure_history_fill"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
-- the API reads whether a tree is complete; only the fill script (owner) writes
REVOKE INSERT, UPDATE, DELETE ON TABLE "hierarchy_closure_history_fill" FROM beatplan_app;
GRANT SELECT ON TABLE "hierarchy_closure_history_fill" TO beatplan_app;

-- The latest day the day-to-day writes used per tree. Every closing and opening of one call uses ONE day: the later of
-- the organization's today and this day. After a change of the time zone to the west (or a transaction that began
-- before midnight writing after one that began after it) "today" can be earlier than a day already written; one day
-- per call keeps every node with one parent per day (code review B2 round 2, point 3). Written under the hierarchy lock.
CREATE TABLE "hierarchy_closure_history_day" (
    "tenant_id" UUID NOT NULL,
    "tree_key" TEXT NOT NULL,
    "last_day" DATE NOT NULL,
    CONSTRAINT "hierarchy_closure_history_day_pkey" PRIMARY KEY ("tenant_id", "tree_key")
);
ALTER TABLE "hierarchy_closure_history_day" ADD CONSTRAINT "hierarchy_closure_history_day_tree_fk"
  FOREIGN KEY ("tenant_id", "tree_key") REFERENCES "hierarchy_trees"("tenant_id", "key") ON DELETE CASCADE;
ALTER TABLE "hierarchy_closure_history_day" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "hierarchy_closure_history_day" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation_policy ON "hierarchy_closure_history_day"
  USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
REVOKE UPDATE, DELETE ON TABLE "hierarchy_closure_history_day" FROM beatplan_app;
GRANT SELECT, INSERT ON TABLE "hierarchy_closure_history_day" TO beatplan_app;
GRANT UPDATE ("last_day") ON TABLE "hierarchy_closure_history_day" TO beatplan_app;

-- one pending row per tree that has structure history now (a quick insert, no history computed here; the trees are read
-- per organization: hierarchy_trees is FORCE RLS, and the migration role need not bypass it)
DO $$
DECLARE
  org UUID;
BEGIN
  FOR org IN SELECT t."id" FROM "tenants" t ORDER BY t."id" LOOP
    PERFORM set_config('app.current_tenant_id', org::text, true);
    INSERT INTO "hierarchy_closure_history_fill" ("tenant_id", "tree_key")
    SELECT tr."tenant_id", tr."key" FROM "hierarchy_trees" tr
     WHERE tr."tenant_id" = org
       AND EXISTS (SELECT 1 FROM "hierarchy_node_history" h WHERE h."tenant_id" = org AND h."tree_key" = tr."key");
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END
$$;

-- statistics for the new tables at once (the fill script analyzes again when it is done)
ANALYZE "hierarchy_closure_history";
ANALYZE "hierarchy_closure_history_fill";
ANALYZE "hierarchy_closure_history_day";
