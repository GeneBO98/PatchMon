package handler

import (
	"encoding/json"
	"github.com/PatchMon/PatchMon/server-source-code/internal/middleware"
	"github.com/google/uuid"
	"net/http"
	"time"
)

const overviewSQL = `
WITH pk AS (SELECT host_id,count(*) FILTER(WHERE is_security_update) security,count(*) FILTER(WHERE NOT is_security_update) regular
 FROM host_packages WHERE needs_update AND available_version<>current_version GROUP BY host_id),
inventory AS (SELECT h.id,h.friendly_name AS name,h.hostname,h.ip,h.os_type AS os,h.os_version AS version,h.package_manager,h.status,h.last_update,h.needs_reboot AS reboot,h.reboot_reason,h.kernel_version,h.installed_kernel_version,h.system_uptime,h.boot_time,h.agent_version,h.docker_enabled,
 coalesce(pk.security,0) AS security,coalesce(pk.regular,0) AS regular,
 (SELECT count(*) ` + outdated + ` AND c.host_id=h.id) AS docker,
 ARRAY(SELECT g.name FROM host_group_memberships m JOIN host_groups g ON g.id=m.host_group_id WHERE m.host_id=h.id ORDER BY g.name) AS groups,
 ARRAY(SELECT m.host_group_id FROM host_group_memberships m WHERE m.host_id=h.id) AS memberships,
 r.host_id IS NOT NULL AS overridden,
 coalesce(r.settings, (SELECT CASE WHEN count(*)=1 THEN jsonb_agg(gr.settings)->0 WHEN count(*)>1 THEN '{"label":"Conflicting groups","scope":"off"}'::jsonb END FROM fleet_group_rules gr JOIN host_group_memberships m ON m.host_group_id=gr.group_id WHERE m.host_id=h.id),'{}') AS rule
 FROM hosts h LEFT JOIN pk ON pk.host_id=h.id LEFT JOIN fleet_rules r ON r.host_id=h.id ORDER BY lower(h.friendly_name)),
runs AS (SELECT p.id,p.host_id,p.patch_type,p.package_names,p.package_name,p.status,p.scheduled_at,p.updated_at,p.created_at,p.dry_run,d.until_at
 FROM patch_runs p LEFT JOIN fleet_deferrals d ON d.run=p.id
 WHERE p.status IN ('pending_approval','queued','running','pending_validation','agent_disconnected') OR p.updated_at>now()-interval '30 days' ORDER BY p.updated_at DESC)
 SELECT jsonb_build_object(
 'groups',coalesce((SELECT jsonb_agg(jsonb_build_object('id',g.id,'name',g.name,'rule',r.settings) ORDER BY g.name) FROM host_groups g LEFT JOIN fleet_group_rules r ON r.group_id=g.id),'[]'),
 'hosts',coalesce((SELECT jsonb_agg(i) FROM inventory i),'[]'),
 'runs',coalesce((SELECT jsonb_agg(r) FROM runs r),'[]'),
 'actions',coalesce((SELECT jsonb_agg(a) FROM (SELECT id,host_id,action,status,updated_at FROM fleet_actions ORDER BY updated_at DESC LIMIT 500) a),'[]'),
 'jobs',coalesce((SELECT jsonb_agg(j) FROM (SELECT id,kind,targets,due,state,progress,changed FROM fleet_jobs ORDER BY changed DESC LIMIT 500) j),'[]'),
 'evidence',coalesce((SELECT jsonb_object_agg(id,jsonb_build_object('data',data,'at',collected)) FROM fleet_evidence),'{}'))
`

func (f Fleet) Overview(w http.ResponseWriter, r *http.Request) {
	var result json.RawMessage
	if err := f.DB.DB(r.Context()).RawQueryRow(r.Context(), overviewSQL).Scan(&result); err != nil {
		Error(w, 500, "Cannot load fleet")
		return
	}
	JSON(w, 200, result)
}

type fleetRule struct {
	Label   string   `json:"label"`
	Scope   string   `json:"scope"`
	Hour    int      `json:"hour"`
	Day     int      `json:"day"`
	Wave    int      `json:"wave"`
	Exclude []string `json:"exclude"`
	Auto    bool     `json:"auto"`
}

