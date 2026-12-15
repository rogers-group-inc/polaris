/**
 * src/utils/notificationTemplate.ts
 *
 * Shared variable-token vocabulary + renderer for notification templating:
 * the in-app messageTemplate, rule-level email composition (subject / text /
 * HTML bodies), and escalation-tier overrides all render through here so the
 * token vocabulary lives in exactly one place. Syntax is single-brace
 * `{token}` (consistent with the original messageTemplate tokens — NOT
 * `{{ }}`). Unknown tokens are left literal so a typo stays visible in the
 * delivered message instead of silently vanishing.
 *
 * The engine snapshots the built context onto Notification.templateCtx at
 * fire time (when the rule has emailComposition/escalation), so escalation
 * emails render at T+delay with the exact fire-time values even if the asset
 * has since been deleted.
 */

import { severityCss } from "./severityStyle.js";
import { assetOpenPath } from "./assetOpenLink.js";
import { daysUntilFull } from "./linearTrend.js";
import type { ForecastLevel } from "../services/notificationTypes.js";
import { publicBaseUrl } from "./publicUrl.js";

/** A severity as a level's name — "serious" → "Serious". */
function levelName(severity: string): string {
  return severity ? severity.charAt(0).toUpperCase() + severity.slice(1) : "";
}

/**
 * The level a memory forecast alert counts down to and how far off it is: the
 * level at the alert's own severity (the engine placed the reading so that IS
 * the next unreached level), else the lowest unreached one. Days are whole,
 * "<1" when under a day. Null without a growing trend or a level to name.
 */
export function forecastCountdown(
  f: { usedPct: number; slopePerDay: number; levels: ForecastLevel[] },
  severity: string,
): { level: string; days: string; target: string; summary: string } | null {
  const sorted = [...f.levels].sort((a, b) => a.threshold - b.threshold);
  const level = sorted.find((l) => l.severity === severity)
    ?? sorted.find((l) => (l.strict ? !(f.usedPct > l.threshold) : !(f.usedPct >= l.threshold)));
  if (!level) return null;
  const d = daysUntilFull({ slopePerDay: f.slopePerDay, currentUsed: f.usedPct, totalBytes: level.threshold });
  if (d == null) return null;
  const whole = Math.round(d);
  const days = whole < 1 && d > 0 ? "<1" : String(whole);
  const name = levelName(level.severity);
  const target = `${level.threshold} %`;
  const slope = Math.round(f.slopePerDay * 100) / 100;
  return {
    level: name,
    days,
    target,
    summary: `Days until ${name}: ${days} — memory is ${Math.round(f.usedPct * 10) / 10} % and growing ${slope} %/day toward ${name} at ${target}`,
  };
}

/**
 * Where the automation wizard's variable list files a token, in the order the
 * list shows them. Presentation only — rendering never reads it.
 */
export const TEMPLATE_VARIABLE_SECTIONS = [
  { key: "alert", label: "Alert" },
  { key: "component", label: "Component" },
  { key: "device", label: "Device" },
  { key: "charts", label: "Charts & diagnostics" },
  { key: "interface", label: "Interface" },
  { key: "event", label: "Audit event" },
  { key: "dependency", label: "Dependency down" },
  { key: "time", label: "Time & links" },
  { key: "rule", label: "Automation" },
  { key: "escalation", label: "Reminders & escalation" },
  { key: "email", label: "Email furniture" },
] as const;
type TemplateVariableSection = (typeof TEMPLATE_VARIABLE_SECTIONS)[number]["key"];

/**
 * Which triggers can give a token a value — answered per trigger by
 * notificationEngine.applicableTemplateTokens. Absent = every trigger.
 *   device      there is a device (not a Polaris-host trigger)
 *   metric      one metric, field or change type (not composite, not event)
 *   threshold   a threshold or state comparison (asset/host metric, asset state)
 *   component   the reading is per component (interface, sensor, mount, core…)
 *   composite   a multiple-conditions trigger
 *   event       an audit-event or change-detection trigger
 *   chart       the chart this token draws survives the trigger's scope swaps
 *   interface   the trigger is about an interface
 *   processes   a CPU or memory trigger
 *   dependency  a down automation that alerts while dependency-down (rule 78)
 *   forecast    a forecast that counts down to a level (memory forecast)
 */
export type TemplateVariableScope =
  | "device" | "metric" | "threshold" | "component" | "composite"
  | "event" | "chart" | "interface" | "processes" | "dependency" | "path" | "forecast";

/**
 * When a token is filled. Absent = at fire time, so the wizard's example can
 * show it. The rest are filled later and the example can only describe them:
 *   delivery    when the email is built (charts, recipients, the ack link)
 *   escalation  only on an escalation send
 *   reminder    only on a reminder
 *   update      only on a grouped alert's [UPDATED] send
 */
type TemplateVariableSentOn = "delivery" | "escalation" | "reminder" | "update";

export interface TemplateVariable {
  token: string;
  label: string;
  description: string;
  group: "notification" | "rule" | "asset" | "escalation";
  section: TemplateVariableSection;
  appliesTo?: TemplateVariableScope;
  sentOn?: TemplateVariableSentOn;
}

type Placement = Pick<TemplateVariable, "section" | "appliesTo" | "sentOn">;

/** Section / trigger scope / send time per token. Every catalogued token has
 *  exactly one entry (tests/unit/notificationTemplate.test.ts holds the two
 *  lists together). */
const PLACEMENT: Record<string, Placement> = {
  "{trigger.summary}": { section: "alert" },
  "{message}": { section: "alert" },
  "{metric.label}": { section: "alert", appliesTo: "metric" },
  "{value.display}": { section: "alert", appliesTo: "threshold" },
  "{threshold.display}": { section: "alert", appliesTo: "threshold" },
  "{metric}": { section: "alert" },
  "{value}": { section: "alert" },
  "{threshold}": { section: "alert", appliesTo: "threshold" },
  "{conditions}": { section: "alert", appliesTo: "composite" },
  "{forecast.level}": { section: "alert", appliesTo: "forecast" },
  "{forecast.days}": { section: "alert", appliesTo: "forecast" },
  "{forecast.target}": { section: "alert", appliesTo: "forecast" },
  "{severity}": { section: "alert" },
  "{severity.upper}": { section: "alert" },
  "{severity.color}": { section: "alert" },
  "{alert.change}": { section: "alert", appliesTo: "component", sentOn: "update" },
  "{dimension}": { section: "component", appliesTo: "component" },
  "{dimension.label}": { section: "component", appliesTo: "component" },
  "{dimension.suffix}": { section: "component", appliesTo: "component" },
  "{condition.suffix}": { section: "component", appliesTo: "component" },
  "{dimension.count}": { section: "component", appliesTo: "component" },
  "{dimension.first}": { section: "component", appliesTo: "component" },
  "{dimension.list}": { section: "component", appliesTo: "component" },
  "{asset}": { section: "device" },
  "{asset.link}": { section: "device", appliesTo: "device" },
  "{asset.ip}": { section: "device", appliesTo: "device" },
  "{asset.mac}": { section: "device", appliesTo: "device" },
  "{asset.type}": { section: "device", appliesTo: "device" },
  "{asset.status}": { section: "device", appliesTo: "device" },
  "{asset.location}": { section: "device", appliesTo: "device" },
  "{asset.description}": { section: "device", appliesTo: "device" },
  "{asset.manufacturer}": { section: "device", appliesTo: "device" },
  "{asset.model}": { section: "device", appliesTo: "device" },
  "{asset.serial}": { section: "device", appliesTo: "device" },
  "{asset.os}": { section: "device", appliesTo: "device" },
  "{asset.osVersion}": { section: "device", appliesTo: "device" },
  "{asset.department}": { section: "device", appliesTo: "device" },
  "{asset.assignedTo}": { section: "device", appliesTo: "device" },
  "{asset.tags}": { section: "device", appliesTo: "device" },
  "{asset.connectedSwitch}": { section: "device", appliesTo: "device" },
  "{asset.connectedAp}": { section: "device", appliesTo: "device" },
  "{asset.managedBy}": { section: "device", appliesTo: "device" },
  "{chart.trigger}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.cpu}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.memory}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.responseTime}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.probeLoss}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.sensor}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.storage}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.interface}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.interfaceIn}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.interfaceOut}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.widget}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.radioUtil}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.radioClients}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.sdwanLatency}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.sdwanJitter}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{chart.sdwanLoss}": { section: "charts", appliesTo: "chart", sentOn: "delivery" },
  "{processes.top}": { section: "charts", appliesTo: "processes", sentOn: "delivery" },
  "{interface.ip}": { section: "interface", appliesTo: "interface", sentOn: "delivery" },
  "{interface.lldp}": { section: "interface", appliesTo: "interface", sentOn: "delivery" },
  "{event.action}": { section: "event", appliesTo: "event" },
  "{event.message}": { section: "event", appliesTo: "event" },
  "{event.resource}": { section: "event", appliesTo: "event" },
  "{event.resourceType}": { section: "event", appliesTo: "event" },
  "{event.actor}": { section: "event", appliesTo: "event" },
  "{event.level}": { section: "event", appliesTo: "event" },
  "{check.name}": { section: "event", appliesTo: "event" },
  "{check.target}": { section: "event", appliesTo: "event" },
  "{check.id}": { section: "event", appliesTo: "event" },
  "{dependency.summary}": { section: "dependency", appliesTo: "dependency" },
  "{dependency.headline}": { section: "dependency", appliesTo: "dependency" },
  "{dependency.upstream}": { section: "dependency", appliesTo: "dependency" },
  "{dependency.rootCause}": { section: "dependency", appliesTo: "dependency" },
  "{dependency.tag}": { section: "dependency", appliesTo: "dependency" },
  "{dependency.path}": { section: "dependency", appliesTo: "dependency", sentOn: "delivery" },
  "{path.graph}": { section: "charts", appliesTo: "path", sentOn: "delivery" },
  "{time.local}": { section: "time" },
  "{time}": { section: "time" },
  "{time.zone}": { section: "time" },
  "{link}": { section: "time" },
  "{ack}": { section: "time", sentOn: "delivery" },
  "{rule}": { section: "rule" },
  "{rule.description}": { section: "rule" },
  "{repeat.policy}": { section: "escalation" },
  "{escalation.policy}": { section: "escalation" },
  "{repeat.attempt}": { section: "escalation", sentOn: "reminder" },
  "{repeat.elapsed}": { section: "escalation", sentOn: "reminder" },
  "{repeat.quiet}": { section: "escalation", sentOn: "reminder" },
  "{escalation.tier}": { section: "escalation", sentOn: "escalation" },
  "{escalation.elapsed}": { section: "escalation", sentOn: "escalation" },
  "{brand.header}": { section: "email", sentOn: "delivery" },
  "{email.recipients}": { section: "email", sentOn: "delivery" },
  "{push.recipients}": { section: "email", sentOn: "delivery" },
};

