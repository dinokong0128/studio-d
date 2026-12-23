-- Keep original statements as version one. Later rows supersede only the
-- same scoped relationship. Endpoints reference immutable anchors.
DO $$
DECLARE rel text; keys text;
BEGIN
 FOREACH rel IN ARRAY ARRAY['unit_time','unit_link','storyline_member'] LOOP
  keys:=CASE rel WHEN 'unit_time' THEN 'unit_id'
   WHEN 'unit_link' THEN 'unit_id,target_id,kind' ELSE 'storyline_id,unit_id' END;
  EXECUTE format('ALTER TABLE %1$I DROP CONSTRAINT %2$I,
   ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK(version>0),
   ADD COLUMN active boolean NOT NULL DEFAULT true,
   ADD COLUMN changed_by uuid,
   ADD COLUMN reason text,
   ADD CHECK ((version=1 AND active AND changed_by IS NULL AND reason IS NULL) OR
     (version>1 AND changed_by IS NOT NULL AND reason IS NOT NULL AND btrim(reason)<>'''')),
   ADD FOREIGN KEY (tenant_id,changed_by) REFERENCES tenant_membership,
   ADD PRIMARY KEY (tenant_id,project_id,%3$s,version)',rel,rel||'_pkey',keys);
  EXECUTE format('CREATE VIEW %1$I WITH (security_invoker=true) AS
    SELECT * FROM (SELECT DISTINCT ON (tenant_id,project_id,%2$s) * FROM %3$I
      ORDER BY tenant_id,project_id,%2$s,version DESC) latest WHERE active','current_'||rel,keys,rel);
 END LOOP;
END $$;
--> statement-breakpoint
ALTER TABLE unit_time ADD CHECK(active);
--> statement-breakpoint
CREATE FUNCTION validate_correction() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prior boolean;
BEGIN
 IF NEW.changed_by IS DISTINCT FROM nullif(current_setting('studio.actor',true),'')::uuid THEN
  RAISE EXCEPTION 'Missing correction authority';
 END IF;
 IF TG_TABLE_NAME='unit_time' THEN
  SELECT active INTO prior FROM unit_time WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id
   AND unit_id=NEW.unit_id AND version=NEW.version-1;
 ELSIF TG_TABLE_NAME='unit_link' THEN
  SELECT active INTO prior FROM unit_link WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id
   AND unit_id=NEW.unit_id AND target_id=NEW.target_id AND kind=NEW.kind AND version=NEW.version-1;
 ELSE
  SELECT active INTO prior FROM storyline_member WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id
   AND unit_id=NEW.unit_id AND storyline_id=NEW.storyline_id AND version=NEW.version-1;
 END IF;
 IF prior IS NULL OR (TG_TABLE_NAME<>'unit_time' AND prior=NEW.active) THEN
  RAISE EXCEPTION 'Invalid correction history';
 END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
DO $$
DECLARE rel text; app text;
BEGIN
 IF current_schema()='public' THEN
  SELECT 'studio_app_'||oid::text INTO app FROM pg_database WHERE datname=current_database();
 ELSE app:=current_schema(); END IF;
 FOREACH rel IN ARRAY ARRAY['unit_time','unit_link','storyline_member'] LOOP
  EXECUTE format('GRANT SELECT ON %I TO %I','current_'||rel,app);
  EXECUTE format('CREATE TRIGGER validate_correction BEFORE INSERT ON %I FOR EACH ROW WHEN (NEW.version>1) EXECUTE FUNCTION validate_correction()',rel);
 END LOOP;
END $$;
--> statement-breakpoint
DROP TRIGGER dependency_cycle ON unit_link;
--> statement-breakpoint
CREATE FUNCTION check_active_dependencies() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS (
  WITH RECURSIVE edges AS (
   SELECT unit_id,target_id FROM current_unit_link
    WHERE tenant_id=NEW.tenant_id AND project_id=NEW.project_id AND kind='requires'
  ), path(id) AS (
   SELECT target_id FROM edges WHERE unit_id=NEW.unit_id
   UNION SELECT target_id FROM edges JOIN path ON edges.unit_id=path.id
  ) SELECT FROM path WHERE id=NEW.unit_id
 ) THEN RAISE EXCEPTION 'cycle' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER dependency_cycle AFTER INSERT ON unit_link
 DEFERRABLE INITIALLY IMMEDIATE FOR EACH ROW WHEN (NEW.kind='requires' AND NEW.active)
 EXECUTE FUNCTION check_active_dependencies();
