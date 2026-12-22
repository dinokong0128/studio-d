CREATE TABLE universe (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, id uuid,
  name text NOT NULL CHECK (btrim(name)<>''),
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id) REFERENCES project
);
--> statement-breakpoint
CREATE TABLE continuity (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, id uuid,
  universe_id uuid NOT NULL, name text NOT NULL, is_primary boolean NOT NULL,
  FOREIGN KEY (tenant_id,project_id,universe_id) REFERENCES universe,
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id) REFERENCES project
);
--> statement-breakpoint
CREATE TABLE unit_kind (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL,
  kind text CHECK (btrim(kind)<>''), label text NOT NULL,
  PRIMARY KEY (tenant_id,project_id,continuity_id,kind),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE story_unit (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL, id uuid,
  kind text NOT NULL, parent_id uuid, archived_at timestamptz,
  plan_id uuid NOT NULL, manuscript_id uuid,
  plan_kind text GENERATED ALWAYS AS ('story_plan'::text) STORED,
  manuscript_kind text GENERATED ALWAYS AS ('manuscript'::text) STORED,
  UNIQUE (tenant_id,project_id,plan_id), UNIQUE (tenant_id,project_id,manuscript_id),
  UNIQUE (tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,plan_id,plan_kind) REFERENCES artifact(tenant_id,project_id,id,kind),
  FOREIGN KEY (tenant_id,project_id,manuscript_id,manuscript_kind) REFERENCES artifact(tenant_id,project_id,id,kind),
  FOREIGN KEY (tenant_id,project_id,continuity_id,kind) REFERENCES unit_kind,
  FOREIGN KEY (tenant_id,project_id,continuity_id,parent_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE storyline (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL, id uuid,
  name text NOT NULL, role text NOT NULL CHECK(role IN ('main','subplot')), anchor_id uuid,
  UNIQUE (tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,anchor_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE storyline_member (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL,
  storyline_id uuid, unit_id uuid,
  FOREIGN KEY (tenant_id,project_id,continuity_id,storyline_id) REFERENCES storyline(tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,unit_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,storyline_id,unit_id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE unit_link (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL,
  unit_id uuid, target_id uuid, kind text CHECK(kind IN ('requires','optional','related')),
  CHECK(unit_id<>target_id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,unit_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,target_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,unit_id,target_id,kind),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE order_list (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL, id uuid,
  board text NOT NULL, axis text NOT NULL CHECK(axis IN ('chronology','publication','work')),
  version bigint NOT NULL DEFAULT 0,
  UNIQUE (tenant_id,project_id,continuity_id,board,axis),
  UNIQUE (tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE order_entry (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL,
  list_id uuid, unit_id uuid, rank bigint,
  UNIQUE (tenant_id,project_id,list_id,rank) DEFERRABLE INITIALLY DEFERRED,
  FOREIGN KEY (tenant_id,project_id,continuity_id,list_id) REFERENCES order_list(tenant_id,project_id,continuity_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id,unit_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,list_id,unit_id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE order_change (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL,
  list_id uuid, version bigint, actor_id uuid NOT NULL, previous jsonb NOT NULL, placement jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id,project_id,continuity_id,list_id) REFERENCES order_list(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,list_id,version),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
CREATE TABLE unit_observation (
  tenant_id uuid NOT NULL, project_id uuid NOT NULL, continuity_id uuid NOT NULL, id uuid,
  unit_id uuid NOT NULL, seq bigint GENERATED ALWAYS AS IDENTITY,
  actor_id uuid NOT NULL, evidence text NOT NULL CHECK(btrim(evidence)<>''),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  axis text NOT NULL, state text NOT NULL,
  CHECK ((axis='publication' AND state IN ('unknown','unpublished','partial','published'))
      OR (axis='art' AND state IN ('unknown','not_started','planning','blocked','awaiting_approval','stale'))
      OR (axis='work' AND state IN ('open','completed','blocked'))),
  FOREIGN KEY (tenant_id,project_id,continuity_id,unit_id) REFERENCES story_unit(tenant_id,project_id,continuity_id,id),
  PRIMARY KEY (tenant_id,project_id,id),
  FOREIGN KEY (tenant_id,project_id,continuity_id) REFERENCES continuity(tenant_id,project_id,id)
);
--> statement-breakpoint
DO $$
DECLARE rel text;
BEGIN
  FOREACH rel IN ARRAY ARRAY['universe','continuity','unit_kind','story_unit','storyline','storyline_member','unit_link','order_list','order_entry','order_change','unit_observation'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',rel);
    EXECUTE format('CREATE POLICY active_owner ON %1$I USING
      (EXISTS (SELECT FROM project p WHERE p.tenant_id=%1$I.tenant_id AND p.id=%1$I.project_id AND p.archived_at IS NULL))',rel);
    EXECUTE format('CREATE TRIGGER advance_epoch BEFORE INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION advance_planner()',rel);
    IF rel IN ('order_change','unit_observation') THEN
      EXECUTE format('CREATE POLICY bind_actor ON %I AS RESTRICTIVE FOR INSERT WITH CHECK
        (actor_id=nullif(current_setting(''studio.actor'',true),'''')::uuid)',rel);
    END IF;
    IF rel NOT IN ('story_unit','order_list','order_entry') THEN
      EXECUTE format('CREATE TRIGGER sealed BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_history_change()',rel);
    END IF;
  END LOOP;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX primary_continuity ON continuity(tenant_id,project_id) WHERE is_primary;
--> statement-breakpoint
-- advance_epoch serializes writers before checking the resulting graph.
CREATE FUNCTION reject_cycle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE origin uuid; dest uuid;
BEGIN
  IF TG_TABLE_NAME='story_unit' THEN
    origin:=NEW.id; dest:=NEW.parent_id;
  ELSE
    IF NEW.kind<>'requires' THEN RETURN NEW; END IF;
    origin:=NEW.unit_id; dest:=NEW.target_id;
  END IF;
  IF dest IS NOT NULL AND EXISTS (
    WITH RECURSIVE edges(a,b) AS (
      SELECT id,parent_id FROM story_unit WHERE TG_TABLE_NAME='story_unit'
        AND tenant_id=NEW.tenant_id AND project_id=NEW.project_id
      UNION ALL
      SELECT unit_id,target_id FROM unit_link WHERE TG_TABLE_NAME='unit_link'
        AND kind='requires' AND tenant_id=NEW.tenant_id AND project_id=NEW.project_id
    ), path(id) AS (
      SELECT dest UNION SELECT b FROM path JOIN edges ON a=path.id
    ) SELECT FROM path WHERE id=origin
  ) THEN RAISE EXCEPTION 'cycle' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER tree_cycle AFTER INSERT OR UPDATE OF parent_id ON story_unit
  FOR EACH ROW EXECUTE FUNCTION reject_cycle();
--> statement-breakpoint
CREATE TRIGGER dependency_cycle AFTER INSERT ON unit_link
  FOR EACH ROW EXECUTE FUNCTION reject_cycle();
--> statement-breakpoint
CREATE VIEW current_status WITH (security_invoker=true) AS
 SELECT DISTINCT ON (tenant_id,project_id,unit_id,axis) *
 FROM unit_observation ORDER BY tenant_id,project_id,unit_id,axis,seq DESC;
