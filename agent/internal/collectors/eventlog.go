// eventlog.go — OS event-log collector (cross-platform shell + pure helpers).
//
// Reads NEW host event-log entries since a persisted per-channel cursor and
// returns them as transport.EventLogSample rows for the server to curate into
// the audit Event table. Platform readers live in eventlog_windows.go
// (wevtutil) / eventlog_linux.go (journalctl); darwin + other are stubs.
//
// First run seeds the cursor at "now" so we never dump the entire historical
// log — only entries that arrive after the agent starts collecting are shipped.
// The cursor is local-only state (eventlog-cursors.json next to agent.conf),
// never sent on the wire.
package collectors

import (
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/polaris/agent/internal/transport"
)

// EventLogFilter is resolved from the server /config eventLog block + defaults
// and passed into the per-OS reader so platform code stays filter-aware.
type EventLogFilter struct {
	MinLevel         string   // "critical" | "error" | "warning" | "info"
	Channels         []string // Windows channel names; ignored on Linux
	LinuxMinPriority int      // journald priority ceiling (0 emerg .. 7 debug)
	MaxPerPush       int      // cap on emitted rows; default applied if <= 0
	// PowerEvents also collects the fixed power-event set (shutdown, restart,
	// power button - isPowerEvent) at ANY level, past MinLevel and
	// LinuxMinPriority. Rule 208.
	PowerEvents bool
}

// rawEvent is the per-OS reader's output before filter/dedupe/cap. Platform
// files populate these; eventlog.go runs the shared post-processing.
type rawEvent struct {
	Timestamp string
	Channel   string
	Provider  string
	EventID   *int64
	Level     string // normalized via normalizeLevel
	Message   string
}

const defaultMaxPerPush = 100

// cursorPath is the per-channel cursor map (load/save + codec in
// cursorstate.go). Missing/corrupt file → every channel first-run-seeds at "now".
func cursorPath(stateDir string) string {
	return filepath.Join(stateDir, "eventlog-cursors.json")
}

// normalizeLevel maps OS-native level strings/integers to the wire vocabulary
// the server expects: "critical" | "error" | "warning" | "info". Accepts both
// Windows rendered level names and journald numeric priorities (as strings).
func normalizeLevel(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "critical", "crit", "0", "emerg", "emergency", "2", "alert":
		// Windows Level 1 = Critical; journald 0 emerg / 1 alert / 2 crit.
		return "critical"
	case "3", "error", "err":
		return "error"
	case "4", "warning", "warn":
		return "warning"
	default:
		// Windows Level 0 (LogAlways) / 4 (Information) / 5 (Verbose);
		// journald 5 notice / 6 info / 7 debug; anything unknown.
		return "info"
	}
}

// winLevelName maps a Windows event Level number (the System/Level element) to
// its name. The number cannot go to normalizeLevel as-is: bare digits there are
// journald priorities, where 2 is crit and 4 is warning — but Windows 2 is
// Error, 3 Warning and 4 Information, so every level would read one step too
// severe. 0 (LogAlways), 5 (Verbose) and anything unknown are informational.
// Pure.
func winLevelName(n string) string {
	switch strings.TrimSpace(n) {
	case "1":
		return "critical"
	case "2":
		return "error"
	case "3":
		return "warning"
	default:
		return "info"
	}
}

// winPowerEventIDs / linuxPowerMessagePrefixes are the fixed power-event set.
// MUST stay in step with src/utils/osPowerEvents.ts on the server, which
// re-checks every entry at ingest. Windows: provider + event id in the System
// log. Linux: systemd-logind's message text (journald has no stable event id).
var winPowerEventIDs = map[string][]int64{
	// 41 rebooted without a clean shutdown (PowerButtonTimestamp != 0 = button held);
	// 109 the kernel power manager began a shutdown transition (button pressed)
	"Microsoft-Windows-Kernel-Power": {41, 109},
	// 1074 a shutdown / restart was initiated; 1076 reason for an unexpected shutdown
	"User32": {1074, 1076},
	// 6005 event log started (boot); 6006 stopped cleanly; 6008 previous shutdown unexpected
	"EventLog": {6005, 6006, 6008},
}

var linuxPowerMessagePrefixes = []string{
	"Power key pressed", // "Power key pressed." / "... short." / "... long."
	"Reboot key pressed",
	"System is powering down",
	"System is rebooting",
	"System is halting",
}

// isPowerEvent reports whether an entry is in the fixed power-event set. The
// Linux reader puts the unit in Channel and the identifier in Provider; either
// naming logind counts. Pure.
func isPowerEvent(e rawEvent) bool {
	if e.EventID != nil {
		for _, id := range winPowerEventIDs[e.Provider] {
			if id == *e.EventID {
				return true
			}
		}
	}
	logind := func(s string) bool { return s == "systemd-logind" || s == "systemd-logind.service" }
	if !logind(e.Channel) && !logind(e.Provider) {
		return false
	}
	msg := strings.TrimSpace(e.Message)
	for _, p := range linuxPowerMessagePrefixes {
		if strings.HasPrefix(msg, p) {
			return true
		}
	}
	return false
}

// winLevelPredicate builds the XPath System-level predicate for a min severity.
// Empty string = no level filter (info and up). Windows levels: 1 Critical,
// 2 Error, 3 Warning, 4 Information.
func winLevelPredicate(minLevel string) string {
	switch minLevel {
	case "critical":
		return "Level=1"
	case "warning":
		return "Level=1 or Level=2 or Level=3"
	case "info":
		return ""
	default: // "error"
		return "Level=1 or Level=2"
	}
}

