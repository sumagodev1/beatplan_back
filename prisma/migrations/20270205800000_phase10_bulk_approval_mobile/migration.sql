-- Phase 10 simulator report C1: bulk approval is on the phone (PHASE10_CONTRACT §4), so approval.request.bulk_act opens
-- on both channels (catalogue WEB → BOTH). Effective access is computed live from the catalogue (confirmed ∩ calculated),
-- so nobody gains a channel the Org Admin did not confirm.
-- Stored channels are recalculated for the roles / templates holding the key (same rules as RoleChannelsService):
-- a role whose calculated channel changes gets version + 1, a role_versions row `channel_recalculated` and an audit row;
-- an ACTIVE role whose calculated channel no longer equals the confirmed one moves to RECONFIRMATION_REQUIRED (the Org
-- Admin confirms the wider channel; until then holders keep what was confirmed). A role whose stored channel does not
-- match the module-agnostic calculation (a module of the plan is off) is left to the entitlement recalculation.
-- Every organization's authz_version is bumped (permission caches refresh). Idempotent.
UPDATE "permission_catalogue" SET "channel" = 'BOTH', "updated_at" = CURRENT_TIMESTAMP
 WHERE "key" = 'approval.request.bulk_act' AND "channel" = 'WEB';

CREATE OR REPLACE FUNCTION pg_temp.p10_channel(keys TEXT[], bulk_as TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN bool_or(ch IN ('WEB','BOTH')) AND bool_or(ch IN ('MOBILE','BOTH')) THEN 'BOTH'
              WHEN bool_or(ch IN ('WEB','BOTH')) THEN 'WEB'
              WHEN bool_or(ch IN ('MOBILE','BOTH')) THEN 'MOBILE' ELSE 'NONE' END
    FROM (SELECT CASE WHEN p.key = 'approval.request.bulk_act' THEN bulk_as ELSE p.channel END AS ch
            FROM permission_catalogue p
           WHERE p.key = ANY(keys) AND p.is_active AND p.channel <> 'PLATFORM') x
$$;

UPDATE "role_templates" rt SET "calculated_channel" = pg_temp.p10_channel(rt."permission_keys", 'BOTH'),
       "updated_at" = CURRENT_TIMESTAMP
 WHERE 'approval.request.bulk_act' = ANY (rt."permission_keys")
   AND rt."calculated_channel" = pg_temp.p10_channel(rt."permission_keys", 'WEB')
   AND rt."calculated_channel" <> pg_temp.p10_channel(rt."permission_keys", 'BOTH');

DO $$
DECLARE t uuid; r record; calc TEXT; st TEXT;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.current_tenant_id', t::text, true);
    FOR r IN SELECT * FROM roles
              WHERE tenant_id = t AND deleted_at IS NULL AND 'approval.request.bulk_act' = ANY (permission_keys)
                AND calculated_channel = pg_temp.p10_channel(permission_keys, 'WEB')
    LOOP
      calc := pg_temp.p10_channel(r.permission_keys, 'BOTH');
      CONTINUE WHEN calc = r.calculated_channel;
      st := r.status::text;
      IF r.status = 'ACTIVE' AND calc IS DISTINCT FROM r.confirmed_channel THEN st := 'RECONFIRMATION_REQUIRED';
      ELSIF r.status = 'RECONFIRMATION_REQUIRED' AND calc = r.confirmed_channel THEN st := 'ACTIVE';
      ELSIF r.status IN ('DRAFT', 'PENDING_CHANNEL_CONFIRMATION') THEN
        st := CASE WHEN calc = 'NONE' THEN 'DRAFT' ELSE 'PENDING_CHANNEL_CONFIRMATION' END;
      END IF;
      UPDATE roles SET calculated_channel = calc, status = st::"RoleStatus", version = version + 1,
                       updated_at = CURRENT_TIMESTAMP
       WHERE id = r.id;
      INSERT INTO role_versions (id, tenant_id, role_id, version, action, snapshot, actor_user_id, reason)
      SELECT gen_random_uuid(), ro.tenant_id, ro.id, ro.version, 'channel_recalculated',
             jsonb_build_object('key', ro.key, 'status', ro.status, 'calculatedChannel', ro.calculated_channel,
                                'confirmedChannel', ro.confirmed_channel,
                                'permissionKeys', (SELECT to_jsonb(array_agg(k ORDER BY k)) FROM unnest(ro.permission_keys) k)),
             NULL, 'Sumago release (Phase 10): bulk approval opens on the phone'
        FROM roles ro WHERE ro.id = r.id;
      INSERT INTO audit_logs (id, tenant_id, actor_user_id, action, entity, entity_id, reason, before, after, metadata)
      VALUES (gen_random_uuid(), t, NULL, 'role.channel_recalculated', 'role', r.id::text,
              'Sumago release (Phase 10): bulk approval opens on the phone',
              jsonb_build_object('status', r.status, 'calculatedChannel', r.calculated_channel),
              jsonb_build_object('status', st, 'calculatedChannel', calc),
              jsonb_build_object('sensitive', true, 'trigger', 'catalogue', 'permission', 'approval.request.bulk_act'));
    END LOOP;
    UPDATE tenants SET authz_version = authz_version + 1 WHERE id = t;
  END LOOP;
  PERFORM set_config('app.current_tenant_id', '', true);
END $$;