func (a fleetRule) valid() bool {
	if len(a.Label) > 100 || a.Hour < 0 || a.Hour > 23 || a.Day < -1 || a.Day > 6 || a.Wave < 1 || a.Wave > 100 || len(a.Exclude) > 200 {
		return false
	}
	for _, n := range a.Exclude {
		if !isValidPackageName(n) {
			return false
		}
	}
	return a.Scope == "security" || a.Scope == "regular" || a.Scope == "both" || a.Scope == "off" && !a.Auto
}
func (f Fleet) Change(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	db := f.DB.DB(ctx)
	actor, _ := ctx.Value(middleware.UserIDKey).(string)
	var a struct {
		Kind, Confirm string
		IDs           []string
		Rule          fleetRule
		Due           time.Time
	}
	r.Body = http.MaxBytesReader(w, r.Body, 65536)
	if actor == "" || decodeJSON(r, &a) != nil || a.Confirm != a.Kind || len(a.IDs) == 0 || len(a.IDs) > 500 {
		Error(w, 400, "Confirm a selection of 1–500 targets")
		return
	}
	seen := map[string]bool{}
	for _, id := range a.IDs {
		if !isValidPatchUUID(id) || seen[id] {
			Error(w, 400, "Invalid or duplicate target")
			return
		}
		seen[id] = true
	}
	var n int64
	var err error
	switch a.Kind {
	case "inherit":
		n, err = db.Exec(ctx, "DELETE FROM fleet_rules WHERE host_id=ANY($1::text[])", a.IDs)
	case "group":
		if !a.Rule.valid() || len(a.IDs) != 1 {
			Error(w, 400, "Choose one group and a valid rule")
			return
		}
		b, _ := json.Marshal(a.Rule)
		n, err = db.Exec(ctx, `INSERT INTO fleet_group_rules(group_id,settings,actor) SELECT id,$2::jsonb,$3 FROM host_groups WHERE id=ANY($1::text[]) ON CONFLICT(group_id) DO UPDATE SET settings=excluded.settings,actor=excluded.actor,changed=now()`, a.IDs, b, actor)
	case "clearGroup":
		n, err = db.Exec(ctx, "DELETE FROM fleet_group_rules WHERE group_id=ANY($1::text[])", a.IDs)
	case "policy":
		if !a.Rule.valid() {
			Error(w, 400, "Invalid policy")
			return
		}
		b, _ := json.Marshal(a.Rule)
		n, err = db.Exec(ctx, `INSERT INTO fleet_rules(host_id,settings,actor) SELECT id,$2::jsonb,$3 FROM hosts WHERE id=ANY($1::text[]) ON CONFLICT(host_id) DO UPDATE SET settings=excluded.settings,actor=excluded.actor,changed=now()`, a.IDs, b, actor)
	case "defer":
		n, err = db.Exec(ctx, `INSERT INTO fleet_deferrals(run,until_at,actor) SELECT id,now()+interval '7 days',$2 FROM patch_runs WHERE id=ANY($1::text[]) AND status='pending_approval' ON CONFLICT(run) DO UPDATE SET until_at=excluded.until_at,actor=excluded.actor`, a.IDs, actor)
	case "reject":
		n, err = db.Exec(ctx, `UPDATE patch_runs SET status='cancelled',updated_at=now(),completed_at=now(),approved_by_user_id=$2,error_message='Rejected in Fleet' WHERE id=ANY($1::text[]) AND status='pending_approval'`, a.IDs, actor)
	case "cancel":
		n, err = db.Exec(ctx, `UPDATE fleet_jobs SET state='cancelled',changed=now() WHERE id=ANY($1::text[]) AND state IN ('scheduled','running')`, a.IDs)
	case "roll", "restart":
		if a.Due.Before(time.Now().Add(-time.Minute)) || a.Due.After(time.Now().AddDate(1, 0, 0)) {
			Error(w, 400, "Choose a time within one year")
			return
		}
		var count int
		q := "SELECT count(*) FROM hosts WHERE id=ANY($1::text[])"
		if a.Kind == "roll" {
			q = "SELECT count(DISTINCT host_id) FROM patch_runs WHERE id=ANY($1::text[]) AND status='pending_approval' AND patch_type='patch_package' AND NOT dry_run"
		}
		if db.RawQueryRow(ctx, q, a.IDs).Scan(&count) != nil || count != len(a.IDs) {
			Error(w, 409, "Choose one pending package request per host or refresh targets")
			return
		}
		b, _ := json.Marshal(a.IDs)
		_, err = db.Exec(ctx, "INSERT INTO fleet_jobs(id,actor,kind,targets,due) VALUES($1,$2,$3,$4,$5)", uuid.NewString(), actor, a.Kind, b, a.Due)
		n = int64(count)
	default:
		Error(w, 400, "Unknown operation")
		return
	}
	if err != nil {
		Error(w, 500, "Could not save operation")
		return
	}
	JSON(w, 200, map[string]int64{"changed": n})
}