/** Exported for the catalogue-coverage test only. */
export const TEMPLATE_VARIABLE_PLACEMENT: Readonly<Record<string, Placement>> = PLACEMENT;

/**
 * The token catalog — single source of truth, surfaced to the rule-builder UI
 * via buildSchemaCatalog().templateVariables. Adding a token requires a
 * matching key in buildTemplateContext() (and, for asset-sourced tokens, the
 * asset-detail select in notificationEngine).
 *
 * ONE DELIBERATE EXCEPTION: `{ack}` has NO key in buildTemplateContext. Its
 * value is built from the Notification's own id, and the context is finished
 * BEFORE that row exists — `prisma.notification.create` is handed the completed
 * ctx to snapshot onto templateCtx. Giving it a context key would render it to
 * "" at compose time and leave nothing for the later pass to substitute. It is
 * filled instead by substituteAckToken() during delivery expansion, which works
 * precisely because unknown tokens are left literal. (It is one URL per ALERT,
 * not per recipient — see business rule 25.)
 */
const RAW_TEMPLATE_VARIABLES: Array<Omit<TemplateVariable, keyof Placement>> = [
  { token: "{asset}", label: "Asset", description: "Asset hostname (or id / \"host\")", group: "notification" },
  { token: "{metric}", label: "Metric", description: "Metric / field / event action that triggered", group: "notification" },
  { token: "{value}", label: "Value", description: "Observed value at fire time", group: "notification" },
  { token: "{threshold}", label: "Threshold", description: "Configured threshold / comparison value", group: "notification" },
  { token: "{metric.label}", label: "Metric name", description: "What fired, in the builder's own words — \"CPU utilization\", \"Monitor status\", \"LLDP neighbor appeared\" — where {metric} prints the stored key (cpuPct). Empty on a multiple-conditions or audit-event trigger", group: "notification" },
  { token: "{value.display}", label: "Value with unit", description: "The observed value rounded for reading, with its unit — \"97 %\", \"760 ms\", \"in ALARM\" for a sensor alarm, \"down\" for a monitor status", group: "notification" },
  { token: "{threshold.display}", label: "Threshold in words", description: "The comparison the trigger makes, with its unit — \"above 90 %\", \"at or below 5 days\", \"is down\"", group: "notification" },
  { token: "{dimension}", label: "Component", description: "The part of the device the alert is about — an interface, sensor, storage mount, tunnel, SD-WAN member or path check; on a CPU core trigger, the hot cores with their readings (\"Core 3 (97%), Core 7 (93%)\"). On an automation that consolidates per device, every affected one — \"port12 (AP-1), port14 and 5 more\"", group: "notification" },
  { token: "{dimension.label}", label: "Component kind", description: "What that component is called — \"Interface\", \"Sensor\", \"IPsec tunnel\". Blank when the alert is about the whole device", group: "notification" },
  { token: "{dimension.suffix}", label: "Component suffix", description: "The component with its own separator (\" · port12\"), for appending to a subject line — blank when the alert is about the whole device", group: "notification" },
  { token: "{condition.suffix}", label: "Problem suffix", description: "What is wrong with a path check, with its own leading space (\" is down\", \" has path latency above 200 ms\"), for appending after {asset} in a subject line. Set only on a Path Monitor alert that groups by check, where {asset} is the check's name; \" is up\" or \" recovered\" on its all-clear; blank on every other alert", group: "notification" },
  { token: "{dimension.count}", label: "Component count", description: "How many components this alert names (1 when it is about a single one)", group: "notification" },
  { token: "{dimension.first}", label: "Leading component", description: "The one component the alert leads with — the worst, and the one its charts are about", group: "notification" },
  { token: "{dimension.list}", label: "Component list", description: "Every affected component, uncapped — for a body rather than a subject line", group: "notification" },
  { token: "{forecast.level}", label: "Forecast level", description: "The severity level a memory forecast counts down to — the next one the device has not reached (\"Serious\", then \"Critical\" once it is past serious)", group: "notification" },
  { token: "{forecast.days}", label: "Days until level", description: "Whole days until memory reaches that level on the 30-day trend (\"<1\" when it is less than a day away)", group: "notification" },
  { token: "{forecast.target}", label: "Level threshold", description: "That level's memory threshold, with its unit (\"85 %\")", group: "notification" },
  { token: "{conditions}", label: "Conditions", description: "Multi-condition summary, e.g. \"2 of 3 conditions met\" (composite triggers; empty otherwise)", group: "notification" },
  { token: "{message}", label: "Message", description: "The rendered in-app notification message", group: "notification" },
  { token: "{severity}", label: "Severity", description: "Rule severity (e.g. warning)", group: "notification" },
  { token: "{severity.upper}", label: "SEVERITY", description: "Rule severity upper-cased (e.g. WARNING)", group: "notification" },
  { token: "{severity.color}", label: "Severity color", description: "Hex colour for this severity (e.g. #d97706) — for styling an HTML email", group: "notification" },
  { token: "{chart.trigger}", label: "Chart of what fired", description: "The chart of whichever metric this alert fired on — the CPU chart for a CPU alert, the storage chart for a storage alert, the SD-WAN latency chart for an SD-WAN alert — so the graph the reader opened the email for comes first. A chart it stands in for is not drawn a second time. Renders away when the trigger has no chart of its own", group: "notification" },
  { token: "{chart.probeLoss}", label: "Packet-loss chart", description: "Packet loss from Polaris's own probes, over the automation's History window when it watches packet loss, otherwise the last hour. Dropped from CPU, memory, storage, SD-WAN, interface-status, wireless-radio and path-check alerts, like the other connectivity charts", group: "notification" },
  { token: "{chart.sensor}", label: "Sensor chart", description: "Last hour of the HARDWARE SENSOR this alert fired on, with the device's own alarm periods shaded — inline chart (HTML) or a now/avg/peak line (plain text). Renders away entirely unless the automation triggers on a hardware sensor's value or its alarm. On a hardware-sensors failed-polls alert (rule 118(b)) it draws the device's hottest temperature sensor instead, beside response time", group: "notification" },
  { token: "{chart.sdwanLatency}", label: "SD-WAN latency chart", description: "Last hour of SD-WAN latency on the HEALTH CHECK and WAN member this alert fired on, with the FortiGate's own SLA target as a dashed line and the periods it called the member down shaded. Renders away entirely unless the automation triggers on SD-WAN (a health-check metric, a service rule's status, or its selected member) or on the status of an interface that is an SD-WAN member, where it charts that member", group: "notification" },
  { token: "{chart.sdwanJitter}", label: "SD-WAN jitter chart", description: "Last hour of SD-WAN jitter on the health check and WAN member this alert fired on, against its SLA target. Renders away entirely unless the automation triggers on SD-WAN or on the status of an SD-WAN member interface", group: "notification" },
  { token: "{chart.sdwanLoss}", label: "SD-WAN packet-loss chart", description: "Last hour of SD-WAN packet loss on the health check and WAN member this alert fired on, against its SLA target. Renders away entirely unless the automation triggers on SD-WAN or on the status of an SD-WAN member interface", group: "notification" },
  { token: "{chart.cpu}", label: "CPU chart", description: "Last hour of CPU as an inline chart (HTML) or a now/avg/peak line (plain text). Dropped from an SD-WAN alert, which charts the health check instead — a firewall whose WAN link is degrading is answering its own probes perfectly. Dropped from an interface STATUS alert too (oper / admin status, interface IP, PoE — with memory, response time and packet loss): the device is healthy, the port is the story, and an SD-WAN member port charts its health checks instead. An interface error-rate or fibre-channel counter alert drops it too (with memory, response time and packet loss) and charts the port's errors and traffic instead; a throughput alert keeps it. Dropped from a storage alert as well, which charts the filesystem instead, and from a Wireless channel utilization alert, which charts the radio's utilization and clients instead", group: "notification" },
  { token: "{chart.storage}", label: "Storage chart", description: "The FILESYSTEM this alert fired on. A used-% or used-bytes alert gets the last hour of that mount's usage with the automation's threshold as a dashed line; a days-until-full alert gets a forecast — the daily usage the trend was fitted on, then the trend carried forward as a dashed line for the automation's threshold in days, to the capacity line, captioned with the growth rate and the projected full date. Replaces the CPU, memory, response-time and packet-loss charts on a storage alert and renders away on every other alert. On a storage failed-polls alert (rule 118(b)) it draws the fullest mount (pinned first) as used %, with no threshold line, beside response time", group: "notification" },
  { token: "{chart.interface}", label: "Interface chart", description: "Last hour of the PORT this alert fired on, in the unit its automation compares — in or out errors per second, or a fibre-channel port's CRC errors, link failures, loss of sync or signal or invalid transmission words per minute — with the automation's threshold as a dashed line. Renders away entirely unless the automation triggers on an interface error rate or a fibre-channel counter rate; with the port's traffic charts it replaces the CPU, memory, response-time and packet-loss charts", group: "notification" },
  { token: "{chart.interfaceIn}", label: "Interface traffic-in chart", description: "Last hour of traffic INTO the port an interface error-rate or fibre-channel counter alert fired on, in bits per second, scaled to the unit that fits (Kbps, Mbps, Gbps). Drawn under the interface chart so the errors can be read against load; renders away on every other alert. On an interfaces failed-polls alert (rule 118(b)) it draws the busiest port (pinned first), beside response time", group: "notification" },
  { token: "{chart.interfaceOut}", label: "Interface traffic-out chart", description: "Last hour of traffic OUT of the port an interface error-rate or fibre-channel counter alert fired on, in bits per second, scaled to the unit that fits. Renders away on every other alert. On an interfaces failed-polls alert (rule 118(b)) it draws the busiest port (pinned first), beside response time", group: "notification" },
  { token: "{chart.widget}", label: "Custom widget chart", description: "Last hour of the CUSTOM WIDGET this alert fired on, in the widget's own name and unit. A Custom widget value alert draws the threshold that fired (or the severity band the alert is at) as a dashed line in that severity's colour; a Custom widget level alert draws the widget's own warning and critical levels, amber and red. A Custom state alert draws the probe row as one status lane — its OK label green, its problem label red — captioned with how long it spent on the problem side. Renders away on every other alert, and when the widget reported nothing in the hour; on a widget alert the CPU, memory and packet-loss charts are dropped and response time stays", group: "notification" },
  { token: "{chart.radioUtil}", label: "Wireless radio utilization chart", description: "Last hour of channel utilization on the FortiAP RADIO a Wireless channel utilization alert fired on, labelled with the radio, its band and channel (\"Channel utilization: Radio 2 (5 GHz, ch 36)\"), with the automation's threshold as a dashed line — one per severity band when it has them, each in its severity's colour. With the connected-clients chart it replaces the CPU, memory, response-time and packet-loss charts on such an alert, and renders away on every other alert", group: "notification" },
  { token: "{chart.radioClients}", label: "Wireless radio clients chart", description: "Last hour of connected clients on the FortiAP radio a Wireless channel utilization alert fired on, drawn under its utilization so a busy channel can be read against this AP's own users. Renders away on every other alert", group: "notification" },
  { token: "{chart.memory}", label: "Memory chart", description: "Last hour of memory as an inline chart (HTML) or a now/avg/peak line (plain text)", group: "notification" },
  { token: "{chart.responseTime}", label: "Response-time chart", description: "Last hour of probe response time as an inline chart (HTML) or a now/avg/peak line (plain text)", group: "notification" },
  { token: "{brand.header}", label: "Letterhead", description: "This install's logo, application name and subtitle — the block in the top-right corner of the default email. Filled at send time (the logo rides as an inline image); renders away on an install with neither a subtitle nor a readable logo", group: "notification" },
  { token: "{push.recipients}", label: "Web push recipients", description: "The Polaris accounts this alert was also sent to by web push, named — the footer line under the default email. Filled at send time from the alert's own push deliveries (one name per account, however many browsers it has enrolled); renders away entirely on an automation that pushes to nobody", group: "notification" },
  { token: "{email.recipients}", label: "Email recipients", description: "Who this alert was also emailed to — the footer line beside {push.recipients}. Filled at send time from the alert's own email deliveries, deduped by address across every copy and every reminder; an address with a Polaris account prints as that account's name, anything else prints as the address. Bcc is never listed, and the line renders away entirely when there is nothing to name", group: "notification" },
  { token: "{interface.ip}", label: "Interface IP", description: "The IP address configured on the INTERFACE this alert fired on, as a complete \"Interface IP\" row (HTML facts table) or line (plain text). Renders away entirely unless the automation triggers on an interface (status, PoE, throughput, error rate) and the port has an address — an access port or a 0.0.0.0 interface prints nothing", group: "notification" },
  { token: "{interface.lldp}", label: "Interface LLDP neighbors", description: "The LLDP neighbours on the INTERFACE this alert fired on — what was plugged into the port, its own port, management IP and when it last advertised. Renders away entirely unless the automation triggers on an interface (status, PoE, throughput, error rate) and the port has a neighbour", group: "notification" },
  { token: "{processes.top}", label: "Top 5 processes", description: "The five programs using the most of the resource a CPU or memory alert fired on — ranked by CPU for a CPU alert (all-cores or per-core), by memory for a memory alert, with the other figure beside each — from the host's process inventory, with how long before the email it was reported. Renders away entirely on every other alert and on a host with no process inventory", group: "notification" },
  { token: "{time}", label: "Time", description: "Trigger time (ISO-8601)", group: "notification" },
  { token: "{time.local}", label: "Time (readable)", description: "Trigger time in this install's own timezone, e.g. \"Aug 12, 2026, 1:46 PM CDT\" — what the default email prints. Every copy of an alert reads the same clock, whichever zone its recipients sit in", group: "notification" },
  { token: "{time.zone}", label: "Timezone", description: "The timezone every time in this email is rendered in, named in full — e.g. \"CDT (America/Chicago)\". The default email prints it in the footer so a reader in another zone converts rather than guesses", group: "notification" },
  { token: "{link}", label: "Link", description: "Notifications page URL (empty if POLARIS_PUBLIC_URL unset)", group: "notification" },
  { token: "{ack}", label: "Acknowledge link", description: "URL of this alert's acknowledge page in Polaris — the reader signs in (unless they already are), adds a note and acknowledges. The same link for every recipient; empty when POLARIS_PUBLIC_URL is unset", group: "notification" },
  { token: "{asset.link}", label: "Open asset", description: "URL that opens this device in Polaris — the phone app on a phone, the desktop page anywhere else (empty if POLARIS_PUBLIC_URL unset)", group: "asset" },
  { token: "{asset.connectedSwitch}", label: "Connected switch", description: "Switch/port the device was last seen on, e.g. FS-248E-01/port15", group: "asset" },
  { token: "{asset.connectedAp}", label: "Connected AP", description: "Access point the device was last seen on", group: "asset" },
  { token: "{asset.managedBy}", label: "Managed by", description: "The integration that owns this device, as the System tab's \"Managed by\" row words it — e.g. \"FortiManager: FMG-01 → FGT-SITE-01\" (a managed switch or AP names its controller FortiGate), or \"Manual\" for a device no integration owns. Empty on an alert with no device", group: "asset" },
  { token: "{trigger.summary}", label: "What fired", description: "The trigger in the builder's own words, with the observed value — e.g. \"Response time (median over 5 minutes) is 760 ms\"", group: "notification" },
  { token: "{event.action}", label: "Event action", description: "Event-triggered alerts: the audit action that fired (e.g. integration.discover.error)", group: "notification" },
  { token: "{event.resource}", label: "Event resource", description: "Event-triggered alerts: what it happened to — the integration, user or device name", group: "notification" },
  { token: "{event.resourceType}", label: "Event resource type", description: "Event-triggered alerts: the kind of thing it happened to (integration / asset / user …)", group: "notification" },
  { token: "{event.actor}", label: "Event actor", description: "Event-triggered alerts: who or what caused it (an operator, or a system: actor)", group: "notification" },
  { token: "{event.message}", label: "Event detail", description: "Event-triggered alerts: the audit event's own text — the REASON, e.g. \"Discovery failed: RPC -11 no valid session\". Empty on every other trigger type", group: "notification" },
  { token: "{event.level}", label: "Event level", description: "Event-triggered alerts: the audit level of the source event (info / warning / error)", group: "notification" },
  { token: "{check.name}", label: "Path check name", description: "Path Monitor event alerts (certificate changed, path changed): the name of the path check the event is about. Empty on every other alert", group: "notification" },
  { token: "{check.target}", label: "Path check target", description: "Path Monitor event alerts (certificate changed, path changed): what the check points at, as configured when the event was written — the URL for an HTTP / HTTPS check, host:port for TCP, the host for ICMP. Hand it to a script as target={check.target}. Empty on every other alert", group: "notification" },
  { token: "{check.id}", label: "Path check ID", description: "Path Monitor event alerts: the path check's id. Empty on every other alert", group: "notification" },
  { token: "{rule}", label: "Rule name", description: "Name of the triggering rule", group: "rule" },
  { token: "{rule.description}", label: "Rule description", description: "Description of the triggering rule", group: "rule" },
  { token: "{asset.ip}", label: "Asset IP", description: "Primary IP address", group: "asset" },
  { token: "{asset.mac}", label: "Asset MAC", description: "MAC address", group: "asset" },
  { token: "{asset.type}", label: "Asset type", description: "Asset type (e.g. firewall)", group: "asset" },
  { token: "{asset.status}", label: "Asset status", description: "Lifecycle status (e.g. active)", group: "asset" },
  { token: "{asset.location}", label: "Asset location", description: "Location (operator-set, falling back to learned)", group: "asset" },
  { token: "{asset.description}", label: "Asset description", description: "The device's description — operator-typed, or adopted from the device when description sync is on (empty when unset)", group: "asset" },
  { token: "{asset.manufacturer}", label: "Manufacturer", description: "Asset manufacturer", group: "asset" },
  { token: "{asset.model}", label: "Model", description: "Asset model", group: "asset" },
  { token: "{asset.serial}", label: "Serial", description: "Asset serial number", group: "asset" },
  { token: "{asset.os}", label: "OS", description: "Operating system", group: "asset" },
  { token: "{asset.osVersion}", label: "OS version", description: "Operating system version", group: "asset" },
  { token: "{asset.department}", label: "Department", description: "Asset department", group: "asset" },
  { token: "{asset.assignedTo}", label: "Assigned to", description: "Person the asset is assigned to", group: "asset" },
  { token: "{asset.tags}", label: "Asset tags", description: "Asset tags, comma-joined", group: "asset" },
  { token: "{escalation.tier}", label: "Escalation tier", description: "Escalation tier number (empty on the initial email)", group: "escalation" },
  { token: "{escalation.elapsed}", label: "Escalation elapsed", description: "Time since the notification fired (e.g. 1h 30m)", group: "escalation" },
  { token: "{repeat.attempt}", label: "Reminder number", description: "Which reminder this is (empty on the initial notification)", group: "escalation" },
  { token: "{repeat.elapsed}", label: "Reminder elapsed", description: "Time since the alert fired, on a reminder (e.g. 1h 30m)", group: "escalation" },
  { token: "{repeat.quiet}", label: "Quiet period ended", description: "On the first reminder after a quiet period, a sentence saying reminders have resumed and how long the alert has been active. Empty on every other send", group: "escalation" },
  { token: "{alert.change}", label: "What changed", description: "On the update sent when a grouped alert gains a component, what changed — e.g. \"Update: port7 is in fault again after recovering for 32m.\" Empty on every other send", group: "notification" },
  { token: "{repeat.policy}", label: "Reminder policy", description: "Whether this alert will keep reminding, in words — e.g. \"Reminders every 15 minutes until acknowledged.\" Empty (and its row prunes away) when the automation doesn't repeat", group: "escalation" },
  { token: "{escalation.policy}", label: "Escalation policy", description: "Whether this alert goes over the reader's head if they leave it — e.g. \"Escalates in 30 minutes if not acknowledged.\" Empty when the automation has no escalation at the severity it fired at", group: "escalation" },
  // Business rule 78 — a down automation speaking for a dependency-suppressed
  // device. All four are present-but-empty on every other alert, so a body
  // that prints them costs a plain alert nothing.
  { token: "{dependency.summary}", label: "Dependency-down notice", description: "On an alert raised for a device that is dependency-down, the whole sentence: \"DEPENDENCY DOWN — PLC-7 is unreachable because its upstream device SW-PLANT-3 is down\". Empty on every other alert, so its banner prunes away", group: "notification" },
  { token: "{dependency.upstream}", label: "Upstream device", description: "Dependency-down alerts: the device directly above this one that is down (or itself dependency-down). Empty on every other alert", group: "notification" },
  { token: "{dependency.rootCause}", label: "Root cause", description: "Dependency-down alerts: the device further up that is actually down, when it is not the upstream device itself — the FortiGate above a dependency-down switch. Empty when the upstream device is the root cause, and on every other alert", group: "notification" },
  { token: "{dependency.headline}", label: "Dependency-down headline", description: "The compact notice, for a message that already names the device: \"DEPENDENCY DOWN — upstream SW-PLANT-3 is down\". Empty on every other alert", group: "notification" },
  { token: "{dependency.path}", label: "Dependency path diagram", description: "Dependency-down alerts: a diagram of the chain the alert blames — the root cause on the left, the alerting device on the right, each device in its Device Map location box (a:/b:/f:/r:/jb: codes; a generic box labelled with its Location when it has none) and the link ports where LLDP knows them. At most four devices: a longer chain keeps two at each end with a \"+N more\" gap. An image in HTML email, one line in plain text. Renders away entirely on every other alert", group: "notification" },
  { token: "{path.graph}", label: "Path graph", description: "Path Monitor alerts: the traceroute path graph of the check the alert is about, as the Paths tab draws it — the recent traces folded into one view, each link coloured by the latency it adds on the newest one, with a ✕ where the destination was not reached. A grouped alert draws up to four, one per device (or per automation) first. An image in HTML email, one line per path in plain text. Renders away when traceroute is off for the check, before its first trace, and on every other alert", group: "notification" },
  { token: "{dependency.tag}", label: "Dependency-down tag", description: "\" · DEPENDENCY DOWN\" on a dependency-down alert, with its own separator so a subject line can append it unconditionally; empty on every other alert", group: "notification" },
];

