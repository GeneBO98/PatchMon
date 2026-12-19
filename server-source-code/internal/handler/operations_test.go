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
