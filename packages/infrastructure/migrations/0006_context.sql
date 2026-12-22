ALTER TABLE revision
 ADD COLUMN reference_digest text GENERATED ALWAYS AS
 (CASE WHEN kind='claim' AND body#>>'{value,type}'='reference' THEN body#>>'{value,digest}' END) STORED,
 ADD FOREIGN KEY(tenant_id,project_id,reference_digest) REFERENCES stored_blob;
--> statement-breakpoint
CREATE TABLE shot_attempt (
 tenant_id uuid, project_id uuid, id uuid, actor_id uuid NOT NULL, continuity_id uuid NOT NULL,
 unit_id uuid NOT NULL, moment_id uuid NOT NULL, revision_id uuid NOT NULL, event_id uuid NOT NULL,
 gate text GENERATED ALWAYS AS ('manuscript'::text) STORED,
 manifest jsonb NOT NULL CHECK(jsonb_typeof(manifest)='object' AND manifest ?& ARRAY['shot','source','inputs','policy']),
 digest text NOT NULL CHECK(digest ~ '^[0-9a-f]{64}$'), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,project_id,id), FOREIGN KEY(tenant_id,actor_id) REFERENCES tenant_membership,
 FOREIGN KEY(tenant_id,project_id,continuity_id,unit_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
 FOREIGN KEY(tenant_id,project_id,continuity_id,moment_id) REFERENCES story_time(tenant_id,project_id,continuity_id,id),
 FOREIGN KEY(tenant_id,project_id,revision_id) REFERENCES source_snapshot,
 FOREIGN KEY(tenant_id,project_id,revision_id,gate,event_id) REFERENCES approval_event(tenant_id,project_id,revision_id,gate,id)
);
--> statement-breakpoint
ALTER TABLE shot_attempt ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY active_owner ON shot_attempt USING
 (EXISTS (SELECT FROM project p WHERE p.tenant_id=shot_attempt.tenant_id AND p.id=shot_attempt.project_id AND p.archived_at IS NULL))
 WITH CHECK (actor_id=nullif(current_setting('studio.actor',true),'')::uuid AND
 EXISTS (SELECT FROM project p WHERE p.tenant_id=shot_attempt.tenant_id AND p.id=shot_attempt.project_id AND p.archived_at IS NULL));
--> statement-breakpoint
CREATE TRIGGER sealed BEFORE UPDATE OR DELETE ON shot_attempt FOR EACH ROW EXECUTE FUNCTION reject_history_change();
