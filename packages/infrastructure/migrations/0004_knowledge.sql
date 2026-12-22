CREATE TABLE creative_entity (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL, id uuid,
  kind text NOT NULL CHECK (btrim(kind)<>''), stable_key text NOT NULL,
  profile_id uuid NOT NULL, profile_kind text GENERATED ALWAYS AS ('entity_profile'::text) STORED,
  UNIQUE (tenant_id,project_id,continuity_id,stable_key),
  UNIQUE (tenant_id,project_id,profile_id),
  UNIQUE (tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,profile_id,profile_kind) REFERENCES artifact(tenant_id,project_id,id,kind),
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE story_time (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL, id uuid,
  anchor_key text NOT NULL, label text NOT NULL, ordinal bigint, precision text NOT NULL,
  CHECK (precision IN ('exact','approximate','unknown') AND (ordinal IS NULL)=(precision='unknown')),
  UNIQUE (tenant_id,project_id,continuity_id,anchor_key),
  UNIQUE (tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE unit_time (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL,
  unit_id uuid, start_id uuid, end_id uuid,
  FOREIGN KEY (tenant_id,project_id,continuity_id,unit_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,start_id) REFERENCES story_time(tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,end_id) REFERENCES story_time(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,unit_id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE knowledge_claim (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL,
  artifact_id uuid, claim_kind text GENERATED ALWAYS AS ('claim'::text) STORED,
  subject_entity uuid, subject_unit uuid, predicate text NOT NULL CHECK (btrim(predicate)<>''),
  object_entity uuid, scope_unit uuid,
  CHECK (num_nonnulls(subject_entity,subject_unit)=1),
  UNIQUE (tenant_id,project_id,continuity_id,artifact_id),
  FOREIGN KEY (tenant_id,project_id,artifact_id,claim_kind) REFERENCES artifact(tenant_id,project_id,id,kind),
  FOREIGN KEY (tenant_id,project_id,continuity_id,subject_entity) REFERENCES creative_entity(tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,subject_unit) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,object_entity) REFERENCES creative_entity(tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,scope_unit) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,artifact_id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE canon_choice (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL, id uuid,
  account text NOT NULL, source_object text NOT NULL, enabled boolean NOT NULL, actor_id uuid NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['creative_entity','story_time','unit_time','knowledge_claim','canon_choice'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
    EXECUTE format('CREATE POLICY active_owner ON %1$I USING
      (EXISTS (SELECT FROM project p WHERE p.tenant_id=%1$I.tenant_id AND p.id=%1$I.project_id AND p.archived_at IS NULL))',rel);
    EXECUTE format('CREATE TRIGGER advance_epoch BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION advance_planner()',rel);
    IF rel IN ('canon_choice') THEN
      EXECUTE format('CREATE POLICY bind_actor ON %I AS RESTRICTIVE FOR INSERT WITH CHECK
        (actor_id=nullif(current_setting(''studio.actor'',true),'''')::uuid)',rel);
    END IF;
    EXECUTE format('CREATE TRIGGER sealed BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_history_change()',rel);
  END LOOP;
END $$;
--> statement-breakpoint
CREATE INDEX claim_subject ON knowledge_claim(tenant_id,project_id,continuity_id,subject_entity,predicate,scope_unit);
--> statement-breakpoint
-- All links travel inside the sealed body. Generated keys enforce scope even on direct SQL.
ALTER TABLE revision
  ADD COLUMN claim_continuity uuid GENERATED ALWAYS AS (CASE WHEN kind='claim' THEN (body->>'continuity')::uuid END) STORED,
  ADD COLUMN claim_start uuid GENERATED ALWAYS AS (CASE WHEN kind='claim' THEN (body#>>'{start,anchor}')::uuid END) STORED,
  ADD COLUMN claim_end uuid GENERATED ALWAYS AS (CASE WHEN kind='claim' THEN (body#>>'{end,anchor}')::uuid END) STORED,
  ADD COLUMN evidence_id uuid GENERATED ALWAYS AS (CASE WHEN kind='claim' THEN (body->>'evidence')::uuid END) STORED,
  ADD FOREIGN KEY (tenant_id,project_id,claim_continuity,artifact_id)
    REFERENCES knowledge_claim(tenant_id,project_id,continuity_id,artifact_id),
  ADD FOREIGN KEY (tenant_id,project_id,claim_continuity,claim_start) REFERENCES story_time(tenant_id,project_id,continuity_id,id),
  ADD FOREIGN KEY (tenant_id,project_id,claim_continuity,claim_end) REFERENCES story_time(tenant_id,project_id,continuity_id,id),
  ADD FOREIGN KEY (tenant_id,project_id,evidence_id) REFERENCES revision,
  ADD CHECK (source IS NULL OR (
    jsonb_typeof(source->'account')='string' AND btrim(source->>'account')<>''
    AND jsonb_typeof(source->'object')='string' AND btrim(source->>'object')<>''
    AND jsonb_typeof(source->'version')='string' AND btrim(source->>'version')<>''
    AND jsonb_typeof(source->'sha256')='string') IS TRUE),
  ADD CHECK (kind<>'story_plan' OR (
    jsonb_typeof(body->'title')='string' AND btrim(body->>'title')<>''
    AND jsonb_typeof(body->'synopsis')='string'
    AND jsonb_typeof(body->'intent')='string' AND btrim(body->>'intent')<>''
    AND jsonb_typeof(body->'completion')='string' AND btrim(body->>'completion')<>'') IS TRUE),
  ADD CHECK (kind<>'entity_profile' OR (
    jsonb_typeof(body->'name')='string' AND btrim(body->>'name')<>''
    AND jsonb_typeof(body->'aliases')='array' AND jsonb_typeof(body->'traits')='object') IS TRUE),
  ADD CHECK (kind<>'claim' OR (
    claim_continuity IS NOT NULL AND (evidence_id IS NOT NULL OR source IS NOT NULL OR body->>'authority' IN ('owner','exception'))
    AND body->>'authority' IN ('owner','canon','manuscript','exception')
    AND (body->>'authority'<>'canon' OR source IS NOT NULL)
    AND body->>'status' IN ('asserted','unknown','disputed')
    AND (body->>'status'<>'asserted' OR jsonb_typeof(body->'value') IN ('string','boolean','number','object'))
    AND body#>>'{start,kind}' IN ('anchor','unbounded','unknown')
    AND body#>>'{end,kind}' IN ('anchor','unbounded','unknown')
    AND (body#>>'{start,kind}'='anchor')=(claim_start IS NOT NULL)
    AND (body#>>'{end,kind}'='anchor')=(claim_end IS NOT NULL)
  ) IS TRUE);
--> statement-breakpoint
CREATE FUNCTION check_story_interval() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE lo uuid; hi uuid; namespace uuid; a bigint; b bigint;
BEGIN
  IF TG_TABLE_NAME='revision' THEN
    lo:=NEW.claim_start; hi:=NEW.claim_end; namespace:=NEW.claim_continuity;
    IF NOT EXISTS (
      SELECT FROM knowledge_claim k WHERE k.tenant_id=NEW.tenant_id AND k.project_id=NEW.project_id
        AND k.artifact_id=NEW.artifact_id AND k.predicate=NEW.body->>'predicate'
        AND k.object_entity IS NOT DISTINCT FROM (NEW.body->>'object')::uuid
        AND k.scope_unit IS NOT DISTINCT FROM (NEW.body->>'unit')::uuid
        AND coalesce(k.subject_entity,k.subject_unit)=(NEW.body->>'subject')::uuid
        AND (NEW.evidence_id IS NULL OR EXISTS (
          SELECT FROM revision dep
          WHERE dep.tenant_id=k.tenant_id AND dep.project_id=k.project_id AND dep.id=NEW.evidence_id
          AND (EXISTS (SELECT FROM story_unit u WHERE u.tenant_id=k.tenant_id AND u.project_id=k.project_id
            AND u.continuity_id=k.continuity_id AND dep.artifact_id IN (u.plan_id,u.manuscript_id))
          OR EXISTS (SELECT FROM creative_entity ce WHERE ce.tenant_id=k.tenant_id AND ce.project_id=k.project_id
            AND ce.continuity_id=k.continuity_id AND dep.artifact_id=ce.profile_id))))
        AND (NEW.body->>'authority'<>'exception' OR k.scope_unit IS NOT NULL)
        AND (NEW.body->>'authority'<>'manuscript' OR EXISTS (
          SELECT FROM revision r JOIN story_unit u ON u.tenant_id=r.tenant_id AND u.project_id=r.project_id AND u.manuscript_id=r.artifact_id
          WHERE r.tenant_id=k.tenant_id AND r.project_id=k.project_id AND r.id=NEW.evidence_id AND u.id=k.scope_unit))
    ) THEN RAISE EXCEPTION 'invalid claim identity or scene evidence' USING ERRCODE='23514'; END IF;
  ELSE
    lo:=NEW.start_id; hi:=NEW.end_id; namespace:=NEW.continuity_id;
  END IF;
  SELECT ordinal INTO a FROM story_time WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND continuity_id=namespace AND id=lo;
  SELECT ordinal INTO b FROM story_time WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND continuity_id=namespace AND id=hi;
  IF a>b OR (TG_TABLE_NAME='revision' AND a=b) THEN
    RAISE EXCEPTION 'invalid fictional interval' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER claim_interval AFTER INSERT ON revision FOR EACH ROW WHEN (NEW.kind='claim')
  EXECUTE FUNCTION check_story_interval();
--> statement-breakpoint
CREATE TRIGGER unit_interval AFTER INSERT ON unit_time FOR EACH ROW EXECUTE FUNCTION check_story_interval();
