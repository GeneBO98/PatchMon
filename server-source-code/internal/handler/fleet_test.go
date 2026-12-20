package handler

import (
	"context"
	"github.com/PatchMon/PatchMon/server-source-code/internal/agentregistry"
	"github.com/PatchMon/PatchMon/server-source-code/internal/config"
	"github.com/PatchMon/PatchMon/server-source-code/internal/database"
	"github.com/PatchMon/PatchMon/server-source-code/internal/middleware"
	"github.com/PatchMon/PatchMon/server-source-code/internal/migrate"
	"github.com/PatchMon/PatchMon/server-source-code/internal/store"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// Only use a disposable, empty database. No real agent is connected.
func TestFleetRoundTrip(t *testing.T) {
	url := os.Getenv("FLEET_DISPOSABLE_DB")
	if url == "" {
		t.Skip("set FLEET_DISPOSABLE_DB to a disposable database")
	}
	ctx := context.Background()
	d, err := database.NewFromURL(ctx, url, 3, 0, &config.Config{DBConnectTimeout: 5})
	if err != nil {
		t.Fatal(err)
	}
	defer d.Close()
	var count int
	if err = d.RawQueryRow(ctx, "SELECT count(*) FROM pg_tables WHERE schemaname='public'").Scan(&count); err != nil || count != 0 {
		t.Fatal("empty database required")
	}
	if err = migrate.Run(url, slog.Default()); err != nil {
		t.Fatal(err)
	}
	id := uuid.NewString()
	key := uuid.NewString()
	if _, err = d.Exec(ctx, `INSERT INTO hosts(id,friendly_name,os_type,os_version,api_id,api_key,package_manager,updated_at) VALUES($1,'sandbox','linux','test','sandbox',$2,'apt',now())`, id, key); err != nil {
		t.Fatal(err)
	}
	if _, err = d.Exec(ctx, `INSERT INTO packages(id,name,updated_at) VALUES ('test','sandbox-security',now());`); err != nil {
		t.Fatal(err)
	}
	if _, err = d.Exec(ctx, `INSERT INTO host_packages(id,host_id,package_id,current_version,available_version,needs_update,is_security_update) VALUES ('test',$1,'test','1','2',true,true)`, id); err != nil {
		t.Fatal(err)
	}
	reg := agentregistry.New()
	connCh := make(chan *websocket.Conn, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		up := websocket.Upgrader{}
		c, e := up.Upgrade(w, r, nil)
		if e == nil {
			connCh <- c
		}
	}))
	defer srv.Close()
	sock, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer sock.Close()
	peer := <-connCh
	defer peer.Close()
	reg.SetConnection("sandbox", peer)
	f := Fleet{Patch: &PatchingHandler{hosts: store.NewHostsStore(d), registry: reg}, DB: d}
	router := chi.NewRouter()
	router.Post("/reboot", f.Dispatch)
	router.Get("/reboot/{id}", f.RebootReview)
	router.Post("/{id}/result", f.Result)
	router.Get("/{id}/status", f.Status)
	router.Get("/{id}/packages", f.Packages)
	router.Get("/images", f.Images)
	call := func(method, path, body string, code int) string {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body)).WithContext(context.WithValue(ctx, middleware.UserIDKey, "operator"))
		req.Header.Set("X-API-ID", "sandbox")
		req.Header.Set("X-API-KEY", key)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, req)
		if w.Code != code {
			t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	if !strings.Contains(call("GET", "/"+id+"/packages", "", 200), "sandbox-security") {
		t.Fatal("missing inventory")
	}
	call("GET", "/images", "", 200)
	call("POST", "/reboot", "{}", 400)
	body := `{"host":"` + id + `","confirm":"reboot"}`
	call("POST", "/reboot", body, 400)
	body = `{"host":"` + id + `","confirm":"reboot","manual":true}`
	call("POST", "/reboot", body, 409)
	if _, err = d.Exec(ctx, "UPDATE hosts SET agent_version='2.1.9-fleet.test' WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	call("POST", "/reboot", body, 409)
	if _, err = d.Exec(ctx, `INSERT INTO fleet_evidence(id,data) VALUES ('manual-reboot',jsonb_build_object('guests',jsonb_build_array($1::text)))`, id); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(call("GET", "/reboot/"+id, "", 200), `"blocked":""`) {
		t.Fatal("guest not eligible")
	}
	call("POST", "/reboot", body, 202)
	call("POST", "/reboot", body, 409)
	var msg map[string]string
	_ = sock.SetReadDeadline(time.Now().Add(time.Second))
	if err = sock.ReadJSON(&msg); err != nil || msg["action"] != "reboot" {
		t.Fatalf("dispatch %v", err)
	}
	path := "/" + msg["action_id"]
	claim := `{"status":"running","action":"reboot"}`
	call("POST", path+"/result", claim, 200)
	call("POST", path+"/result", claim, 409)
	call("POST", path+"/result", `{"status":"reboot-requested","action":"reboot"}`, 200)
	if !strings.Contains(call("GET", path+"/status", "", 200), "reboot-requested") {
		t.Fatal("wrong outcome")
	}
}