/**
 * The token catalog with each entry's section / scope / send time attached,
 * in PLACEMENT's order — the order the wizard lists them in, readable tokens
 * ahead of their raw twins ({metric.label} before {metric}).
 */
export const TEMPLATE_VARIABLES: TemplateVariable[] = Object.keys(PLACEMENT).map((token) => ({
  ...RAW_TEMPLATE_VARIABLES.find((v) => v.token === token)!,
  ...PLACEMENT[token]!,
}));

/**
 * Business rule 78 — who silenced a dependency-suppressed device, as the
 * template sees it. `upstream` is the device directly above; `rootCause` is
 * the device actually down when that is a DIFFERENT device (null when the
 * upstream is the root cause, so the row prunes rather than repeats); `reason`
 * is why the root cause counts as down. A null `upstream` means the walk could
 * not name anyone — the alert still says dependency down, just not by whom.
 */
export interface DependencyTemplateParts {
  upstream: string | null;
  rootCause: string | null;
  reason: "down" | "maintenance" | "dependency_test" | "suppressed" | null;
}

function dependencyReasonPhrase(reason: DependencyTemplateParts["reason"]): string {
  switch (reason) {
    case "maintenance": return "is in a maintenance window";
    case "dependency_test": return "is under a Dependency Test";
    default: return "is down";
  }
}

