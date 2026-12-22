-- Keep the idempotency receipt on the sealed history record.
ALTER TABLE order_change ADD COLUMN command_id uuid, ADD COLUMN command_body jsonb,
 ADD UNIQUE (tenant_id,project_id,command_id),
 ADD CHECK ((command_id IS NULL)=(command_body IS NULL));
