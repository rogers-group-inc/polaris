//go:build linux

package collectors

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"os/exec"
	"strconv"
	"time"
)

// readJournaldComm reads journal entries for a program (matched by _COMM) since
// `afterCursor`, returning the new lines + the advanced cursor. On firstRun it
// seeds the cursor at the tail and emits nothing (no historical dump).
// cgo-free — shells out to journalctl (the sdjournal binding needs cgo).
func readJournaldComm(name, afterCursor string, maxLines int, firstRun bool) ([]rawLogLine, string) {
	if _, err := exec.LookPath("journalctl"); err != nil {
		return nil, "" // non-systemd host
	}
	if firstRun {
		return nil, journalTailCursor("_COMM=" + name)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "journalctl",
		"_COMM="+name,
		"--after-cursor="+afterCursor,
		"-o", "json", "--no-pager", "-n", strconv.Itoa(maxLines),
	)
	out, err := cmd.Output()
	if err != nil {
		// Cursor may have aged out (rotation) — reseed at tail so we resume.
		return nil, journalTailCursor("_COMM=" + name)
	}
	return parseJournaldLogLines(out)
}

// readJournaldUnit reads journal entries for a systemd UNIT (journalctl -u
// <unit>) since afterCursor — the service-dimension counterpart of
// readJournaldComm. Unlike it, the first run BACKFILLS the newest
// `backfill` entries rather than seeding at the tail, so a newly monitored
// unit's log panel fills at once. A unit with no
// entries yet returns no cursor, so the next pass backfills again — its
// first line is kept, not swallowed by a tail seed.
func readJournaldUnit(unit, afterCursor string, maxLines, backfill int, firstRun bool) ([]rawLogLine, string) {
	if _, err := exec.LookPath("journalctl"); err != nil {
		return nil, "" // non-systemd host
	}
	args := []string{"-u", unit, "-o", "json", "--no-pager"}
	if firstRun {
		n := maxLines
		if backfill > 0 && n > backfill {
			n = backfill
		}
		args = append(args, "-n", strconv.Itoa(n))
	} else {
		args = append(args, "--after-cursor="+afterCursor, "-n", strconv.Itoa(maxLines))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "journalctl", args...)
	out, err := cmd.Output()
	if err != nil && firstRun {
		return nil, ""
	}
	if err != nil {
		return nil, journalTailCursor("-u", unit) // cursor aged out — reseed at tail
	}
	return parseJournaldLogLines(out)
}

// parseJournaldLogLines parses one-JSON-object-per-line output into rawLogLines
// (oldest-first) + the last entry's __CURSOR.
func parseJournaldLogLines(b []byte) ([]rawLogLine, string) {
	var lines []rawLogLine
	lastCursor := ""
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		raw := sc.Bytes()
		if len(raw) == 0 {
			continue
		}
		var m map[string]json.RawMessage
		if err := json.Unmarshal(raw, &m); err != nil {
			continue
		}
		msg := jsonLineField(m, "MESSAGE")
		if msg == "" {
			continue
		}
		lines = append(lines, rawLogLine{
			Timestamp: realtimeToRFC3339(jsonLineField(m, "__REALTIME_TIMESTAMP")),
			Level:     normalizeLevel(jsonLineField(m, "PRIORITY")),
			Message:   msg,
		})
		if c := jsonLineField(m, "__CURSOR"); c != "" {
			lastCursor = c
		}
	}
	return lines, lastCursor
}
