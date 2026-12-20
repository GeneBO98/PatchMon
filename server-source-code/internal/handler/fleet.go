package handler

import (
	"github.com/PatchMon/PatchMon/server-source-code/internal/database"
	"github.com/PatchMon/PatchMon/server-source-code/internal/middleware"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"net/http"
	"sort"
	"strings"
	"time"
)

type Fleet struct {
	Patch *PatchingHandler
	DB    database.DBProvider
}

func (f Fleet) Packages(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := chi.URLParam(r, "id")
	h, ok := loadHost(w, r, f.Patch.hosts, id)
	if !ok {
		return
	}
	if h.PackageManager == nil || *h.PackageManager != "apt" {
		Error(w, 422, "Only APT hosts supported")
		return
	}
	rows, err := f.DB.DB(ctx).Queries.GetHostPackagesForScopedApi(ctx, id)
	if err != nil {
		Error(w, 500, "Inventory unavailable")
		return
	}
	security, regular := []string{}, []string{}
	for _, p := range rows {
		if !p.NeedsUpdate || p.AvailableVersion == nil || *p.AvailableVersion == p.CurrentVersion || !isValidPackageName(p.PkgName) {
			continue
		}
		if p.IsSecurityUpdate {
			security = append(security, p.PkgName)
		} else {
			regular = append(regular, p.PkgName)
		}
	}
	sort.Strings(security)
	sort.Strings(regular)
	JSON(w, 200, map[string]any{"name": h.FriendlyName, "security": security, "regular": regular})
}

const outdated = ` FROM docker_containers c JOIN hosts h ON h.id=c.host_id
 LEFT JOIN docker_image_checks d ON d.host_id=c.host_id AND d.image_id=c.image_id
 WHERE (c.image_stale OR d.status='update_available') AND lower(c.status)='running' `

const runningContainers = " FROM docker_containers c JOIN hosts h ON h.id=c.host_id WHERE lower(c.status)='running' "

func (f Fleet) Images(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	which := outdated
	management := strings.HasSuffix(r.URL.Path, "/management")
	if management || strings.HasSuffix(r.URL.Path, "/rollback") {
		which = runningContainers
	}
	rows, err := f.DB.DB(ctx).Raw(ctx, `SELECT c.id,c.host_id,h.friendly_name,c.name,c.image_name,c.image_tag,coalesce(h.agent_version,''),`+dockerRestriction+","+dockerStack+","+dockerLock+which+" ORDER BY h.friendly_name,c.name")
	if err != nil {
		Error(w, 500, "Docker inventory unavailable")
		return
	}
	defer rows.Close()
	items := []map[string]string{}
	for rows.Next() {
		var id, h, n, c, i, t, version, blocked, stack, locked string
		if rows.Scan(&id, &h, &n, &c, &i, &t, &version, &blocked, &stack, &locked) != nil {
			Error(w, 500, "Invalid inventory")
			return
		}
		if !strings.Contains(version, "-fleet.") {
			blocked = "Requires the Fleet agent on this host and an authorized Compose service."
		}
		if !strings.Contains(version, "-fleet.managed.") && locked == "" {
			locked = "Managed Docker agent required"
		}
		if strings.HasSuffix(r.URL.Path, "/rollback") && stack == "" {
			blocked = "Standalone updates use automatic startup recovery"
		}
		image := i + ":" + t
		if stack == "" && i == "postgres" && t == "latest" {
			image += " (update within current major)"
		}
		items = append(items, map[string]string{"stack": stack, "locked": locked, "blocked": blocked, "id": id, "host": h, "name": n, "container": c, "image": image})
	}
	if rows.Err() != nil {
		Error(w, 500, "Incomplete inventory")
		return
	}
	JSON(w, 200, items)
}

// Only locally verified guest IDs may receive a manual reboot.
func (f Fleet) rebootBlock(r *http.Request, id string) string {
	ctx := r.Context()
	var reason string
	err := f.DB.DB(ctx).RawQueryRow(ctx, `SELECT CASE
 WHEN status <> 'active' THEN 'Host is inactive'
 WHEN coalesce(agent_version,'') NOT LIKE '%-fleet.%' THEN 'Upgrade the agent to enable manual reboots'
 WHEN NOT EXISTS (SELECT 1 FROM fleet_evidence WHERE id='manual-reboot' AND data->'guests' ? hosts.id) THEN 'Protected or unverified host'
 WHEN EXISTS(SELECT 1 FROM patch_runs WHERE host_id=hosts.id AND status IN ('running','queued','validating')) THEN 'Patch operation in progress'
 ELSE '' END FROM hosts WHERE id=$1`, id).Scan(&reason)
	if err != nil {
		return "Cannot verify reboot permissions"
	}
	return reason
}
func (f Fleet) RebootReview(w http.ResponseWriter, r *http.Request) {
	id := chi.URLParam(r, "id")
	h, ok := loadHost(w, r, f.Patch.hosts, id)
	if !ok {
		return
	}
	JSON(w, 200, map[string]any{"name": h.FriendlyName, "blocked": f.rebootBlock(r, id)})
}

