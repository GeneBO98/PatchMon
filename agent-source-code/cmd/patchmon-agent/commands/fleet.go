package commands

import (
	"context"
	"patchmon-agent/internal/client"
	"regexp"
)

type fleetRequest struct {
	ID        string `json:"action_id"`
	Action    string `json:"action"`
	Container string `json:"container"`
}

var fleetID = regexp.MustCompile("^[a-f0-9-]{36}$")
var containerID = regexp.MustCompile("^[a-f0-9]{12,64}$")

func (a fleetRequest) valid() bool {
	return fleetID.MatchString(a.ID) && ((a.Action == "reboot" && a.Container == "") || ((a.Action == "deploy" || a.Action == "rollback") && containerID.MatchString(a.Container)))
}
func handleFleet(ctx context.Context, a fleetRequest) {
	if !a.valid() {
		return
	}
	c := client.New(cfgManager, logger)
	report := func(status string) bool {
		if err := c.FleetResult(a.ID, a.Action, a.Container, status); err != nil {
			logger.Warn("Fleet status rejected or unreachable")
			return false
		}
		return true
	}
	// Claim once before any side effect, including when the WS message is replayed.
	if !report("running") {
		return
	}
	patchUpdateMu.Lock()
	if fleetBusy || agentUpdating || activePatchRuns != 0 {
		patchUpdateMu.Unlock()
		report("busy")
		return
	}
	fleetBusy = true
	patchUpdateMu.Unlock()
	defer func() { patchUpdateMu.Lock(); fleetBusy = false; patchUpdateMu.Unlock() }()
	result := executeFleet(ctx, a)
	report(result)
	if result == "deployed" || result == "rolled-back" {
		go refreshDockerInventory(ctx)
	}
}

var fleetBusy bool
