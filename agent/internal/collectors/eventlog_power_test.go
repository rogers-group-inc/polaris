package collectors

import (
	"reflect"
	"strings"
	"testing"
)

func i64(v int64) *int64 { return &v }

func TestIsPowerEventWindows(t *testing.T) {
	yes := []rawEvent{
		{Provider: "Microsoft-Windows-Kernel-Power", EventID: i64(41)},
		{Provider: "Microsoft-Windows-Kernel-Power", EventID: i64(109)},
		{Provider: "User32", EventID: i64(1074)},
		{Provider: "User32", EventID: i64(1076)},
		{Provider: "EventLog", EventID: i64(6005)},
		{Provider: "EventLog", EventID: i64(6006)},
		{Provider: "EventLog", EventID: i64(6008)},
	}
	for _, e := range yes {
		if !isPowerEvent(e) {
			t.Errorf("isPowerEvent(%s %d) = false, want true", e.Provider, *e.EventID)
		}
	}
	no := []rawEvent{
		{Provider: "Microsoft-Windows-Kernel-Power", EventID: i64(42)}, // sleep, not shutdown
		{Provider: "User32", EventID: i64(41)},                         // right id, wrong provider
		{Provider: "Service Control Manager", EventID: i64(7036)},
		{Provider: "EventLog"}, // no id
	}
	for _, e := range no {
		if isPowerEvent(e) {
			t.Errorf("isPowerEvent(%+v) = true, want false", e)
		}
	}
}

func TestIsPowerEventLinux(t *testing.T) {
	for _, msg := range []string{"Power key pressed.", "Power key pressed short.", "Power key pressed long.", "System is powering down.", "System is rebooting.", "Reboot key pressed."} {
		if !isPowerEvent(rawEvent{Channel: "systemd-logind.service", Provider: "systemd-logind", Message: msg}) {
			t.Errorf("logind %q not a power event", msg)
		}
	}
	// A logind session line is not, and nor is the same text from another unit.
	if isPowerEvent(rawEvent{Channel: "systemd-logind.service", Provider: "systemd-logind", Message: "New session 4 of user root."}) {
		t.Error("logind session line counted as a power event")
	}
	if isPowerEvent(rawEvent{Channel: "myapp.service", Provider: "myapp", Message: "System is rebooting"}) {
		t.Error("non-logind text counted as a power event")
	}
}

func TestWinEventPredicate(t *testing.T) {
	if got := winEventPredicate("error", false); got != "Level=1 or Level=2" {
		t.Errorf("power off: %q", got)
	}
	if got := winEventPredicate("info", true); got != "" {
		t.Errorf("info already passes everything: %q", got)
	}
	got := winEventPredicate("error", true)
	for _, want := range []string{
		"(Level=1 or Level=2)",
		"(Provider[@Name='EventLog'] and (EventID=6005 or EventID=6006 or EventID=6008))",
		"(Provider[@Name='Microsoft-Windows-Kernel-Power'] and (EventID=41 or EventID=109))",
		"(Provider[@Name='User32'] and (EventID=1074 or EventID=1076))",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("predicate %q missing %q", got, want)
		}
	}
	if got != winEventPredicate("error", true) {
		t.Error("predicate is not stable across calls")
	}
}

func TestJournalFilterArgs(t *testing.T) {
	if got := journalFilterArgs(3, false); !reflect.DeepEqual(got, []string{"-p", "3"}) {
		t.Errorf("power off: %v", got)
	}
	if got := journalFilterArgs(6, true); !reflect.DeepEqual(got, []string{"-p", "6"}) {
		t.Errorf("info already includes logind: %v", got)
	}
	want := []string{"PRIORITY=0", "PRIORITY=1", "PRIORITY=2", "PRIORITY=3", "+", "SYSLOG_IDENTIFIER=systemd-logind"}
	if got := journalFilterArgs(3, true); !reflect.DeepEqual(got, want) {
		t.Errorf("journalFilterArgs(3, true) = %v, want %v", got, want)
	}
}
