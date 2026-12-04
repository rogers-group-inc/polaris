# Business rule 208 — full narrative

<a id="rule-208"></a>

## Rule 208 — A power event is collected at any severity

**The ask (2026-12-04, owner).** "for linux or windows, is someone presses the power button on the server, is there a log made somewhere that the agent can collect?" There is, but most of it is informational: Windows writes Kernel-Power 109, User32 1074 and EventLog 6006 at Information level for a clean shutdown, and only the after-the-fact Kernel-Power 41 / EventLog 6008 for a hard power-off are Critical / Error. Linux's `systemd-logind` writes "Power key pressed" at priority 6 (info). The OS event-log stream's default filter (Error + Critical, journald priority 3) dropped every one of the clean-shutdown entries, and lowering the filter to Info to get them floods the audit log. The owner asked: "can we add error + critical + power events to catch info level power events?"

**Decisions.**

1. **A separate switch beside the level, not a fourth level.** "Error + Critical + power events" read as a new `minLevel` value, but the same exception is just as useful at Warning, so it is a boolean (`powerEvents`) that widens whatever level is chosen. At Info it changes nothing.
2. **A fixed set, not an operator list.** The ask is shutdown / restart / power button; a configurable provider + id list is a second filter language for a handful of ids. The set lives in `utils/osPowerEvents.ts` and the agent's `eventlog.go`, with comments naming each other.
3. **Default on.** It is a few rows per restart, and nothing is collected until the operator turns the stream on (`enabled`, still default off) and sets an asset's Event Log stream to a method. An operator who enabled the stream before this rule gets power events from the next poll; the card's checkbox turns them off.
4. **Widen at the source, re-check at the sink.** The agent filters on the host, so the exception has to reach the host query: on Windows an XPath `(levels) or (Provider[@Name=…] and (EventID=…))`, on Linux the priority spelled out as `PRIORITY=` matches OR-ed (`+`) with `SYSLOG_IDENTIFIER=systemd-logind`, because `-p` would AND with the logind group. The logind group is wider than the set (session lines), so `isPowerEvent` trims it on the agent and again at ingest; the server's existing level re-filter would otherwise drop the entries the agent let through.
5. **Agentless parity.** The SSH / WinRM pollers feed the same sink, so they take the same widening: journalctl gets the same match disjunction, and the WinRM script adds a second `Get-WinEvent` over the System log for the set's informational members only (level 0 / 4 / 5): 41 and 6008 already come with the Level 1–3 query, and a second copy would dedupe into a "(×2)" row.
6. **Marked, not re-namespaced.** A power event keeps its `os_event.<channel>` action so saved Events filters and log flag rules keep working; `details.powerEvent: true` marks it.

**Verified (2026-12-04)** on a Windows 11 workstation: the widened `wevtutil` XPath returns the Level 4 User32 1074, Kernel-Power 109 and EventLog 6005 / 6006 entries alongside the Level 1–2 rows, and the WinRM FilterHashtable returns exactly the informational members. The Linux path is unit-tested only.

**Not covered.** A hard power-off on Linux leaves no entry; it shows only as a previous boot whose journal ends without a shutdown. Detecting that was offered separately and not built. The management controller's (iDRAC / iLO / IPMI) own log of a button press is out of the agent's reach.