/** The `{dependency.summary}` sentence — the whole notice, or nothing. */
function dependencySummarySentence(asset: string, d: DependencyTemplateParts | null | undefined): string {
  if (!d) return "";
  const who = asset || "The device";
  if (!d.upstream) return `DEPENDENCY DOWN — ${who} is unreachable because a device above it is down`;
  if (!d.rootCause || d.rootCause === d.upstream) {
    return `DEPENDENCY DOWN — ${who} is unreachable because its upstream device ${d.upstream} ${dependencyReasonPhrase(d.reason)}`;
  }
  return `DEPENDENCY DOWN — ${who} is unreachable because its upstream device ${d.upstream} sits behind ${d.rootCause}, which ${dependencyReasonPhrase(d.reason)}`;
}

/** The `{trigger.summary}` headline of a dependency-down alert — the device's
 *  own probe did not decide it, so "Monitor status is down" would mislead. */
export function dependencyTriggerSummary(d: DependencyTemplateParts | null | undefined): string {
  if (!d || !d.upstream) return "Dependency down — a device above it is down";
  const root = d.rootCause && d.rootCause !== d.upstream ? ` (root cause ${d.rootCause})` : "";
  return `Dependency down — upstream ${d.upstream} ${dependencyReasonPhrase(d.reason)}${root}`;
}

