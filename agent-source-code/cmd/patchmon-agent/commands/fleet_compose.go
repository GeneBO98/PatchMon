package commands

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"regexp"
	"strings"
)

type composeTarget struct{ Project, Service, File string }

var safeComposeName = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$")

func deployCompose(id string, targets []composeTarget, trusted func(string) bool, rollback, checkpoint bool, docker func(...string) (string, error)) string {
	if !containerID.MatchString(id) {
		return "failed"
	}
	for _, t := range targets {
		if !trusted(t.File) || !safeComposeName.MatchString(t.Project) || !safeComposeName.MatchString(t.Service) {
			continue
		}
		compose := func(args ...string) (string, error) {
			return docker(append([]string{"compose", "-p", t.Project, "-f", t.File}, args...)...)
		}
		// Only a single running instance, from a locally authorized Compose project.
		current, err := compose("ps", "-q", t.Service)
		if err != nil || len(current) != 64 || !strings.HasPrefix(current, id) {
			continue
		}
		// Compose may also return images for dependencies. Only accept the named service.
		rendered, err := compose("config", "--format", "json", t.Service)
		var config struct {
			Services map[string]struct{ Image string }
		}
		if err != nil || json.Unmarshal([]byte(rendered), &config) != nil {
			return "unsupported"
		}
		image := config.Services[t.Service].Image
		if len(strings.Fields(image)) != 1 || strings.Contains(image, "@") || strings.HasPrefix(image, "-") {
			return "unsupported"
		}
		old, err := docker("inspect", "--format", "{{.Config.Image}}", current)
		if err != nil || old != image {
			return "unsupported"
		}
		var prior, expected string
		if checkpoint {
			prior, err = docker("inspect", "--format", "{{.Image}}", current)
			if err != nil || !imageHash.MatchString(prior) {
				return "failed"
			}
		}
		if rollback {
			if !checkpoint {
				return "disabled"
			}
			expected, err = docker("image", "inspect", "--format", "{{.Id}}", checkpointTag(t, prior))
			if err != nil || !imageHash.MatchString(expected) || expected == prior {
				return "no-checkpoint"
			}
			file, e := os.CreateTemp("", "fleet-*.json")
			if e != nil {
				return "failed"
			}
			defer os.Remove(file.Name())
			e = json.NewEncoder(file).Encode(map[string]any{"services": map[string]any{t.Service: map[string]string{"image": expected}}})
			if file.Close() != nil || e != nil {
				return "failed"
			}
			compose = func(args ...string) (string, error) {
				return docker(append([]string{"compose", "-p", t.Project, "-f", t.File, "-f", file.Name()}, args...)...)
			}
		} else {
			if _, err = compose("pull", t.Service); err != nil {
				return "failed"
			}
			expected, err = docker("image", "inspect", "--format", "{{.Id}}", image)
			if err != nil || expected == "" {
				return "failed"
			}
			if checkpoint && expected != prior {
				if !imageHash.MatchString(expected) {
					return "failed"
				}
				if _, err = docker("tag", prior, checkpointTag(t, expected)); err != nil {
					return "failed"
				}
			}
		}
		again, err := compose("ps", "-q", t.Service)
		if err != nil || again != current {
			return "busy"
		}
		if _, err = compose("up", "-d", "--no-deps", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "120", t.Service); err != nil {
			return "unhealthy"
		}
		next, err := compose("ps", "-q", t.Service)
		if err != nil || len(next) != 64 {
			return "unhealthy"
		}
		actual, err := docker("inspect", "--format", "{{.Image}}", next)
		if err != nil {
			return "unhealthy"
		}
		if actual == "" || expected != actual {
			return "unhealthy"
		}
		if rollback {
			return "rolled-back"
		}
		return "deployed"
	}
	return "not-configured"
}

var imageHash = regexp.MustCompile("^sha256:[a-f0-9]{64}$")

func checkpointTag(t composeTarget, next string) string {
	return fmt.Sprintf("localhost/patchmon-checkpoint:%x", sha256.Sum256([]byte(t.Project+"\x00"+t.Service+"\x00"+t.File+"\x00"+next)))
}
