-- One bounded aggregate per manuscript. Only immutable evidence travels
-- through backup. A restored project cannot start or resume executions.
CREATE TABLE artwork_run (
 tenant_id uuid, project_id uuid, id uuid, actor_id uuid NOT NULL,
 revision_id uuid NOT NULL, event_id uuid NOT NULL,
 gate text GENERATED ALWAYS AS ('manuscript'::text) STORED,
 version int NOT NULL CHECK(version>0), state jsonb NOT NULL,
 PRIMARY KEY(tenant_id,project_id,id), UNIQUE(tenant_id,project_id,revision_id),
 FOREIGN KEY(tenant_id,actor_id) REFERENCES tenant_membership,
 FOREIGN KEY(tenant_id,project_id,revision_id,gate,event_id)
 REFERENCES approval_event(tenant_id,project_id,revision_id,gate,id)
);
--> statement-breakpoint
CREATE TABLE artwork_receipt (
 tenant_id uuid, project_id uuid, actor_id uuid, command uuid,
 fingerprint text NOT NULL, run uuid NOT NULL, version int NOT NULL,
 PRIMARY KEY(tenant_id,project_id,actor_id,command),
 FOREIGN KEY(tenant_id,project_id,run) REFERENCES artwork_run,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES tenant_membership
);
--> statement-breakpoint
CREATE TABLE artwork_history (
 tenant_id uuid, project_id uuid, actor_id uuid NOT NULL, run uuid, version int,
 id uuid NOT NULL DEFAULT gen_random_uuid(), cause uuid NOT NULL, kind text NOT NULL,
 evidence jsonb NOT NULL, occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,project_id,run,version),
 FOREIGN KEY(tenant_id,project_id) REFERENCES project,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES tenant_membership
);
--> statement-breakpoint
DO $$
DECLARE rel text; app text:=current_schema();
BEGIN
 IF app='public' THEN
  SELECT 'studio_app_'||oid::text INTO app FROM pg_database WHERE datname=current_database();
 END IF;
 FOREACH rel IN ARRAY ARRAY['artwork_run','artwork_receipt','artwork_history'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
  EXECUTE format('CREATE POLICY owner ON %1$I USING
   (actor_id=nullif(current_setting(''studio.actor'',true),'''')::uuid AND
   EXISTS (SELECT FROM project p WHERE p.tenant_id=%1$I.tenant_id AND p.id=%1$I.project_id AND p.archived_at IS NULL))',rel);
  EXECUTE format('GRANT SELECT,INSERT ON %I TO %I',rel,app);
  IF rel<>'artwork_run' THEN
   EXECUTE format('CREATE TRIGGER sealed BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_history_change()',rel);
  END IF;
 END LOOP;
 EXECUTE format('GRANT UPDATE(version,state) ON artwork_run TO %I',app);
END $$;
--> statement-breakpoint
CREATE POLICY active_only ON artwork_run AS RESTRICTIVE FOR ALL USING (NOT EXISTS(SELECT FROM restore_receipt));