/**
 * The COMPACT notice (`{dependency.headline}`) — the state in the words the
 * pill uses, plus who, and deliberately WITHOUT the device's own name.
 *
 * It exists for the one place the full sentence does not fit: an operator's own
 * `messageTemplate`. Such a template has already named the device ("{asset} is
 * down"), and it could not have anticipated this alert, so the engine appends
 * this rather than replacing their words — and it must be the MESSAGE that
 * carries it, because push, Slack, Teams and Pushbullet send nothing else.
 */
function dependencyHeadline(d: DependencyTemplateParts | null | undefined): string {
  if (!d) return "";
  const s = dependencyTriggerSummary(d);
  return "DEPENDENCY DOWN" + s.slice("Dependency down".length);
}

/** Escape a string for safe embedding in HTML text/attribute content. */
export function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Asset fields the template context draws on (subset of the Asset row). */
export interface AssetTemplateDetail {
  /** Needed for {asset.link}; the rest are rendered directly. */
  id?: string | null;
  ipAddress?: string | null;
  macAddress?: string | null;
  /** "<switch>/port<N>" — where the device was last seen wired. */
  lastSeenSwitch?: string | null;
  /** The AP the device was last seen associated with. */
  lastSeenAp?: string | null;
  assetType?: string | null;
  status?: string | null;
  location?: string | null;
  learnedLocation?: string | null;
  /**
   * The device's description. Operator-typed, or adopted from the device's own
   * admin description when description sync is on (business rule 14) — which is
   * where a site's "what is this box for" text usually already lives, and the
   * reason it belongs in an alert body: "Front-office PoE switch, closet B"
   * tells the reader what broke in a way a hostname does not.
   */
  description?: string | null;
  manufacturer?: string | null;
  model?: string | null;
  serialNumber?: string | null;
  os?: string | null;
  osVersion?: string | null;
  department?: string | null;
  assignedTo?: string | null;
  tags?: string[] | null;
  /**
   * The integration that OWNS the device (`Asset.discoveredByIntegrationId`) —
   * `{asset.managedBy}`. `null` means no integration owns it ("Manual");
   * `undefined` means the caller didn't load it, and the row renders blank
   * rather than claiming a device is manual when nobody looked.
   */
  discoveredByIntegration?: { type: string; name: string } | null;
  /** Read for `controllerFortigate` only — the parent FortiGate a managed
   *  switch or AP is labelled with. */
  fortinetTopology?: unknown;
}

const INTEGRATION_TYPE_LABELS: Record<string, string> = {
  fortimanager: "FortiManager",
  fortigate: "FortiGate",
  activedirectory: "Active Directory",
  entraid: "Entra ID",
  windowsserver: "Windows Server",
  vcenter: "vCenter",
  azurearc: "Azure Arc",
};

/**
 * The `{asset.managedBy}` value — the same words as the asset page's System-tab
 * "Managed by" row (public/js/assets.js `_assetIntegrationLabelWithController`
 * with the ": " joiner); the two must stay in step. A managed FortiSwitch or
 * FortiAP appends its controller FortiGate unless the integration IS that gate
 * (a standalone FortiGate integration). The controller is FortiManager's device
 * name, printed as-is — it is a label here, never matched against a hostname.
 */
export function managedByLabel(a: AssetTemplateDetail | null | undefined): string {
  if (!a || a.discoveredByIntegration === undefined) return "";
  const integration = a.discoveredByIntegration;
  if (!integration) return "Manual";
  const label = `${INTEGRATION_TYPE_LABELS[integration.type] ?? integration.type}: ${integration.name}`;
  if (a.assetType !== "switch" && a.assetType !== "access_point") return label;
  if (integration.type !== "fortimanager" && integration.type !== "fortigate") return label;
  const topo = a.fortinetTopology;
  const controller = topo && typeof topo === "object" ? (topo as { controllerFortigate?: unknown }).controllerFortigate : null;
  if (typeof controller !== "string" || !controller) return label;
  if (controller.toLowerCase() === integration.name.toLowerCase()) return label;
  return `${label} → ${controller}`;
}

