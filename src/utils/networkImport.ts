/**
 * src/utils/networkImport.ts — read a networks spreadsheet (IP management's
 * Import) into draft networks, each with the IP assignments listed under it.
 *
 * The file is ONE flat table, so it stays editable in any spreadsheet: a row
 * names a network (the Network column, a CIDR) and may also name one address
 * in it (IP Address + Hostname, MAC, Owner, Project, Notes). Rows that share a
 * Network are one network — its Name / VLAN / Description / Tags may sit on
 * any of them (the first filled value wins, a different later one is a
 * warning), and every row that carries an address adds one assignment. A row
 * with an address and a blank Network goes to the narrowest network in the
 * file that contains the address.
 *
 * Pure: everything here is judged from the file alone. What only the database
 * knows — the containing block, a network that already exists, an overlap with
 * one, an address already held, a FortiGate that needs a MAC — is the service's
 * (`services/subnetImportService.ts`). Problems are collected per row rather
 * than thrown, so the preview can show every one of them at once; only a file
 * that cannot be read as a networks list at all (no Network column, too big)
 * throws a 400.
 */

import { AppError } from "./errors.js";
import {
  buildLongestPrefixMatcher,
  canonicalIp,
  detectIpVersion,
  ipInCidr,
  isValidCidr,
  isValidIpAddress,
  normalizeCidr,
} from "./cidr.js";
import { isAllZeroMac, normalizeMacOrNull } from "./mac.js";

/** Per-file caps. Past them the file is refused with the count, never cut. */
export const NETWORK_IMPORT_LIMITS = {
  maxNetworks: 1_000,
  maxAssignments: 10_000,
} as const;

export type NetworkImportField =
  | "cidr" | "name" | "vlan" | "purpose" | "tags"
  | "ip" | "hostname" | "mac" | "owner" | "projectRef" | "notes";

/**
 * Header spellings each field answers to, compared with case, spaces,
 * underscores, dashes and dots removed ("IP Address" = "ip_address" = "IPAddress").
 * The first entry is the template's header.
 */
const NETWORK_IMPORT_HEADERS: Readonly<Record<NetworkImportField, readonly string[]>> = {
  cidr:       ["Network", "CIDR", "Subnet", "Network CIDR", "Prefix"],
  name:       ["Name", "Network Name", "Subnet Name"],
  vlan:       ["VLAN", "VLAN ID"],
  purpose:    ["Description", "Purpose", "Network Description"],
  tags:       ["Tags", "Tag", "Network Tags"],
  ip:         ["IP Address", "IP", "Address", "Assigned IP", "Host IP"],
  hostname:   ["Hostname", "Host", "Host Name", "Device", "Device Name"],
  mac:        ["MAC Address", "MAC"],
  owner:      ["Owner"],
  projectRef: ["Project", "Project Ref", "Project Reference"],
  notes:      ["Notes", "Note", "Comments", "Comment"],
};

/** The template's header row, in column order. */
export const NETWORK_IMPORT_TEMPLATE_HEADER: readonly string[] =
  (Object.keys(NETWORK_IMPORT_HEADERS) as NetworkImportField[]).map((f) => NETWORK_IMPORT_HEADERS[f][0]);

export interface DraftAssignment {
  /** The spreadsheet row, counting the header as row 1. */
  row: number;
  ip: string;
  hostname: string;
  macAddress?: string;
  owner?: string;
  projectRef?: string;
  notes?: string;
  errors: string[];
}

export interface DraftNetwork {
  /** The first row that named this network. */
  row: number;
  /** Normalized CIDR; the raw cell when it is not a CIDR (then `errors` says so). */
  cidr: string;
  name: string;
  vlan?: number;
  purpose?: string;
  tags: string[];
  errors: string[];
  warnings: string[];
  assignments: DraftAssignment[];
}

export interface NetworkImportDraft {
  networks: DraftNetwork[];
  /** Rows that belong to no network (an address no network in the file holds). */
  rowErrors: Array<{ row: number; message: string }>;
  /** Header cells the import does not read, so the operator sees what was ignored. */
  ignoredColumns: string[];
}

function headerKey(h: string): string {
  return h.toLowerCase().replace(/[\s_.\-]+/g, "");
}

/**
 * Which column holds each field. A header no field answers to is listed in
 * `ignored`; when two columns answer to one field the first is read.
 */