func (f Fleet) Dispatch(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Host    string
		Target  string
		Confirm string
		Manual  bool
	}
	ctx := r.Context()
	db := f.DB.DB(ctx)
	action := "reboot"
	if strings.HasSuffix(r.URL.Path, "/deploy") {
		action = "deploy"
	}
	if strings.HasSuffix(r.URL.Path, "/rollback") {
		action = "rollback"
	}
	if decodeJSON(r, &req) != nil || !isValidPatchUUID(req.Host) || req.Confirm != action {
		Error(w, 400, "Explicit confirmation required")
		return
	}
	h, ok := loadHost(w, r, f.Patch.hosts, req.Host)
	if !ok {
		return
	}
	actor, _ := ctx.Value(middleware.UserIDKey).(string)
	if actor == "" || h.Status != "active" {
		Error(w, 409, "Active host and user required")
		return
	}
	if action == "reboot" {
		if !req.Manual || req.Target != "" {
			Error(w, 400, "Refresh and confirm a new manual reboot")
			return
		}
		if reason := f.rebootBlock(r, h.ID); reason != "" {
			Error(w, 409, reason)
			return
		}
	}
	target := ""
	if action == "deploy" || action == "rollback" {
		if h.AgentVersion == nil || !strings.Contains(*h.AgentVersion, "-fleet.") {
			Error(w, 409, "Fleet agent required for Docker actions")
			return
		}
		which := outdated
		if action == "rollback" {
			which = runningContainers + " AND " + dockerStack + "<>'' "
		}
		var restriction string
		if db.RawQueryRow(ctx, "SELECT c.container_id,"+dockerRestriction+which+" AND c.host_id=$1 AND c.id=$2", h.ID, req.Target).Scan(&target, &restriction) != nil || target == "" {
			Error(w, 409, "Refresh Docker inventory")
			return
		}
		if restriction != "" {
			Error(w, 409, restriction)
			return
		}
	}
	var busy bool
	if db.RawQueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM patch_runs WHERE host_id=$1 AND status IN ('running','queued','validating'))", h.ID).Scan(&busy) != nil || busy {
		Error(w, 409, "Check active patch runs")
		return
	}
	id := uuid.NewString()
	_, err := db.Exec(ctx, `UPDATE fleet_actions SET status='unknown',updated_at=now() WHERE host_id=$1 AND ((status='sent' AND created_at<now()-interval '45 seconds') OR (status='running' AND updated_at<now()-interval '12 minutes'))`, h.ID)
	if err != nil {
		Error(w, 500, "Action log unavailable")
		return
	}
	_, err = db.Exec(ctx, "INSERT INTO fleet_actions(id,host_id,actor,action,target,status) VALUES($1,$2,$3,$4,$5,'sent')", id, h.ID, actor, action, target)
	if err != nil {
		Error(w, 409, "Host busy or action log unavailable")
		return
	}
	if f.Patch.registry == nil || f.Patch.registry.SendJSON(h.ApiID, map[string]string{"type": "fleet_action", "action_id": id, "action": action, "container": target}) != nil {
		_, _ = db.Exec(ctx, "UPDATE fleet_actions SET status='offline' WHERE id=$1 AND status='sent'", id)
		Error(w, 409, "Agent unavailable")
		return
	}
	JSON(w, 202, map[string]string{"id": id})
}

func (f Fleet) Result(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	h, ok := f.Patch.authenticateAgent(w, r)
	if !ok {
		return
	}
	var a struct{ Status, Action, Container string }
	if decodeJSON(r, &a) != nil {
		Error(w, 400, "Invalid result")
		return
	}
	from := "running"
	switch a.Status {
	case "running":
		from = "sent"
	case "failed", "disabled", "busy", "unsupported":
	case "reboot-requested":
		if a.Action != "reboot" {
			Error(w, 400, "Invalid action")
			return
		}
	case "rolled-back", "no-checkpoint", "deployed", "not-configured", "unhealthy":
		if a.Action != "deploy" && a.Action != "rollback" {
			Error(w, 400, "Invalid action")
			return
		}
	default:
		Error(w, 400, "Invalid status")
		return
	}
	n, err := f.DB.DB(ctx).Exec(ctx, `UPDATE fleet_actions SET status=$1,updated_at=now() WHERE id=$2 AND host_id=$3 AND status=$4 AND action=$5 AND target=$6 AND (status!='sent' OR created_at>now()-interval '45 seconds')`, a.Status, chi.URLParam(r, "id"), h.ID, from, a.Action, a.Container)
	if err != nil || n != 1 {
		Error(w, 409, "Unknown or expired action")
		return
	}
	JSON(w, 200, map[string]bool{"ok": true})
}

func (f Fleet) Status(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var status string
	var updated time.Time
	if f.DB.DB(ctx).RawQueryRow(ctx, "SELECT status,updated_at FROM fleet_actions WHERE id=$1 AND actor=$2", chi.URLParam(r, "id"), ctx.Value(middleware.UserIDKey)).Scan(&status, &updated) != nil {
		Error(w, 404, "Action unavailable")
		return
	}
	if status == "sent" && time.Since(updated) > 45*time.Second || status == "running" && time.Since(updated) > 12*time.Minute {
		status = "unknown"
	}
	JSON(w, 200, map[string]string{"status": status})
}
