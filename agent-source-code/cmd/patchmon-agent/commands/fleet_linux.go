package commands

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"

	"strings"
	"syscall"
	"time"
)

type fleetPolicy struct {
	ManagedDocker bool
	Reboot        bool
	Rollback      bool
	Compose       []composeTarget
}

func trustedFile(path string) bool {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return false
	}
	for p := path; ; p = filepath.Dir(p) {
		st, err := os.Lstat(p)
		if err != nil || st.Sys().(*syscall.Stat_t).Uid != 0 || st.Mode()&0022 != 0 || st.Mode()&os.ModeSymlink != 0 || (p == path && !st.Mode().IsRegular()) {
			return false
		}
		if p == "/" {
			return true
		}
	}
}
func executeFleet(parent context.Context, a fleetRequest) string {
	const path = "/etc/patchmon/fleet.json"
	if !trustedFile(path) {
		return "disabled"
	}
	raw, err := os.ReadFile(path)
	var cfg fleetPolicy
	if err != nil || json.Unmarshal(raw, &cfg) != nil {
		return "disabled"
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Minute)
	defer cancel()
	if a.Action == "reboot" {
		if !cfg.Reboot {
			return "disabled"
		}
		if exec.CommandContext(ctx, "systemctl", "--no-block", "reboot").Run() != nil {
			return "failed"
		}
		return "reboot-requested"
	}
	if a.Action == "rollback" && !cfg.Rollback {
		return "disabled"
	}
	docker := func(args ...string) (string, error) {
		out, err := exec.CommandContext(ctx, "docker", args...).Output()
		return strings.TrimSpace(string(out)), err
	}
	result := deployCompose(a.Container, cfg.Compose, trustedFile, a.Action == "rollback", cfg.Rollback, docker)
	if result != "not-configured" || !cfg.ManagedDocker || a.Action != "deploy" || !containerID.MatchString(a.Container) {
		return result
	}
	t, status := managedTarget(ctx, a.Container, docker)
	if status != "" {
		return status
	}
	return deployCompose(a.Container, []composeTarget{t}, trustedFile, false, cfg.Rollback, docker)
}