export interface TemplateContextParts {
  /** The `{asset}` label — hostname / assetId / "host". */
  asset?: string;
  metric?: string;
  value?: string;
  threshold?: string;
  /** "CPU utilization" / "97 %" / "above 90 %" — utils/triggerSummary.triggerTokenParts. */
  metricLabel?: string;
  valueDisplay?: string;
  thresholdDisplay?: string;
  dimension?: string;
  /** GROUPED ALERTS (business rule 75). On an alert that names several
   *  components, `{dimension}` is the capped list, so these three are the ways
   *  back to the parts of it a sentence may want on its own. All three are set
   *  on every alert — on an ungrouped one they describe its single component,
   *  which is exactly what they mean there, so a template using them is never
   *  broken by the automation not being grouped. */
  dimensionCount?: string;
  /** The component the alert leads with — the one its charts are about. */
  dimensionFirst?: string;
  /** Every affected component, uncapped. For a body, not a subject line. */
  dimensionList?: string;
  /** What the component IS — "Interface", "Sensor", "IPsec tunnel" — so a
   *  surface can LABEL `{dimension}` instead of printing a bare port name.
   *  Blank on a whole-device alert; `{dimension.label}` falls back to the
   *  generic "Component" whenever there is a dimension but no noun for it. */
  dimensionNoun?: string;
  /** Overrides `{dimension.suffix}` (separator included). Set only on a Path
   *  Monitor alert split per check, whose subject reads "<check> · 3 devices":
   *  the host list stays in `{dimension}` for the body. */
  dimensionSuffix?: string;
  /** What is wrong, as the verb of `{asset}` with its leading space — " is
   *  down", " are down", " has path latency above 200 ms". Set only where
   *  {asset} names the CHECK(S) (a path alert split per check, a whole-group
   *  path alert) so the subject says the problem; an all-clear carries the
   *  recovered form (" is up", " recovered"). Blank everywhere else. */
  conditionSuffix?: string;
  /** Composite triggers only — "k of n conditions met". */
  conditions?: string;
  message?: string;
  severity?: string;
  time?: Date | string;
  link?: string | null;
  ruleName?: string;
  ruleDescription?: string | null;
  /** "Response time (median over 5 minutes) is 760 ms" — utils/triggerSummary. */
  triggerSummary?: string;
  /**
   * A memory forecast's trend and the automation's levels. The level the alert
   * counts down to is the one matching `severity` (the band-resolved severity
   * the caller sets after building the parts), so it is resolved here, where
   * the final severity is known: `{forecast.*}` and the trigger summary
   * "Days until Serious: 6".
   */
  forecast?: { usedPct: number; slopePerDay: number; levels: ForecastLevel[] };
  /**
   * What happens if nobody acts — the two sentences from
   * notificationTypes.followUpPolicy, resolved for the severity this alert
   * FIRED at. Supplied only on a fire (and a band change); deliberately absent
   * on a recovery or a reset, where an alert that is already over has no
   * follow-up left to describe.
   */
  repeatPolicy?: string;
  escalationPolicy?: string;
  /**
   * Event-path alerts: the source Event's own identity. Most event automations
   * fire on things that are NOT assets (an integration, a user, the host),
   * where the device facts prune away and this is the only thing the body can
   * say about what happened.
   */
  event?: {
    action?: string | null;
    level?: string | null;
    resourceType?: string | null;
    resourceName?: string | null;
    actor?: string | null;
    /**
     * The Event's own message — the REASON, which the action name alone never
     * gives ("integration.discover.error" vs "Discovery failed: RPC -11 no
     * valid session"). It reaches the email as its own facts row rather than
     * through `{message}`, so it survives an operator replacing the rule's
     * message template — and the 12 seeded event automations, which set
     * `messageTemplate: "{value}"` precisely to surface this text, no longer
     * depend on that indirection to say why anything failed.
     */
    message?: string | null;
  } | null;
  /**
   * Business rule 85(e). The path check a Path Monitor EVENT is about
   * (path_check.tls_cert_changed / path_check.path_changed), read from the
   * Event's details — which carry the check's target as it was when the event
   * was written, so `{check.target}` names the site even after the check is
   * edited or deleted. Absent on every other alert; the tokens render blank.
   */
  check?: { id?: string | null; name?: string | null; target?: string | null } | null;
  assetDetail?: AssetTemplateDetail | null;
  /** Business rule 78 — set only on an alert raised for a dependency-suppressed device. */
  dependency?: DependencyTemplateParts | null;
  escalationTier?: number;
  escalationElapsed?: string;
  /** Which reminder this is; empty on the initial notification. */
  repeatAttempt?: number;
  repeatElapsed?: string;
  /**
   * On the reminder that ENDS a quiet-time hold: reminders have resumed, and
   * the alert has been active this long (business rule 44). Supplied by the
   * escalation sweep's repeat pass; empty everywhere else, including on the
   * ordinary reminders inside a repeat schedule with no quiet time at all.
   */
  repeatQuiet?: string;
  /**
   * On the `[UPDATED]` send of a grouped alert (business rule 75): which
   * components joined or came back (`describeGroupChanges`). Empty on every
   * other send, and never written into the stored templateCtx — a reminder
   * replaying that snapshot must not repeat an old update as news.
   */
  groupChange?: string;
  /**
   * IANA zone to render `{time.local}` and `{time.zone}` in. Omitted — which
   * is every caller today — means the INSTALL's own zone, and that is now the
   * whole story: an alert email is one message to one To line, so there is no
   * recipient whose zone could claim a copy of its own (business rule 25).
   *
   * Kept as a parameter rather than inlined because the pair must always be
   * rendered in the SAME zone: a body whose timestamp says one thing and whose
   * footer names another is worse than either alone.
   */
  timeZone?: string | null;
}

const str = (v: string | null | undefined): string => v ?? "";

/**
 * "Aug 12, 2026, 1:46 PM CDT" — the trigger time as a person reads it, in
 * `timeZone` when one is given, otherwise the SERVER's zone.
 *
 * The zone used to be unconditionally the server's, on the reasoning that a
 * recipient's was unknowable from an email. That stopped being true with
 * User.timezone: the delivery layer now groups an alert's To list by the
 * recipients' zones and rebuilds the body once per group, so each copy names
 * the reader's own wall clock. Callers with no recipient in hand (webhooks,
 * a Slack post, the automation test preview) pass nothing and keep the server
 * zone, which is what they always had.
 *
 * `timeZoneName: "short"` is NOT optional here and must survive any edit: two
 * operators comparing the same alert in different zones need the label to tell
 * the copies apart, and it is the only thing that makes an "auto" recipient's
 * server-zone rendering self-describing.
 *
 * An unresolvable zone falls back to the server's rather than throwing — an
 * alert must never fail to send over a bad timezone string.
 *
 * ISO-8601 stays available as `{time}` for anything machine-read. It is a poor
 * default for a body, though: besides being unfriendly it is a 24-character
 * string with no break opportunity, which wrapped mid-token inside the facts
 * table. Returns "" for an unparseable input rather than "Invalid Date", so the
 * row prunes away instead of mailing an error.
 */
export function formatLocalTime(value: Date | string | null | undefined, timeZone?: string | null): string {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return d.toLocaleString("en-US", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
  } catch {
    // Either the zone is one this build's ICU cannot apply, or there is no
    // ICU data at all. Retry once WITHOUT the zone before giving up, so a bad
    // User.timezone costs the reader only the label they asked for and not the
    // whole legible timestamp.
    if (timeZone) return formatLocalTime(value, null);
    // A Node build without full ICU: the ISO form beats nothing.
    return d.toISOString();
  }
}

/**
 * "CDT (America/Chicago)" — the zone `{time.local}` was rendered in, named so
 * a reader somewhere else converts rather than guesses.
 *
 * Every alert email is ONE message now (business rule 25), so its times are on
 * the install's clock rather than each reader's, and the email has to say
 * whose clock that is. The abbreviation alone is not enough to say it: "CST"
 * names zones six hours apart depending on who is reading, and a zone with no
 * abbreviation at all renders as "GMT+5:30". The IANA name in brackets is the
 * unambiguous half; the abbreviation is there because it is what the reader
 * sees stamped on the timestamp itself.
 *
 * Labelled AT the alert's own instant, not at render time: an alert raised in
 * July is "CDT" even if the escalation re-renders it in December.
 *
 * Degrades in both halves independently — a build whose ICU cannot name the
 * zone still prints the abbreviation, and one that cannot abbreviate still
 * prints the zone. "" requires BOTH to fail, which takes a Node with no ICU
 * data at all; there `formatLocalTime` has already fallen back to an ISO
 * string, so the footer reading "Times shown in" with nothing after it is the
 * least of that install's problems. Note it is NOT pruned if it happens: the
 * default body's line carries no colon (deliberately — `pruneEmptyTextLines`
 * deletes a "Label:" line with nothing after it, which would take the line out
 * on every alert), so nothing downstream is watching for an empty value.
 */
export function describeTimeZone(
  value: Date | string | null | undefined,
  timeZone?: string | null,
): string {
  let zone = (timeZone ?? "").trim();
  if (!zone) {
    // The same resolution `toLocaleString` performs with no timeZone option —
    // read here rather than imported from userTimezoneService, because a util
    // must not reach up into a service.
    try {
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "";
    } catch {
      zone = "";
    }
  }
  const at = value instanceof Date ? value : value ? new Date(value) : new Date();
  const when = Number.isNaN(at.getTime()) ? new Date() : at;
  let short = "";
  try {
    short =
      new Intl.DateTimeFormat("en-US", {
        ...(zone ? { timeZone: zone } : {}),
        timeZoneName: "short",
      })
        .formatToParts(when)
        .find((part) => part.type === "timeZoneName")?.value ?? "";
  } catch {
    short = "";
  }
  if (short && zone && short !== zone) return `${short} (${zone})`;
  return short || zone;
}

/**
 * Flatten the fire-time parts into the token→string map the renderer consumes.
 * Every cataloged token gets a key (missing parts render as ""), so the map
 * serializes cleanly onto Notification.templateCtx.
 */
