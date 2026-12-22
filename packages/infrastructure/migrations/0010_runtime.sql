CREATE INDEX observation_latest ON unit_observation(tenant_id,project_id,unit_id,axis,seq DESC);
--> statement-breakpoint
-- A separate NOLOGIN role per database or disposable domain. Fail on name
-- collisions instead of trusting an existing role. Restore grants stay separate.
DO $$
DECLARE
 ns text := current_schema();
 app text;
BEGIN
 IF ns='public' THEN
  SELECT 'studio_app_' || oid::text INTO app FROM pg_database WHERE datname=current_database();
 ELSIF ns ~ '^domain_[a-f0-9]{32}$' THEN
  app := ns;
 ELSE
  RAISE EXCEPTION 'Unexpected Studio-D schema';
 END IF;
 EXECUTE format('CREATE ROLE %I NOLOGIN NOBYPASSRLS',app);
 EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I',ns,app);
 EXECUTE format('GRANT SELECT ON foundation,principal,tenant_membership,project,artifact,revision,approval_event,effective_revision,universe,continuity,unit_kind,story_unit,storyline,storyline_member,unit_link,order_list,order_entry,order_change,unit_observation,current_status,creative_entity,story_time,unit_time,knowledge_claim,canon_choice,stored_blob,blob_repair,source_binding,source_snapshot,source_observation,source_attachment,source_span,shot_attempt,restore_receipt TO %I',app);
 EXECUTE format('grant update(planner_epoch) on project to %I',app);
 EXECUTE format('grant insert on shot_attempt,stored_blob,blob_repair,source_binding,source_snapshot,source_observation,source_attachment,source_span to %I',app);
 EXECUTE format('grant insert on artifact,revision,approval_event to %I',app);
 EXECUTE format('grant insert on creative_entity,story_time,unit_time,knowledge_claim,canon_choice,universe,continuity,unit_kind,story_unit,storyline,storyline_member,unit_link,order_list,order_entry,order_change,unit_observation to %I',app);
 EXECUTE format('grant update(parent_id,archived_at) on story_unit to %I',app);
 EXECUTE format('grant update(version) on order_list to %I',app);
 EXECUTE format('grant update(rank) on order_entry to %I',app);
 EXECUTE format('grant update(id) on artifact to %I',app);
END $$;
