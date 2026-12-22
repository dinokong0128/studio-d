CREATE TABLE stored_blob (
 tenant_id uuid, project_id uuid, digest text CHECK(digest ~ '^[a-f0-9]{64}$'),
 size integer NOT NULL CHECK(size>0), verified_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,project_id,digest), FOREIGN KEY(tenant_id,project_id) REFERENCES project
);
--> statement-breakpoint
CREATE TABLE blob_repair (
 tenant_id uuid, project_id uuid, id uuid, digest text NOT NULL, actor_id uuid NOT NULL,
 repaired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,project_id,id), FOREIGN KEY(tenant_id,project_id,digest) REFERENCES stored_blob,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES tenant_membership
);
--> statement-breakpoint
CREATE TABLE source_binding (
 tenant_id uuid, project_id uuid, artifact_id uuid, provider text NOT NULL CHECK(provider='local-file'),
 account text NOT NULL CHECK(account<>''), object_id text NOT NULL CHECK(object_id<>''),
 kind text GENERATED ALWAYS AS ('manuscript'::text) STORED,
 PRIMARY KEY(tenant_id,project_id,artifact_id), UNIQUE(tenant_id,project_id,provider,account,object_id),
 FOREIGN KEY(tenant_id,project_id,artifact_id,kind) REFERENCES artifact(tenant_id,project_id,id,kind)
);
--> statement-breakpoint
CREATE TABLE source_snapshot (
 tenant_id uuid, project_id uuid, revision_id uuid, artifact_id uuid NOT NULL, revision_no integer NOT NULL,
 material jsonb NOT NULL CHECK(jsonb_typeof(material->'paragraphs')='array' AND material ? 'paragraphs'),
 content_digest text NOT NULL CHECK(content_digest ~ '^[a-f0-9]{64}$'),
 seal text NOT NULL CHECK(seal ~ '^[a-f0-9]{64}$'),
 PRIMARY KEY(tenant_id,project_id,revision_id),
 UNIQUE(tenant_id,project_id,artifact_id,revision_id),
 FOREIGN KEY(tenant_id,project_id,artifact_id) REFERENCES source_binding,
 FOREIGN KEY(tenant_id,project_id,artifact_id,revision_no,revision_id) REFERENCES revision(tenant_id,project_id,artifact_id,revision_no,id)
);
--> statement-breakpoint
CREATE TABLE source_observation (
 tenant_id uuid, project_id uuid, command_id uuid, artifact_id uuid NOT NULL, revision_id uuid NOT NULL,
 version text NOT NULL CHECK(version<>''), display_name text NOT NULL, digest text NOT NULL,
 payload text NOT NULL CHECK(payload ~ '^[a-f0-9]{64}$'), actor_id uuid NOT NULL,
 observed_at timestamptz NOT NULL DEFAULT clock_timestamp(), adapter text NOT NULL DEFAULT 'utf8-lines/1',
 PRIMARY KEY(tenant_id,project_id,command_id),
 FOREIGN KEY(tenant_id,actor_id) REFERENCES tenant_membership,
 FOREIGN KEY(tenant_id,project_id,digest) REFERENCES stored_blob,
 FOREIGN KEY(tenant_id,project_id,artifact_id,revision_id) REFERENCES source_snapshot(tenant_id,project_id,artifact_id,revision_id)
);
--> statement-breakpoint
CREATE TABLE source_attachment (
 tenant_id uuid, project_id uuid, revision_id uuid, position integer CHECK(position>=0),
 digest text NOT NULL, mime text NOT NULL, label text NOT NULL,
 PRIMARY KEY(tenant_id,project_id,revision_id,position),
 FOREIGN KEY(tenant_id,project_id,revision_id) REFERENCES source_snapshot,
 FOREIGN KEY(tenant_id,project_id,digest) REFERENCES stored_blob
);
--> statement-breakpoint
CREATE TABLE source_span (
 tenant_id uuid, project_id uuid, id uuid, revision_id uuid NOT NULL, paragraph integer NOT NULL CHECK(paragraph>=0),
 start_point integer NOT NULL CHECK(start_point>=0), quote text NOT NULL CHECK(length(quote)>0),
 end_point integer GENERATED ALWAYS AS (start_point+length(quote)) STORED,
 PRIMARY KEY(tenant_id,project_id,id), FOREIGN KEY(tenant_id,project_id,revision_id) REFERENCES source_snapshot
);
--> statement-breakpoint
CREATE FUNCTION validate_span() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NOT EXISTS (SELECT FROM source_snapshot WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND revision_id=NEW.revision_id
 AND substring(material->'paragraphs'->NEW.paragraph->>'text' FROM NEW.start_point+1 FOR length(NEW.quote))=NEW.quote)
 THEN RAISE EXCEPTION 'invalid quote or offset'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER exact_quote BEFORE INSERT ON source_span FOR EACH ROW EXECUTE FUNCTION validate_span();
--> statement-breakpoint
DO $$
DECLARE rel text;
BEGIN
 FOREACH rel IN ARRAY ARRAY['stored_blob','blob_repair','source_binding','source_snapshot','source_observation','source_attachment','source_span'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
  EXECUTE format('CREATE POLICY active_owner ON %1$I USING
   (EXISTS (SELECT FROM project p WHERE p.tenant_id=%1$I.tenant_id AND p.id=%1$I.project_id AND p.archived_at IS NULL))',rel);
  EXECUTE format('CREATE TRIGGER sealed BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_history_change()',rel);
  IF rel IN ('source_observation','blob_repair') THEN
    EXECUTE format('CREATE POLICY bind_actor ON %I AS RESTRICTIVE FOR INSERT WITH CHECK
      (actor_id=nullif(current_setting(''studio.actor'',true),'''')::uuid)',rel);
  END IF;
 END LOOP;
END $$;