export function mapNetworkImportColumns(columns: readonly string[]): {
  map: Partial<Record<NetworkImportField, number>>;
  ignored: string[];
} {
  const byKey = new Map<string, NetworkImportField>();
  for (const [field, names] of Object.entries(NETWORK_IMPORT_HEADERS) as Array<[NetworkImportField, readonly string[]]>) {
    for (const n of names) byKey.set(headerKey(n), field);
  }
  const map: Partial<Record<NetworkImportField, number>> = {};
  const ignored: string[] = [];
  columns.forEach((c, i) => {
    const field = byKey.get(headerKey(c));
    if (!field) { ignored.push(c); return; }
    if (map[field] === undefined) map[field] = i;
    else ignored.push(c);
  });
  return { map, ignored };
}

/** Tags in one cell: separated by ";", "|" or "," (a quoted CSV cell may hold commas). */
export function splitTagCell(cell: string): string[] {
  const out: string[] = [];
  for (const t of cell.split(/[;|,]/)) {
    const v = t.trim();
    if (v && !out.some((o) => o.toLowerCase() === v.toLowerCase())) out.push(v);
  }
  return out;
}

/**
 * The networks in a parsed sheet, with their assignments, and every problem the
 * file alone shows. Row numbers count the header as row 1.
 */
export function buildNetworkImportDraft(sheet: { columns: readonly string[]; rows: readonly string[][] }): NetworkImportDraft {
  const { map, ignored } = mapNetworkImportColumns(sheet.columns);
  if (map.cidr === undefined) {
    throw new AppError(
      400,
      `The file has no Network column — name one column "Network" (or ${NETWORK_IMPORT_HEADERS.cidr.slice(1).map((h) => `"${h}"`).join(", ")}) and put each network's CIDR in it, e.g. 10.20.30.0/24`,
    );
  }
  const cell = (r: readonly string[], f: NetworkImportField): string => {
    const i = map[f];
    return i === undefined ? "" : (r[i] ?? "").trim();
  };

  const networks: DraftNetwork[] = [];
  const byKey = new Map<string, DraftNetwork>();
  const rowErrors: NetworkImportDraft["rowErrors"] = [];
  /** Address rows whose Network cell was blank — placed once every network is known. */
  const unplaced: Array<{ row: number; r: readonly string[] }> = [];

  const networkFor = (raw: string, row: number): DraftNetwork => {
    const valid = isValidCidr(raw);
    const key = valid ? normalizeCidr(raw) : `invalid:${raw}`;
    let net = byKey.get(key);
    if (!net) {
      net = { row, cidr: valid ? key : raw, name: "", tags: [], errors: [], warnings: [], assignments: [] };
      if (!valid) net.errors.push(`"${raw}" is not a network in CIDR notation (e.g. 10.20.30.0/24)`);
      // IPv4 only: an IPv6 CIDR's normalized spelling differs from a typed one
      // (case, zero runs) without any host bits being dropped.
      else if (detectIpVersion(key) === "v4" && key !== raw) net.warnings.push(`${raw} has host bits set — imported as ${key}`);
      byKey.set(key, net);
      networks.push(net);
    }
    return net;
  };

  const mergeField = (net: DraftNetwork, label: string, row: number, current: string | number | undefined, next: string | number, set: () => void) => {
    if (current === undefined || current === "") { set(); return; }
    if (String(current) !== String(next)) {
      net.warnings.push(`Row ${row} gives ${label} "${next}"; "${current}" from an earlier row is kept`);
    }
  };

  sheet.rows.forEach((r, idx) => {
    const row = idx + 2;
    const netCell = cell(r, "cidr");
    const ipCell = cell(r, "ip");
    if (!netCell) {
      if (ipCell) unplaced.push({ row, r });
      else rowErrors.push({ row, message: "No Network and no IP Address — the row was skipped" });
      return;
    }
    const net = networkFor(netCell, row);

    const name = cell(r, "name");
    if (name) mergeField(net, "Name", row, net.name, name, () => { net.name = name; });
    const purpose = cell(r, "purpose");
    if (purpose) mergeField(net, "Description", row, net.purpose, purpose, () => { net.purpose = purpose; });
    const vlanCell = cell(r, "vlan");
    if (vlanCell) {
      const vlan = /^\d+$/.test(vlanCell) ? Number(vlanCell) : NaN;
      if (!Number.isInteger(vlan) || vlan < 1 || vlan > 4094) {
        net.errors.push(`Row ${row}: VLAN "${vlanCell}" is not a number from 1 to 4094`);
      } else {
        mergeField(net, "VLAN", row, net.vlan, vlan, () => { net.vlan = vlan; });
      }
    }
    for (const t of splitTagCell(cell(r, "tags"))) {
      if (!net.tags.some((o) => o.toLowerCase() === t.toLowerCase())) net.tags.push(t);
    }
    if (ipCell) net.assignments.push(draftAssignment(r, row, cell));
  });

  // Blank-Network address rows: the narrowest valid network in the file holding the address.
  if (unplaced.length) {
    const match = buildLongestPrefixMatcher(networks.filter((n) => isValidCidr(n.cidr)));
    for (const { row, r } of unplaced) {
      const ip = canonicalIp(cell(r, "ip")) ?? cell(r, "ip");
      const hits = isValidIpAddress(ip) ? match(ip) : [];
      if (hits.length !== 1) {
        rowErrors.push({
          row,
          message: isValidIpAddress(ip)
            ? `${ip} is in no network listed in this file — put its network's CIDR in the Network column`
            : `"${cell(r, "ip")}" is not an IP address, and the row names no network`,
        });
        continue;
      }
      hits[0].assignments.push(draftAssignment(r, row, cell));
    }
  }

  // File order everywhere: placed rows were appended after the explicit ones.
  rowErrors.sort((a, b) => a.row - b.row);
  for (const net of networks) {
    if (!net.name && isValidCidr(net.cidr)) net.name = net.cidr;
    net.assignments.sort((a, b) => a.row - b.row);
    validateAssignments(net);
  }

  const assignmentCount = networks.reduce((s, n) => s + n.assignments.length, 0);
  if (networks.length > NETWORK_IMPORT_LIMITS.maxNetworks) {
    throw new AppError(400, `The file lists ${networks.length.toLocaleString("en-US")} networks — at most ${NETWORK_IMPORT_LIMITS.maxNetworks.toLocaleString("en-US")} can be imported at once. Split it into smaller files.`);
  }
  if (assignmentCount > NETWORK_IMPORT_LIMITS.maxAssignments) {
    throw new AppError(400, `The file lists ${assignmentCount.toLocaleString("en-US")} IP assignments — at most ${NETWORK_IMPORT_LIMITS.maxAssignments.toLocaleString("en-US")} can be imported at once. Split it into smaller files.`);
  }
  return { networks, rowErrors, ignoredColumns: ignored };
}

