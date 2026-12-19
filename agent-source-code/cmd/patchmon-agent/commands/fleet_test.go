package commands

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestFleetWire(t *testing.T) {
	var msg struct{ fleetRequest }
	if err := json.Unmarshal([]byte(`{"type":"fleet_action","action_id":"12345678-1234-1234-1234-123456789012","action":"reboot"}`), &msg); err != nil || !msg.valid() {
		t.Fatal("request not decoded")
	}
	msg.Container = "123456789abc"
	if msg.valid() {
		t.Fatal("unexpected reboot target")
	}
	msg.Action = "deploy"
	if !msg.valid() {
		t.Fatal("bad deploy")
	}
	msg.Container = "--help"
	if msg.valid() {
		t.Fatal("accepted invalid container")
	}
}

func TestFleetCompose(t *testing.T) {
	id := strings.Repeat("a", 64)
	target := []composeTarget{{"lab", "web", "/opt/lab/compose.yaml"}}
	for _, tc := range []struct{ mode, want string }{
		{"ok", "deployed"}, {"untrusted", "not-configured"}, {"wrong", "not-configured"}, {"pull error", "failed"}, {"stale", "busy"}, {"bad health", "unhealthy"}, {"other image", "unsupported"},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			pulled, started := false, false
			fake := func(args ...string) (string, error) {
				cmd := strings.Join(args, " ")
				switch {
				case strings.HasSuffix(cmd, "ps -q web"):
					if tc.mode == "wrong" || tc.mode == "stale" && pulled {
						return strings.Repeat("b", 64), nil
					}
					return id, nil
				case strings.Contains(cmd, "config --format json web"):
					return `{"services":{"db":{"image":"db:latest"},"web":{"image":"example:latest"}}}`, nil
				case strings.Contains(cmd, "Config.Image"):
					if tc.mode == "other image" {
						return "unrelated", nil
					}
					return "example:latest", nil
				case strings.HasSuffix(cmd, "pull web"):
					pulled = true
					if tc.mode == "pull error" {
						return "", errors.New("offline")
					}
					return "", nil
				case strings.Contains(cmd, "up -d --no-deps --no-build --pull never --wait --wait-timeout 120 web"):
					if !pulled {
						t.Fatal("started without pull")
					}
					started = true
					if tc.mode == "bad health" {
						return "", errors.New("unhealthy")
					}
					return "", nil
				case strings.Contains(cmd, "inspect"):
					return "sha256:abc", nil
				default:
					t.Fatal(cmd)
					return "", nil
				}
			}
			if got := deployCompose(id, target, func(string) bool { return tc.mode != "untrusted" }, false, false, fake); got != tc.want {
				t.Fatal(got)
			}
			if started != (tc.mode == "ok" || tc.mode == "bad health") {
				t.Fatal("unexpected change")
			}
		})
	}
}

func TestCheckpoint(t *testing.T) {
	service := composeTarget{"demo", "web", "/opt/demo.yaml"}
	id := strings.Repeat("a", 64)
	old := "sha256:" + strings.Repeat("b", 64)
	next := "sha256:" + strings.Repeat("c", 64)
	var tag string
	var upgraded, reverse bool
	docker := func(args ...string) (string, error) {
		cmd := strings.Join(args, " ")
		switch {
		case strings.HasSuffix(cmd, "ps -q web"):
			return id, nil
		case strings.Contains(cmd, "config --format json web"):
			return `{"services":{"web":{"image":"demo:latest"}}}`, nil
		case strings.Contains(cmd, "Config.Image"):
			return "demo:latest", nil
		case args[0] == "tag":
			if args[1] != old {
				t.Fatal("wrong image")
			}
			tag = args[2]
			return "", nil
		case args[0] == "image":
			if args[len(args)-1] == "demo:latest" {
				return next, nil
			}
			if tag == "" || tag != args[len(args)-1] {
				return "", errors.New("missing")
			}
			return old, nil
		case strings.Contains(cmd, "{{.Image}}"):
			if upgraded {
				return next, nil
			}
			return old, nil
		case strings.Contains(cmd, "pull web"):
			return "", nil
		case strings.Contains(cmd, "up -d"):
			if reverse && strings.Count(cmd, " -f ") != 2 {
				t.Fatal("missing rollback override")
			}
			upgraded = !reverse
			return "", nil
		}
		t.Fatal(cmd)
		return "", nil
	}
	call := func() string {
		return deployCompose(id, []composeTarget{service}, func(string) bool { return true }, reverse, true, docker)
	}
	if call() != "deployed" || tag == "" {
		t.Fatal("missing checkpoint")
	}
	reverse = true
	if call() != "rolled-back" || upgraded {
		t.Fatal("rollback failed")
	}
	if call() != "no-checkpoint" {
		t.Fatal("stale checkpoint reused")
	}
}
