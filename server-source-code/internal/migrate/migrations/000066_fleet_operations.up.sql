CREATE TABLE fleet_rules (
 host_id text PRIMARY KEY REFERENCES hosts(id) ON DELETE CASCADE,
 settings jsonb NOT NULL, actor text NOT NULL, changed timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE fleet_jobs (
 id text PRIMARY KEY, actor text NOT NULL, kind text NOT NULL, targets jsonb NOT NULL,
 due timestamptz NOT NULL, state text NOT NULL DEFAULT 'scheduled',
 progress text NOT NULL DEFAULT '', changed timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE fleet_evidence (
 id text PRIMARY KEY, data jsonb NOT NULL, collected timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE fleet_deferrals (
 run text PRIMARY KEY REFERENCES patch_runs(id) ON DELETE CASCADE,
 until_at timestamptz NOT NULL, actor text NOT NULL
);
