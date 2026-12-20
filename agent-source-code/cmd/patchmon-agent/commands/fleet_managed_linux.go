package commands

import (
	"context"
	_ "embed"
	"encoding/json"
	"os/exec"
	"strings"
)

//go:embed standalone.py
var standaloneScript string

func managedTarget(ctx context.Context, id string, docker func(...string) (string, error)) (composeTarget, string) {
	raw, err := docker("inspect", "--format", "{{json .Config.Labels}}", id)
	var labels map[string]string
	if err != nil || json.Unmarshal([]byte(raw), &labels) != nil {
		return composeTarget{}, "failed"
	}
	t := composeTarget{labels["com.docker.compose.project"], labels["com.docker.compose.service"], labels["com.docker.compose.project.config_files"]}
	if t.Project == "" {
		out, err := exec.CommandContext(ctx, "python3", "-I", "-c", standaloneScript, id, "deploy").Output()
		if err != nil {
			return t, "failed"
		}
		return t, strings.TrimSpace(string(out))
	}
	if !trustedFile(t.File) || !safeComposeName.MatchString(t.Project) || !safeComposeName.MatchString(t.Service) {
		return t, "not-configured"
	}
	hash, err := docker("compose", "-p", t.Project, "-f", t.File, "config", "--hash", t.Service)
	fields := strings.Fields(hash)
	if err != nil || len(fields) != 2 || fields[0] != t.Service || fields[1] != labels["com.docker.compose.config-hash"] {
		return t, "unsupported"
	}
	return t, ""
}
