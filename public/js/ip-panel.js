/**
 * public/js/ip-panel.js — Slide-over IP panel for networks page
 */

var _ipPanelSubnetId = null;
// The server "range": how many addresses one fetch loads. The table sorts,
// filters and pages all of them in the browser, so a network up to a /18 is
// one fetch; a wider one is walked range by range (_renderIpPanelRange).
var _ipPanelPage = 1;
var _ipPanelPageSize = 16384;
var _ipPanelData = null;
var _ipPanelDirty = false;
var _ipPanelLayout = null;
// Rows per list page (the "N / page" selector), persisted per user.
var _IP_PANEL_PAGE_SIZES = [25, 50, 100, 250, 500];
var _ipPanelListPageSize = 50;

// One per-user blob: column layout, rows per page, and the TableSF sort +
// filters — restored before the first render so the table paints as left.
function _saveIpPanelPrefs() {
  if (!_ipPanelLayout) return;
  PolarisPrefs.save("ip-panel", currentUsername, Object.assign(
    { layout: _ipPanelLayout.getPrefs(), pageSize: _ipPanelListPageSize },
    _ipPanelSF ? _ipPanelSF.getPrefs() : {}
  ));
}

function _restoreIpPanelPrefs() {
  var p = PolarisPrefs.load("ip-panel", currentUsername);
  if (!p) return;
  if (_IP_PANEL_PAGE_SIZES.indexOf(p.pageSize) >= 0) _ipPanelListPageSize = p.pageSize;
  if (_ipPanelSF) _ipPanelSF.setPrefs(p);
  if (_ipPanelLayout && p.layout) _ipPanelLayout.setPrefs(p.layout);
}
// When set, _renderIpList scrolls to and highlights the row whose IP matches.
// Cleared after a single render so subsequent page navigations don't keep
// re-scrolling.
var _ipPanelFocusIp = null;

// ─── Panel lifecycle ────────────────────────────────────────────────────────

function _ensurePanelDOM() {
  if (document.getElementById("ip-panel-overlay")) return;
  // Skeleton + backdrop / close / Escape / resize wiring: buildSlideover
  // (app.js). Escape goes to the topmost layer only — this panel can open over
  // the asset panel (an interface's "Open network") and under a modal (Reserve
  // IP), and in both cases the key belongs to whatever is on top.
  var built = buildSlideover({
    id: "ip-panel",
    // Share copies the network's link (public/js/share-link.js) — the panel,
    // not the address it may have been opened focused on.
    headerActions: window.PolarisShare
      ? '<button type="button" class="btn btn-glyph btn-glyph-share btn-sm btn-secondary" id="ip-panel-share" title="Share — copy a link to this network for another Polaris user">Share</button>'
      : "",
    bodyHTML: '<p class="empty-state">Loading...</p>',
    footer: true,
    close: closeIpPanel,
    resizeKey: "polaris.panel.width.ip",
  });
  var shareBtn = built.panel.querySelector("#ip-panel-share");
  if (shareBtn) shareBtn.addEventListener("click", function () {
    if (!_ipPanelSubnetId) return;
    var t = document.getElementById("ip-panel-title");
    window.PolarisShare.share("network", _ipPanelSubnetId, { title: (t && t.textContent) || "Network" });
  });
}

function openIpPanel(subnetId, opts) {
  _ensurePanelDOM();
  _ipPanelSubnetId = subnetId;
  _ipPanelDirty = false;
  // Optional focus: when an IP is supplied, jump to the page that contains
  // it so the subsequent render can scroll the row into view. Falls back to
  // page 1 for IPv6 (panel only lists existing reservations) or unparseable
  // CIDRs.
  var focusIp = opts && opts.focusIp ? String(opts.focusIp) : null;
  var subnetCidr = opts && opts.subnetCidr ? String(opts.subnetCidr) : null;
  var focusReservationId = opts && opts.focusReservationId ? String(opts.focusReservationId) : null;
  _ipPanelFocusIp = focusIp;
  _ipPanelPage = focusIp && subnetCidr
    ? _ipv4PageForIp(subnetCidr, focusIp, _ipPanelPageSize)
    : 1;
  document.getElementById("ip-panel-title").textContent = "Loading...";
  document.getElementById("ip-panel-meta").innerHTML = "";
  document.getElementById("ip-panel-body").innerHTML = '<p class="empty-state">Loading...</p>';
  document.getElementById("ip-panel-footer").innerHTML = "";
  // Paint over any slide-over already open (the asset panel this may have
  // been opened from) — DOM order is stacking order, so a closed overlay is
  // moved to the end of <body> before it slides in.
  raiseSlideover(document.getElementById("ip-panel-overlay"));
  revealOverlay(document.getElementById("ip-panel-overlay"));
  // focusReservationId path (dashboard / global-search deep links): fetch the
  // reservation to resolve its IP + parent subnet CIDR, then re-enter
  // openIpPanel with the resolved focusIp. Falls back to a plain panel open
  // if the lookup fails. Skipped when focusIp is already known.
  if (focusReservationId && !focusIp) {
    if (api && api.reservations && typeof api.reservations.get === "function") {
      api.reservations.get(focusReservationId).then(function (r) {
        if (!r || !r.ipAddress) { _fetchIpPage(); return; }
        var cidr = subnetCidr || (r.subnet && r.subnet.cidr) || null;
        _ipPanelFocusIp = r.ipAddress;
        _ipPanelPage = cidr ? _ipv4PageForIp(cidr, r.ipAddress, _ipPanelPageSize) : 1;
        _fetchIpPage();
      }, function () { _fetchIpPage(); });
      return;
    }
  }
  _fetchIpPage();
}

// Compute which page of the IP list contains `ip` for an IPv4 subnet.
// Returns 1 for unparseable input or non-IPv4 (IPv6 panel doesn't paginate
// by host offset — it only lists reservations).
function _ipv4PageForIp(subnetCidr, ip, pageSize) {
  var slash = subnetCidr.indexOf('/');
  if (slash < 0) return 1;
  var network = subnetCidr.slice(0, slash);
  var netInt = _ipv4ToInt(network);
  var ipInt = _ipv4ToInt(ip);
  if (netInt == null || ipInt == null) return 1;
  var offset = ipInt - netInt;
  if (offset < 0) return 1;
  return Math.floor(offset / pageSize) + 1;
}

function _ipv4ToInt(ip) {
  var parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  var n = 0;
  for (var i = 0; i < 4; i++) {
    var p = parseInt(parts[i], 10);
    if (isNaN(p) || p < 0 || p > 255 || String(p) !== parts[i]) return null;
    n = n * 256 + p;
  }
  return n;
}

function closeIpPanel() {
  var overlay = document.getElementById("ip-panel-overlay");
  if (overlay) overlay.classList.remove("open");
  document.querySelectorAll("tr.row-panel-active").forEach(function (r) {
    r.classList.remove("row-panel-active");
  });
  if (_ipPanelDirty && typeof loadSubnets === "function") loadSubnets();
  _ipPanelSubnetId = null;
  _ipPanelData = null;
  _ipPanelDirty = false;
}

async function _fetchIpPage() {
  try {
    var data = await api.subnets.ips(_ipPanelSubnetId, { page: _ipPanelPage, pageSize: _ipPanelPageSize });
    _ipPanelData = data;
    _renderPanelHeader(data);
    _renderIpList(data);
    _renderPanelFooter(data);
  } catch (err) {
    document.getElementById("ip-panel-body").innerHTML =
      '<p class="empty-state">Error: ' + escapeHtml(err.message) + '</p>';
  }
}

// ─── Render helpers ─────────────────────────────────────────────────────────

function _renderPanelHeader(data) {
  var s = data.subnet;
  document.getElementById("ip-panel-title").innerHTML =
    escapeHtml(s.name) + ' <code style="font-size:0.85rem;margin-left:4px">' + escapeHtml(s.cidr) + '</code>';

  var meta = '';
  if (s.status) {
    var badge = statusBadge(s.hasConflict ? "conflict" : s.status);
    meta += s.conflictMessage ? '<span title="' + escapeHtml(s.conflictMessage) + '" style="cursor:help">' + badge + '</span>' : badge;
  }
  if (s.vlan) meta += '<span class="badge badge-vlan">VLAN ' + s.vlan + '</span>';
  if (s.integration) meta += '<span style="font-size:0.78rem;color:var(--color-text-secondary)">Integration: <strong>' + escapeHtml(s.integration.name) + '</strong></span>';
  if (s.fortigateDevice && (!s.integration || s.integration.type !== 'windowsserver')) meta += '<span style="font-size:0.78rem;color:var(--color-text-secondary)">Sources: <strong>' + escapeHtml(s.fortigateDevice) + '</strong></span>';
  // "Discovered N minutes ago from <integration> DHCP" replaces the static
  // purpose string when we have both a lastDiscoveredAt timestamp and an
  // integration. Static `s.purpose` still renders for non-integration subnets
  // or rows that pre-date the lastDiscoveredAt column.
  var discoveredLine = _renderDiscoveredLine(s);
  if (discoveredLine) {
    meta += discoveredLine;
  } else if (s.purpose) {
    meta += '<span style="color:var(--color-text-tertiary)">' + escapeHtml(s.purpose) + '</span>';
  }
  if (data.ipv6) meta += '<span style="color:var(--color-warning);font-size:0.75rem">IPv6 — showing reservations only</span>';

  var headerBtns = '<span style="margin-left:auto;display:flex;gap:6px">' +
    '<div class="btn-dropdown-wrap">' +
      '<button class="btn btn-glyph btn-glyph-download btn-sm btn-secondary" id="ip-panel-export-btn" title="Export">Export</button>' +
      '<div class="btn-dropdown-menu" id="ip-panel-export-menu">' +
        '<button data-fmt="pdf">Export as PDF</button>' +
        '<button data-fmt="csv">Export as CSV</button>' +
      '</div>' +
    '</div>' +
    // Re-reads this page of addresses from Polaris — no device is queried,
    // so it shows for every reader, unlike Discover beside it.
    '<button type="button" class="btn btn-glyph btn-glyph-refresh btn-sm btn-secondary" id="ip-panel-reload-btn" title="Reload this network\'s addresses">Refresh</button>' +
    // Discover rewrites the network's rows: the server judges it on the
    // NETWORK (subnets:write, own-or-tagged — rule 141 (e)), so the button
    // reads the network's own verdict, not the reservations grant.
    (s.refreshEligible && canEditSubnet(s) ? '<button class="btn btn-sm btn-primary" id="ip-panel-refresh-btn" title="Query the FortiGate and update Polaris">Discover</button>' : '') +
    (canReserveIps() && !data.ipv6 ? '<button class="btn btn-sm btn-secondary" id="ip-panel-auto-alloc-btn">Auto-Allocate Next</button>' : '') +
    (canReserveIps() ? '<button class="btn btn-sm btn-primary" id="ip-panel-reserve-btn">+ Reserve IP</button>' : '') +
    '</span>';
  meta += headerBtns;

  document.getElementById("ip-panel-meta").innerHTML = meta;

  var allocBtn = document.getElementById("ip-panel-auto-alloc-btn");
  if (allocBtn) {
    allocBtn.addEventListener("click", function () {
      _openAutoAllocateModal(_ipPanelSubnetId);
    });
  }
  var btn = document.getElementById("ip-panel-reserve-btn");
  if (btn) {
    btn.addEventListener("click", function () {
      _openReserveModal(_ipPanelSubnetId, null);
    });
  }
  var reloadBtn = document.getElementById("ip-panel-reload-btn");
  if (reloadBtn) {
    // A successful fetch re-renders the header (and this button); a failed
    // one leaves it, so re-enable it here.
    reloadBtn.addEventListener("click", async function () {
      reloadBtn.disabled = true;
      await _fetchIpPage();
      reloadBtn.disabled = false;
    });
  }
  var refreshBtn = document.getElementById("ip-panel-refresh-btn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", function () {
      _openRefreshConfirmModal(s);
    });
  }
  var exportBtn = document.getElementById("ip-panel-export-btn");
  var exportMenu = document.getElementById("ip-panel-export-menu");
  if (exportBtn && exportMenu) {
    exportBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      exportMenu.classList.toggle("open");
    });
    exportMenu.addEventListener("click", function (e) { e.stopPropagation(); });
    exportMenu.querySelectorAll("button[data-fmt]").forEach(function (item) {
      item.addEventListener("click", function () {
        exportMenu.classList.remove("open");
        _exportIpPanel(item.getAttribute("data-fmt"));
      });
    });
  }
}

// A managed FortiSwitch/FortiAP row whose address the gate only LEASES — no
// MAC→IP reserved-address entry exists on the device. Discovery creates a
// fortiswitch/fortinap row for every managed device, including ones whose
// address it read out of the lease table, so without this distinction those rows
// rendered as authoritative reservations while the FortiGate's own DHCP page
// said "Not Reserved". `dhcpBinding === "reservation"` (a real binding) and null
// (never observed in DHCP — static, or not currently leasing) both stay
// authoritative; server-side `isSupersedableByCreate` draws the same line, so
// offering Reserve here can't produce a 409.
function _isLeaseBackedInfra(r) {
  if (!r || r.status !== "active") return false;
  if (r.sourceType !== "fortiswitch" && r.sourceType !== "fortinap") return false;
  return r.dhcpBinding === "lease";
}

