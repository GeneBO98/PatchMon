//go:build !linux

package commands

import "context"

func executeFleet(context.Context, fleetRequest) string { return "unsupported" }
