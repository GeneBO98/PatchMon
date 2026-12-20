package handler

import (
	"context"
	"encoding/json"
	"github.com/PatchMon/PatchMon/server-source-code/internal/pgtest"
	"testing"
)

func TestFleetSnapshot(t *testing.T) {
	db := pgtest.OpenEmpty(t)
	ctx := context.Background()
	_, err := db.Exec(ctx, `INSERT INTO hosts(id,friendly_name,os_type,os_version,api_id,api_key,updated_at) VALUES('test','demo','Debian','13','demo','demo',now())`)
	if err != nil {
		t.Fatal(err)
	}
	var raw json.RawMessage
	if err = db.RawQueryRow(ctx, overviewSQL).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	var snap struct {
		Hosts []map[string]any
		Jobs  []map[string]any
	}
	if err = json.Unmarshal(raw, &snap); err != nil || len(snap.Hosts) != 1 || snap.Hosts[0]["api_key"] != nil || snap.Jobs == nil {
		t.Fatal("incorrect snapshot", err)
	}
}
func TestFleetRule(t *testing.T) {
	rule := fleetRule{Scope: "security", Day: -1, Wave: 1}
	if !rule.valid() {
		t.Fatal("daily rule rejected")
	}
	rule.Exclude = []string{"--option"}
	if rule.valid() {
		t.Fatal("invalid exclusion")
	}
	rule.Exclude = nil
	rule.Hour = 24
	if rule.valid() {
		t.Fatal("invalid hour")
	}
}
func TestFleetDockerRestrictions(t *testing.T) {
	db := pgtest.OpenEmpty(t)
	ctx := context.Background()
	for _, tc := range []struct{ data, want string }{
		{`{}`, "Review in Docker Management"},
		{`{"hosts":{"host":["app"]}}`, ""},
		{`{"hosts":{"host":["other"]}}`, "Review in Docker Management"},
		{`{"hosts":{"host":["app"]},"holds":{"host":{"app":"Registry unavailable"}}}`, "Registry unavailable"},
	} {
		_, err := db.Exec(ctx, "INSERT INTO fleet_evidence(id,data) VALUES('compose-policy',$1::jsonb) ON CONFLICT(id) DO UPDATE SET data=excluded.data", tc.data)
		if err != nil {
			t.Fatal(err)
		}
		var reason string
		err = db.RawQueryRow(ctx, "SELECT "+dockerRestriction+" FROM (SELECT 'host'::text AS id) h CROSS JOIN (SELECT '/app'::text AS name,'app'::text image_name,'latest'::text image_tag,'{}'::jsonb labels) c").Scan(&reason)
		if err != nil || reason != tc.want {
			t.Fatal(err, reason, tc.want)
		}
	}
}

func TestFleetManagement(t *testing.T) {
	db := pgtest.OpenEmpty(t)
	ctx := context.Background()
	_, err := db.Exec(ctx, `INSERT INTO hosts(id,friendly_name,os_type,os_version,api_id,api_key,updated_at,agent_version) VALUES('test','demo','Debian','13','demo','demo',now(),'2.1.9-fleet.managed.test')`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(ctx, `INSERT INTO docker_containers(id,host_id,container_id,name,image_name,status,created_at,updated_at) VALUES('a','test','abc','app','app','running',now(),now()),('b','test','def','nextcloud-aio-db','db','running',now(),now())`)
	if err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct {
		ids        []string
		mode, want string
		n          int64
	}{
		{[]string{"a", "b"}, "approve", "Review in Docker Management", 0},
		{[]string{"a"}, "approve", "", 1},
		{[]string{"a"}, "protect", "Protected in Docker Management", 1},
	} {
		n, err := db.Exec(ctx, writeDockerPolicy, step.ids, step.mode, "operator")
		if err != nil || n != step.n {
			t.Fatal(n, err)
		}
		var got string
		if err = db.RawQueryRow(ctx, "SELECT "+dockerRestriction+runningContainers+" AND c.id='a'").Scan(&got); err != nil || got != step.want {
			t.Fatal(got, err)
		}
	}
}