/**
 * What the Status column says about one address, as { dotClass, label, tooltip }.
 *
 * Two segments, not one (business rule 77). An address can carry a FortiGate
 * VIP AND be handed out over DHCP, and the old single-winner ladder could only
 * report whichever fact it happened to test first — so an address with a VIP
 * and a lease said "DHCP Lease", an address with a VIP and a pending conflict
 * said "Conflict", and an operator refused a reservation because of a VIP had
 * no way to see the VIP anywhere in the table. The VIP is now a PREFIX on the
 * allocation, giving "VIP / Leased", "VIP / Reserved", "VIP / Conflict".
 *
 * The allocation half keeps every label the ladder already produced when it
 * stands alone, so nothing an operator learned to read has changed; the short
 * spellings are used only in the composed form, where the column has to fit two
 * facts. `VS` rather than `VIP` marks a load-balance Virtual Server, matching
 * the badge beside the hostname.
 *
 * The dot answers "is this address spoken for", so a VIP claims it (purple,
 * device config) whenever one is present — that is what makes VIP addresses
 * scannable down the column. The two dots that mean "somebody has to do
 * something" outrank it: a conflict and a permanently failed push stay red
 * whatever else is true of the address.
 *
 * `warn` is those same two states, and it drives the ⚠ beside the label. It is
 * deliberately NOT "this row has a tooltip": composing the VIP gives an
 * explanatory tooltip to rows where nothing is wrong ("VIP / Reserved" is a
 * healthy, deliberate reservation), and the renderer used to hang a red
 * conflict triangle off anything with a tooltip at all — which would have
 * turned a page of ordinary VIP addresses into a page of apparent problems.
 * The explanatory ones keep the help cursor and the hover text (`.status-note`)
 * and drop the icon; a bare VIP, an interface address, a DNS placeholder and a
 * lease-backed AP row lose a triangle they should not have had either.
 *
 * Pure and top-level so tests/unit/ipPanelStatusDom.test.ts can slice it out;
 * it reads only its arguments.
 */
// The date the Lease Expiry column shows. A lease-backed FortiSwitch/FortiAP
// row keeps its lease clock in leaseExpiresAt, not expiresAt — expiresAt on it
// would let the TTL job expire a live device's row — so fall back to it.
function _leaseExpiryOf(r) {
  if (!r) return null;
  return r.expiresAt || r.leaseExpiresAt || null;
}

function _ipStatusPresentation(r, ctx) {
  ctx = ctx || {};
  if (ctx.isSpecial) {
    return {
      dotClass: "ip-dot-reserved",
      label: ctx.specialType === "network" ? "Network" : "Broadcast",
      tooltip: "",
    };
  }

  var active = !!(r && r.status === "active");
  var vip = active && r.vipInfo ? r.vipInfo : null;
  var vipSeg = vip ? (vip.isVirtualServer ? "VS" : "VIP") : null;
  var vipTip = vip
    ? (vip.isVirtualServer ? "Virtual server" : "FortiGate VIP") +
      ' "' + (vip.name || "") + '"' +
      (vip.role ? " (" + vip.role + ")" : "") +
      (vip.device ? " on " + vip.device : "") +
      (vip.extip ? " — external " + vip.extip : "") + "."
    : "";

  var alloc = _ipAllocationPresentation(r, active, ctx);

  // A `vip` row with no allocation fact IS the VIP and nothing else.
  if (vipSeg && !alloc.short) {
    return {
      dotClass: alloc.urgent ? alloc.dotClass : "ip-dot-device-config",
      label: vipSeg,
      tooltip: (vipTip + " " + alloc.tooltip).trim(),
      warn: alloc.urgent,
    };
  }
  if (!vipSeg) {
    return { dotClass: alloc.dotClass, label: alloc.label, tooltip: alloc.tooltip, warn: alloc.urgent };
  }
  return {
    dotClass: alloc.urgent ? alloc.dotClass : "ip-dot-device-config",
    label: vipSeg + " / " + alloc.short,
    tooltip: (vipTip + " " + alloc.tooltip).trim(),
    warn: alloc.urgent,
  };
}

/**
 * The allocation half of the status: who holds the address and how.
 *
 * `label` is what the column shows when there is no VIP to compose with;
 * `short` is the composed spelling, and an empty `short` means "this row states
 * no allocation at all" — the case a bare VIP row lands in. `urgent` marks the
 * two states whose dot must survive composition.
 */
function _ipAllocationPresentation(r, active, ctx) {
  var none = { dotClass: "ip-dot-available", label: "Available", short: "", tooltip: "", urgent: false };
  if (!r) return none;

  if (r.conflictMessage) {
    return {
      dotClass: "ip-dot-conflict",
      label: "Conflict",
      short: "Conflict",
      tooltip: r.conflictMessage,
      urgent: true,
    };
  }
  if (active && r.pushStatus === "pending") {
    var qAttempts = typeof r.pushAttempts === "number" ? r.pushAttempts : 0;
    var qSince = r.pushQueuedAt ? _ipPanelTimeAgoVerbose(r.pushQueuedAt) : null;
    return {
      dotClass: "ip-dot-active",
      label: "Queued for push",
      short: "Queued",
      tooltip: "Polaris has reserved this IP but hasn't been able to write it to the FortiGate yet."
        + (qSince ? " Queued " + qSince + "." : "")
        + (qAttempts > 0 ? " Retry attempts: " + qAttempts + "." : "")
        + (r.pushError ? " Last error: " + r.pushError : ""),
      urgent: false,
    };
  }
  if (active && r.pushStatus === "failed_permanent") {
    return {
      dotClass: "ip-dot-conflict",
      label: "Push failed",
      short: "Push failed",
      tooltip: r.pushError || "Push hit a permanent error. Release the reservation, fix the underlying issue, or retry manually.",
      urgent: true,
    };
  }
  if (active && (r.sourceType === "dhcp_reservation" || r.owner === "dhcp-reservation")) {
    return { dotClass: "ip-dot-dhcp-reservation", label: "DHCP Reservation", short: "Reserved", tooltip: "", urgent: false };
  }
  if (active && r.sourceType === "external") {
    return {
      dotClass: "ip-dot-dhcp-reservation", label: "External IPAM", short: "External",
      tooltip: "Allocated in another IPAM and read by a Generic API integration. Released when that system stops listing it.",
      urgent: false,
    };
  }
  if (active && r.sourceType === "observed") {
    // Business rule 125: a sighting, not a claim — the address is free to reserve.
    return {
      dotClass: "ip-dot-dhcp-lease", label: "Observed", short: "Observed",
      tooltip: "The FortiGate saw a client using this IPv6 address (SLAAC or static). Not assigned by the gate; released a day after it was last seen. Reserving it replaces this row.",
      urgent: false,
    };
  }
  if (active && (r.sourceType === "dhcp_lease" || r.owner === "dhcp-lease")) {
    return { dotClass: "ip-dot-dhcp-lease", label: "DHCP Lease", short: "Leased", tooltip: "", urgent: false };
  }
  if (active && r.sourceType === "vip") {
    // The VIP row's own DHCP fact, recorded by discovery in the same column
    // and for the same reason as a managed switch's (business rule 23): the
    // gate can serve an address it also translates, and before this the row
    // had nowhere to say so.
    if (r.dhcpBinding === "reservation") {
      return {
        dotClass: "ip-dot-dhcp-reservation", label: "DHCP Reservation", short: "Reserved",
        tooltip: "The FortiGate also holds a MAC-to-IP reservation for this address.",
        urgent: false,
      };
    }
    if (r.dhcpBinding === "lease") {
      return {
        dotClass: "ip-dot-dhcp-lease", label: "DHCP Lease", short: "Leased",
        tooltip: "A client is also holding this address on a dynamic DHCP lease from the FortiGate.",
        urgent: false,
      };
    }
    return {
      dotClass: "ip-dot-device-config", label: "VIP", short: "",
      tooltip: "Reserve to claim it in Polaris — the VIP stays on the address either way.",
      urgent: false,
    };
  }
  if (active && r.sourceType === "virtual_server") {
    // Business rule 218: a load balancer's virtual server, reserved by its
    // widget. Its pass writes and releases it, so like an interface address it
    // is reported and not edited here.
    return {
      dotClass: "ip-dot-device-config",
      label: "Virtual server",
      short: "Virtual server",
      tooltip: "A load balancer's virtual server uses this address. Polaris reserved it from the table widget that reports it, and releases it when the virtual server goes. To stop it, untick Reserve each row's address on the widget.",
      urgent: false,
    };
  }
  if (active && r.sourceType === "interface_ip") {
    return {
      dotClass: "ip-dot-device-config",
      label: "Interface",
      short: "Interface",
      tooltip: "This address is configured directly on a device interface. It is owned by the device, so it cannot be reserved, released or edited from Polaris.",
      urgent: false,
    };
  }
  if (active && r.sourceType === "dns_resolved") {
    return {
      dotClass: "ip-dot-dhcp-lease",
      label: "DNS Resolved",
      short: "DNS",
      tooltip: "Auto-discovered from asset inventory; no DHCP record exists yet.",
      urgent: false,
    };
  }
  if (_isLeaseBackedInfra(r)) {
    var isAp = r.sourceType === "fortinap";
    return {
      dotClass: "ip-dot-dhcp-lease",
      label: isAp ? "FortiAP (lease)" : "FortiSwitch (lease)",
      short: isAp ? "AP lease" : "Switch lease",
      tooltip: "This address is held by a managed " + (isAp ? "FortiAP" : "FortiSwitch")
        + " via a dynamic DHCP lease — the FortiGate has no MAC-to-IP reservation for it, "
        + "so it reports the address as \"Not Reserved\". Reserve to claim it in Polaris"
        + (ctx && ctx.pushEligible ? " and write the reservation to the gate." : "."),
      urgent: false,
    };
  }
  if (active) {
    return { dotClass: "ip-dot-active", label: "Active", short: "Reserved", tooltip: "", urgent: false };
  }
  if (r.status === "expired") {
    return { dotClass: "ip-dot-expired", label: "Expired", short: "Expired", tooltip: "", urgent: false };
  }
  if (r.status === "released") {
    return { dotClass: "ip-dot-released", label: "Released", short: "Released", tooltip: "", urgent: false };
  }
  return none;
}

// ─── The address table ──────────────────────────────────────────────────────
//
// The network's addresses (up to _ipPanelPageSize at once — one server
// "range"; only a network bigger than a /18 has more than one) are all in the
// browser, so TableSF sorts and filters every one of them and the list is paged
// client-side with renderPageControls, the Assets list's pager: Clear Filters
// and rows-per-page above the table, page navigation below it, the body
// scrolling under a frozen header between the two, the gear at the table's
// corner. Rows take the standard gestures (polaris-ui-canon →
// canon-tables-lists.md § Row context menu): click selects, click the address
// opens (Edit, else Reserve), double click opens, right click selects and shows
// the menu — over the selection when several rows are picked. The verbs that
// were an Actions column of buttons, and the Release Selected button, live in
// that menu.

var _ipPanelSF = null;
var _ipPanelRows = [];        // row models for the loaded range
var _ipPanelRowByIp = null;   // address → row model
var _ipPanelListPage = 1;
var _ipPanelPushEligible = false;

// One row of the table: the comparable fields TableSF reads, named for the
// columns' data-col-id so saved widths and order carry over, plus the record.
function _ipPanelRowModel(ip, pushEligible) {
  var isSpecial = ip.type === "network" || ip.type === "broadcast";
  var r = ip.reservation;
  // A released reservation means the IP has been freed — treat it as available.
  if (r && r.status === "released") r = null;
  var pres = _ipStatusPresentation(r, {
    isSpecial: isSpecial,
    specialType: ip.type,
    pushEligible: pushEligible,
  });
  var linkName = ip.assetId ? ((r && r.hostname) || ip.assetHostname || "") : "";
  var mac = (r && r.macAddress) || (r && r.notes ? (r.notes.match(/MAC:\s*([\w:]+)/) || [])[1] : null) || "";
  return {
    ip: ip.address,
    hostname: ip.assetId ? (linkName || "Asset") : ((r && r.hostname) || ""),
    mac: mac,
    owner: r ? (r.owner || "") : "",
    expiry: _leaseExpiryOf(r),
    status: pres.label,
    src: ip,
    r: r,
    pres: pres,
    isSpecial: isSpecial,
  };
}

/**
 * What can be done to one address: which Reserve (if any), and whether
 * Release / Edit / Retry apply. The ladder the Actions column used to draw its
 * buttons from, unchanged — the menu and the multi-row Release both read it, so
 * the two cannot disagree about a row.
 *
 * Edit / Release / Retry are a RESERVATIONS-permission decision:
 * canEditReservation() (reservations=fullwrite edits anyone's row, =write only
 * rows in the caller's write scope) — not canManageNetworks().
 */
