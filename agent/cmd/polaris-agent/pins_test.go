package main

import (
	"testing"

	"github.com/polaris/agent/internal/config"
	"github.com/polaris/agent/internal/transport"
)

// applyServerPins exits the process when the set changes, so only its no-op
// paths can run in-process. They are the ones that matter for the server's
// refresh-config-on-connect push: an agent that already holds the set must
// not restart every time it reconnects.

func TestApplyServerPins_UnchangedSetIsANoOp(t *testing.T) {
	cfg := &config.Config{CertFingerprints: []string{"sha256:aa", "sha256:bb"}}
	applyServerPins(cfg, &transport.ConfigResponse{CertFingerprints: []string{"SHA256:AA", "sha256:bb"}}, "test")
	if got := cfg.Pins(); len(got) != 2 || got[0] != "sha256:aa" || got[1] != "sha256:bb" {
		t.Fatalf("pins changed on an unchanged set: %v", got)
	}
}

func TestApplyServerPins_EmptyOrNilResponseKeepsPins(t *testing.T) {
	cfg := &config.Config{CertFingerprints: []string{"sha256:aa"}}
	applyServerPins(cfg, nil, "test")
	applyServerPins(cfg, &transport.ConfigResponse{}, "test")
	if got := cfg.Pins(); len(got) != 1 || got[0] != "sha256:aa" {
		t.Fatalf("pins changed on an empty response: %v", got)
	}
}
