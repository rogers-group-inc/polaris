/**
 * public/js/assets-entity-table.js — a "table with history" profile widget on
 * the asset panel (business rule 202): the list of a device's named rows on
 * the Manufacturer Profile tab (a load balancer's virtual servers, a PDU's outlets), and
 * one row's page with its charts.
 *
 * The profile says which columns exist (`config`, from the read endpoint), so
 * nothing here knows what a row is. Loaded after assets-snmp.js, whose
 * `_customMibTabHTML` draws the placeholders `_loadEntityTables` fills.
 *
 * A widget the profile's layout shows as a COLUMN (a plain table widget or a
 * state probe) arrives as `extras` on the read, its reading for each row in
 * `row.extra`. A table made of such widgets alone is listed the same way,
 * under its layout table's id (`custom`).
 *
 * Data:  GET /assets/:id/entity-tables/:widgetId        (list)
 *        GET /assets/:id/entity-tables/:widgetId/row    (one row + series)
 */

// One entry per widget on the open asset: { data, filter, page, sf } — `sf` is
// the list's TableSF (per-column sort + filter), made new on every paint.
var _et = { assetId: null, tables: {} };
var ET_RANGES = [
  { value: "1h", label: "1h" }, { value: "12h", label: "12h" },
  { value: "24h", label: "24h" }, { value: "7d", label: "7d" },
];
var ET_ROW_RANGES = ET_RANGES.concat([{ value: "30d", label: "30d" }]);
var ET_SERIES_COLORS = ["var(--color-accent)", "var(--color-success)", "var(--color-sev-warning)", "var(--color-text-secondary)"];
// Units that step in thousands with an SI prefix (38 200 000 b/s → 38.2 Mb/s).
var ET_SI_UNITS = ["b/s", "bps", "B/s", "b", "B", "Hz", "pps"];

/**
 * An SNMP table indexed by a NAME carries it in the row's OID index as a
 * length followed by one number per character ("6.116.115.99.116.115.116" is
 * "tsctst"). Returns the text when the index is exactly that shape and every
 * character is printable, otherwise null — a numeric index stays as it is.
 */
function _decodeTextIndex(index) {
  var parts = String(index == null ? "" : index).replace(/^\./, "").split(".");
  if (parts.length < 2) return null;
  var n = Number(parts[0]);
  if (!Number.isInteger(n) || n < 1 || n !== parts.length - 1) return null;
  var out = "";
  for (var i = 1; i < parts.length; i++) {
    var c = Number(parts[i]);
    if (!/^\d+$/.test(parts[i]) || c < 32 || c > 126) return null;
    out += String.fromCharCode(c);
  }
  // One printable character is as likely a small numeric index ("1.65") as a name.
  return out.length >= 2 ? out : null;
}

/** A value with its unit, as the list, the cards and the chart axes show it. */
function _etFormat(v, unit) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "—";
  var n = Number(v);
  var u = unit || "";
  if (ET_SI_UNITS.indexOf(u) !== -1) {
    var prefixes = ["", "k", "M", "G", "T"];
    var i = 0;
    var a = Math.abs(n);
    while (a >= 1000 && i < prefixes.length - 1) { a /= 1000; i++; }
    var txt = a >= 100 || i === 0 ? String(Math.round(a)) : a.toFixed(1).replace(/\.0$/, "");
    return (n < 0 ? "-" : "") + txt + " " + prefixes[i] + u;
  }
  var abs = Math.abs(n);
  var dec = abs >= 100 || Number.isInteger(n) ? 0 : abs >= 10 ? 1 : 2;
  var body = new Intl.NumberFormat(undefined, { maximumFractionDigits: dec }).format(n);
  if (!u) return body;
  return u === "%" ? body + "%" : body + " " + u;
}

/** "none" | "warning" | "critical" for one column's value (the server's columnLevel). */
/** "warning ≤ 75%, critical ≤ 25%" — the caption beside a column that has levels. */
function _etLevelCaption(col) {
  var parts = [];
  function one(name, l) {
    if (l) parts.push(name + " " + (l.op === "below" ? "≤ " : "≥ ") + _etFormat(l.value, col.unit));
  }
  one("warning", col.warning);
  one("critical", col.critical);
  return parts.join(", ");
}

/** A row state in the words its badge shows ("" when the device returned none). */
function _etStateText(cfg, state) {
  var labels = (cfg && cfg.stateLabels) || {};
  var dflt = { ok: "Up", idle: "Out of service", problem: "Not up", expected: "Down by design" };
  return state && dflt[state] ? (labels[state] || dflt[state]) : "";
}

/** The State column's checkbox list (TableSF data-sf-options): value and label are the badge's words. */
function _etStateOptions(cfg) {
  var states = ["ok", "problem", "idle"];
  if (cfg && cfg.expectedPattern) states.push("expected");
  return states.map(function (s) {
    var t = _etStateText(cfg, s).replace(/[|=]/g, " ");
    return t + "=" + t;
  }).join("|");
}

function _etStateBadge(cfg, state) {
  var labels = (cfg && cfg.stateLabels) || {};
  if (state === "ok") return '<span class="badge badge-active">' + escapeHtml(labels.ok || "Up") + '</span>';
  if (state === "idle") return '<span class="badge badge-readonly">' + escapeHtml(labels.idle || "Out of service") + '</span>';
  if (state === "problem") return '<span class="badge badge-level-error">' + escapeHtml(labels.problem || "Not up") + '</span>';
  // Down, and built to be: its name matches the profile's "down by design" pattern.
  if (state === "expected") {
    return '<span class="badge badge-readonly" title="This row is not up, and its name matches the profile\'s \u201cdown by design\u201d pattern. It is never counted as a problem and never alerts.">' +
      escapeHtml(labels.expected || "Down by design") + '</span>';
  }
  return '<span style="color:var(--color-text-tertiary)" title="The device returned no state for this row">—</span>';
}

var ET_PAGE_SIZES = [15, 25, 50, 100];
var _etPageSizeCache = null;

/** Rows per page: one choice per user for every table with history, like the Events tab's. */
function _etPageSize() {
  if (_etPageSizeCache) return _etPageSizeCache;
  var user = typeof currentUsername !== "undefined" ? currentUsername : "";
  var saved = typeof PolarisPrefs !== "undefined" ? PolarisPrefs.load("asset-entity-table-page", user) : null;
  var n = saved ? Number(saved.pageSize) : 0;
  _etPageSizeCache = ET_PAGE_SIZES.indexOf(n) !== -1 ? n : ET_PAGE_SIZES[0];
  return _etPageSizeCache;
}

function _etSetPageSize(n) {
  _etPageSizeCache = ET_PAGE_SIZES.indexOf(n) !== -1 ? n : ET_PAGE_SIZES[0];
  var user = typeof currentUsername !== "undefined" ? currentUsername : "";
  if (typeof PolarisPrefs !== "undefined") PolarisPrefs.save("asset-entity-table-page", user, { pageSize: _etPageSizeCache });
}

/** What a column added by another widget shows for one reading: a state probe's own word, else the number with its unit. */
function _etExtraText(e, v) {
  if (e.kind === "state") {
    if (v !== 0 && v !== 1) return "\u2014";
    var m = e.stateMap || {};
    return v === 1 ? (m.trueLabel || "true") : (m.falseLabel || "false");
  }
  if (v === null || v === undefined || v === "") return "\u2014";
  return typeof v === "string" ? v : _etFormat(v, e.unit);
}

