-- List membership changes affect consent even when the rank is retained.
CREATE FUNCTION advance_visible_lists() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE order_list l SET version=l.version+1
 WHERE l.tenant_id=NEW.tenant_id AND l.project_id=NEW.project_id
 AND EXISTS (SELECT FROM order_entry e WHERE e.tenant_id=l.tenant_id AND e.project_id=l.project_id
  AND e.list_id=l.id AND e.unit_id=NEW.id AND e.rank IS NOT NULL);
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER advance_visibility AFTER UPDATE OF archived_at ON story_unit
 FOR EACH ROW WHEN ((OLD.archived_at IS NULL) <> (NEW.archived_at IS NULL))
 EXECUTE FUNCTION advance_visible_lists();
--> statement-breakpoint
CREATE INDEX attempt_source ON shot_attempt(tenant_id,project_id,revision_id);
--> statement-breakpoint
CREATE INDEX attempt_evidence ON shot_attempt USING gin(manifest jsonb_path_ops);