function _ipRowVerbs(m) {
  var v = { reserve: null, release: false, edit: false, retry: false, isLeaseRow: false };
  if (m.isSpecial) return v;
  var r = m.r;
  var canEditThis = !!r && canEditReservation(r);
  var canReserve = canReserveIps();
  var active = !!(r && r.status === "active");
  // Lease rows say "Revoke" (the FortiGate forgets the current lease but the
  // same client can re-acquire it); everything else says "Release".
  v.isLeaseRow = active && (r.sourceType === "dhcp_lease" || r.owner === "dhcp-lease");
  if (active && (r.sourceType === "dhcp_reservation" || r.owner === "dhcp-reservation")) {
    // Already a DHCP reservation on the device — no Reserve. Tested before the
    // lease branch, as the status pill is, so a stale owner="dhcp-lease"
    // placeholder on a dhcp_reservation row can't trip it.
    v.release = v.edit = canEditThis;
  } else if (v.isLeaseRow || (active && r.sourceType === "observed")) {
    // An observed IPv6 sighting (business rule 125) is claimable exactly like
    // a lease — createReservation supersedes it server-side.
    v.reserve = canReserve ? "lease" : null;
    v.release = v.edit = canEditThis;
  } else if (active && r.sourceType === "vip") {
    // A VIP is device config: no Release and no Edit. Reserve is offered
    // (business rule 76) — the claim carries the VIP snapshot forward.
    v.reserve = canReserve ? "lease" : null;
  } else if (active && (r.sourceType === "interface_ip" || r.sourceType === "virtual_server")) {
    // The device's own interface address, or a virtual server's (rule 218,
    // written and released by its widget): reported, nothing more.
  } else if (active && r.sourceType === "dns_resolved") {
    // A system placeholder; Reserve promotes it. No Release — the row would
    // reappear on the next reconcile while the asset still holds the IP.
    v.reserve = canReserve ? "dns" : null;
    v.edit = canEditThis;
  } else if (_isLeaseBackedInfra(r)) {
    // Reserve reuses the lease take-over path. No Release, for the
    // dns_resolved reason: discovery re-creates the managed device's row.
    v.reserve = canReserve ? "lease" : null;
    v.edit = canEditThis;
  } else if (active) {
    // Retry for queued rows: pending (still trying) and failed_permanent ("I
    // fixed the gate-side collision, push it now").
    v.retry = canEditThis && (r.pushStatus === "pending" || r.pushStatus === "failed_permanent");
    v.release = v.edit = canEditThis;
  } else if (r && r.status === "expired") {
    v.reserve = canReserve ? "plain" : null;
    v.edit = canEditThis;
  } else if (!r) {
    v.reserve = canReserve ? "plain" : null;
  }
  return v;
}

function _reserveFromRow(m, kind) {
  var r = m.r;
  if (kind === "lease") {
    _openLeaseReserveModal(_ipPanelSubnetId, m.ip, r.id, m.mac, (r && r.hostname) || "");
  } else if (kind === "dns") {
    _openReserveModal(_ipPanelSubnetId, m.ip, { hostname: (r && r.hostname) || "", mac: m.mac });
  } else {
    _openReserveModal(_ipPanelSubnetId, m.ip);
  }
}

function _openAssetFromIpRow(aid) {
  if (typeof PolarisPanels !== "undefined" && PolarisPanels.openAsset) { PolarisPanels.openAsset(aid); return; }
  window.location.href = "/assets.html#view=asset:" + encodeURIComponent(aid);
}

function _copyFromIpPanel(value) {
  copyTextToClipboard(value).then(function (ok) {
    showToast(ok ? "Copied " + value : "Copy failed", ok ? "success" : "error");
  });
}

/**
 * One row's menu. The open verb is primary — what a click on the address and a
 * double click on the row do: Edit where the caller may edit the reservation,
 * else Reserve, else Open asset; a row with none of them (a network /
 * broadcast address, an interface address) shows the menu on either click.
 */
function _ipRowMenuItems(m) {
  var v = _ipRowVerbs(m);
  var r = m.r;
  var items = [];
  if (v.edit) {
    items.push({ label: "Edit", primary: true, onSelect: function () { _openEditReservationModal(r.id); } });
  }
  if (v.reserve) {
    items.push({
      label: "Reserve",
      title: _ipPanelPushEligible ? "Reserve on the FortiGate" : "Reserve in Polaris",
      primary: !v.edit,
      onSelect: function () { _reserveFromRow(m, v.reserve); },
    });
  }
  if (v.retry) {
    items.push({ label: "Retry push", title: "Retry the push to the FortiGate now", onSelect: function () { _retryPushFromPanel(r.id); } });
  }
  if (m.src.assetId) {
    items.push({
      label: "Open asset",
      primary: !v.edit && !v.reserve,
      onSelect: function () { _openAssetFromIpRow(m.src.assetId); },
    });
  }
  if (items.length) items.push({ separator: true });
  items.push({ label: "Copy IP address", onSelect: function () { _copyFromIpPanel(m.ip); } });
  if (m.mac) items.push({ label: "Copy MAC address", onSelect: function () { _copyFromIpPanel(m.mac); } });
  if (r && r.hostname) items.push({ label: "Copy hostname", onSelect: function () { _copyFromIpPanel(r.hostname); } });
  if (v.release) {
    items.push({ separator: true });
    items.push({
      label: v.isLeaseRow ? "Revoke lease" : "Release reservation",
      danger: true,
      onSelect: function () { _confirmReleaseFromPanel(r.id); },
    });
  }
  return items;
}

/** The menu over a selection of several rows (a right click on one of them). */
function _ipBulkMenuItems(models) {
  var releasable = models.filter(function (m) { return _ipRowVerbs(m).release; });
  var skipped = models.length - releasable.length;
  var items = [{ heading: models.length + " selected" }];
  items.push({
    label: "Copy IP addresses",
    onSelect: function () {
      var text = models.map(function (m) { return m.ip; }).join("\n");
      copyTextToClipboard(text).then(function (ok) {
        showToast(ok ? "Copied " + models.length + " addresses" : "Copy failed", ok ? "success" : "error");
      });
    },
  });
  items.push({ separator: true });
  items.push({
    label: releasable.length ? "Release (" + releasable.length + ")" : "Release",
    danger: releasable.length > 0,
    disabled: releasable.length === 0,
    title: releasable.length === 0
      ? "None of the selected addresses holds a reservation you can release"
      : skipped > 0
        ? skipped + " of the selected addresses will be left alone: nothing to release there, or not yours to release"
        : "",
    onSelect: function () { _bulkReleaseFromPanel(releasable.map(function (m) { return m.r.id; })); },
  });
  items.push({ separator: true });
  items.push({ label: "Clear selection", onSelect: _ipPanelClearSelection });
  return items;
}

function _ipPanelSelectedModels() {
  var tbody = document.getElementById("ip-panel-tbody");
  if (!tbody || !_ipPanelRowByIp) return [];
  return Array.prototype.map.call(tbody.querySelectorAll(".panel-row-cb:checked"), function (cb) {
    return _ipPanelRowByIp.get(cb.getAttribute("data-ip"));
  }).filter(Boolean);
}

function _ipPanelClearSelection() {
  var tbody = document.getElementById("ip-panel-tbody");
  if (!tbody) return;
  tbody.querySelectorAll(".panel-row-cb:checked").forEach(function (cb) { cb.checked = false; });
  syncSelectedRows(tbody);
}