function _etExtraCellHTML(e, v) {
  var txt = escapeHtml(_etExtraText(e, v));
  if (e.kind !== "state") return '<td class="mono" style="text-align:right">' + txt + '</td>';
  if (v !== 0 && v !== 1) return '<td><span style="color:var(--color-text-tertiary)">' + txt + '</span></td>';
  var problem = (v === 1) === ((e.stateMap || {}).trueIsProblem !== false);
  return '<td><span class="badge ' + (problem ? "badge-level-error" : "badge-active") + '" style="text-transform:none">' + txt + '</span></td>';
}

/** Rows whose name, state, address, Polaris lookup or added column contains every word typed. */
function _etFilterRows(rows, cfg, text, extras) {
  var words = String(text || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  return rows.filter(function (r) {
    var hay = [r.label, r.address || "", r.port === null || r.port === undefined ? "" : String(r.port),
      _etStateText(cfg, r.state), r.level === "none" ? "" : r.level]
      .concat([_etLookupText(r.lookups)])
      .concat((extras || []).map(function (e) { return _etExtraText(e, (r.extra || {})[e.id]); }))
      .join(" ").toLowerCase();
    return words.every(function (w) { return hay.indexOf(w) !== -1; });
  });
}

function _etCounts(rows) {
  var c = { ok: 0, problem: 0, idle: 0, expected: 0, warning: 0, critical: 0 };
  rows.forEach(function (r) {
    if (r.state && c[r.state] !== undefined) c[r.state]++;
    if (r.level === "warning" || r.level === "critical") c[r.level]++;
  });
  return c;
}

// ─── Polaris lookups (business rule 202(a)) ────────────────────────────────
// What Polaris worked out from a row's address, each one ticked on the widget.
// A key missing from `lookups` means not ticked, or not readable by this user.

/** Grey words for a lookup with no answer. */
function _etDim(text) {
  return '<span style="color:var(--color-text-tertiary)">' + text + '</span>';
}

/** Every lookup's words, for the text box and the column filters. */
function _etLookupText(l) {
  l = l || {};
  var parts = [];
  if (l.dnsName) parts.push(l.dnsName);
  (l.publishedBy || []).forEach(function (p) { parts.push((p.gate && p.gate.hostname) || p.device, p.extip, p.name); });
  if (l.network) parts.push(l.network.name, l.network.cidr);
  else if (l.network === null) parts.push("Not in IP management");
  (l.assets || []).forEach(function (a) { parts.push(a.hostname || ""); });
  return parts.join(" ");
}

function _etPublishedText(p) {
  return ((p.gate && p.gate.hostname) || p.device || "-") + " " + p.extip + (p.extport ? ":" + p.extport : "");
}

/** The firewall publishing a row: the gate (a link) and its outside address and port; "+N" for more. */
function _etPublishedByCellHTML(list) {
  if (!list) return _etDim("—");
  if (!list.length) return _etDim("not published");
  var p = list[0];
  var gate = '<a href="#" class="dep-tree-link" data-asset-id="' + escapeHtml(p.gate.id) + '" style="text-decoration:none"' +
    ' title="' + escapeHtml("Open " + (p.gate.hostname || p.device) + " — " + (p.kind === "virtual-server" ? "virtual server " : "VIP ") + p.name) + '">' +
    escapeHtml(p.gate.hostname || p.device || "-") + '</a>';
  var more = list.length > 1
    ? ' <span class="hint" title="' + escapeHtml(list.slice(1).map(function (x) { return _etPublishedText(x) + " · " + x.name; }).join("\n")) + '">+' + (list.length - 1) + '</span>'
    : '';
  return gate + ' <span class="mono" style="color:var(--color-text-secondary)">' + escapeHtml(p.extip + (p.extport ? ":" + p.extport : "")) + '</span>' + more;
}

/** The IP management network by its name (the range when it has none); amber when the address is in none. */
function _etNetworkCellHTML(n, address) {
  if (n === undefined) return _etDim("—");
  if (!n) return '<span style="color:var(--color-warning)">Not in IP management</span>';
  return '<a href="#" class="et-net-link" data-subnet-id="' + escapeHtml(n.id) + '" data-ip="' + escapeHtml(address || "") + '"' +
    ' style="text-decoration:none" title="' + escapeHtml(n.cidr) + '">' + escapeHtml(n.name || n.cidr) + '</a>';
}

/** Other inventory assets at the row's address. */
function _etAssetsCellHTML(list) {
  if (!list || !list.length) return _etDim("—");
  return list.map(function (a) {
    return '<a href="#" class="dep-tree-link" data-asset-id="' + escapeHtml(a.id) + '" style="text-decoration:none">' + escapeHtml(a.hostname || "unnamed asset") + '</a>';
  }).join(", ");
}

function _etDnsCellHTML(name) {
  if (name === undefined) return _etDim("—");
  return name ? '<span class="mono">' + escapeHtml(name) + '</span>' : _etDim("no DNS name");
}

/** The lookup columns this table shows, in order: key, heading, cell. */
function _etLookupColumns(sh) {
  var out = [];
  if (sh.lk.dns) out.push({ id: "dns", label: "DNS name", tip: "Reverse DNS lookup of the address, made by Polaris in the background", cell: function (r) { return _etDnsCellHTML((r.lookups || {}).dnsName); } });
  if (sh.lk.firewallVip) out.push({ id: "vip", label: "Published by", tip: "The firewall translations (VIPs and virtual servers) Polaris holds that map to this address", cell: function (r) { return _etPublishedByCellHTML((r.lookups || {}).publishedBy); } });
  if (sh.showNet) out.push({ id: "network", label: "Network", tip: "The IP management network the address falls in", cell: function (r) { return _etNetworkCellHTML((r.lookups || {}).network, r.address); } });
  if (sh.lk.owningAsset) out.push({ id: "owner", label: "Asset", tip: "Another asset in the inventory that holds this address", cell: function (r) { return _etAssetsCellHTML((r.lookups || {}).assets); } });
  return out;
}

function _etAddressText(row) {
  if (!row.address) return "";
  return row.address + (row.port === null || row.port === undefined ? "" : ":" + row.port);
}

/** The placeholders `_loadEntityTables` fills — one per switched-on widget. */
function _etSectionsHTML(payload) {
  var all = (payload && payload.widgets) || [];
  var widgets = all.filter(function (w) { return w.widgetType === "entityTable" && w.enabled; });
  // Tables the layout makes of widgets alone: listed while any member polls here.
  var custom = (((payload && payload.widgetLayout) || {}).tables || []).filter(function (t) {
    return !t.entity && (t.widgets || []).some(function (m) {
      return all.some(function (w) { return w.id === m.id && w.enabled; });
    });
  }).map(function (t) { return { id: t.id, name: t.name, symbol: "table-" + t.id }; });
  return widgets.concat(custom).map(function (w) {
    return '<div class="entity-table-section" data-entity-widget="' + escapeHtml(w.id) + '" data-shot-section="mib:' + escapeHtml(w.symbol || w.id) + '"' +
      ' data-shot-label="' + escapeHtml(w.name) + '" style="margin-top:14px">' +
      '<h4 style="margin:0 0 8px;font-size:0.95rem">' + escapeHtml(w.name) + '</h4>' +
      '<p class="empty-state" style="padding:0.5rem 0;margin:0">Loading…</p>' +
    '</div>';
  }).join("");
}

/** The list's value columns, and which of the optional ones this table shows. */
function _etShape(widgetId) {
  var st = _et.tables[widgetId];
  var cfg = st.data.widget.config;
  var all = st.data.rows || [];
  var cols = (cfg.columns || []).filter(function (c) { return c.inList; });
  var lk = cfg.lookups || {};
  return {
    cfg: cfg, all: all, cols: cols, extras: st.data.extras || [],
    showState: !!cfg.stateSymbol,
    showAddr: !!cfg.addressSymbol && cfg.addressRows !== "without",
    lk: lk,
    // Network is left out of the answer for a user who may not read networks.
    showNet: !!lk.ipam && all.some(function (r) { return r.lookups && "network" in r.lookups; }),
  };
}

/** One row as the flat record TableSF sorts and filters: a key per column. */
function _etSfRecord(row, cfg, extras) {
  var rec = {
    _row: row,
    name: row.label || "",
    state: _etStateText(cfg, row.state),
    address: _etAddressText(row),
    dns: (row.lookups || {}).dnsName || "",
    vip: ((row.lookups || {}).publishedBy || []).map(_etPublishedText).join(" "),
    network: (row.lookups || {}).network ? row.lookups.network.name : ((row.lookups || {}).network === null ? "Not in IP management" : ""),
    owner: ((row.lookups || {}).assets || []).map(function (a) { return a.hostname || ""; }).join(" "),
  };
  Object.keys(row.values || {}).forEach(function (slot) { rec["v" + slot] = row.values[slot]; });
  (extras || []).forEach(function (e) {
    var v = (row.extra || {})[e.id];
    rec["x_" + e.id] = e.kind === "state" ? (v === 0 || v === 1 ? _etExtraText(e, v) : "") : (v === undefined ? null : v);
  });
  return rec;
}

/**
 * Every row the list holds after the text box, the column filters and the
 * clicked sort (TableSF), in order. With no column sorted it is the order the
 * server sends: problem rows first, then by name.
 */
function _etRowsShown(widgetId) {
  var st = _et.tables[widgetId];
  var cfg = st.data.widget.config;
  var extras = st.data.extras || [];
  var rows = _etFilterRows(st.data.rows || [], cfg, st.filter, extras);
  if (!st.sf) return rows;
  return st.sf.apply(rows.map(function (r) { return _etSfRecord(r, cfg, extras); })).map(function (rec) { return rec._row; });
}

/** The page of `_etRowsShown` on screen. A page past the end (a filter shortened the list) becomes the last one. */
function _etPageRows(widgetId) {
  var st = _et.tables[widgetId];
  var rows = _etRowsShown(widgetId);
  var size = _etPageSize();
  var pages = Math.max(1, Math.ceil(rows.length / size));
  st.page = Math.min(Math.max(1, st.page || 1), pages);
  return { rows: rows.slice((st.page - 1) * size, st.page * size), total: rows.length, page: st.page, size: size };
}

function _etHeadHTML(widgetId) {
  var sh = _etShape(widgetId);
  function th(id, key, type, label, extra) {
    return '<th data-col-id="' + id + '" data-sf-key="' + key + '" data-sf-type="' + type + '"' + (extra || "") + '>' + escapeHtml(label) + '</th>';
  }
  var dev = ' data-band="device"';
  return th("name", "name", "natural", "Name", dev + ' data-col-required="true" style="width:220px"') +
    // State filters by a checkbox list of its states, in the badges' own words.
    (sh.showState ? th("state", "state", "string", "State", dev + ' data-sf-options="' + escapeHtml(_etStateOptions(sh.cfg)) + '" style="width:120px"') : "") +
    (sh.showAddr ? th("address", "address", "string", "Address", dev + ' style="width:150px"') : "") +
    sh.cols.map(function (c) {
      return th("v" + c.slot, "v" + c.slot, "number", c.label, dev + ' data-sf-nofilter style="width:96px;text-align:right"');
    }).join("") +
    // Columns other widgets add (the layout's tables): the same sort, filter, width and gear as the rest.
    sh.extras.map(function (e) {
      var off = e.enabled ? "" : ' title="Polling is off for this widget on this asset, so the column is blank."';
      return e.kind === "state"
        ? th("x-" + e.id, "x_" + e.id, "string", e.label, dev + off + ' style="width:130px"')
        : th("x-" + e.id, "x_" + e.id, "number", e.label, dev + off + ' data-sf-nofilter style="width:110px;text-align:right"');
    }).join("") +
    // Polaris's lookups sit together at the right, under their own band.
    _etLookupColumns(sh).map(function (c) {
      return th(c.id, c.id, "string", c.label, ' data-band="polaris" class="et-lookup" title="' + escapeHtml(c.tip) + '" style="width:' + (c.id === "vip" ? 210 : 170) + 'px"');
    }).join("");
}

/**
 * The band row over the headings: "From the device" over the device's columns,
 * "Looked up by Polaris" over the lookups, one cell per run of adjacent
 * columns in their CURRENT order with hidden ones left out — so it is redrawn
 * whenever the gear hides or moves a column. No lookup shown: no band row.
 */
function _etBandRowHTML(heads) {
  var runs = [];
  heads.forEach(function (h) {
    var last = runs[runs.length - 1];
    if (last && last.band === h.band) last.span++;
    else runs.push({ band: h.band, span: 1 });
  });
  if (!runs.some(function (r) { return r.band === "polaris"; })) return "";
  return runs.map(function (r) {
    return r.band === "polaris"
      ? '<th class="et-band et-band-polaris et-lookup" colspan="' + r.span + '">Looked up by Polaris</th>'
      : '<th class="et-band" colspan="' + r.span + '">From the device</th>';
  }).join("");
}

function _etPaintBands(table) {
  if (!table) return;
  var thead = table.querySelector("thead");
  var head = thead && thead.querySelector("tr:not([data-band-row])");
  if (!head) return;
  var heads = [];
  Array.prototype.forEach.call(head.children, function (th) {
    var shown = typeof getComputedStyle === "function" ? getComputedStyle(th).display !== "none" : true;
    if (shown) heads.push({ band: th.getAttribute("data-band") === "polaris" ? "polaris" : "device" });
  });
  var html = _etBandRowHTML(heads);
  var band = thead.querySelector("tr[data-band-row]");
  if (!html) { if (band) band.parentNode.removeChild(band); return; }
  if (!band) {
    band = document.createElement("tr");
    band.setAttribute("data-band-row", "");
    band.className = "et-band-row";
    thead.insertBefore(band, head);
  }
  band.innerHTML = html;
}

function _etBodyHTML(widgetId) {
  var sh = _etShape(widgetId);
  var cfg = sh.cfg;
  var rows = _etPageRows(widgetId).rows;
  var lookups = _etLookupColumns(sh);
  if (!rows.length) {
    var span = 1 + (sh.showState ? 1 : 0) + (sh.showAddr ? 1 : 0) + sh.cols.length + sh.extras.length + _etLookupColumns(sh).length;
    return '<tr><td colspan="' + span + '"><p class="empty-state" style="margin:0;padding:0.75rem 0">' +
      (sh.all.length ? "No row matches the filter." : "No rows yet \u2014 they arrive with the next poll.") + '</p></td></tr>';
  }
  return rows.map(function (r) {
    var stale = !r.current;
    var cells = '<td><a href="#" class="et-open" data-row-key="' + escapeHtml(r.rowKey) + '" style="text-decoration:none;font-weight:600">' + escapeHtml(r.label) + '</a>' +
      (stale ? ' <span class="hint" title="The device did not return this row at the last poll. It is kept until its history ages out.">not reported</span>' : '') + '</td>';
    if (sh.showState) cells += '<td>' + _etStateBadge(cfg, r.state) + '</td>';
    if (sh.showAddr) cells += '<td class="mono">' + escapeHtml(_etAddressText(r) || "\u2014") + '</td>';
    sh.cols.forEach(function (c) {
      var v = (r.values || {})[String(c.slot)];
      // Plain text, never coloured by the column's levels (rule 202): colour on a value
      // is an alert's to give, from the severity of an automation on it.
      cells += '<td class="mono" style="text-align:right">' + escapeHtml(_etFormat(v, c.unit)) + '</td>';
    });
    sh.extras.forEach(function (e) { cells += _etExtraCellHTML(e, (r.extra || {})[e.id]); });
    lookups.forEach(function (c) { cells += '<td class="et-lookup">' + c.cell(r) + '</td>'; });
    return '<tr data-row-key="' + escapeHtml(r.rowKey) + '"' + (stale ? ' style="opacity:0.6"' : '') + '>' + cells + '</tr>';
  }).join("");
}

function _etTableHTML(widgetId) {
  var st = _et.tables[widgetId];
  if (!st || !st.data) return "";
  var sh = _etShape(widgetId);
  var heads = [];
  for (var i = 0; i < 1 + (sh.showState ? 1 : 0) + (sh.showAddr ? 1 : 0) + sh.cols.length + sh.extras.length; i++) heads.push({ band: "device" });
  _etLookupColumns(sh).forEach(function () { heads.push({ band: "polaris" }); });
  var band = _etBandRowHTML(heads);
  return '<div class="table-wrapper" style="overflow:auto"><table id="et-table-' + escapeHtml(widgetId) + '"><thead>' +
    (band ? '<tr data-band-row class="et-band-row">' + band + '</tr>' : '') + '<tr>' + _etHeadHTML(widgetId) +
    '</tr></thead><tbody id="et-tbody-' + escapeHtml(widgetId) + '">' + _etBodyHTML(widgetId) + '</tbody></table></div>';
}

/**
 * Per-column sort + filter (TableSF) and the hover gear that shows, hides,
 * resizes and reorders columns (applyTableLayout) — the same kit every other
 * table in the asset panel uses. TableSF first, then the layout. Sort and
 * filters are kept per user for "the virtual servers list", not per device;
 * the column layout is kept per widget, since each widget has its own columns.
 */
function _etWireTable(section, widgetId) {
  var st = _et.tables[widgetId];
  var tbody = document.getElementById("et-tbody-" + widgetId);
  if (!st || !tbody) return;
  var user = typeof currentUsername !== "undefined" ? currentUsername : "";
  var prefsKey = "asset-entity-table";
  st.sf = null;
  if (typeof TableSF !== "undefined") {
    var sf = new TableSF("et-tbody-" + widgetId, function () {
      if (typeof PolarisPrefs !== "undefined") PolarisPrefs.save(prefsKey, user, sf.getPrefs());
      // A new sort or filter is a new list: back to its first page.
      st.page = 1;
      _etRepaintTable(section, widgetId);
    });
    var saved = typeof PolarisPrefs !== "undefined" ? PolarisPrefs.load(prefsKey, user) : null;
    if (saved) {
      // A saved filter or sort on a column this widget does not have is dropped.
      var keys = {};
      section.querySelectorAll("thead th[data-sf-key]").forEach(function (h) { keys[h.getAttribute("data-sf-key")] = true; });
      var filters = {};
      Object.keys(saved.sfFilters || {}).forEach(function (k) {
        // State was a text filter before it was a checkbox list: a saved text value is dropped.
        if (k === "state" && !Array.isArray(saved.sfFilters[k])) return;
        if (keys[k]) filters[k] = saved.sfFilters[k];
      });
      sf.applyState({ sortKey: keys[saved.sortKey] ? saved.sortKey : null, sortDir: saved.sortDir, sfFilters: filters });
    }
    st.sf = sf;
    var right = section.querySelector(".et-toolbar-right");
    var clear = right ? sf.addClearButton(right) : null;
    if (clear) right.insertBefore(clear, right.firstChild);
  }
  // An `<option selected>` in markup is not enough everywhere: set the value.
  var sizeSel = section.querySelector(".et-page-size");
  if (sizeSel) sizeSel.value = String(_etPageSize());
  // Rows, the count and the pages, now that a restored sort or filter applies.
  _etRepaintTable(section, widgetId);
  var table = document.getElementById("et-table-" + widgetId);
  if (table && typeof applyTableLayout === "function") {
    applyTableLayout(table, "asset-entity-" + widgetId, {
      onScreenshot: function (el) { if (typeof _screenshotTableEl === "function") _screenshotTableEl(el, st.data.widget.name, { hiddenNoun: "row" }); },
      onChange: function () { _etPaintBands(table); },
    });
    // The saved layout may already hide or move columns.
    _etPaintBands(table);
  }
}

function _etSummaryHTML(widgetId) {
  var st = _et.tables[widgetId];
  var cfg = st.data.widget.config;
  var all = st.data.rows || [];
  var shown = _etRowsShown(widgetId).length;
  var c = _etCounts(all);
  var labels = cfg.stateLabels || {};
  function pill(n, cls, label) { return n ? '<span class="widget-pill ' + cls + '">' + n + ' ' + escapeHtml(label) + '</span>' : ''; }
  return pill(c.ok, "widget-pill-ok", labels.ok || "Up") + pill(c.problem, "widget-pill-red", labels.problem || "Not up") +
    pill(c.idle, "widget-pill-neutral", labels.idle || "Out of service") +
    pill(c.expected, "widget-pill-neutral", labels.expected || "Down by design") +
    '<span class="hint" style="margin-left:auto">' + shown + ' of ' + all.length + '</span>';
}

function _etPaint(section, widgetId) {
  var st = _et.tables[widgetId];
  var d = st.data;
  var cfg = d.widget.config;
  var current = (d.rows || []).filter(function (r) { return r.current; }).length;
  var cut = d.totalRows !== null && d.totalRows !== undefined && d.totalRows > cfg.maxRows
    ? '<div class="hint" style="color:var(--color-warning)">The device returned ' + d.totalRows + ' rows; the first ' + cfg.maxRows +
      ' are kept. Raise "Rows kept" on the profile widget to keep more (up to 500).</div>'
    : '';
  var size = _etPageSize();
  var sizes = ET_PAGE_SIZES.map(function (n) {
    return '<option value="' + n + '"' + (n === size ? ' selected' : '') + '>' + n + ' / page</option>';
  }).join("");
  section.innerHTML =
    '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px">' +
      '<h4 style="margin:0;font-size:0.95rem">' + escapeHtml(d.widget.name) + '</h4>' +
      (d.lastPollAt ? '<span class="hint">updated ' + escapeHtml(timeAgo(d.lastPollAt)) + '</span>'
        : '<span class="hint">no poll yet</span>') +
      // Right cluster, in the standard order: Clear Filters (moved in by _etWireTable), N / page.
      '<div class="et-toolbar-right" style="margin-left:auto;display:flex;align-items:center;gap:8px">' +
        '<select class="et-page-size" style="width:auto" aria-label="Rows per page">' + sizes + '</select>' +
      '</div>' +
    '</div>' +
    '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">' +
      '<input type="text" class="et-filter" aria-label="Filter ' + escapeHtml(d.widget.name) + '" placeholder="' + (d.custom ? "Filter by name or value" : "Filter by name, state, address or firewall") + '"' +
        ' value="' + escapeHtml(st.filter || "") + '" style="flex:1 1 260px;max-width:340px">' +
      '<span class="et-summary" style="display:contents">' + _etSummaryHTML(widgetId) + '</span>' +
    '</div>' +
    '<div class="et-table-host">' + _etTableHTML(widgetId) + '</div>' +
    '<div id="et-pages-' + escapeHtml(widgetId) + '"></div>' +
    cut +
    (current ? '<div class="hint" style="margin-top:6px">Click a name to open that row\'s page. Right-click a row for its menu. Click a column heading to sort or filter; the gear at the right of the heading row shows and hides columns.</div>' : '');
  // _etWireTable ends in _etRepaintTable, which wires the rows' asset links.
  // Wiring them again here gave each link two listeners: one click opened the
  // asset twice, and the two overlapping opens stacked two tab bars.
  _etWireTable(section, widgetId);
}

/** Page navigation under the list (the shared pager); none when everything fits on one page. */
function _etRenderPages(section, widgetId) {
  var id = "et-pages-" + widgetId;
  if (!document.getElementById(id) || typeof renderPageControls !== "function") return;
  var pg = _etPageRows(widgetId);
  if (pg.total <= pg.size) { clearPageControls(id); return; }
  renderPageControls(id, pg.total, pg.size, pg.page, function (page) {
    _et.tables[widgetId].page = page;
    _etRepaintTable(section, widgetId);
  }, null, { itemLabel: "rows" });
}

function _etRepaintTable(section, widgetId) {
  var host = section.querySelector(".et-table-host");
  var sum = section.querySelector(".et-summary");
  var tbody = document.getElementById("et-tbody-" + widgetId);
  // Only the rows are redrawn: the heading row carries TableSF's filter boxes
  // and the column layout, and replacing it would drop both.
  if (tbody) tbody.innerHTML = _etBodyHTML(widgetId);
  else if (host) host.innerHTML = _etTableHTML(widgetId);
  if (sum) sum.innerHTML = _etSummaryHTML(widgetId);
  _etRenderPages(section, widgetId);
  if (host && typeof _wireDependencyTreeLinks === "function") _wireDependencyTreeLinks(host);
}

async function _etLoadOne(section, assetId, widgetId) {
  var prev = _et.tables[widgetId];
  try {
    var data = await api.assets.entityTable(assetId, widgetId);
    if (!section.isConnected) return;
    _et.tables[widgetId] = {
      data: data, sf: null,
      filter: (prev && prev.filter) || "",
      page: (prev && prev.page) || 1,
    };
    _etPaint(section, widgetId);
  } catch (err) {
    if (!section.isConnected) return;
    var p = section.querySelector(".empty-state");
    var msg = '<p class="empty-state" style="padding:0.5rem 0;margin:0;color:var(--color-danger)">' + escapeHtml((err && err.message) || "Could not load the rows") + '</p>';
    if (p) p.outerHTML = msg; else section.insertAdjacentHTML("beforeend", msg);
  }
}

/** Fill every placeholder on the open Manufacturer Profile tab. Safe to call after any re-render of it. */
function _loadEntityTables() {
  var tab = document.querySelector("#asset-view-tab-customMib .custom-mib-tab");
  if (!tab) return;
  var assetId = tab.getAttribute("data-asset-id");
  if (!assetId) return;
  if (_et.assetId !== assetId) _et = { assetId: assetId, tables: {} };
  tab.querySelectorAll(".entity-table-section[data-entity-widget]").forEach(function (section) {
    _etLoadOne(section, assetId, section.getAttribute("data-entity-widget"));
  });
}

function _etSectionOf(el) {
  var section = el && el.closest ? el.closest(".entity-table-section[data-entity-widget]") : null;
  if (!section) return null;
  var widgetId = section.getAttribute("data-entity-widget");
  return _et.tables[widgetId] ? { section: section, widgetId: widgetId, st: _et.tables[widgetId] } : null;
}

function _etOpenRow(widgetId, rowKey) {
  var asset = typeof _currentAssetForRefresh !== "undefined" ? _currentAssetForRefresh : null;
  var st = _et.tables[widgetId];
  if (!asset || !st) return;
  var row = (st.data.rows || []).filter(function (r) { return r.rowKey === rowKey; })[0];
  openEntityRowPanel(asset, widgetId, rowKey, { label: row ? row.label : rowKey });
}

// A Network lookup opens that network's panel at the row's address (rule 202(a)).
document.addEventListener("click", function (e) {
  var a = e.target && e.target.closest ? e.target.closest("a.et-net-link") : null;
  if (!a || typeof PolarisPanels === "undefined") return;
  e.preventDefault();
  PolarisPanels.openNetwork(a.getAttribute("data-subnet-id"), { focusIp: a.getAttribute("data-ip") || undefined });
});

// One delegated set of listeners for every list on the page: the tab's HTML is
// replaced on each re-render, so nothing is bound to the rows themselves.
document.addEventListener("click", function (e) {
  var t = e.target;
  if (!t || !t.closest) return;
  var ctx = _etSectionOf(t);
  if (!ctx) return;
  var open = t.closest("a.et-open");
  if (open) {
    e.preventDefault();
    _etOpenRow(ctx.widgetId, open.getAttribute("data-row-key"));
    return;
  }
  if (t.closest(".sf-clear-btn")) {
    // The button clears the column filters itself; the text box is this list's own.
    var box = ctx.section.querySelector(".et-filter");
    if (box && box.value) {
      box.value = "";
      ctx.st.filter = "";
      ctx.st.page = 1;
      _etRepaintTable(ctx.section, ctx.widgetId);
    }
    return;
  }
  // A click anywhere else on a row selects it (the standard row gesture).
  var tr = t.closest("tbody tr[data-row-key]");
  if (tr && !t.closest("a")) {
    var was = tr.classList.contains("selected");
    ctx.section.querySelectorAll("tbody tr.selected").forEach(function (x) { x.classList.remove("selected"); });
    if (!was) tr.classList.add("selected");
  }
});

document.addEventListener("input", function (e) {
  var t = e.target;
  if (!t || !t.classList || !t.classList.contains("et-filter")) return;
  var ctx = _etSectionOf(t);
  if (!ctx) return;
  ctx.st.filter = t.value;
  ctx.st.page = 1;
  _etRepaintTable(ctx.section, ctx.widgetId);
});

document.addEventListener("change", function (e) {
  var t = e.target;
  if (!t || !t.classList || !t.classList.contains("et-page-size")) return;
  _etSetPageSize(parseInt(t.value, 10));
  // One choice for every list on the tab.
  document.querySelectorAll(".entity-table-section[data-entity-widget]").forEach(function (section) {
    var id = section.getAttribute("data-entity-widget");
    if (!_et.tables[id]) return;
    _et.tables[id].page = 1;
    var sel = section.querySelector(".et-page-size");
    if (sel) sel.value = String(_etPageSize());
    _etRepaintTable(section, id);
  });
});

document.addEventListener("contextmenu", function (e) {
  var t = e.target;
  var tr = t && t.closest ? t.closest(".entity-table-section tbody tr[data-row-key]") : null;
  if (!tr) return;
  var ctx = _etSectionOf(tr);
  if (!ctx || typeof showRowMenu !== "function") return;
  e.preventDefault();
  var rowKey = tr.getAttribute("data-row-key");
  var row = (ctx.st.data.rows || []).filter(function (r) { return r.rowKey === rowKey; })[0];
  var items = [{ label: "Open", onSelect: function () { _etOpenRow(ctx.widgetId, rowKey); } }];
  var l = (row && row.lookups) || {};
  (l.publishedBy || []).forEach(function (p) {
    items.push({ label: "Open firewall " + (p.gate.hostname || p.device || ""), onSelect: function () { openViewModal(p.gate.id); } });
  });
  if (l.network && typeof PolarisPanels !== "undefined") {
    items.push({ label: "Open network " + (l.network.name || l.network.cidr), onSelect: function () { PolarisPanels.openNetwork(l.network.id, { focusIp: row.address }); } });
  }
  (l.assets || []).forEach(function (a) {
    items.push({ label: "Open " + (a.hostname || "asset"), onSelect: function () { openViewModal(a.id); } });
  });
  showRowMenu(tr, items, { label: row ? row.label : rowKey, menuAt: { x: e.clientX, y: e.clientY } });
});

// ─── One row's page ─────────────────────────────────────────────────────────

/** Columns grouped by chart name, in definition order; a column with no chart is not drawn. */
function _etChartGroups(cfg) {
  var groups = [];
  (cfg.columns || []).forEach(function (c) {
    if (!c.chart) return;
    var g = groups.filter(function (x) { return x.name === c.chart; })[0];
    if (!g) { g = { name: c.chart, cols: [] }; groups.push(g); }
    g.cols.push(c);
  });
  return groups;
}

/**
 * Every chart on a row's page: the definition's chart groups over the row's own
 * series, then one chart per column another widget adds, over that widget's
 * series for this row. Each is { name, cols, series } in `_etChartSVG`'s shape.
 */
function _etRowCharts(d) {
  var charts = _etChartGroups(d.widget.config).map(function (g) { return { name: g.name, cols: g.cols, series: d.series }; });
  (d.extras || []).forEach(function (e) {
    var state = e.kind === "state";
    var m = e.stateMap || {};
    charts.push({
      name: e.label,
      cols: [{ slot: "x", label: e.label, warning: null, critical: null,
        unit: state ? "1 = " + (m.trueLabel || "true") + ", 0 = " + (m.falseLabel || "false") : (e.unit || ""), plain: state }],
      series: (e.series || []).map(function (p) { return { t: p.t, v: { x: p.v } }; }),
    });
  });
  return charts;
}

/** A reading on a chart: a state chart's unit is its legend, never a suffix. */
function _etColFormat(c, v) { return _etFormat(v, c.plain ? "" : c.unit); }

/** avg / max of one column over the series, ignoring polls with no reading. */
function _etSeriesStats(series, slot) {
  var sum = 0, n = 0, max = null;
  (series || []).forEach(function (p) {
    var v = p.v ? p.v[String(slot)] : null;
    if (v === null || v === undefined || !Number.isFinite(Number(v))) return;
    sum += Number(v); n++;
    if (max === null || v > max) max = Number(v);
  });
  return { n: n, avg: n ? sum / n : null, max: max };
}

// The plot's geometry, shared by the drawing and by what is wired onto it
// afterwards (drag-select needs the same left padding the SVG was drawn with).
var ET_CHART = { H: 240, padL: 64, padR: 14, padT: 12, padB: 46 };

function _etChartWidth(width) {
  return Number(width) > 0 ? Math.max(320, Math.round(Number(width))) : 760;
}

/** A chart's Y-axis title: its name, and the unit its columns share. */
function _etAxisTitle(name, cols) {
  var unit = cols[0] && cols[0].unit;
  return name + (unit ? " (" + unit + ")" : "");
}

/**
 * One chart, on the standard chart pattern: a line per column, a titled Y
 * axis and a "Time" X axis, the plot clipped to its box. A poll with no
 * reading breaks the line rather than being drawn through, so a gap in the
 * data is a gap on the chart.
 */
function _etChartSVG(series, cols, since, until, width, name) {
  // Drawn at the box's real width and a fixed height, one unit per pixel. A
  // fixed viewBox stretched to the panel scaled the height and the axis text
  // with it, so a wide panel drew a chart twice the size.
  var W = _etChartWidth(width), H = ET_CHART.H, padL = ET_CHART.padL, padR = ET_CHART.padR, padT = ET_CHART.padT, padB = ET_CHART.padB;
  var innerW = W - padL - padR, innerH = H - padT - padB;
  var max = 0, any = false;
  cols.forEach(function (c) {
    (series || []).forEach(function (p) {
      var v = p.v ? p.v[String(c.slot)] : null;
      if (v !== null && v !== undefined && Number.isFinite(Number(v))) { any = true; if (v > max) max = Number(v); }
    });
    // The levels are on the axis, so their dashed lines are on the chart.
    [c.warning, c.critical].forEach(function (l) { if (l && l.value > max) max = l.value; });
  });
  if (!any) return '<p class="empty-state" style="margin:0;padding:1.5rem 0">No readings in this range.</p>';
  var scale = _cwNiceScale(0, max);
  var unit = cols[0].plain ? "" : cols[0].unit;
  function xFor(t) { return padL + innerW * ((t - since) / Math.max(1, until - since)); }
  function yFor(v) { return padT + innerH - innerH * ((v - scale.lo) / (scale.hi - scale.lo)); }
  var grid = scale.ticks.map(function (v) {
    var y = yFor(v).toFixed(1);
    return '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="rgba(127,127,127,0.15)"/>' +
      '<text x="' + (padL - 6) + '" y="' + (Number(y) + 3) + '" text-anchor="end" font-size="10" fill="currentColor">' + escapeHtml(_etFormat(v, unit)) + '</text>';
  }).join("");
  var lines = "", hits = "", levels = "";
  cols.forEach(function (c, ci) {
    var color = ET_SERIES_COLORS[ci % ET_SERIES_COLORS.length];
    var seg = [];
    function flush() {
      if (seg.length > 1) lines += '<polyline fill="none" stroke="' + color + '" stroke-width="1.6" points="' + seg.join(" ") + '"/>';
      else if (seg.length === 1) lines += '<circle cx="' + seg[0].split(",")[0] + '" cy="' + seg[0].split(",")[1] + '" r="1.6" fill="' + color + '"/>';
      seg = [];
    }
    (series || []).forEach(function (p) {
      var v = p.v ? p.v[String(c.slot)] : null;
      if (v === null || v === undefined || !Number.isFinite(Number(v)) || p.t < since) { flush(); return; }
      var x = xFor(p.t).toFixed(1), y = yFor(Number(v)).toFixed(1);
      seg.push(x + "," + y);
      hits += '<circle class="chart-hit" cx="' + x + '" cy="' + y + '" r="5" fill="transparent" style="cursor:crosshair" data-ts="' + p.t + '"' +
        ' data-v="' + escapeHtml(c.label + ": " + _etColFormat(c, v)) + '"/>';
    });
    flush();
    [[c.warning, "var(--color-sev-warning)"], [c.critical, "var(--color-sev-critical)"]].forEach(function (pair) {
      if (!pair[0]) return;
      var y = yFor(pair[0].value).toFixed(1);
      levels += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y + '" y2="' + y + '" stroke="' + pair[1] + '" stroke-width="1" stroke-dasharray="4 3"/>';
    });
  });
  var yTitleX = 14, yTitleY = padT + innerH / 2;
  var titles =
    '<text class="chart-axis-title" x="' + yTitleX + '" y="' + yTitleY + '" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.85"' +
      ' transform="rotate(-90 ' + yTitleX + ' ' + yTitleY + ')">' + escapeHtml(_etAxisTitle(name || cols[0].label, cols)) + '</text>' +
    '<text class="chart-axis-title" x="' + (padL + innerW / 2) + '" y="' + (H - 6) + '" text-anchor="middle" font-size="11" fill="currentColor" opacity="0.85">Time</text>';
  var clipId = _chartClipId("et");
  return '<div class="cw-line" style="position:relative">' +
    '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' +
      escapeHtml(cols.map(function (c) { return c.label; }).join(" and ")) + '" style="display:block;max-width:100%;overflow:visible">' +
      _chartClipDefs(clipId, padL, padT, innerW, innerH) +
      titles + grid +
      '<line x1="' + padL + '" y1="' + (padT + innerH) + '" x2="' + (W - padR) + '" y2="' + (padT + innerH) + '" stroke="rgba(127,127,127,0.4)"/>' +
      _chartXTicksSVG(since, until, padL, padT, innerW, innerH) +
      levels +
      '<g ' + _chartClipAttr(clipId) + '>' + lines + hits + '</g>' +
    '</svg>' + CHART_TOOLTIP_HTML +
  '</div>';
}

/**
 * How the widget pass reaches this device, as the badge the other charts in
 * the panel carry: method (credential) · every N · where the cadence is set.
 * `p` is the row read's `polling`; nothing is drawn without it.
 */
function _etPollingBadgeHTML(p) {
  if (!p) return "";
  var method = (typeof _POLLING_LABELS !== "undefined" && _POLLING_LABELS[p.method]) || p.method;
  var cred = p.method === "disabled" ? ""
    : p.credentialName ? " (" + p.credentialName + (p.credentialFrom === "integration" ? " integration" : "") + ")"
    : " (no SNMP credential)";
  var every = typeof _formatPollingInterval === "function" ? _formatPollingInterval(p.intervalSec) : "";
  var tierKey = p.tier === "integration-class" || p.tier === "integrationPollInterval" ? "integration" : p.tier;
  var tier = (typeof _TIER_LABELS !== "undefined" && _TIER_LABELS[tierKey]) || "";
  var text = method + cred + (every ? " \u00b7 every " + every : "") + (tier ? " \u00b7 " + tier : "");
  return '<span class="et-polling-badge" title="Polling method (credential) \u00b7 how often \u00b7 where the interval is set. Manufacturer widgets poll on the hardware-sensor interval."' +
    ' style="font-size:0.75rem;padding:2px 6px;border-radius:10px;background:var(--color-bg-primary);border:1px solid var(--color-border);color:var(--color-text-secondary);white-space:nowrap">' +
    escapeHtml(text) + '</span>';
}

/** The window the row page draws: a dragged custom one, else the preset range ending now. */
function _etRowWindow(d, range, custom) {
  if (custom && custom.from && custom.to) return { since: new Date(custom.from).getTime(), until: new Date(custom.to).getTime() };
  var until = Date.now();
  var since = until - _etRangeMs(range);
  var first = (d.series || [])[0];
  if (first && first.t < since) since = first.t;
  return { since: since, until: until };
}

function _etRowMetaHTML(asset, d) {
  var row = d.row, cfg = d.widget.config;
  var parts = ['<span>' + escapeHtml(d.widget.name) + ' on ' + escapeHtml(asset.hostname || asset.ipAddress || "this asset") + '</span>'];
  if (cfg.stateSymbol) parts.push(_etStateBadge(cfg, row.state));
  if (row.stateSince && row.state) {
    var sec = Math.max(0, Math.round((Date.now() - new Date(row.stateSince).getTime()) / 1000));
    parts.push('<span>In this state for ' + escapeHtml(_formatDuration(sec)) + '</span>');
  }
  if (row.address) parts.push('<span class="mono">' + escapeHtml(_etAddressText(row)) + '</span>');
  return parts.join(" ");
}

/** The row page's "Looked up by Polaris" box: one line per ticked lookup. Empty when none is ticked. */
function _etRowLookupsHTML(d) {
  var lk = (d.widget.config || {}).lookups || {};
  var l = d.lookups || {};
  var rows = [];
  if (lk.dns) rows.push(["DNS name", _etDnsCellHTML(l.dnsName)]);
  if (lk.firewallVip) {
    var list = l.publishedBy || [];
    rows.push(["Published by", list.length ? list.map(function (p) {
      return '<a href="#" class="dep-tree-link" data-asset-id="' + escapeHtml(p.gate.id) + '">' + escapeHtml(p.gate.hostname || p.device || "-") + '</a>' +
        ' <span class="mono" style="color:var(--color-text-secondary)">' + escapeHtml(p.extip + (p.extport ? ":" + p.extport : "") + (p.port ? " → :" + p.port : "")) + '</span>' +
        ' <span class="hint">' + (p.kind === "virtual-server" ? "virtual server " : "VIP ") + escapeHtml(p.name) + '</span>';
    }).join("<br>") : _etDim("not published")]);
  }
  if (lk.ipam && "network" in l) rows.push(["Network", _etNetworkCellHTML(l.network, d.row.address)]);
  if (lk.owningAsset) rows.push(["Asset", (l.assets || []).length ? _etAssetsCellHTML(l.assets) : _etDim("no other asset holds this address")]);
  if (!rows.length) return "";
  return '<div class="et-lookup-box">' +
    '<div class="et-band-polaris" style="margin-bottom:8px">Looked up by Polaris</div>' +
    '<dl class="et-lookup-list">' + rows.map(function (r) { return '<dt>' + r[0] + '</dt><dd>' + r[1] + '</dd>'; }).join("") + '</dl>' +
  '</div>';
}

function _etRowBodyHTML(d, range, chartWidth, custom) {
  var cfg = d.widget.config, row = d.row;
  var win = _etRowWindow(d, range, custom);
  var since = win.since, until = win.until;
  var badge = _etPollingBadgeHTML(d.polling);
  var kpis = (cfg.columns || []).map(function (c) {
    var v = (row.values || {})[String(c.slot)];
    var cap = _etLevelCaption(c);
    return '<div class="kpi-card"><div class="kpi-label">' + escapeHtml(c.label) + (cap ? ' · ' + escapeHtml(cap) : '') + '</div>' +
      '<div class="kpi-value" style="font-size:1.25rem">' + escapeHtml(_etFormat(v, c.unit)) + '</div></div>';
  }).join("") + (d.extras || []).map(function (e) {
    return '<div class="kpi-card"><div class="kpi-label">' + escapeHtml(e.label) + '</div>' +
      '<div class="kpi-value" style="font-size:1.25rem">' + escapeHtml(_etExtraText(e, (row.extra || {})[e.id])) + '</div></div>';
  }).join("");
  var charts = _etRowCharts(d).map(function (g, gi) {
    var legend = g.cols.map(function (c, ci) {
      return '<span style="display:inline-flex;align-items:center;gap:4px"><span style="width:15px;height:2px;background:' + ET_SERIES_COLORS[ci % ET_SERIES_COLORS.length] + '"></span>' + escapeHtml(c.label) + '</span>';
    }).join("");
    return '<div style="display:flex;flex-direction:column;gap:6px;margin-top:14px" data-shot-section="et-chart:' + escapeHtml(g.name) + '" data-shot-label="' + escapeHtml(g.name) + '">' +
      '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap"><h4 style="margin:0;font-size:0.95rem">' + escapeHtml(g.name) + '</h4>' + badge + '</div>' +
      // Filled by _etWireRowCharts (the shared stats bar: samples, then avg and max per line).
      '<div class="et-chart-stats" id="et-row-stats-' + gi + '" style="font-size:0.8rem;color:var(--color-text-secondary)"></div>' +
      '<div style="display:flex;gap:10px;font-size:0.72rem;color:var(--color-text-secondary)">' + legend + '</div>' +
      '<div class="chart-box" data-et-chart="' + gi + '" style="position:relative">' + _etChartSVG(g.series, g.cols, since, until, chartWidth, g.name) + '</div>' +
    '</div>';
  }).join("");
  var ranges = ET_ROW_RANGES.map(function (r) {
    return '<button type="button" class="btn btn-sm ' + (!custom && r.value === range ? "btn-primary" : "btn-secondary") + ' et-row-range-btn" data-range="' + r.value + '">' + r.label + '</button>';
  }).join("");
  var customNote = custom
    ? '<span class="hint" title="Dragged on a chart. Pick a range to return to it.">Custom window: ' +
        escapeHtml(_fmtTooltipTs(since)) + ' to ' + escapeHtml(_fmtTooltipTs(until)) + '</span>'
    : '';
  return '<div class="et-row-page" style="padding:1rem 1.25rem">' +
    '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px">' +
      (row.current !== false ? '' : '<span class="badge badge-readonly" title="The device did not return this row at the last poll">Not reported at the last poll</span>') +
      '<span class="hint">last reading ' + escapeHtml(timeAgo(row.lastSeen)) + '</span>' + customNote +
      '<div style="margin-left:auto;display:flex;gap:4px">' + ranges + '</div>' +
    '</div>' +
    (kpis ? '<div class="kpi-grid" style="margin-bottom:0">' + kpis + '</div>' : '') +
    _etRowLookupsHTML(d) +
    (charts || '<p class="hint" style="margin-top:14px">No value column of this widget is given a chart name on the profile, so there is nothing to draw.</p>') +
    (charts ? '<div class="hint" style="margin-top:10px">Drag across a chart to zoom to that window. The camera at a chart\'s top right copies it as an image.</div>' : '') +
  '</div>';
}

/**
 * What the standard chart pattern wires onto each drawn chart: the stats bar,
 * the plot geometry drag-select reads, the screenshot button, drag-to-zoom.
 * `zoom(fromIso, toIso)` reloads the page on the dragged window.
 */
function _etWireRowCharts(bodyEl, d, range, chartWidth, custom, label, zoom) {
  var win = _etRowWindow(d, range, custom);
  var W = _etChartWidth(chartWidth);
  _etRowCharts(d).forEach(function (g, gi) {
    var statsId = "et-row-stats-" + gi;
    var statsEl = document.getElementById(statsId);
    var count = 0, parts = [];
    g.cols.forEach(function (c) {
      var st = _etSeriesStats(g.series, c.slot);
      if (st.n > count) count = st.n;
      parts.push({ label: c.label + " avg", value: _etColFormat(c, st.avg) });
      parts.push({ label: c.label + " max", value: _etColFormat(c, st.max) });
    });
    if (statsEl) _renderChartStats(statsEl, count, parts);
    var box = bodyEl.querySelector('.chart-box[data-et-chart="' + gi + '"]');
    if (!box || !box.querySelector("svg")) return;
    _stashChartGeometry(box, win.since, win.until, ET_CHART.padL, W - ET_CHART.padL - ET_CHART.padR, W);
    _addChartScreenshotButton(box, g.name, { yAxis: _etAxisTitle(g.name, g.cols), subject: label, getStats: _statsSummaryFrom(statsId) });
    _wireChartDragSelect(box, zoom);
  });
}

function _etRangeMs(range) {
  var m = /^(\d+)([hd])$/.exec(String(range || ""));
  if (!m) return 12 * 3600 * 1000;
  return Number(m[1]) * (m[2] === "d" ? 86400 : 3600) * 1000;
}

// The row page on screen, so a range button knows what to reload.
var _etRowOpen = null;

/**
 * Open one row's page inside the asset panel, in place of the asset's tabs —
 * the same second page an interface opens (`_showAssetPanelView("iface")`),
 * with its own entry in the panel history so ‹ returns to the list.
 * opts.walk — set by _assetPanelGo when a back / forward press lands here.
 */
async function openEntityRowPanel(asset, widgetId, rowKey, opts) {
  if (!asset || !widgetId || !rowKey) return;
  opts = opts || {};
  _ensureAssetPanelDOM();
  _clearIfaceRefreshTimer();
  if (!opts.walk) {
    if (_assetPanelHistory.entries.length === 0) _assetPanelHistory = _assetHistoryOpen(_assetPanelHistory, asset.id, true);
    _assetPanelHistory = _assetHistoryOpenEntity(_assetPanelHistory, asset.id, { widgetId: widgetId, rowKey: rowKey, label: opts.label || rowKey });
  }
  _renderAssetPanelNav();
  if (opts.walk) _focusAssetPanelNav(opts.walk);
  var titleEl  = document.getElementById("iface-panel-title");
  var metaEl   = document.getElementById("iface-panel-meta");
  var bodyEl   = document.getElementById("iface-panel-body");
  var footerEl = document.getElementById("iface-panel-footer");
  var range = opts.range || _getChartRangePref("assetEntityRow", "12h");
  var custom = opts.custom || null;
  _etRowOpen = { assetId: asset.id, widgetId: widgetId, rowKey: rowKey, label: opts.label || rowKey };
  titleEl.textContent = opts.label || rowKey;
  metaEl.textContent = asset.hostname || asset.ipAddress || asset.id;
  if (!opts.keepBody) bodyEl.innerHTML = '<p class="empty-state" style="padding:1rem 1.25rem">Loading…</p>';
  footerEl.innerHTML = '<span style="flex:1"></span><button class="btn btn-sm btn-secondary" id="btn-et-row-close">Close</button>';
  document.getElementById("btn-et-row-close").addEventListener("click", closeAssetPanel);
  _showAssetPanelView("iface");
  if (!opts.keepBody) bodyEl.scrollTop = 0;
  var mine = _etRowOpen;
  try {
    var d = await api.assets.entityTableRow(asset.id, widgetId, rowKey, range, custom);
    // The operator moved on (another row, back to the asset) while it loaded.
    if (_etRowOpen !== mine) return;
    titleEl.textContent = d.row.label || rowKey;
    metaEl.innerHTML = _etRowMetaHTML(asset, d);
    if (typeof _wireDependencyTreeLinks === "function") _wireDependencyTreeLinks(metaEl);
    var paint = function () {
      // The page's side padding (1.25rem each) and the chart box's own padding and border.
      var width = (bodyEl.clientWidth || 0) - 58;
      bodyEl.innerHTML = _etRowBodyHTML(d, range, width, custom);
      bodyEl.querySelectorAll(".et-row-range-btn").forEach(function (b) {
        b.addEventListener("click", function () {
          var r = b.getAttribute("data-range");
          _setChartRangePref("assetEntityRow", r);
          openEntityRowPanel(asset, widgetId, rowKey, { walk: 0, keepBody: true, range: r, label: mine.label });
        });
      });
      _etWireRowCharts(bodyEl, d, range, width, custom, d.row.label || rowKey, function (fromIso, toIso) {
        openEntityRowPanel(asset, widgetId, rowKey, { walk: 0, keepBody: true, range: range, custom: { from: fromIso, to: toIso }, label: mine.label });
      });
      // The charts are drawn at the panel's width: redraw them when it changes.
      // Watched on the page's own element, which the next paint replaces, so a
      // later page in this panel body is never repainted from here.
      var pageEl = bodyEl.querySelector(".et-row-page");
      if (pageEl) _observeChartResize(pageEl, function () { if (_etRowOpen === mine && pageEl.isConnected) paint(); });
    };
    paint();
  } catch (err) {
    if (_etRowOpen !== mine) return;
    bodyEl.innerHTML = '<p class="empty-state" style="padding:1rem 1.25rem;color:var(--color-danger)">' +
      escapeHtml((err && err.message) || "Could not load this row") + '</p>';
  }
}