export function buildTemplateContext(parts: TemplateContextParts): Record<string, string> {
  const a = parts.assetDetail;
  const severity = str(parts.severity);
  const time = parts.time instanceof Date ? parts.time.toISOString() : str(parts.time);
  const countdown = parts.forecast ? forecastCountdown(parts.forecast, severity) : null;
  return {
    "forecast.level": countdown?.level ?? "",
    "forecast.days": countdown?.days ?? "",
    "forecast.target": countdown?.target ?? "",
    "asset": str(parts.asset),
    "metric": str(parts.metric),
    "value": str(parts.value),
    "threshold": str(parts.threshold),
    "metric.label": str(parts.metricLabel),
    "value.display": str(parts.valueDisplay),
    "threshold.display": str(parts.thresholdDisplay),
    "dimension": str(parts.dimension),
    "dimension.count": str(parts.dimensionCount),
    "dimension.first": str(parts.dimensionFirst),
    "dimension.list": str(parts.dimensionList),
    // Both derived from `{dimension}` itself rather than from the parts, so a
    // caller that renders the dimension differently — a grouped alert naming
    // every affected component — gets a label and a subject tag that agree with
    // it for free.
    "dimension.label": str(parts.dimension) ? (str(parts.dimensionNoun) || "Component") : "",
    // Carries its own separator so a subject line can append it unconditionally
    // and read correctly when there is no component. Same shape as
    // {repeat.quiet}: the token is the whole phrase or nothing at all.
    "dimension.suffix": parts.dimensionSuffix ?? (str(parts.dimension) ? ` · ${str(parts.dimension)}` : ""),
    // Same carries-its-own-separator shape: the whole phrase or nothing.
    "condition.suffix": str(parts.conditionSuffix),
    "conditions": str(parts.conditions),
    "message": str(parts.message),
    "severity": severity,
    "severity.upper": severity.toUpperCase(),
    "severity.color": severityCss(severity),
    "time": time,
    // A pre-upgrade Notification.templateCtx has no key for this, so an
    // escalation re-rendering that snapshot renders it blank (unknown:"blank"
    // for our own default body) and the "Raised" row prunes away — a missing
    // row, never a literal "{time.local}" in an operator's inbox.
    "time.local": formatLocalTime(parts.time ?? null, parts.timeZone ?? null),
    // Which clock the line above is on. Rendered from the SAME zone argument,
    // so the two can never disagree — see describeTimeZone.
    "time.zone": describeTimeZone(parts.time ?? null, parts.timeZone ?? null),
    "link": str(parts.link),
    "rule": str(parts.ruleName),
    "rule.description": str(parts.ruleDescription),
    // A memory forecast's headline is its countdown — the level and the days,
    // which the generic "Memory forecast (14 days out) is 85 %" cannot say.
    "trigger.summary": countdown?.summary ?? str(parts.triggerSummary),
    "event.action": str(parts.event?.action),
    "event.level": str(parts.event?.level),
    "event.resource": str(parts.event?.resourceName),
    "event.resourceType": str(parts.event?.resourceType),
    "event.actor": str(parts.event?.actor),
    "event.message": str(parts.event?.message),
    "check.id": str(parts.check?.id),
    "check.name": str(parts.check?.name),
    "check.target": str(parts.check?.target),
    "asset.ip": str(a?.ipAddress),
    "asset.mac": str(a?.macAddress),
    "asset.type": str(a?.assetType),
    "asset.status": str(a?.status),
    "asset.location": str(a?.location ?? a?.learnedLocation),
    "asset.description": str(a?.description),
    "asset.manufacturer": str(a?.manufacturer),
    "asset.model": str(a?.model),
    "asset.serial": str(a?.serialNumber),
    "asset.os": str(a?.os),
    "asset.osVersion": str(a?.osVersion),
    "asset.department": str(a?.department),
    "asset.assignedTo": str(a?.assignedTo),
    "asset.tags": (a?.tags ?? []).join(", "),
    "asset.connectedSwitch": str(a?.lastSeenSwitch),
    "asset.connectedAp": str(a?.lastSeenAp),
    "asset.managedBy": managedByLabel(a),
    "asset.link": a?.id ? (assetPageUrl(a.id) ?? "") : "",
    // NOTE: no "ack" key — see the TEMPLATE_VARIABLES comment. It is
    // substituted per recipient at delivery-expansion time.
    "escalation.tier": parts.escalationTier !== undefined ? String(parts.escalationTier) : "",
    "escalation.elapsed": str(parts.escalationElapsed),
    // Present-but-EMPTY on the initial send, exactly like the escalation pair
    // above. The renderer leaves an unknown token in place, so a subject
    // containing {repeat.attempt} would print the literal braces on the first
    // email if these keys were absent. The sweep's repeat pass supplies them.
    "repeat.attempt": parts.repeatAttempt !== undefined ? String(parts.repeatAttempt) : "",
    "repeat.elapsed": str(parts.repeatElapsed),
    // Same present-but-empty contract as the pair above, and for the same
    // reason: the default body prints this token on EVERY send, so a missing
    // key would show the literal braces on the initial alert.
    "repeat.quiet": str(parts.repeatQuiet),
    // Same contract again: the default body prints it on every send.
    "alert.change": str(parts.groupChange),
    // Present-but-empty everywhere they don't apply, for the same reason the
    // four above are: the renderer leaves an UNKNOWN token in place, so a
    // body printing {repeat.policy} on a non-repeating alert would show the
    // literal braces if the key were absent instead of blank.
    "repeat.policy": str(parts.repeatPolicy),
    "escalation.policy": str(parts.escalationPolicy),
    // Business rule 78 — present-but-empty on every alert that is not about a
    // dependency-suppressed device, for the reason every pair above is: the
    // default body prints them on every send.
    "dependency.summary": dependencySummarySentence(str(parts.asset), parts.dependency),
    "dependency.upstream": str(parts.dependency?.upstream),
    "dependency.rootCause": parts.dependency && parts.dependency.rootCause && parts.dependency.rootCause !== parts.dependency.upstream
      ? parts.dependency.rootCause : "",
    "dependency.headline": dependencyHeadline(parts.dependency),
    "dependency.tag": parts.dependency ? " · DEPENDENCY DOWN" : "",
  };
}

/**
 * Stamp a recovery sentence into BOTH the headline slot and `{message}`.
 *
 * The default alert body leads with `{trigger.summary}` — "what this email is
 * about" — and deliberately prints no `{message}` line under it, because on a
 * FIRE the two say the same thing. On a RECOVERY they don't: the trigger
 * sentence would re-render the recovered reading ("Response time … is 120 ms"),
 * which under a green "resolved" header reads like a fresh alert about a healthy
 * device — and the one sentence that says it came back would appear nowhere.
 *
 * So the recovery sentence takes the headline as well. `{message}` keeps it too,
 * which leaves the in-app card, the chat/push bodies and any operator template
 * that prints `{message}` exactly as they were.
 */
export function setRecoverySentence(ctx: Record<string, string>, sentence: string): void {
  ctx["message"] = sentence;
  ctx["trigger.summary"] = sentence;
}

const TOKEN_RE = /\{([a-zA-Z][\w.]*)\}/g;

/**
 * Tokens that are deliberately NOT in buildTemplateContext because they are
 * resolved after the context exists:
 *   - `ack` is per-RECIPIENT (notificationRecipientService, at fan-out)
 *   - `chart.*` are per-DELIVERY inline images (alertChartService, at send)
 *
 * The renderer must leave these alone no matter what `unknown` says, or the
 * later pass finds nothing to substitute.
 *
 * The interface half (`{interface.lldp}` — the LLDP neighbours on the port an
 * alert is about, read at delivery by alertInterfaceService) is deferred for the
 * same reason the charts are: it needs a DB read, and its HTML and plain-text
 * forms are different markup, which one context string can't carry.
 *
 * `{dependency.path}` — the dependency-down alert's path diagram, drawn at
 * delivery by alertDependencyPathService — is an ENUMERATED name, the one
 * exception to the prefix rule below: its siblings `{dependency.summary}` /
 * `.upstream` / `.rootCause` / `.headline` / `.tag` are ordinary fire-time
 * context values, so the `dependency.` prefix cannot be deferred wholesale.
 * Deferred for the charts' reasons: an inline image attachment, and HTML and
 * text forms that differ.
 *
 * `{path.graph}` — a Path Monitor alert's traceroute path graph, drawn at
 * delivery by alertPathGraphService — is enumerated for the same reason: an
 * inline image (up to four), and HTML and text forms that differ.
 *
 * The process half (`{processes.top}` — the top-5 programs by CPU or memory on a
 * CPU / memory alert, read at delivery by alertProcessService) is deferred for
 * the interface half's two reasons: a DB read, and different HTML and text
 * markup.
 *
 * The branding half (`{brand.header}` — the install's logo, application name and
 * subtitle in the email's top-right corner, built at delivery by
 * alertBrandService) is deferred for the same pair of reasons: the logo rides as
 * an inline CID attachment, which one context string can't carry, and the HTML
 * and plain-text forms are different markup. Deferring it also means an
 * escalation email sent hours later carries the CURRENT branding rather than a
 * fire-time snapshot of it.
 *
 * Every half is matched by PREFIX rather than by an enumerated list. An
 * enumerated one was wrong within a week: `{chart.trigger}` shipped in the
 * default body, wasn't added here, and was silently blanked at compose time —
 * the token vanished before the delivery pass that fills it, so the chart the
 * alert is actually about never led the email. A prefix can't drift, and this
 * file is a pure util that must not import the chart service (which pulls in
 * Prisma) just to enumerate its own tokens.
 */
const DEFERRED_TOKEN_NAMES: ReadonlySet<string> = new Set(["ack", "email.recipients", "dependency.path", "path.graph"]);

