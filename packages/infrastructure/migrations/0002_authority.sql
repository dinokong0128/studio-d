ALTER TABLE artifact DROP CONSTRAINT artifact_kind_check,
  ADD CHECK (kind IN ('manuscript','story_plan','entity_profile','claim')),
  ADD UNIQUE (tenant_id,project_id,id,kind);
--> statement-breakpoint
ALTER TABLE revision
  ALTER COLUMN manuscript_text DROP NOT NULL,
  ADD COLUMN kind text NOT NULL DEFAULT 'manuscript',
  ADD COLUMN body jsonb,
  ADD COLUMN source jsonb,
  ADD UNIQUE (tenant_id,project_id,id,kind),
  ADD FOREIGN KEY (tenant_id,project_id,artifact_id,kind) REFERENCES artifact(tenant_id,project_id,id,kind),
  ADD CHECK (CASE WHEN kind='manuscript' THEN manuscript_text IS NOT NULL AND body IS NULL
    ELSE manuscript_text IS NULL AND body IS NOT NULL AND jsonb_typeof(body)='object'
      AND CASE kind WHEN 'story_plan' THEN body ?& ARRAY['title','synopsis','intent','completion']
        WHEN 'entity_profile' THEN body ?& ARRAY['name','aliases','traits']
        WHEN 'claim' THEN body ?& ARRAY['subject','predicate','value','authority','start','end']
        ELSE false END END),
  ADD CHECK (source IS NULL OR (jsonb_typeof(source)='object'
    AND source ?& ARRAY['account','object','version','sha256']
    AND (source->>'sha256' ~ '^[a-f0-9]{64}$') IS TRUE)),
  ADD CHECK (content_hash=sha256(convert_to(coalesce(manuscript_text,body::text),'UTF8')));
--> statement-breakpoint
ALTER TABLE approval_event DROP CONSTRAINT approval_event_gate_check,
  ADD FOREIGN KEY (tenant_id,project_id,revision_id,gate) REFERENCES revision(tenant_id,project_id,id,kind);
--> statement-breakpoint
-- Changing the row also fences a waiting writer with an older MVCC snapshot.
CREATE FUNCTION advance_planner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE project SET planner_epoch=planner_epoch+1
    WHERE tenant_id=NEW.tenant_id AND id=NEW.project_id AND archived_at IS NULL;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'inactive project' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER advance_revision BEFORE INSERT ON revision
  FOR EACH ROW EXECUTE FUNCTION advance_planner();
--> statement-breakpoint
CREATE TRIGGER advance_decision BEFORE INSERT ON approval_event
  FOR EACH ROW EXECUTE FUNCTION advance_planner();
--> statement-breakpoint
CREATE POLICY active_project ON artifact AS RESTRICTIVE WITH CHECK
  (EXISTS (SELECT FROM project WHERE tenant_id=artifact.tenant_id AND id=artifact.project_id AND archived_at IS NULL));
--> statement-breakpoint
-- Never resurrect an earlier approval after a correction is revoked.
CREATE VIEW effective_revision WITH (security_invoker=true) AS
SELECT DISTINCT ON (r.tenant_id,r.project_id,r.artifact_id)
  r.tenant_id,r.project_id,r.artifact_id,r.kind,r.id revision_id,r.revision_no,
  r.body,r.manuscript_text,r.source,r.content_hash,e.id event_id,e.decision
FROM revision r JOIN approval_event e ON
  (r.tenant_id,r.project_id,r.id)=(e.tenant_id,e.project_id,e.revision_id)
WHERE NOT EXISTS (SELECT FROM approval_event successor
  WHERE (successor.tenant_id,successor.project_id,successor.prior_event_id)=(e.tenant_id,e.project_id,e.id))
ORDER BY r.tenant_id,r.project_id,r.artifact_id,r.revision_no DESC;