function _renderIpList(data) {
  var body = document.getElementById("ip-panel-body");
  _ipPanelPushEligible = !!(data.subnet && data.subnet.pushEligible);
  _ipPanelRows = data.ips.map(function (ip) { return _ipPanelRowModel(ip, _ipPanelPushEligible); });
  _ipPanelRowByIp = new Map();
  _ipPanelRows.forEach(function (m) { _ipPanelRowByIp.set(m.ip, m); });

  // The shell (header, filters, pager slots) is built once per panel open, so
  // a re-fetch after a Reserve / Edit / Release keeps the operator's scroll
  // position, page and filter inputs; openIpPanel's "Loading..." clears it.
  if (!document.getElementById("ip-panel-tbody")) _buildIpPanelShell(body);
  _renderIpPanelRange(data);

  // The Status filter's choices are the labels this range actually shows, plus
  // any the stored filter names, so a filter picked on another network is kept
  // (and matches nothing here) rather than silently dropped.
  var labels = {};
  _ipPanelRows.forEach(function (m) { labels[m.status] = true; });
  var stored = _ipPanelSF._filters.status;
  if (Array.isArray(stored)) stored.forEach(function (s) { labels[s] = true; });
  _ipPanelSF.setColumnOptions("status", Object.keys(labels).sort());

  // Focus (a deep link to one address): land on the list page that holds it.
  var focusIp = _ipPanelFocusIp;
  _ipPanelFocusIp = null;
  if (focusIp) {
    var idx = _ipPanelSF.apply(_ipPanelRows).findIndex(function (m) { return m.ip === focusIp; });
    if (idx >= 0) _ipPanelListPage = Math.floor(idx / _ipPanelListPageSize) + 1;
  }
  _renderIpRows();
  if (focusIp) {
    var tbody = document.getElementById("ip-panel-tbody");
    // Escape backslashes before quotes — quote-only escaping lets a trailing
    // backslash break out of the attribute selector string.
    var target = tbody && tbody.querySelector('tr[data-ip="' + focusIp.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"]');
    if (target) {
      target.classList.add("row-panel-active");
      target.scrollIntoView({ block: "center", behavior: "auto" });
    }
  }
}

function _buildIpPanelShell(body) {
  _ipPanelListPage = 1;
  body.innerHTML =
    '<div class="ip-panel-content">' +
      '<div id="ip-panel-range"></div>' +
      '<div id="ip-panel-pager-top"></div>' +
      '<div class="table-wrapper table-wrapper-panel-sticky ip-panel-table-wrap">' +
        '<table class="ip-table" data-sf-table-id="ip-panel"><thead><tr>' +
          '<th class="cb-col"></th>' +
          '<th data-col-id="__dot" data-col-no-resize="true" style="width:36px"></th>' +
          '<th data-col-id="ip" data-sf-key="ip" data-sf-type="ip" data-col-required="true">IP Address</th>' +
          '<th data-col-id="hostname" data-sf-key="hostname">Hostname</th>' +
          '<th data-col-id="mac" data-sf-key="mac">MAC Address</th>' +
          '<th data-col-id="owner" data-sf-key="owner">Owner</th>' +
          '<th data-col-id="expiry" data-sf-key="expiry" data-sf-type="date">Lease Expiry</th>' +
          '<th data-col-id="status" data-sf-key="status" data-sf-options="">Status</th>' +
        '</tr></thead><tbody id="ip-panel-tbody"></tbody></table>' +
      '</div>' +
      '<div id="ip-panel-pager"></div>' +
    '</div>';

  // TableSF first, then the layout — TableSF rewrites each th's innerHTML and
  // would wipe the resize handles (canon-tables-lists.md § Table column layout).
  _ipPanelSF = new TableSF("ip-panel-tbody", function () {
    _ipPanelListPage = 1;
    _renderIpRows();
    _saveIpPanelPrefs();
  });
  _ipPanelLayout = setupColumnLayout(body.querySelector(".ip-table"), { onChange: _saveIpPanelPrefs });
  _restoreIpPanelPrefs();
  _wireIpPanelTable(document.getElementById("ip-panel-tbody"));
  _wireIpPanelCopy(body);
}

// One delegated listener per gesture on the tbody, bound with the shell (a
// fresh tbody per panel open) — never per row per paint.
function _wireIpPanelTable(tbody) {
  tbody.addEventListener("change", function (e) {
    if (e.target && e.target.classList && e.target.classList.contains("panel-row-cb")) syncSelectedRows(tbody);
  });
  tbody.addEventListener("click", function (e) {
    // The hostname link opens the asset details slide-over in place over this
    // panel (PolarisPanels loads assets.js on demand). A modified click (Ctrl /
    // Shift / middle) keeps the href and opens the asset page in a new tab.
    var link = e.target.closest(".ip-asset-link");
    if (link && tbody.contains(link)) {
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      _openAssetFromIpRow(link.getAttribute("data-aid"));
      return;
    }
    var trigger = e.target.closest(".ip-row-menu");
    if (!trigger || !tbody.contains(trigger)) return;
    e.preventDefault();
    var m = _ipPanelRowByIp && _ipPanelRowByIp.get(trigger.getAttribute("data-ip"));
    if (!m) return;
    // A right click on one of SEVERAL selected rows acts on the selection;
    // anywhere else it is this row's menu (the right click has already made a
    // lone unselected row the whole selection).
    if (rowMenuGesture()) {
      var picked = _ipPanelSelectedModels();
      if (picked.length > 1 && picked.indexOf(m) >= 0) {
        showRowMenu(trigger, _ipBulkMenuItems(picked), { label: "Actions for " + picked.length + " selected addresses" });
        return;
      }
    }
    showRowMenu(trigger, _ipRowMenuItems(m), { label: "Actions for " + m.ip });
  });
}

// Only a network bigger than one range (a /17 or wider) gets this line: the
// table holds one range at a time, and sorting and filtering apply to it.
function _renderIpPanelRange(data) {
  var host = document.getElementById("ip-panel-range");
  if (!host) return;
  var ranges = data.ipv6 ? 1 : Math.max(1, Math.ceil(data.totalIps / data.pageSize));
  if (ranges <= 1 || !data.ips.length) { host.innerHTML = ""; host.className = ""; return; }
  host.className = "ip-panel-range";
  host.innerHTML =
    '<span>Showing ' + escapeHtml(data.ips[0].address) + ' – ' + escapeHtml(data.ips[data.ips.length - 1].address) +
      ' (range ' + _ipPanelPage + ' of ' + ranges + ', ' + data.ips.length + ' of ' + data.totalIps + ' addresses). Sorting and filters apply to this range.</span>' +
    '<button type="button" class="btn btn-sm btn-secondary" id="ip-range-prev"' + (_ipPanelPage <= 1 ? ' disabled' : '') + '>&laquo; Previous range</button>' +
    '<button type="button" class="btn btn-sm btn-secondary" id="ip-range-next"' + (_ipPanelPage >= ranges ? ' disabled' : '') + '>Next range &raquo;</button>';
  host.querySelector("#ip-range-prev").addEventListener("click", function () { _ipPanelPage--; _ipPanelListPage = 1; _fetchIpPage(); });
  host.querySelector("#ip-range-next").addEventListener("click", function () { _ipPanelPage++; _ipPanelListPage = 1; _fetchIpPage(); });
}

function _renderIpRows() {
  var tbody = document.getElementById("ip-panel-tbody");
  if (!tbody || !_ipPanelSF) return;
  var rows = _ipPanelSF.apply(_ipPanelRows);
  var total = rows.length;
  var pages = Math.max(1, Math.ceil(total / _ipPanelListPageSize));
  if (_ipPanelListPage > pages) _ipPanelListPage = pages;
  if (_ipPanelListPage < 1) _ipPanelListPage = 1;
  var start = (_ipPanelListPage - 1) * _ipPanelListPageSize;
  var slice = rows.slice(start, start + _ipPanelListPageSize);
  tbody.innerHTML = slice.length
    ? slice.map(_ipRowHtml).join("")
    : '<tr><td colspan="8" class="empty-state">' +
        (_ipPanelRows.length ? "No addresses match the filters" : "No IPs to display") + '</td></tr>';
  syncSelectedRows(tbody);

  renderPageControls("ip-panel-pager", total, _ipPanelListPageSize, _ipPanelListPage, function (p) {
    _ipPanelListPage = p;
    _renderIpRows();
    _ipPanelScrollTop();
  }, function (size) {
    _ipPanelListPageSize = size;
    _ipPanelListPage = 1;
    _renderIpRows();
    _ipPanelScrollTop();
    _saveIpPanelPrefs();
  }, {
    topNav: false,
    itemLabel: "addresses",
    pageSizes: _IP_PANEL_PAGE_SIZES,
    actionButtons: [{
      label: "Clear Filters",
      title: "Clear every column filter on this list",
      onClick: function () {
        if (!_ipPanelSF) return;
        _ipPanelSF.clearFilters();
        _ipPanelListPage = 1;
        _renderIpRows();
        _saveIpPanelPrefs();
      },
    }],
  });
}

function _ipPanelScrollTop() {
  var wrap = document.querySelector("#ip-panel-body .ip-panel-table-wrap");
  if (wrap) wrap.scrollTop = 0;
}

function _ipRowHtml(m) {
  var r = m.r;
  var ip = m.src;
  var pres = m.pres;

  // A row linked to an asset renders its hostname as the link to that asset;
  // any other hostname / MAC is click-to-copy (.copy-on-click + data-copy, the
  // delegated handler in _wireIpPanelCopy). Plain dashes stay inert.
  var hostnameText;
  if (ip.assetId) {
    hostnameText = '<a href="/assets.html#view=asset:' + encodeURIComponent(ip.assetId) + '" class="ip-asset-link" data-aid="' + escapeHtml(ip.assetId) + '" title="Open asset details">' +
      escapeHtml(m.hostname) + '</a>';
  } else if (r && r.hostname) {
    hostnameText = '<span class="copy-on-click" data-copy="' + escapeHtml(r.hostname) + '" title="Click to copy">' + escapeHtml(r.hostname) + '</span>';
  } else if (r) {
    hostnameText = "-";
  } else {
    hostnameText = '<span style="color:var(--color-text-tertiary)">-</span>';
  }
  var vipBadge = "";
  if (r && r.vipInfo) {
    var vi = r.vipInfo;
    var vipKind = vi.isVirtualServer ? "Virtual server" : "VIP";
    var vipTip = vipKind + ": " + escapeHtml(vi.name || "") + " (" + escapeHtml(vi.role || "") + ") on " + escapeHtml(vi.device || "") + " — ext: " + escapeHtml(vi.extip || "");
    vipBadge = ' <span class="vip-badge" title="' + vipTip + '">' + (vi.isVirtualServer ? "VS" : "VIP") + '</span>';
  }
  var macDisplay = m.mac
    ? '<span class="mono copy-on-click" data-copy="' + escapeHtml(m.mac) + '" style="font-size:0.75rem" title="Click to copy">' + escapeHtml(m.mac) + '</span>'
    : '<span style="color:var(--color-text-tertiary)">-</span>';
  var ownerDisplay = !r
    ? '<span style="color:var(--color-text-tertiary)">-</span>'
    : escapeHtml(r.owner || "-");

  // The warning triangle marks a row whose STATE wants attention — the
  // presentation function decides which those are; an explanatory tooltip
  // alone ("VIP / Reserved") gets the help cursor and no ⚠ (business rule 77).
  var statusHtml = pres.tooltip
    ? '<span class="' + (pres.warn ? 'conflict-label' : 'status-note') + '" title="' + escapeHtml(pres.tooltip) + '">' + pres.label +
      (pres.warn ? ' <span class="conflict-icon">&#9888;</span>' : '') + '</span>'
    : pres.label;

  var leaseExpiry = m.expiry
    ? '<span style="font-size:0.75rem">' + escapeHtml(formatDate(m.expiry)) + '</span>'
    : '<span style="color:var(--color-text-tertiary)">-</span>';

  var addr = escapeHtml(m.ip);
  return '<tr data-row-menu-row' + (m.isSpecial ? ' class="ip-row-special"' : '') + ' data-ip="' + addr + '">' +
    '<td class="cb-col"><input type="checkbox" class="panel-row-cb" data-ip="' + addr + '"></td>' +
    '<td style="text-align:center"><span class="ip-status-dot ' + pres.dotClass + '"></span></td>' +
    '<td class="mono" style="font-size:0.8rem"><button type="button" class="row-menu-trigger ip-row-menu" data-ip="' + addr + '"' +
      ' aria-haspopup="menu" aria-expanded="false" title="Click to open, right-click for actions">' + addr + '</button></td>' +
    '<td>' + hostnameText + vipBadge + '</td>' +
    '<td>' + macDisplay + '</td>' +
    '<td>' + ownerDisplay + '</td>' +
    '<td>' + leaseExpiry + '</td>' +
    '<td style="font-size:0.78rem">' + statusHtml + '</td>' +
    '</tr>';
}

async function _retryPushFromPanel(rid) {
  try {
    var result = await api.reservations.retryPush(rid);
    var outcome = result && result.outcome;
    var msg;
    if (outcome === "synced") msg = "Pushed to FortiGate";
    else if (outcome === "transient") msg = "FortiGate still unreachable — kept queued";
    else if (outcome === "permanent") msg = "Push hit a permanent error — see reservation for details";
    else if (outcome === "superseded") msg = "Another row already has this IP — release this one to free the queue";
    else if (outcome === "cancelled") msg = "Subnet config changed — queue cleared, reservation kept as manual";
    else msg = "Retry: " + (outcome || "no change");
    showToast(msg, outcome === "synced" ? "success" : outcome === "transient" ? "info" : "error");
    _ipPanelDirty = true;
    _fetchIpPage();
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function _bulkReleaseFromPanel(ids) {
  if (!ids || !ids.length) return;
  var ok = await showConfirm("Release " + ids.length + " reservation" + (ids.length !== 1 ? "s" : "") + "? This will release those IPs.");
  if (!ok) return;
  var failed = 0;
  // One at a time: each release may push a delete to the FortiGate, and the
  // gate's API is the bottleneck, not this loop.
  for (var i = 0; i < ids.length; i++) {
    try { await api.reservations.release(ids[i]); }
    catch (e) { failed++; }
  }
  _ipPanelDirty = true;
  if (failed > 0) showToast(failed + " release(s) failed", "error");
  else showToast("Freed " + ids.length + " reservation" + (ids.length !== 1 ? "s" : ""));
  _fetchIpPage();
}

// Click-to-copy for the hostname / MAC cells. #ip-panel-body persists across
// renders (only its innerHTML is replaced), so this MUST bind exactly once —
// otherwise every re-render stacks another listener and one click fires N toasts.
function _wireIpPanelCopy(body) {
  if (body._copyDelegateBound) return;
  body._copyDelegateBound = true;
  body.addEventListener("click", function (e) {
    var target = e.target && e.target.closest ? e.target.closest(".copy-on-click") : null;
    if (!target || !body.contains(target)) return;
    var value = target.getAttribute("data-copy");
    if (!value) return;
    e.stopPropagation();
    _copyFromIpPanel(value);
  });
}

function _renderPanelFooter(data) {
  var footer = document.getElementById("ip-panel-footer");
  if (data.ipv6) {
    footer.innerHTML = '<span>' + data.ips.length + ' reservation' + (data.ips.length !== 1 ? 's' : '') + '</span>';
    return;
  }
  var reserved = 0;
  // Count from current page data + total for the summary
  data.ips.forEach(function (ip) {
    if (ip.reservation && ip.reservation.status === "active") reserved++;
  });
  // For multi-page, we show page-level counts
  var totalHosts = Math.max(0, data.totalIps - 2); // exclude network + broadcast
  var pct = totalHosts > 0 ? Math.round((reserved / totalHosts) * 100) : 0;
  var totalPages = Math.ceil(data.totalIps / data.pageSize);
  var pageNote = totalPages > 1 ? ' (this range)' : '';

  footer.innerHTML =
    '<span>' + reserved + ' of ' + totalHosts + ' IPs reserved' + pageNote + '</span>' +
    '<div class="util-bar-track"><div class="util-bar-fill" style="width:' + pct + '%;background:var(--color-accent)"></div></div>' +
    '<span>' + pct + '%</span>';
}

// ─── Reservation modals (reuse existing modal system) ───────────────────────

// Generate a PLACEHOLDER MAC for an IP reserved ahead of the device (see
// public/js/placeholder-mac.js — shared with the mobile sheet, which carried a
// byte-for-byte copy of this before). The prefix comes from the IP-panel payload
// so it tracks the operator's Server Settings → Identification value; the shared
// helper falls back to the compiled-in default when the payload predates it.
function _generateLocalMac() {
  var prefix = _ipPanelData && _ipPanelData.subnet
    ? _ipPanelData.subnet.macPlaceholderPrefix
    : null;
  return window.PolarisPlaceholderMac.generate(prefix);
}

function _macFieldMarkup(label, hint, valueAttr) {
  return '<div class="form-group"><label>' + label + '</label>' +
    '<div style="display:flex;gap:6px;align-items:stretch">' +
      '<input type="text" id="f-macAddress"' + (valueAttr || "") + ' placeholder="aa:bb:cc:dd:ee:ff" style="flex:1">' +
      '<button type="button" class="btn btn-secondary btn-sm" id="btn-gen-mac" title="' + escapeHtml(window.PolarisPlaceholderMac.buttonHint) + '">Generate</button>' +
    '</div>' +
    '<p class="hint">' + hint + '</p>' +
  '</div>';
}

// The Reservation notes field and its device-side budget counter. The budget
// math itself lives in public/js/reservation-notes.js, shared with the mobile
// sheets; the server (reservationPushService.assertReservationDescriptionFits)
// is what enforces it on save.

// The signed-in operator's username — what the server stamps as the
// reservation's `createdBy` and writes into the description prefix. Read
// defensively: `currentUsername` belongs to app.js and is null until the
// session fetch resolves, in which case the prefix is the shorter "Polaris: ".
function _signedInUsername() {
  return (typeof currentUsername === "string" && currentUsername) || "";
}

// The notes field, with the budget hint when the network pushes to a FortiGate.
// `opts`: { pushEligible, value, lock }.
function _notesFieldMarkup(opts) {
  var o = opts || {};
  return '<div class="form-group"><label>Reservation notes</label>' +
    '<textarea id="f-notes" placeholder="e.g. web-server-01"' + (o.lock || "") + '>' +
      escapeHtml(o.value || "") +
    '</textarea>' +
    (o.pushEligible ? '<p class="hint" id="f-notes-budget"></p>' : '') +
    '</div>';
}

// Live counter for the field above. `createdBy` is whose name the description
// will carry: the signed-in operator on a create, the ORIGINAL creator on an
// edit (updatePushedReservation re-composes from `reservation.createdBy`, not
// from whoever is editing). Recomputed on hostname keystrokes too, since the
// hostname is inside the same 255 characters.
function _wireNotesBudget(pushEligible, createdBy) {
  if (!pushEligible) return;
  var notes = document.getElementById("f-notes");
  var hint = document.getElementById("f-notes-budget");
  if (!notes || !hint) return;
  var hostEl = document.getElementById("f-hostname");
  function render() {
    var state = window.PolarisReservationNotes.hintFor(
      notes.value,
      hostEl ? hostEl.value : "",
      createdBy,
    );
    hint.textContent = state.text;
    hint.className = state.over > 0 ? "hint hint-error" : "hint";
    if (state.over > 0) notes.classList.add("input-error");
    else notes.classList.remove("input-error");
  }
  notes.addEventListener("input", render);
  if (hostEl) hostEl.addEventListener("input", render);
  render();
}

function _wireGenerateMacButton() {
  var btn = document.getElementById("btn-gen-mac");
  var input = document.getElementById("f-macAddress");
  if (!btn || !input) return;
  btn.addEventListener("click", function () {
    input.value = _generateLocalMac();
    input.focus();
    input.select();
  });
}

// ─── Auto-Allocate (single + multiple) ──────────────────────────────────────
//
// One modal, two modes. "Single IP" is the original flow: hostname + MAC, and
// the server picks the next free address at create time. "Multiple IPs" asks
// how many and whether they must be CONTIGUOUS, previews the addresses that
// would be taken, and gives the operator a row per address to name.
//
// The multiple flow deliberately creates one reservation PER REQUEST rather
// than posting a batch: a push-eligible network writes each reservation to the
// FortiGate, so a 40-address batch in one request would sit well past the
// proxy's read timeout with nothing to show for it. Per-row requests give
// progress while it runs and a per-row outcome when it finishes — including
// the honest case where an address was claimed by someone else between the
// preview and the create.
//
// Contiguity is refused rather than downgraded when it can't be met (the
// server reports the largest run available): a short run is not what was
// asked for, and scattering the remainder defeats the point of asking.
//
// Note what never appears in a preview: any address carrying an ACTIVE
// reservation, VIP rows included. The server builds its taken-set from every
// active reservation regardless of sourceType, so a FortiGate VIP is simply
// not an address auto-allocate can hand out.

var _allocMode = "single";
var _allocPreviewTimer = null;
var _allocPreviewSeq = 0;
var _allocSubnetId = null;

var ALLOC_MAX = 64; // mirrors MAX_BULK_ALLOCATE in reservationService.ts

// Batch-unique placeholder MAC. Collisions are vanishingly unlikely, but a
// duplicate MAC inside one DHCP scope is a real failure, so the retry is worth
// the three lines.
function _generateBatchMac(used) {
  for (var i = 0; i < 8; i++) {
    var mac = _generateLocalMac();
    if (!used || !used[mac.toLowerCase()]) {
      if (used) used[mac.toLowerCase()] = true;
      return mac;
    }
  }
  return _generateLocalMac();
}

function _allocAutoMacOn() {
  var cb = document.getElementById("f-automac");
  return !!(cb && cb.checked);
}

// Mark a MAC input as operator-owned the moment it is edited, so unticking
// "auto-generate" only clears the values Polaris put there.
function _wireMacAutoTracking(input) {
  if (!input) return;
  input.addEventListener("input", function () { input.setAttribute("data-auto", "0"); });
}

function _autoMacLabelText(mode, pushEligible) {
  var noun = mode === "multiple" ? "placeholder MAC addresses" : "a placeholder MAC address";
  return "Auto-generate " + noun +
    (pushEligible ? " (FortiGate DHCP reservations are MAC→IP)" : "");
}

function _openAutoAllocateModal(subnetId) {
  var s = _ipPanelData ? _ipPanelData.subnet : null;
  var subnetLabel = s ? escapeHtml(s.name) + ' (' + escapeHtml(s.cidr) + ')' : subnetId;
  var pushEligible = !!(s && s.pushEligible);
  _allocSubnetId = subnetId;
  _allocMode = "single";

  var macLabel = pushEligible ? 'MAC Address *' : 'MAC Address';
  var macHint = pushEligible
    ? 'Required &mdash; this network is configured to push reservations to FortiGate "' + escapeHtml((s && s.fortigateDevice) || '') + '". DHCP reservations are MAC&rarr;IP.'
    : 'Optional unless this network\'s integration pushes reservations to a FortiGate.';

  var body =
    '<div class="form-group"><label>Network</label><input type="text" value="' + subnetLabel + '" disabled></div>' +
    '<div class="form-group">' +
      '<label>Allocate</label>' +
      '<div style="display:flex;gap:6px">' +
        '<button type="button" class="btn btn-sm btn-primary alloc-mode-btn" data-mode="single">Single IP</button>' +
        '<button type="button" class="btn btn-sm btn-secondary alloc-mode-btn" data-mode="multiple">Multiple IPs</button>' +
      '</div>' +
    '</div>' +
    '<div id="alloc-pane-single">' +
      '<p class="hint" style="margin-bottom:12px">The next available host IP will be reserved automatically.</p>' +
      '<div class="form-group"><label>Hostname *</label><input type="text" id="f-hostname" placeholder="e.g. web-server-01"></div>' +
      _macFieldMarkup(macLabel, macHint) +
    '</div>' +
    '<div id="alloc-pane-multiple" style="display:none">' +
      '<div class="alloc-two-col">' +
        '<div class="form-group"><label>How Many?</label>' +
          '<input type="number" id="f-alloc-count" min="1" max="' + ALLOC_MAX + '" value="2">' +
          '<p class="hint">Up to ' + ALLOC_MAX + ' addresses at a time.</p>' +
        '</div>' +
        '<div class="form-group">' +
          '<label>Placement</label>' +
          '<div style="display:flex;align-items:center;gap:8px;margin-top:6px">' +
            '<input type="checkbox" id="f-alloc-contiguous" style="width:auto">' +
            '<label for="f-alloc-contiguous" style="margin:0">Contiguous addresses</label>' +
          '</div>' +
          '<p class="hint">An unbroken run. If the network has no gap that big, nothing is allocated.</p>' +
        '</div>' +
      '</div>' +
      '<div class="form-group">' +
        '<label>Addresses</label>' +
        '<p class="ipalloc-status" id="alloc-preview-status">Finding available addresses&hellip;</p>' +
        '<div id="alloc-preview-table"></div>' +
      '</div>' +
    '</div>' +
    checkboxRow("f-automac", _autoMacLabelText("single", pushEligible), pushEligible) +
    formDivider() +
    '<div class="form-group"><label>Owner</label><input type="text" id="f-owner" placeholder="e.g. platform-team"></div>' +
    '<div class="form-group"><label>Project Ref</label><input type="text" id="f-projectRef" placeholder="e.g. INFRA-001"></div>' +
    '<div class="form-group"><label>Expires At</label><input type="datetime-local" id="f-expiresAt"><p class="hint">Optional TTL</p></div>' +
    _notesFieldMarkup({ pushEligible: pushEligible });

  var footer = '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
    '<button class="btn btn-primary" id="btn-save">Auto-Allocate</button>';
  openModal("Auto-Allocate Next IP", body, footer);
  _wireGenerateMacButton();
  _wireNotesBudget(pushEligible, _signedInUsername());
  _wireMacAutoTracking(document.getElementById("f-macAddress"));

  // Auto-generate defaults ON only where a MAC is actually required. On a
  // network Polaris does not push to, a placeholder MAC is a marker nobody
  // asked for (business rule 26), so the operator opts in instead.
  if (pushEligible) {
    var singleMac = document.getElementById("f-macAddress");
    if (singleMac && !singleMac.value) {
      singleMac.value = _generateLocalMac();
      singleMac.setAttribute("data-auto", "1");
    }
  }

  Array.prototype.forEach.call(document.querySelectorAll(".alloc-mode-btn"), function (btn) {
    btn.addEventListener("click", function () { _setAllocMode(btn.getAttribute("data-mode"), pushEligible); });
  });
  document.getElementById("f-alloc-count").addEventListener("input", _scheduleAllocPreview);
  document.getElementById("f-alloc-contiguous").addEventListener("change", _scheduleAllocPreview);
  document.getElementById("f-automac").addEventListener("change", function () {
    _applyAutoMac(this.checked);
  });

  document.getElementById("btn-save").addEventListener("click", function () {
    if (_allocMode === "multiple") _submitMultipleAllocate(subnetId, pushEligible, this);
    else _submitSingleAllocate(subnetId, pushEligible, this);
  });
}

function _setAllocMode(mode, pushEligible) {
  if (mode !== "single" && mode !== "multiple") return;
  _allocMode = mode;
  Array.prototype.forEach.call(document.querySelectorAll(".alloc-mode-btn"), function (btn) {
    var active = btn.getAttribute("data-mode") === mode;
    btn.classList.toggle("btn-primary", active);
    btn.classList.toggle("btn-secondary", !active);
  });
  var single = document.getElementById("alloc-pane-single");
  var multi = document.getElementById("alloc-pane-multiple");
  if (single) single.style.display = mode === "single" ? "" : "none";
  if (multi) multi.style.display = mode === "multiple" ? "" : "none";

  // The row grid needs the room; the single form does not.
  var modalEl = document.querySelector("#modal-overlay .modal");
  if (modalEl) modalEl.classList.toggle("modal-wide", mode === "multiple");

  var title = document.querySelector("#modal-overlay .modal-header h3");
  if (title) title.textContent = mode === "multiple" ? "Auto-Allocate Next IPs" : "Auto-Allocate Next IP";

  var automacLabel = document.querySelector('label[for="f-automac"]');
  if (automacLabel) automacLabel.textContent = _autoMacLabelText(mode, pushEligible);

  if (mode === "multiple") _scheduleAllocPreview();
}

function _scheduleAllocPreview() {
  if (_allocPreviewTimer) clearTimeout(_allocPreviewTimer);
  _allocPreviewTimer = setTimeout(_refreshAllocPreview, 300);
}

async function _refreshAllocPreview() {
  var statusEl = document.getElementById("alloc-preview-status");
  var tableEl = document.getElementById("alloc-preview-table");
  if (!statusEl || !tableEl) return;

  var countEl = document.getElementById("f-alloc-count");
  var count = parseInt(countEl ? countEl.value : "", 10);
  var contiguous = !!(document.getElementById("f-alloc-contiguous") || {}).checked;

  if (!Number.isInteger(count) || count < 1 || count > ALLOC_MAX) {
    statusEl.className = "ipalloc-status error";
    statusEl.textContent = "Enter a number between 1 and " + ALLOC_MAX + ".";
    tableEl.innerHTML = "";
    return;
  }

  // Hostnames and operator-typed MACs survive a count change — they are keyed
  // by row position, which is what the operator is looking at.
  var typed = _collectAllocRows().map(function (r) {
    return { hostname: r.hostname, mac: r.mac, auto: r.auto };
  });

  var seq = ++_allocPreviewSeq;
  statusEl.className = "ipalloc-status";
  statusEl.textContent = "Finding available addresses…";
  try {
    var res = await api.reservations.nextAvailablePreview({
      subnetId: _allocSubnetId,
      count: count,
      contiguous: contiguous,
    });
    if (seq !== _allocPreviewSeq) return; // a later keystroke won the race
    var ips = (res && res.ips) || [];
    statusEl.className = "ipalloc-status";
    statusEl.textContent = ips.length + (ips.length === 1 ? " address" : " addresses")
      + (contiguous ? " (contiguous run)" : "")
      + " — nothing is reserved until you click Auto-Allocate.";
    _renderAllocRows(ips, typed);
  } catch (err) {
    if (seq !== _allocPreviewSeq) return;
    statusEl.className = "ipalloc-status error";
    statusEl.textContent = err.message || "Could not find available addresses";
    tableEl.innerHTML = "";
  }
}

function _renderAllocRows(ips, typed) {
  var tableEl = document.getElementById("alloc-preview-table");
  if (!tableEl) return;
  if (!ips.length) { tableEl.innerHTML = ""; return; }

  var auto = _allocAutoMacOn();
  var used = {};
  var rows = ips.map(function (ip, i) {
    var prior = typed && typed[i] ? typed[i] : null;
    var hostname = prior ? prior.hostname : "";
    var mac = "";
    var isAuto = true;
    if (prior && prior.mac && prior.auto === false) {
      mac = prior.mac;              // operator typed it — never overwrite
      isAuto = false;
    } else if (auto) {
      mac = _generateBatchMac(used);
    }
    if (mac) used[mac.toLowerCase()] = true;
    var placeholder = "e.g. web-server-" + (i + 1 < 10 ? "0" : "") + (i + 1);
    return '<div class="ipalloc-row" data-ip="' + escapeHtml(ip) + '">' +
      '<span class="ipalloc-ip" title="' + escapeHtml(ip) + '">' + escapeHtml(ip) + '</span>' +
      '<input type="text" class="ipalloc-hostname" placeholder="' + placeholder + '" value="' + escapeHtml(hostname) + '">' +
      '<input type="text" class="ipalloc-mac" placeholder="aa:bb:cc:dd:ee:ff" value="' + escapeHtml(mac) + '" data-auto="' + (isAuto ? "1" : "0") + '">' +
    '</div>';
  }).join("");

  tableEl.innerHTML =
    '<div class="ipalloc-header"><span>IP Address</span><span>Hostname *</span><span>MAC Address</span></div>' +
    '<div class="ipalloc-body">' + rows + '</div>';

  Array.prototype.forEach.call(tableEl.querySelectorAll(".ipalloc-mac"), _wireMacAutoTracking);
}

// Read the current rows back out of the DOM.
function _collectAllocRows() {
  var out = [];
  Array.prototype.forEach.call(document.querySelectorAll("#alloc-preview-table .ipalloc-row"), function (row) {
    var macEl = row.querySelector(".ipalloc-mac");
    var hostEl = row.querySelector(".ipalloc-hostname");
    out.push({
      ip: row.getAttribute("data-ip"),
      hostname: hostEl ? hostEl.value : "",
      mac: macEl ? macEl.value : "",
      auto: macEl ? macEl.getAttribute("data-auto") !== "0" : true,
      el: row,
    });
  });
  return out;
}

// Fill or clear the MACs Polaris owns when the auto-generate box is toggled.
function _applyAutoMac(on) {
  var used = {};
  if (_allocMode === "single") {
    var input = document.getElementById("f-macAddress");
    if (!input) return;
    if (on) {
      if (!input.value) { input.value = _generateLocalMac(); input.setAttribute("data-auto", "1"); }
    } else if (input.getAttribute("data-auto") === "1") {
      input.value = "";
    }
    return;
  }
  Array.prototype.forEach.call(document.querySelectorAll("#alloc-preview-table .ipalloc-mac"), function (input) {
    if (on) {
      if (!input.value) { input.value = _generateBatchMac(used); input.setAttribute("data-auto", "1"); }
      else used[input.value.toLowerCase()] = true;
    } else if (input.getAttribute("data-auto") === "1") {
      input.value = "";
    }
  });
}

// The four fields shared by every reservation in the batch.
function _collectAllocSharedFields() {
  var expiresVal = document.getElementById("f-expiresAt").value;
  return {
    owner: document.getElementById("f-owner").value.trim() || undefined,
    projectRef: document.getElementById("f-projectRef").value.trim() || undefined,
    expiresAt: expiresVal ? new Date(expiresVal).toISOString() : undefined,
    notes: document.getElementById("f-notes").value.trim() || undefined,
  };
}

async function _submitSingleAllocate(subnetId, pushEligible, btn) {
  btn.disabled = true;
  try {
    var macVal = document.getElementById("f-macAddress").value.trim();
    if (pushEligible && !macVal) {
      showToast("MAC address is required for reservations on this network", "error");
      btn.disabled = false;
      return;
    }
    var shared = _collectAllocSharedFields();
    var input = {
      subnetId: subnetId,
      hostname: document.getElementById("f-hostname").value.trim(),
      owner: shared.owner,
      projectRef: shared.projectRef,
      expiresAt: shared.expiresAt,
      notes: shared.notes,
      macAddress: macVal || undefined,
    };
    var reservation = await api.reservations.nextAvailable(input);
    closeModal();
    var pushStatus = reservation && reservation.pushStatus;
    var msg = "Reserved " + reservation.ipAddress;
    if (pushStatus === "synced") msg += " and pushed to FortiGate";
    else if (pushStatus === "pending") msg += " — queued for push (FortiGate unreachable; will retry automatically)";
    showToast(msg);
    _ipPanelDirty = true;
    _fetchIpPage();
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function _submitMultipleAllocate(subnetId, pushEligible, btn) {
  var rows = _collectAllocRows();
  if (!rows.length) {
    showToast("No addresses to allocate — choose a count first", "error");
    return;
  }

  // Validate the whole form BEFORE writing anything: a batch that stops
  // halfway on a missing hostname leaves the operator reconciling by hand.
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var bad = null;
    if (!r.hostname.trim()) bad = { msg: "Hostname is required for " + r.ip, sel: ".ipalloc-hostname" };
    else if (pushEligible && !r.mac.trim()) bad = { msg: "MAC address is required for " + r.ip + " on this network", sel: ".ipalloc-mac" };
    if (bad) {
      showToast(bad.msg, "error");
      var el = r.el.querySelector(bad.sel);
      if (el) { el.focus(); el.scrollIntoView({ block: "nearest" }); }
      return;
    }
  }

  var shared = _collectAllocSharedFields();
  var originalLabel = btn.textContent;
  btn.disabled = true;

  var results = [];
  for (var j = 0; j < rows.length; j++) {
    btn.textContent = "Allocating " + (j + 1) + " of " + rows.length + "…";
    var row = rows[j];
    try {
      var reservation = await api.reservations.create({
        subnetId: subnetId,
        ipAddress: row.ip,
        hostname: row.hostname.trim(),
        owner: shared.owner,
        projectRef: shared.projectRef,
        expiresAt: shared.expiresAt,
        notes: shared.notes,
        macAddress: row.mac.trim() || undefined,
      });
      results.push({
        ok: true,
        ip: reservation.ipAddress || row.ip,
        hostname: row.hostname.trim(),
        mac: row.mac.trim(),
        pushStatus: reservation.pushStatus || null,
      });
    } catch (err) {
      results.push({
        ok: false,
        ip: row.ip,
        hostname: row.hostname.trim(),
        mac: row.mac.trim(),
        error: err.message || "Failed",
      });
    }
  }

  btn.textContent = originalLabel;
  btn.disabled = false;

  var okCount = results.filter(function (r) { return r.ok; }).length;
  _ipPanelDirty = true;
  _fetchIpPage();
  _openAllocResultsModal(results, shared, okCount);
  showToast(
    okCount === results.length
      ? "Allocated " + okCount + (okCount === 1 ? " address" : " addresses")
      : "Allocated " + okCount + " of " + results.length + " — see the results for what failed",
    okCount === results.length ? "success" : "error",
  );
}

function _allocResultStatus(r) {
  if (!r.ok) return "Failed: " + r.error;
  if (r.pushStatus === "synced") return "Reserved · pushed to FortiGate";
  if (r.pushStatus === "pending") return "Reserved · queued for push";
  if (r.pushStatus === "failed_permanent") return "Reserved · push failed";
  return "Reserved";
}

function _openAllocResultsModal(results, shared, okCount) {
  var s = _ipPanelData ? _ipPanelData.subnet : null;
  var cidr = (s && s.cidr) || "this network";
  var rowsHtml = results.map(function (r) {
    return '<tr>' +
      '<td class="mono">' + escapeHtml(r.ip) + '</td>' +
      '<td>' + escapeHtml(r.hostname) + '</td>' +
      '<td class="mono">' + escapeHtml(r.mac || "—") + '</td>' +
      '<td' + (r.ok ? '' : ' style="color:var(--color-danger,#d9534f)"') + '>' + escapeHtml(_allocResultStatus(r)) + '</td>' +
    '</tr>';
  }).join("");

  var summary = okCount === results.length
    ? okCount + (okCount === 1 ? " address" : " addresses") + " reserved in " + escapeHtml(cidr) + "."
    : okCount + " of " + results.length + " reserved in " + escapeHtml(cidr) +
      ". The rest are listed below with the reason they failed.";

  var body =
    '<p class="hint" style="margin-bottom:12px">' + summary + '</p>' +
    '<table class="ipalloc-result-table">' +
      '<thead><tr><th>IP Address</th><th>Hostname</th><th>MAC Address</th><th>Status</th></tr></thead>' +
      '<tbody>' + rowsHtml + '</tbody>' +
    '</table>';

  var footer =
    '<button class="btn btn-secondary" id="btn-alloc-export">Export CSV</button>' +
    '<button class="btn btn-primary" onclick="closeModal()">Done</button>';

  openModal("Allocation Results", body, footer, { wide: true });

  document.getElementById("btn-alloc-export").addEventListener("click", function () {
    _exportAllocResults(results, shared, s);
  });
}

function _exportAllocResults(results, shared, s) {
  var headers = ["IP Address", "Hostname", "MAC Address", "Owner", "Project Ref", "Expires At", "Notes", "Network", "Status"];
  var rows = results.map(function (r) {
    return [
      r.ip,
      r.hostname,
      r.mac || "",
      shared.owner || "",
      shared.projectRef || "",
      shared.expiresAt ? formatDate(shared.expiresAt) : "",
      shared.notes || "",
      (s && s.cidr) || "",
      _allocResultStatus(r),
    ];
  });
  var slug = ((s && s.cidr) || "network").replace(/[\/]/g, "_");
  var filename = "polaris-allocated-" + slug + "-" + new Date().toISOString().slice(0, 10) + ".csv";
  downloadCsv(headers, rows, filename);
  showToast("Exported " + results.length + " rows to " + filename);
}

// ─── Discover ───────────────────────────────────────────────────────────────
// Operator-facing name since 2026-09-21; it was "Refresh" before, and the
// route, the service and the `subnet.refresh` Event keep that spelling because
// they are citation keys (an API client and every Event already in the log).

// Verbose "N minutes ago" used in the IP panel header — the more compact
// `timeAgo()` from app.js reads as "5m ago" which the design here wants
// spelled out ("5 minutes ago"). Falls back to a localized timestamp once
// the gap crosses a week.
function _ipPanelTimeAgoVerbose(dateStr) {
  if (!dateStr) return null;
  var t = new Date(dateStr).getTime();
  if (!isFinite(t)) return null;
  var diff = Math.floor((Date.now() - t) / 1000);
  if (diff < 30) return "just now";
  if (diff < 90) return "1 minute ago";
  if (diff < 3600) return Math.floor(diff / 60) + " minutes ago";
  if (diff < 5400) return "1 hour ago";
  if (diff < 86400) return Math.floor(diff / 3600) + " hours ago";
  if (diff < 86400 * 7) return Math.floor(diff / 86400) + " days ago";
  return "on " + new Date(dateStr).toLocaleDateString(undefined, timeZoneOpts());
}

function _renderDiscoveredLine(s) {
  if (!s || !s.lastDiscoveredAt || !s.integration) return null;
  var typeLabel = s.integration.type === "fortimanager"
    ? "FortiManager"
    : s.integration.type === "fortigate"
      ? "FortiGate"
      : s.integration.type === "windowsserver"
        ? "Windows Server"
        : (s.integration.name || "integration");
  var ago = _ipPanelTimeAgoVerbose(s.lastDiscoveredAt) || "recently";
  var iso = formatDateTime(s.lastDiscoveredAt);
  return '<span id="ip-panel-discovered-line" style="color:var(--color-text-tertiary)" ' +
    'title="' + escapeHtml(iso) + '">Discovered ' + escapeHtml(ago) +
    ' from ' + escapeHtml(typeLabel) + ' DHCP</span>';
}

function _openRefreshConfirmModal(s) {
  var device = (s && s.fortigateDevice) || "(unknown FortiGate)";
  var integration = (s && s.integration && s.integration.name) || "the integration";
  var lines = [
    "Polaris will query <strong>" + escapeHtml(device) + "</strong> via " +
      escapeHtml(integration) + " and reconcile this network&rsquo;s " +
      "DHCP reservations, live leases and firewall VIPs.",
    "Manual reservations on this network are not touched.",
  ];
  var body = '<div style="font-size:0.88rem;line-height:1.45">' +
    lines.map(function (l) { return '<p style="margin:0 0 0.6rem 0">' + l + '</p>'; }).join('') +
    '<p style="margin:0;color:var(--color-text-tertiary);font-size:0.78rem">' +
      'Network: <strong>' + escapeHtml(s.name) + '</strong> ' +
      '<code style="font-size:0.78rem">' + escapeHtml(s.cidr) + '</code>' +
    '</p></div>';
  var footer =
    '<button class="btn btn-secondary" id="ip-panel-refresh-cancel">Cancel</button>' +
    '<button class="btn btn-primary" id="ip-panel-refresh-confirm">Discover now</button>';
  openModal("Discover this network?", body, footer);

  document.getElementById("ip-panel-refresh-cancel").addEventListener("click", closeModal);
  document.getElementById("ip-panel-refresh-confirm").addEventListener("click", async function () {
    var confirmBtn = this;
    confirmBtn.disabled = true;
    confirmBtn.textContent = "Discovering...";
    try {
      var result = await api.subnets.refresh(_ipPanelSubnetId);
      closeModal();
      // Patch the in-memory subnet data so the next render uses the new
      // timestamp without waiting for a full reload, then re-render the
      // header (cheap; only DOM under #ip-panel-meta). After that, kick a
      // background _fetchIpPage so the IP list reflects new/released rows.
      if (_ipPanelData && _ipPanelData.subnet) {
        _ipPanelData.subnet.lastDiscoveredAt = result.lastDiscoveredAt;
        _renderPanelHeader(_ipPanelData);
      }
      var summaryParts = [];
      if (result.created) summaryParts.push(result.created + " added");
      if (result.updated) summaryParts.push(result.updated + " updated");
      if (result.released) summaryParts.push(result.released + " released");
      if (result.vipsStamped) summaryParts.push(result.vipsStamped + " VIP");
      if (result.vipsCleared) summaryParts.push(result.vipsCleared + " VIP cleared");
      if (result.skipped) summaryParts.push(result.skipped + " skipped (manual)");
      var summary = summaryParts.length > 0
        ? "Discovered — " + summaryParts.join(", ")
        : "Discovered — no changes";
      // A VIP table Polaris could not read is called out rather than folded
      // into the success line: the DHCP half really did reconcile, but every
      // VIP on this network is now as stale as it was before the click, and
      // silence there reads as "there are no VIPs" (business rule 53).
      if (result.vipError) {
        showToast(summary + ". Firewall VIPs were not read: " + result.vipError, "warning");
      } else {
        showToast(summary, "success");
      }
      _ipPanelDirty = true;
      _fetchIpPage();
    } catch (err) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = "Discover now";
      showToast(err.message || "Discovery failed", "error");
    }
  });
}

function _openReserveModal(subnetId, ipAddress, prefill) {
  var s = _ipPanelData ? _ipPanelData.subnet : null;
  var subnetLabel = s ? escapeHtml(s.name) + ' (' + escapeHtml(s.cidr) + ')' : subnetId;
  var pushEligible = !!(s && s.pushEligible);
  var prefillHostname = (prefill && prefill.hostname) || '';
  var prefillMac = (prefill && prefill.mac) || '';

  var macLabel = pushEligible ? 'MAC Address *' : 'MAC Address';
  var macHint = pushEligible
    ? 'Required &mdash; this network is configured to push reservations to FortiGate "' + escapeHtml((s && s.fortigateDevice) || '') + '". DHCP reservations are MAC&rarr;IP.'
    : 'Optional unless this network\'s integration pushes reservations to a FortiGate.';
  var body =
    '<div class="form-group"><label>Network</label><input type="text" value="' + subnetLabel + '" disabled></div>' +
    '<div class="form-group"><label>IP Address' + (ipAddress ? '' : ' *') + '</label>' +
      (ipAddress
        ? '<input type="text" value="' + escapeHtml(ipAddress) + '" disabled>'
        : '<input type="text" id="f-ipAddress" placeholder="e.g. ' + (s ? escapeHtml(s.cidr.replace(/\/.*/, '').replace(/\.0$/, '.10')) : '10.0.1.10') + '">') +
    '</div>' +
    '<div class="form-group"><label>Hostname *</label><input type="text" id="f-hostname" value="' + escapeHtml(prefillHostname) + '" placeholder="e.g. web-server-01"></div>' +
    _macFieldMarkup(macLabel, macHint, prefillMac ? ' value="' + escapeHtml(prefillMac) + '"' : '') +
    '<div class="form-group"><label>Owner</label><input type="text" id="f-owner" placeholder="e.g. platform-team"></div>' +
    '<div class="form-group"><label>Project Ref</label><input type="text" id="f-projectRef" placeholder="e.g. INFRA-001"></div>' +
    '<div class="form-group"><label>Expires At</label><input type="datetime-local" id="f-expiresAt"><p class="hint">Optional TTL</p></div>' +
    _notesFieldMarkup({ pushEligible: pushEligible });
  var footer = '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
    '<button class="btn btn-primary" id="btn-save">Create Reservation</button>';
  openModal("Reserve IP", body, footer);
  _wireGenerateMacButton();
  _wireNotesBudget(pushEligible, _signedInUsername());

  document.getElementById("btn-save").addEventListener("click", async function () {
    var btn = this;
    btn.disabled = true;
    try {
      var ipEl = document.getElementById("f-ipAddress");
      var expiresVal = document.getElementById("f-expiresAt").value;
      var macVal = document.getElementById("f-macAddress").value.trim();
      if (pushEligible && !macVal) {
        showToast("MAC address is required for reservations on this network", "error");
        btn.disabled = false;
        return;
      }
      var input = {
        subnetId: subnetId,
        ipAddress: ipAddress || (ipEl ? ipEl.value.trim() : undefined) || undefined,
        hostname: document.getElementById("f-hostname").value.trim(),
        owner: document.getElementById("f-owner").value.trim() || undefined,
        projectRef: document.getElementById("f-projectRef").value.trim() || undefined,
        expiresAt: expiresVal ? new Date(expiresVal).toISOString() : undefined,
        notes: document.getElementById("f-notes").value.trim() || undefined,
        macAddress: macVal || undefined,
      };
      var reservation = await api.reservations.create(input);
      closeModal();
      var pushStatus = reservation && reservation.pushStatus;
      var msg = "Reservation created";
      if (pushStatus === "synced") msg = "Reservation created and pushed to FortiGate";
      else if (pushStatus === "pending") msg = "Reservation created — queued for push (FortiGate unreachable; will retry automatically)";
      showToast(msg);
      _ipPanelDirty = true;
      _fetchIpPage();
    } catch (err) {
      // A dhcp_lease at the typed IP no longer 409s — createReservation
      // supersedes it server-side. A 409 here means a genuine authoritative
      // hold (manual reservation, VIP, dhcp_reservation, …) that must not be
      // silently clobbered, so surface it.
      showToast(err.message, "error");
    } finally {
      btn.disabled = false;
    }
  });
}

function _openLeaseReserveModal(subnetId, ipAddress, leaseId, prefillMac, prefillHostname) {
  var s = _ipPanelData ? _ipPanelData.subnet : null;
  var subnetLabel = s ? escapeHtml(s.name) + ' (' + escapeHtml(s.cidr) + ')' : subnetId;
  var pushEligible = !!(s && s.pushEligible);
  var fortigateDevice = (s && s.fortigateDevice) || '';

  var macLabel = pushEligible ? 'MAC Address *' : 'MAC Address';
  var macHint = pushEligible
    ? 'Required &mdash; this network is configured to push reservations to FortiGate "' + escapeHtml(fortigateDevice) + '". DHCP reservations are MAC&rarr;IP.'
    : 'Optional unless this network\'s integration pushes reservations to a FortiGate.';

  // Same modal serves plain DHCP leases and lease-backed managed FortiAP/
  // FortiSwitch rows; the sentence explaining what's about to be superseded
  // differs, since the latter isn't an anonymous client lease and discovery will
  // re-create its device row on the next cycle.
  var infraRow = null;
  var vipRow = null;
  if (_ipPanelData && Array.isArray(_ipPanelData.ips)) {
    for (var ii = 0; ii < _ipPanelData.ips.length; ii++) {
      if (_ipPanelData.ips[ii].address === ipAddress) {
        var here = _ipPanelData.ips[ii].reservation;
        if (_isLeaseBackedInfra(here)) infraRow = here;
        if (here && here.status === "active" && here.sourceType === "vip") vipRow = here;
        break;
      }
    }
  }
  var supersedeHint;
  if (vipRow) {
    // Say plainly that the VIP is not being touched. The operator is claiming
    // an address the FortiGate translates, and the one thing they need to know
    // is that nothing in the gate's NAT config changes — Polaris keeps
    // reporting the VIP on the address after the claim.
    var vipName = (vipRow.vipInfo && vipRow.vipInfo.name) || vipRow.hostname || "";
    supersedeHint = 'This address carries the FortiGate '
      + (vipRow.vipInfo && vipRow.vipInfo.isVirtualServer ? 'virtual server' : 'VIP')
      + (vipName ? ' "' + escapeHtml(vipName) + '"' : '')
      + '. The VIP itself is not changed and stays on the address; Polaris records your '
      + 'reservation alongside it, and the status reads "VIP / Reserved".';
  } else if (infraRow) {
    supersedeHint = 'This address is currently held by a managed '
      + (infraRow.sourceType === "fortinap" ? "FortiAP" : "FortiSwitch")
      + ' via a dynamic lease. That discovered row will be replaced with your reservation; '
      + 'the device keeps its current lease either way.';
  } else {
    supersedeHint = 'The existing DHCP lease will be released and replaced with a manual reservation.';
  }

  var body =
    '<div class="form-group"><label>Network</label><input type="text" value="' + subnetLabel + '" disabled></div>' +
    '<div class="form-group"><label>IP Address</label><input type="text" value="' + escapeHtml(ipAddress) + '" disabled></div>' +
    '<p class="hint" style="margin-bottom:12px">' + supersedeHint + '</p>' +
    '<div class="form-group"><label>Hostname</label><input type="text" id="f-hostname" value="' + escapeHtml(prefillHostname || "") + '" placeholder="e.g. web-server-01"></div>' +
    _macFieldMarkup(macLabel, macHint, ' value="' + escapeHtml(prefillMac || "") + '"') +
    '<div class="form-group"><label>Owner</label><input type="text" id="f-owner" placeholder="e.g. platform-team"></div>' +
    '<div class="form-group"><label>Project Ref</label><input type="text" id="f-projectRef" placeholder="e.g. INFRA-001"></div>' +
    '<div class="form-group"><label>Expires At</label><input type="datetime-local" id="f-expiresAt"><p class="hint">Optional TTL</p></div>' +
    _notesFieldMarkup({ pushEligible: pushEligible });
  var footer = '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
    '<button class="btn btn-primary" id="btn-save">Create Reservation</button>';
  openModal("Reserve IP", body, footer);
  _wireGenerateMacButton();
  _wireNotesBudget(pushEligible, _signedInUsername());

  document.getElementById("btn-save").addEventListener("click", async function () {
    var btn = this;
    btn.disabled = true;

    // Capture all values before any modal manipulation
    var macVal = document.getElementById("f-macAddress").value.trim();
    var hostname = document.getElementById("f-hostname").value.trim();
    var expiresVal = document.getElementById("f-expiresAt").value;
    var owner = document.getElementById("f-owner").value.trim();
    var projectRef = document.getElementById("f-projectRef").value.trim();
    var notes = document.getElementById("f-notes").value.trim();

    if (pushEligible && !macVal) {
      showToast("MAC address is required for reservations on this network", "error");
      btn.disabled = false;
      return;
    }

    var input = {
      subnetId: subnetId,
      ipAddress: ipAddress,
      hostname: hostname || undefined,
      owner: owner || undefined,
      projectRef: projectRef || undefined,
      expiresAt: expiresVal ? new Date(expiresVal).toISOString() : undefined,
      notes: notes || undefined,
      macAddress: macVal || undefined,
    };

    closeModal();

    if (pushEligible) {
      var confirmed = await _confirmPushReservation(ipAddress, macVal, fortigateDevice);
      if (!confirmed) return;
    }

    try {
      // No explicit release of the lease — a dhcp_lease is observed device
      // presence, not a user-owned reservation. createReservation supersedes
      // it server-side (releaseSupersededDhcpLeaseAt), so this is a plain
      // create gated only on the caller's reservations:write. (leaseId is no
      // longer needed here but kept in the signature for call-site clarity.)
      var reservation = await api.reservations.create(input);
      var pushStatus = reservation && reservation.pushStatus;
      var msg = "Reservation created";
      if (pushStatus === "synced") msg = "Reservation created and pushed to FortiGate";
      else if (pushStatus === "pending") msg = "Reservation created — queued for push (FortiGate unreachable; will retry automatically)";
      showToast(msg);
      _ipPanelDirty = true;
      _fetchIpPage();
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

function _confirmPushReservation(ipAddress, macAddress, fortigateDevice) {
  return new Promise(function (resolve) {
    var body =
      '<p>This network pushes DHCP reservations to FortiGate <strong>' + escapeHtml(fortigateDevice) + '</strong>.</p>' +
      '<p style="margin-top:8px">The reservation for <code>' + escapeHtml(ipAddress) + '</code>' +
      (macAddress ? ' (MAC <code>' + escapeHtml(macAddress) + '</code>)' : '') +
      ' will be written to the FortiGate\'s DHCP server. If the push fails, the reservation will not be created.</p>';
    var footer =
      '<button class="btn btn-secondary" id="btn-push-cancel">Cancel</button>' +
      '<button class="btn btn-primary" id="btn-push-confirm">Push &amp; Create</button>';
    openModal("Push to FortiGate?", body, footer);
    document.getElementById("btn-push-confirm").addEventListener("click", function () {
      closeModal();
      resolve(true);
    });
    document.getElementById("btn-push-cancel").addEventListener("click", function () {
      closeModal();
      resolve(false);
    });
  });
}

function _openEditReservationModal(reservationId) {
  // Read-only detection is a RESERVATIONS-permission decision:
  // reservations=fullwrite edits anyone's row, reservations=write edits only
  // own (createdBy). canEditReservation() encodes exactly that — earlier code
  // checked canManageNetworks() (subnets=fullwrite, unrelated) and compared
  // r.owner (display metadata), so a reservations:fullwrite user couldn't edit
  // another user's row.
  api.reservations.get(reservationId).then(function (r) {
    var readOnly = !canEditReservation(r);
    var lock = readOnly ? ' disabled class="field-locked"' : '';
    var subnetLabel = r.subnet ? escapeHtml(r.subnet.name) + " (" + escapeHtml(r.subnet.cidr) + ")" : r.subnetId;
    var expiresVal = r.expiresAt ? _toDatetimeLocal(r.expiresAt) : "";
    // Push-eligible reservations need a MAC because FortiOS DHCP reservations
    // are MAC→IP. The IP panel slide-in already passes `pushEligible` on the
    // subnet payload; mirror that for the MAC field UX in this modal.
    var panelSubnet = _ipPanelData ? _ipPanelData.subnet : null;
    var pushEligible = !!(panelSubnet && panelSubnet.pushEligible);
    var macLabel = pushEligible ? "MAC Address *" : "MAC Address";
    var macHint = pushEligible
      ? 'Pushed to FortiGate "' + escapeHtml((panelSubnet && panelSubnet.fortigateDevice) || "") + '" on save when changed.'
      : "Optional. Format: AA:BB:CC:DD:EE:FF (separators may be :, -, or .).";
    var banner = readOnly
      ? '<p class="hint" style="margin-bottom:12px">View-only — you don\'t have permission to edit this reservation.</p>'
      : '';
    var body = banner +
      '<div class="form-group"><label>Network</label><input type="text" value="' + subnetLabel + '" disabled></div>' +
      '<div class="form-group"><label>IP Address</label><input type="text" value="' + escapeHtml(r.ipAddress || "Full network") + '" disabled></div>' +
      '<div class="form-group"><label>Status</label>' + statusBadge(r.status) + '</div>' +
      '<div class="form-group"><label>Hostname</label><input type="text" id="f-hostname" data-title-name value="' + escapeHtml(r.hostname || "") + '"' + lock + '></div>' +
      '<div class="form-group"><label>' + macLabel + '</label>' +
        '<div style="display:flex;gap:6px;align-items:stretch">' +
          '<input type="text" id="f-mac" placeholder="AA:BB:CC:DD:EE:FF" value="' + escapeHtml(r.macAddress || "") + '" style="flex:1"' + lock + '>' +
          (readOnly ? "" : '<button type="button" class="btn btn-secondary btn-sm" id="btn-gen-mac-edit" title="' + escapeHtml(window.PolarisPlaceholderMac.buttonHint) + '">Generate</button>') +
        '</div>' +
        '<p class="hint">' + macHint + '</p></div>' +
      '<div class="form-group"><label>Owner</label>' +
        '<input type="text" id="f-owner" value="' + escapeHtml(r.owner) + '"' + lock + '>' +
        '<p class="hint">Saved-as-you unless you change this — your username is auto-stamped here on save.</p></div>' +
      '<div class="form-group"><label>Project Ref</label><input type="text" id="f-projectRef" value="' + escapeHtml(r.projectRef) + '"' + lock + '></div>' +
      '<div class="form-group"><label>Expires At</label><input type="datetime-local" id="f-expiresAt" value="' + expiresVal + '"' + lock + '></div>' +
      _notesFieldMarkup({ pushEligible: pushEligible && !readOnly, value: r.notes, lock: lock });
    var footer = readOnly
      ? '<button class="btn btn-secondary" onclick="closeModal()">Close</button>'
      : '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
        '<button class="btn btn-primary" id="btn-save">Save Changes</button>';
    openModal(readOnly ? "View Reservation" : "Edit Reservation", body, footer);

    // Snapshot pre-edit owner so we can omit it from the save body when the
    // operator didn't touch the field. Pairs with the server's "stamp caller
    // as owner when input.owner is undefined" auto-stamp rule.
    var originalOwner = r.owner || "";

    if (!readOnly) {
      // The device-side description keeps the ORIGINAL creator's name across
      // an edit, so the budget is computed against `r.createdBy` rather than
      // whoever is editing.
      _wireNotesBudget(pushEligible, r.createdBy);

      // Wire the Generate button on the MAC field. Uses a modal-local id
      // (`btn-gen-mac-edit`) so it doesn't collide with the reserve / auto-
      // allocate modals' Generate button id from `_macFieldMarkup`.
      var genBtn = document.getElementById("btn-gen-mac-edit");
      var macInput = document.getElementById("f-mac");
      if (genBtn && macInput) {
        genBtn.addEventListener("click", function () {
          macInput.value = _generateLocalMac();
          macInput.focus();
          macInput.select();
        });
      }

      document.getElementById("btn-save").addEventListener("click", async function () {
        var btn = this;
        btn.disabled = true;
        try {
          var expiresVal = document.getElementById("f-expiresAt").value;
          var macVal = document.getElementById("f-mac").value.trim();
          // Push-eligible subnets require a MAC. Catch it client-side so the
          // operator sees the error inline instead of an opaque 400 from the
          // service-layer validator.
          if (pushEligible && !macVal) {
            showToast("MAC address is required for this network — it pushes reservations to a FortiGate.", "error");
            btn.disabled = false;
            return;
          }
          var ownerVal = document.getElementById("f-owner").value.trim();
          var ownerChanged = ownerVal !== originalOwner;
          var input = {
            hostname: document.getElementById("f-hostname").value.trim() || undefined,
            // Only send owner when the operator actually changed it — that way
            // the server's auto-stamp ("input.owner === undefined → owner =
            // caller username") fires by default. Untouched fields don't carry
            // pre-filled values through to the write.
            owner: ownerChanged ? (ownerVal || undefined) : undefined,
            projectRef: document.getElementById("f-projectRef").value.trim() || undefined,
            expiresAt: expiresVal ? new Date(expiresVal).toISOString() : undefined,
            notes: document.getElementById("f-notes").value.trim() || undefined,
            // Always send macAddress so the service can detect "clear" vs
            // "unchanged" via the trailing-empty-string contract. The service
            // is the source of truth for whether the change is push-relevant.
            macAddress: macVal,
          };
          await api.reservations.update(reservationId, input);
          closeModal();
          showToast("Reservation updated");
          _ipPanelDirty = true;
          _fetchIpPage();
        } catch (err) {
          showToast(err.message, "error");
        } finally {
          btn.disabled = false;
        }
      });
    }
  }).catch(function (err) {
    showToast(err.message, "error");
  });
}

// Global alias so other scripts (e.g. search click-through) can open a
// reservation without needing to know about the ip-panel internals.
function openReservationModal(reservationId) {
  _openEditReservationModal(reservationId);
}

async function _confirmReleaseFromPanel(reservationId) {
  var ok = await showConfirm("Release this reservation? This will free the IP.");
  if (!ok) return;
  try {
    await api.reservations.release(reservationId);
    showToast("Reservation released");
    _ipPanelDirty = true;
    _fetchIpPage();
  } catch (err) {
    showToast(err.message, "error");
  }
}

function _toDatetimeLocal(isoStr) {
  var d = new Date(isoStr);
  var pad = function (n) { return String(n).padStart(2, "0"); };
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + "T" + pad(d.getHours()) + ":" + pad(d.getMinutes());
}

/* ─── Export (PDF / CSV) ──────────────────────────────────────────────────── */

async function _exportIpPanel(fmt) {
  if (!_ipPanelData) {
    showToast("No data to export", "error");
    return;
  }

  var data = _ipPanelData;
  var s = data.subnet;
  var totalPages = Math.max(1, Math.ceil(data.totalIps / data.pageSize));

  // If multi-page, confirm first
  var allIps = data.ips;
  if (totalPages > 1) {
    var ok = await showConfirm(
      "This network has " + data.totalIps + " IPs across " + totalPages + " pages. Export all?"
    );
    if (!ok) return;
  }

  await trackedPdfExport("Exporting " + s.name + " " + fmt.toUpperCase(), async function (signal) {
    if (totalPages > 1) {
      var qs = toQuery({ page: 1, pageSize: data.totalIps });
      var full = await request("GET", "/subnets/" + _ipPanelSubnetId + "/ips" + qs, undefined, signal);
      allIps = full.ips;
    }
    if (signal.aborted) return;
    if (fmt === "csv") _generateIpPanelCsv(s, allIps);
    else _generateIpPanelPdf(s, allIps);
  });
}

function _generateIpPanelPdf(s, allIps) {
  if (!window.jspdf || !window.jspdf.jsPDF) {
    throw new Error("PDF library not loaded. Check your internet connection and reload the page.");
  }
  var jsPDF = window.jspdf.jsPDF;
  var doc = new jsPDF({ orientation: "portrait", unit: "pt", format: "letter" });

  var now = new Date();
  var timestamp = now.toLocaleDateString(undefined, timeZoneOpts()) + " " + now.toLocaleTimeString(undefined, timeZoneOpts());

  // Header
  doc.setFontSize(16);
  doc.setTextColor(40, 40, 40);
  doc.text((_branding ? _branding.appName : "Polaris") + " \u2014 Network Detail", 40, 36);
  doc.setFontSize(9);
  doc.setTextColor(120, 120, 120);
  doc.text("Generated: " + timestamp, 40, 52);

  // Subnet info
  var yPos = 70;
  doc.setFontSize(12);
  doc.setTextColor(40, 40, 40);
  doc.text(s.name + "  (" + s.cidr + ")", 40, yPos);
  yPos += 16;
  doc.setFontSize(9);
  doc.setTextColor(100, 100, 100);
  var details = [];
  if (s.status) details.push("Status: " + s.status.charAt(0).toUpperCase() + s.status.slice(1));
  if (s.vlan) details.push("VLAN: " + s.vlan);
  if (s.purpose) details.push("Purpose: " + s.purpose);
  details.push("Total IPs: " + allIps.length);
  doc.text(details.join("  |  "), 40, yPos);
  yPos += 18;

  // Table
  var head = [["IP Address", "Hostname", "MAC Address", "Owner", "Lease Expiry", "Status"]];
  var body = allIps.map(function (ip) {
    var isSpecial = ip.type === "network" || ip.type === "broadcast";
    var r = ip.reservation;
    if (r && r.status === "released") r = null;
    // Same sentence the on-screen column shows, so a PDF handed to someone
    // else cannot disagree with the table it was exported from — an export
    // that flattened "VIP / Leased" back to "DHCP Lease" would be read as the
    // authoritative record precisely because it left the screen.
    var statusPres = _ipStatusPresentation(r, { isSpecial: isSpecial, specialType: ip.type });
    var statusLabel = r && r.conflictMessage
      ? statusPres.label + ": " + r.conflictMessage
      : statusPres.label;

    var macMatch = r && r.notes ? r.notes.match(/MAC:\s*([\w:]+)/) : null;
    var mac = macMatch ? macMatch[1] : "-";
    var owner = r ? (r.owner || "-") : "-";
    var expiry = _leaseExpiryOf(r) ? formatDate(_leaseExpiryOf(r)) : "-";

    return [
      ip.address,
      r ? (r.hostname || "-") : "-",
      mac,
      owner,
      expiry,
      statusLabel,
    ];
  });

  doc.autoTable({
    startY: yPos,
    head: head,
    body: body,
    theme: "grid",
    styles: { fontSize: 7.5, cellPadding: 3, overflow: "linebreak" },
    headStyles: { fillColor: [30, 30, 54], textColor: [230, 230, 230], fontStyle: "bold" },
    alternateRowStyles: { fillColor: [245, 245, 250] },
    margin: { left: 40, right: 40 },
    columnStyles: {
      0: { cellWidth: 100, font: "courier" },
    },
    didDrawPage: function (pgData) {
      var pageNum = doc.internal.getNumberOfPages();
      doc.setFontSize(8);
      doc.setTextColor(150, 150, 150);
      doc.text(
        "Page " + pgData.pageNumber + " of " + pageNum + "  |  " + s.name + " (" + s.cidr + ")",
        doc.internal.pageSize.getWidth() / 2,
        doc.internal.pageSize.getHeight() - 20,
        { align: "center" }
      );
    },
  });

  var filename = "polaris-network-" + s.cidr.replace(/[\/]/g, "_") + "-" + now.toISOString().slice(0, 10) + ".pdf";
  doc.save(filename);
  showToast("Exported " + allIps.length + " IPs to " + filename);
}

function _generateIpPanelCsv(s, allIps) {
  var headers = ["IP Address", "Hostname", "MAC Address", "Owner", "Lease Expiry", "Status"];
  var rows = allIps.map(function (ip) {
    var isSpecial = ip.type === "network" || ip.type === "broadcast";
    var r = ip.reservation;
    if (r && r.status === "released") r = null;
    // One status vocabulary across the table, the PDF and this CSV — see the
    // note in _generateIpPanelPdf. This ladder had drifted furthest: it had no
    // VIP branch at all, so a VIP address exported as "Active".
    var statusPres = _ipStatusPresentation(r, { isSpecial: isSpecial, specialType: ip.type });
    var statusLabel = r && r.conflictMessage
      ? statusPres.label + ": " + r.conflictMessage
      : statusPres.label;
    var macMatch = r && r.notes ? r.notes.match(/MAC:\s*([\w:]+)/) : null;
    var mac = macMatch ? macMatch[1] : "";
    var owner = r ? (r.owner || "") : "";
    var expiry = _leaseExpiryOf(r) ? formatDate(_leaseExpiryOf(r)) : "";
    return [ip.address, r ? (r.hostname || "") : "", mac, owner, expiry, statusLabel];
  });
  var filename = "polaris-network-" + s.cidr.replace(/[\/]/g, "_") + "-" + new Date().toISOString().slice(0, 10) + ".csv";
  downloadCsv(headers, rows, filename);
  showToast("Exported " + allIps.length + " IPs to " + filename);
}