export function isDeferredToken(name: string): boolean {
  return (
    DEFERRED_TOKEN_NAMES.has(name) ||
    name.startsWith("chart.") ||
    name.startsWith("interface.") ||
    name.startsWith("processes.") ||
    name.startsWith("brand.") ||
    name.startsWith("push.")
  );
}

/**
 * Render a template against a context map. Single regex pass — substituted
 * values are never re-interpolated (a value containing "{threshold}" stays
 * literal). Unknown tokens are left as-is. With opts.html, interpolated
 * VALUES are HTML-escaped; the operator's own template markup is not.
 */
export function renderNotificationTemplate(
  template: string,
  ctx: Record<string, string>,
  opts?: { html?: boolean; unknown?: "keep" | "blank"; json?: boolean },
): string {
  return template.replace(TOKEN_RE, (match, name: string) => {
    if (!(name in ctx)) {
      // A deferred token is filled by a LATER pass — blanking it here would
      // leave that pass nothing to find.
      if (isDeferredToken(name)) return match;
      // Operator templates keep an unknown token literal so a typo is visible
      // in the delivered message. Polaris's OWN default body passes
      // unknown:"blank": a context assembled before a token existed (an
      // escalation re-rendering a pre-upgrade Notification.templateCtx) must
      // not leak "{rule}" into a subject line.
      return opts?.unknown === "blank" ? "" : match;
    }
    const v = ctx[name];
    if (opts?.json) return jsonStringFragment(v);
    return opts?.html ? escapeHtml(v) : v;
  });
}

/**
 * A value as it must appear INSIDE a JSON string literal: quotes, backslashes
 * and control characters escaped, the surrounding quotes left off. A token's
 * value is device-reported (a hostname, a description, an event message), so
 * spliced raw into a JSON body it could close the string and add members to the
 * document (scan finding F227).
 */
export function jsonStringFragment(value: unknown): string {
  return JSON.stringify(String(value ?? "")).slice(1, -1);
}

/**
 * Is this template a JSON document once its tokens are filled in? Each token
 * is replaced by `0` — which is valid both inside a string and as a bare value
 * — and the result is parsed. A body that is form-encoded or plain text fails
 * the parse and is rendered as before; only a JSON body gets JSON escaping.
 */
export function templateIsJson(template: string): boolean {
  try {
    JSON.parse(template.replace(TOKEN_RE, "0"));
    return true;
  } catch {
    return false;
  }
}

/** Do any of these templates reference an `{asset.*}` detail token? */
export function templateNeedsAsset(templates: Array<string | null | undefined>): boolean {
  return templates.some((t) => typeof t === "string" && /\{asset\.[\w.]*\}/.test(t));
}

/** Automations-page (Alerts tab) URL for the {link} token + the "View:" footer
 *  (null when POLARIS_PUBLIC_URL is unset). Renamed page; the server keeps a
 *  permanent /notifications.html redirect for links already delivered. */
export function notificationsPageUrl(): string | null {
  const base = publicBaseUrl();
  if (!base) return null;
  return `${base}/automations.html`;
}

/**
 * URL that opens ONE device in Polaris — the hash form app.js's
 * processSearchHash already understands, so an emailed link lands on the
 * asset's slide-over rather than a list the reader has to search.
 * Null when POLARIS_PUBLIC_URL is unset (a relative URL is useless in mail).
 */
export function assetPageUrl(assetId: string | null | undefined): string | null {
  const base = publicBaseUrl();
  if (!base || !assetId) return null;
  return `${base}${assetPath(assetId)}`;
}

/** The acknowledge page's path for ONE alert. Shared by both callers below. */
function ackPath(notificationId: string): string {
  return `/alert-ack.html?id=${encodeURIComponent(notificationId)}`;
}

/**
 * Acknowledge URL for an EMAIL body. Null without a public URL, mirroring
 * notificationsPageUrl: a relative link in a mail client resolves against
 * nothing.
 *
 * The URL names the ALERT, never the recipient — the page behind it is an
 * ordinary logged-in Polaris page, so WHO acknowledged comes from the session
 * the reader signs into rather than from the link. That is what lets one
 * composed body carry a working button for every recipient at once, instead of
 * fanning the send out one message per person (business rule 25).
 */
export function ackUrlForEmail(notificationId: string): string | null {
  const base = publicBaseUrl();
  if (!base) return null;
  return `${base}${ackPath(notificationId)}`;
}

/**
 * Same link for a WEB PUSH payload. Never null — like pushDeepLinkUrl it falls
 * back to a relative path, which the service worker resolves against its own
 * origin, so push acknowledgement keeps working on installs that never set a
 * public URL.
 */
export function ackUrlForPush(notificationId: string): string {
  const base = publicBaseUrl();
  const path = ackPath(notificationId);
  return base ? `${base}${path}` : path;
}

/**
 * The follow-up policy sentences as ONE line, for surfaces with no facts
 * table to prune — a push body, a chat message.
 *
 * Reads the rendered context rather than the rule, so it cannot disagree with
 * what the email said about the same alert: both are the strings the engine
 * snapshotted at fire time. Returns "" when the automation neither repeats nor
 * escalates, which is the signal to leave the body exactly as it was.
 *
 * The quiet-period sentence leads when there is one, because on that send it
 * is the news and the policy sentences behind it are the background — a phone
 * notification is read one line at a time.
 */
export function followUpLine(ctx: Record<string, string>): string {
  return [ctx["repeat.quiet"], ctx["repeat.policy"], ctx["escalation.policy"]]
    .filter((s) => s && s.trim())
    .join(" ");
}

/**
 * The device link's path for ONE asset. Shared by both callers. NOT the
 * desktop page: it is the `/assets/<id>` landing route in app.ts, which sends
 * a phone to the mobile SPA and everything else to the desktop page — the
 * link is composed once for every reader, so the choice has to wait for the
 * request that follows it (utils/assetOpenLink.ts has the reasoning).
 */
function assetPath(assetId: string): string {
  return assetOpenPath(assetId);
}

/**
 * The device page for a WEB PUSH payload — the `assetPageUrl` sibling of
 * `ackUrlForPush`, and null for the same reason that one is never null is not
 * available here: an alert about Polaris itself, an integration or a user has
 * no asset, and the tray button has to disappear rather than point at
 * `#view=asset:undefined`. When there IS an asset it falls back to a relative
 * path (which the service worker resolves against its own origin) so the
 * button works on installs that never set a public URL — exactly the reason
 * assetPageUrl, whose callers embed it in EMAIL and therefore need an
 * absolute one, returns null in that case instead.
 */
export function assetUrlForPush(assetId: string | null | undefined): string | null {
  if (!assetId) return null;
  const base = publicBaseUrl();
  const path = assetPath(assetId);
  return base ? `${base}${path}` : path;
}

const ACK_TOKEN_RE = /\{ack\}/g;

/**
 * Fill the deferred `{ack}` token once the alert has an id. Called at delivery
 * expansion, not at compose time — see the TEMPLATE_VARIABLES note.
 * A null url (no POLARIS_PUBLIC_URL, so nothing in the mail could resolve)
 * renders empty, so a template that mentions {ack} degrades to a body without a
 * link rather than mailing the literal token.
 */
export function substituteAckToken(
  text: string,
  url: string | null,
  opts?: { html?: boolean },
): string {
  if (!text) return text;
  const value = url ?? "";
  return text.replace(ACK_TOKEN_RE, opts?.html ? escapeHtml(value) : value);
}

/** Where a push notification should land, per enrolling surface. */
export const PUSH_DEEP_LINK_PATHS = {
  desktop: "/automations.html",
  mobile: "/mobile.html#alerts",
} as const;

export type PushSurface = keyof typeof PUSH_DEEP_LINK_PATHS;

export function normalizePushSurface(value: unknown): PushSurface {
  return value === "mobile" ? "mobile" : "desktop";
}

/**
 * Deep link for a web-push payload. Unlike `notificationsPageUrl` this NEVER
 * returns null: when POLARIS_PUBLIC_URL is unset we emit a relative path,
 * which the service worker resolves fine via client.navigate()/openWindow().
 * That also removes the old failure mode where an unset public URL sent every
 * push to sw.js's hardcoded desktop fallback regardless of surface.
 */
export function pushDeepLinkUrl(surface: unknown): string {
  const path = PUSH_DEEP_LINK_PATHS[normalizePushSurface(surface)];
  const base = publicBaseUrl();
  return base ? `${base}${path}` : path;
}

/** "92m" → "1h 32m"-style elapsed formatting for {escalation.elapsed}. */
export function formatElapsed(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  const d = Math.floor(totalMin / 1440);
  const h = Math.floor((totalMin % 1440) / 60);
  const m = totalMin % 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}
