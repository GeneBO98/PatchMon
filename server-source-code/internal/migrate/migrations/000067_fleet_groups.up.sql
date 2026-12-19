CREATE TABLE fleet_group_rules (
 group_id text PRIMARY KEY REFERENCES host_groups(id) ON DELETE CASCADE,
 settings jsonb NOT NULL, actor text NOT NULL, changed timestamptz NOT NULL DEFAULT now()
);
