-- Paused copies are inspectable and exportable. No runtime writer may mutate them.
-- All planner, revision, approval and knowledge writes advance the project row.
CREATE FUNCTION require_unpaused() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target uuid;
BEGIN
 IF TG_TABLE_NAME='project' THEN target:=NEW.id; ELSE target:=NEW.project_id; END IF;
 IF EXISTS (SELECT FROM restore_receipt WHERE tenant_id=NEW.tenant_id AND project_id=target AND paused) THEN
  RAISE EXCEPTION 'Restored project paused' USING ERRCODE='42501';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER active_write BEFORE UPDATE ON project FOR EACH ROW EXECUTE FUNCTION require_unpaused();
--> statement-breakpoint
DO $$
DECLARE rel text;
BEGIN
 FOREACH rel IN ARRAY ARRAY['artifact','stored_blob','blob_repair','source_binding','source_snapshot','source_observation','source_attachment'] LOOP
  EXECUTE format('CREATE TRIGGER active_write BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION require_unpaused()',rel);
 END LOOP;
END $$;
--> statement-breakpoint
CREATE TRIGGER advance_span BEFORE INSERT ON source_span FOR EACH ROW EXECUTE FUNCTION advance_planner();
