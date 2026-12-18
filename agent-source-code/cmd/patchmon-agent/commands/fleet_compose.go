package commands

import (
	"regexp"
	"strings"
)

type composeTarget struct{ Project, Service, File string }

var safeComposeName = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]*$")

func deployCompose(id string, targets []composeTarget, trusted func(string) bool, docker func(...string) (string, error)) string {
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
		image, err := compose("config", "--images", t.Service)
		if err != nil || len(strings.Fields(image)) != 1 || strings.Contains(image, "@") {
			return "unsupported"
		}
		old, err := docker("inspect", "--format", "{{.Config.Image}}", current)
		if err != nil || old != image {
			return "unsupported"
		}
		if _, err = compose("pull", t.Service); err != nil {
			return "failed"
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
		expected, err := docker("image", "inspect", "--format", "{{.Id}}", image)
		if err != nil || actual == "" || expected != actual {
			return "unhealthy"
		}
		return "deployed"
	}
	return "not-configured"
}
