CREATE TABLE tenant (id uuid PRIMARY KEY, name text NOT NULL);
--> statement-breakpoint
CREATE TABLE principal (
  id uuid PRIMARY KEY, issuer text NOT NULL, subject text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('human','service')), UNIQUE (issuer, subject)
);
--> statement-breakpoint
CREATE TABLE tenant_membership (
  tenant_id uuid REFERENCES tenant, principal_id uuid REFERENCES principal,
  role text NOT NULL CHECK (role = 'owner'), PRIMARY KEY (tenant_id, principal_id)
);
--> statement-breakpoint
CREATE TABLE project (
  tenant_id uuid REFERENCES tenant, id uuid, name text NOT NULL,
  planner_epoch bigint NOT NULL DEFAULT 0, archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES tenant_membership
);
--> statement-breakpoint
CREATE TABLE artifact (
  tenant_id uuid, project_id uuid, id uuid,
  kind text NOT NULL CHECK (kind = 'manuscript'),
  created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, project_id) REFERENCES project,
  FOREIGN KEY (tenant_id, created_by) REFERENCES tenant_membership
);
--> statement-breakpoint
CREATE TABLE revision (
  tenant_id uuid, project_id uuid, id uuid, artifact_id uuid NOT NULL,
  revision_no integer NOT NULL CHECK (revision_no > 0),
  parent_revision_id uuid, parent_no integer GENERATED ALWAYS AS (revision_no - 1) STORED,
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version = 1),
  manuscript_text text NOT NULL CHECK (btrim(manuscript_text) <> ''),
  content_hash bytea NOT NULL CHECK (content_hash = sha256(convert_to(manuscript_text, 'UTF8'))),
  created_by uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, project_id, artifact_id) REFERENCES artifact,
  FOREIGN KEY (tenant_id, created_by) REFERENCES tenant_membership,
  UNIQUE (tenant_id, project_id, artifact_id, revision_no),
  UNIQUE (tenant_id, project_id, artifact_id, revision_no, id),
  CHECK ((revision_no = 1) = (parent_revision_id IS NULL)),
  FOREIGN KEY (tenant_id, project_id, artifact_id, parent_no, parent_revision_id)
    REFERENCES revision (tenant_id, project_id, artifact_id, revision_no, id)
);
--> statement-breakpoint
CREATE TABLE approval_event (
  tenant_id uuid, project_id uuid, id uuid,
  revision_id uuid NOT NULL, gate text NOT NULL CHECK (gate = 'manuscript'),
  decision text NOT NULL CHECK (decision IN ('approve','revoke')),
  prior_event_id uuid, actor_id uuid NOT NULL, reason text NOT NULL CHECK (btrim(reason) <> ''),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, project_id, id),
  FOREIGN KEY (tenant_id, project_id, revision_id) REFERENCES revision,
  FOREIGN KEY (tenant_id, actor_id) REFERENCES tenant_membership,
  UNIQUE (tenant_id, project_id, revision_id, gate, id),
  UNIQUE NULLS NOT DISTINCT (tenant_id, project_id, revision_id, gate, prior_event_id),
  FOREIGN KEY (tenant_id, project_id, revision_id, gate, prior_event_id)
    REFERENCES approval_event (tenant_id, project_id, revision_id, gate, id)
);
--> statement-breakpoint
CREATE FUNCTION reject_history_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'immutable history' USING ERRCODE = '23514';
END $$;
--> statement-breakpoint
CREATE TRIGGER immutable_revision BEFORE UPDATE OR DELETE ON revision
  FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE TRIGGER immutable_approval BEFORE UPDATE OR DELETE ON approval_event
  FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
-- Serialize drafts and decisions against the same stable identity.
CREATE FUNCTION guard_manuscript_history() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target uuid;
  latest uuid;
  previous text;
BEGIN
  IF TG_TABLE_NAME = 'revision' THEN
    target := NEW.artifact_id;
  ELSE
    SELECT artifact_id INTO STRICT target FROM revision
      WHERE tenant_id = NEW.tenant_id AND project_id = NEW.project_id AND id = NEW.revision_id;
  END IF;
  PERFORM 1 FROM artifact WHERE tenant_id = NEW.tenant_id
    AND project_id = NEW.project_id AND id = target FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'missing artifact' USING ERRCODE = '23503';
  END IF;
  IF TG_TABLE_NAME = 'revision' THEN
    RETURN NEW;
  END IF;
  SELECT id INTO latest FROM revision WHERE tenant_id = NEW.tenant_id
    AND project_id = NEW.project_id AND artifact_id = target ORDER BY revision_no DESC LIMIT 1;
  IF NEW.decision = 'approve' AND latest IS DISTINCT FROM NEW.revision_id THEN
    RAISE EXCEPTION 'stale revision' USING ERRCODE = '23514';
  END IF;
  IF NEW.prior_event_id IS NOT NULL THEN
    SELECT decision INTO STRICT previous FROM approval_event
      WHERE tenant_id = NEW.tenant_id AND project_id = NEW.project_id
        AND revision_id = NEW.revision_id AND gate = NEW.gate AND id = NEW.prior_event_id;
  END IF;
  IF NEW.decision = coalesce(previous, 'revoke') THEN
    RAISE EXCEPTION 'invalid decision transition' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER guard_revision BEFORE INSERT ON revision
  FOR EACH ROW EXECUTE FUNCTION guard_manuscript_history();
--> statement-breakpoint
CREATE TRIGGER guard_approval BEFORE INSERT ON approval_event
  FOR EACH ROW EXECUTE FUNCTION guard_manuscript_history();
--> statement-breakpoint
-- Context is transaction-local and must be established by trusted server code.
DO $$
DECLARE
  rel text;
  project_key text;
  actor_key text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['project','artifact','revision','approval_event'] LOOP
    project_key := CASE WHEN rel = 'project' THEN 'id' ELSE 'project_id' END;
    actor_key := CASE WHEN rel = 'approval_event' THEN 'actor_id' ELSE 'created_by' END;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', rel);
    EXECUTE format($policy$
      CREATE POLICY scoped_owner ON %1$I USING (
        tenant_id = nullif(current_setting('studio.tenant', true), '')::uuid
        AND %2$I = nullif(current_setting('studio.project', true), '')::uuid
        AND EXISTS (SELECT 1 FROM tenant_membership m JOIN principal p ON p.id = m.principal_id
          WHERE m.tenant_id = %1$I.tenant_id AND m.role = 'owner' AND p.kind = 'human'
          AND p.id = nullif(current_setting('studio.actor', true), '')::uuid)
      ) $policy$, rel, project_key);
    EXECUTE format($policy$
      CREATE POLICY bind_actor ON %1$I AS RESTRICTIVE FOR INSERT
      WITH CHECK (%2$I = nullif(current_setting('studio.actor', true), '')::uuid)
    $policy$, rel, actor_key);
  END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE principal ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY self ON principal FOR SELECT USING (
  id = nullif(current_setting('studio.actor', true), '')::uuid
);
--> statement-breakpoint
ALTER TABLE tenant_membership ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY self ON tenant_membership FOR SELECT USING (
  tenant_id = nullif(current_setting('studio.tenant', true), '')::uuid
  AND principal_id = nullif(current_setting('studio.actor', true), '')::uuid
);
--> statement-breakpoint
-- The runtime role needs an UPDATE privilege for SELECT FOR UPDATE only.
CREATE POLICY no_artifact_update ON artifact AS RESTRICTIVE FOR UPDATE
  USING (true) WITH CHECK (false);
