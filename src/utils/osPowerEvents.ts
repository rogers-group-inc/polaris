/**
 * src/utils/osPowerEvents.ts — the fixed set of OS "power" event-log entries:
 * shutdown, restart, power button, unexpected power loss.
 *
 * Most of these are informational, below every useful event-log severity
 * filter, so the OS event-log stream lets them through at ANY level when the
 * `agentEventLog.powerEvents` setting is on (rule 208).
 *
 * Windows entries match by provider + event id (System log). Linux entries
 * match by systemd-logind's message text — journald has no stable event id.
 *
 * MUST stay in step with the agent's copy (`isPowerEvent` in
 * agent/internal/collectors/eventlog.go), which applies the same set on the
 * host before anything is sent, and with the agentless queries in
 * agentlessHostService (which ask the host for exactly these).
 */

export const WINDOWS_POWER_EVENT_IDS: Readonly<Record<string, readonly number[]>> = {
  // 41: rebooted without a clean shutdown (PowerButtonTimestamp ≠ 0 = button held)
  // 109: the kernel power manager began a shutdown transition (button pressed)
  "Microsoft-Windows-Kernel-Power": [41, 109],
  // 1074: a shutdown / restart was initiated (by whom, and the reason)
  // 1076: the reason given for an unexpected shutdown
  "User32": [1074, 1076],
  // 6005: event log started (boot); 6006: stopped cleanly; 6008: previous shutdown was unexpected
  "EventLog": [6005, 6006, 6008],
};

const LINUX_POWER_MESSAGE_PREFIXES: readonly string[] = [
  "Power key pressed", // "Power key pressed." / "… short." / "… long."
  "Reboot key pressed",
  "System is powering down",
  "System is rebooting",
  "System is halting",
];

const LOGIND_NAMES = new Set(["systemd-logind", "systemd-logind.service"]);

export interface PowerEventCandidate {
  channel?: string | null;
  provider?: string | null;
  eventId?: number | null;
  message?: string | null;
}

/** True when an OS event-log entry is in the fixed power-event set. Pure. */
export function isPowerEvent(e: PowerEventCandidate): boolean {
  if (e.provider && e.eventId != null) {
    const ids = WINDOWS_POWER_EVENT_IDS[e.provider];
    if (ids && ids.includes(e.eventId)) return true;
  }
  // The agent sends the unit as channel and the identifier as provider; the
  // agentless journalctl reader the other way round — accept either.
  const logind = (e.channel != null && LOGIND_NAMES.has(e.channel)) || (e.provider != null && LOGIND_NAMES.has(e.provider));
  if (!logind) return false;
  const msg = (e.message ?? "").trim();
  return LINUX_POWER_MESSAGE_PREFIXES.some((p) => msg.startsWith(p));
}