// winEventPredicate is the level predicate, widened by the fixed power-event
// set (rule 208) when powerEvents is on: "(levels) or (provider and ids)" for
// each power provider. With no level filter (info) everything already passes,
// so it stays empty. Pure.
func winEventPredicate(minLevel string, powerEvents bool) string {
	pred := winLevelPredicate(minLevel)
	if pred == "" || !powerEvents {
		return pred
	}
	providers := make([]string, 0, len(winPowerEventIDs))
	for p := range winPowerEventIDs {
		providers = append(providers, p)
	}
	sort.Strings(providers) // map order is random; keep the query stable
	parts := []string{"(" + pred + ")"}
	for _, p := range providers {
		ids := make([]string, 0, len(winPowerEventIDs[p]))
		for _, id := range winPowerEventIDs[p] {
			ids = append(ids, "EventID="+strconv.FormatInt(id, 10))
		}
		parts = append(parts, "(Provider[@Name='"+p+"'] and ("+strings.Join(ids, " or ")+"))")
	}
	return strings.Join(parts, " or ")
}

// journalFilterArgs is the priority filter, widened by systemd-logind's
// entries (rule 208) when powerEvents is on. journalctl ORs repeated matches on
// one field and "+" ORs two groups, but -p would AND with the logind group, so
// the priorities are spelled out as matches instead. The logind group is wider
// than the power set (session lines too); EventLogOnce's isPowerEvent trims it.
// Pure.
func journalFilterArgs(prio int, powerEvents bool) []string {
	if !powerEvents || prio >= 6 {
		// At info (6) and below logind's power lines already pass -p.
		return []string{"-p", strconv.Itoa(prio)}
	}
	args := make([]string, 0, prio+3)
	for p := 0; p <= prio; p++ {
		args = append(args, "PRIORITY="+strconv.Itoa(p))
	}
	return append(args, "+", "SYSLOG_IDENTIFIER=systemd-logind")
}

var levelRank = map[string]int{"info": 0, "warning": 1, "error": 2, "critical": 3}

// meetsMinLevel reports whether `level` is at least `min` in severity. Pure.
func meetsMinLevel(level, min string) bool {
	return levelRank[level] >= levelRank[min]
}

// dedupeEvents collapses identical (channel, eventId, level, message) entries
// into one carrying a Count, preserving first-seen order + earliest timestamp.
// Pure — the highest-value test target.
func dedupeEvents(events []rawEvent) []*transport.EventLogSample {
	type acc struct {
		sample *transport.EventLogSample
	}
	order := make([]string, 0, len(events))
	byKey := make(map[string]*transport.EventLogSample, len(events))
	for i := range events {
		e := events[i]
		idPart := ""
		if e.EventID != nil {
			idPart = itoa64(*e.EventID)
		}
		key := e.Channel + "\x00" + idPart + "\x00" + e.Level + "\x00" + e.Message
		if s, ok := byKey[key]; ok {
			s.Count++
			continue
		}
		s := &transport.EventLogSample{
			Timestamp: e.Timestamp,
			Channel:   e.Channel,
			Level:     e.Level,
			Message:   e.Message,
			Count:     1,
		}
		if e.Provider != "" {
			p := e.Provider
			s.Provider = &p
		}
		if e.EventID != nil {
			id := *e.EventID
			s.EventID = &id
		}
		byKey[key] = s
		order = append(order, key)
	}
	out := make([]*transport.EventLogSample, 0, len(order))
	for _, k := range order {
		out = append(out, byKey[k])
	}
	return out
}

// capEvents trims to at most max rows. Keeps the OLDEST max (the slice is in
// read order, oldest first) so the cursor advances monotonically and the next
// poll catches the remainder rather than permanently skipping a noisy burst.
func capEvents(samples []*transport.EventLogSample, max int) []*transport.EventLogSample {
	if max <= 0 {
		max = defaultMaxPerPush
	}
	if len(samples) <= max {
		return samples
	}
	return samples[:max]
}

// itoa64 avoids pulling strconv into the dedupe hot path's key building for a
// single use; trivial base-10.
func itoa64(v int64) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}

// EventLogOnce is the stream entry point (matches the XxxOnce convention). It
// loads cursors, reads new entries per the platform reader, persists the
// advanced cursors, then runs the shared filter → dedupe → cap pipeline.
// Returns nil on an unsupported platform or any reader error (best-effort, like
// the other collectors).
func EventLogOnce(stateDir string, filter EventLogFilter) []*transport.EventLogSample {
	cursors := loadCursorFile(cursorPath(stateDir))
	events, newCursors, err := readPlatformEvents(cursors, filter)
	// Persist whatever cursor progress the reader made even if it also
	// returned an error mid-stream — avoids re-reading the same entries.
	if newCursors != nil {
		_ = saveCursorFile(cursorPath(stateDir), newCursors)
	}
	if err != nil || len(events) == 0 {
		return nil
	}
	min := filter.MinLevel
	if min == "" {
		min = "error"
	}
	filtered := events[:0]
	for _, e := range events {
		e.Level = normalizeLevel(e.Level)
		if meetsMinLevel(e.Level, min) || (filter.PowerEvents && isPowerEvent(e)) {
			filtered = append(filtered, e)
		}
	}
	deduped := dedupeEvents(filtered)
	// Stable order by timestamp so the cap keeps the oldest deterministically.
	sort.SliceStable(deduped, func(i, j int) bool { return deduped[i].Timestamp < deduped[j].Timestamp })
	return capEvents(deduped, filter.MaxPerPush)
}
