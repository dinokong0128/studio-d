CREATE TABLE restore_receipt (
 tenant_id uuid, project_id uuid, archive_id uuid NOT NULL, digest text NOT NULL CHECK(digest ~ '^[a-f0-9]{64}$'),
 actor_id uuid NOT NULL, paused boolean NOT NULL DEFAULT true CHECK(paused),
 restored_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant_id,project_id), FOREIGN KEY(tenant_id,project_id) REFERENCES project,
 FOREIGN KEY(tenant_id,actor_id) REFERENCES tenant_membership
);
--> statement-breakpoint
ALTER TABLE restore_receipt ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY active_owner ON restore_receipt USING
 (EXISTS (SELECT FROM project p WHERE p.tenant_id=restore_receipt.tenant_id AND p.id=restore_receipt.project_id));
--> statement-breakpoint
CREATE POLICY bind_actor ON restore_receipt AS RESTRICTIVE FOR INSERT WITH CHECK
 (actor_id=nullif(current_setting('studio.actor',true),'')::uuid);
--> statement-breakpoint
CREATE TRIGGER sealed BEFORE UPDATE OR DELETE ON restore_receipt FOR EACH ROW EXECUTE FUNCTION reject_history_change();
--> statement-breakpoint
CREATE POLICY paused_attempts ON shot_attempt AS RESTRICTIVE FOR INSERT WITH CHECK
 (NOT EXISTS (SELECT FROM restore_receipt WHERE tenant_id=shot_attempt.tenant_id AND project_id=shot_attempt.project_id));