function draftAssignment(
  r: readonly string[],
  row: number,
  cell: (r: readonly string[], f: NetworkImportField) => string,
): DraftAssignment {
  const rawIp = cell(r, "ip");
  const a: DraftAssignment = {
    row,
    ip: (isValidIpAddress(rawIp) ? canonicalIp(rawIp) : null) ?? rawIp,
    hostname: cell(r, "hostname"),
    errors: [],
  };
  const mac = cell(r, "mac");
  if (mac) {
    if (isAllZeroMac(mac)) a.errors.push("The all-zero MAC means \"no MAC\" — leave the cell blank instead");
    else {
      const norm = normalizeMacOrNull(mac);
      if (norm) a.macAddress = norm;
      else a.errors.push(`"${mac}" is not a MAC address (12 hex digits, with optional :, - or . separators)`);
    }
  }
  const owner = cell(r, "owner");
  if (owner) a.owner = owner;
  const projectRef = cell(r, "projectRef");
  if (projectRef) a.projectRef = projectRef;
  const notes = cell(r, "notes");
  if (notes) a.notes = notes;
  return a;
}

/** Address checks that need the network: valid, inside it, named, not listed twice. */
function validateAssignments(net: DraftNetwork): void {
  const cidrOk = isValidCidr(net.cidr);
  const seen = new Map<string, number>();
  for (const a of net.assignments) {
    if (!isValidIpAddress(a.ip)) {
      a.errors.unshift(`"${a.ip}" is not an IP address`);
    } else if (cidrOk) {
      if (detectIpVersion(a.ip) !== detectIpVersion(net.cidr) || !ipInCidr(a.ip, net.cidr)) {
        a.errors.unshift(`${a.ip} is not inside ${net.cidr}`);
      } else {
        const first = seen.get(a.ip);
        if (first !== undefined) a.errors.unshift(`${a.ip} is already listed on row ${first}`);
        else seen.set(a.ip, a.row);
      }
    }
    if (!a.hostname) a.errors.push("Hostname is required");
  }
}
