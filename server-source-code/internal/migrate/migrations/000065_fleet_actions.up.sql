CREATE TABLE fleet_actions (
 id text PRIMARY KEY, host_id text NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
 actor text NOT NULL, action text NOT NULL, target text NOT NULL,
 status text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX fleet_active_host ON fleet_actions(host_id) WHERE status IN ('sent','running');
