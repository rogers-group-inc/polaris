/**
 * public/js/assets-entity-table.js — a "table with history" profile widget on
 * the asset panel (business rule 202): the list of a device's named rows on
 * the Custom MIB tab (a load balancer's virtual servers, a PDU's outlets), and
 * one row's page with its charts.
 *
 * The profile says which columns exist (`config`, from the read endpoint), so
 * nothing here knows what a row is. Loaded after assets-snmp.js, whose
 * `_customMibTabHTML` draws the placeholders `_loadEntityTables` fills.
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
function _etColLevel(col, v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "none";
  function past(l) { return !!l && (l.op === "below" ? Number(v) <= l.value : Number(v) >= l.value); }
  if (past(col.critical)) return "critical";
  if (past(col.warning)) return "warning";
  return "none";
}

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

/** Rows whose name, state, address or publishing firewall contains every word typed. */
function _etFilterRows(rows, cfg, text) {
  var words = String(text || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return rows;
  var labels = (cfg && cfg.stateLabels) || {};
  return rows.filter(function (r) {
    var hay = [r.label, r.address || "", r.port === null || r.port === undefined ? "" : String(r.port),
      r.state ? (labels[r.state] || r.state) : "", r.level === "none" ? "" : r.level]
      .concat((r.vips || []).map(function (v) { return (v.device || "") + " " + (v.extip || "") + " " + (v.name || ""); }))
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

/** The firewall(s) publishing a row: the gate (a link when it is an asset) and the outside address. */
function _etVipCellHTML(vips) {
  if (!vips || !vips.length) return '<span style="color:var(--color-text-tertiary)">—</span>';
  var v = vips[0];
  var gate = escapeHtml(v.device || "-");
  if (v.asset && v.asset.id) {
    gate = '<a href="#" class="dep-tree-link" data-asset-id="' + escapeHtml(v.asset.id) + '" style="text-decoration:none"' +
      ' title="' + escapeHtml("Open " + (v.asset.hostname || v.device || "the firewall") + " — VIP " + (v.name || "")) + '">' + gate + '</a>';
  }
  var more = vips.length > 1
    ? ' <span class="hint" title="' + escapeHtml(vips.slice(1).map(function (x) { return (x.extip || "no external IP") + " · " + (x.name || "") + " on " + (x.device || "-"); }).join("\n")) + '">+' + (vips.length - 1) + '</span>'
    : '';
  return gate + (v.extip ? ' <span class="mono" style="color:var(--color-text-secondary)">' + escapeHtml(v.extip) + '</span>' : '') + more;
}

function _etAddressText(row) {
  if (!row.address) return "";
  return row.address + (row.port === null || row.port === undefined ? "" : ":" + row.port);
}

/** The placeholders `_loadEntityTables` fills — one per switched-on widget. */
function _etSectionsHTML(payload) {
  var widgets = ((payload && payload.widgets) || []).filter(function (w) { return w.widgetType === "entityTable" && w.enabled; });
  return widgets.map(function (w) {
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
  return {
    cfg: cfg, all: all, cols: cols,
    showState: !!cfg.stateSymbol,
    showAddr: !!cfg.addressSymbol && cfg.addressRows !== "without",
    showVip: all.some(function (r) { return r.vips && r.vips.length; }),
  };
}

/** One row as the flat record TableSF sorts and filters: a key per column. */
function _etSfRecord(row, cfg) {
  var labels = (cfg && cfg.stateLabels) || {};
  var rec = {
    _row: row,
    name: row.label || "",
    state: row.state ? (labels[row.state] || row.state) : "",
    address: _etAddressText(row),
    vip: (row.vips || []).map(function (v) { return (v.device || "") + " " + (v.extip || ""); }).join(" "),
  };
  Object.keys(row.values || {}).forEach(function (slot) { rec["v" + slot] = row.values[slot]; });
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
  var rows = _etFilterRows(st.data.rows || [], cfg, st.filter);
  if (!st.sf) return rows;
  return st.sf.apply(rows.map(function (r) { return _etSfRecord(r, cfg); })).map(function (rec) { return rec._row; });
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
  return th("name", "name", "natural", "Name", ' data-col-required="true" style="width:220px"') +
    (sh.showState ? th("state", "state", "string", "State", ' style="width:120px"') : "") +
    (sh.showAddr ? th("address", "address", "string", "Address", ' style="width:150px"') : "") +
    (sh.showVip ? th("vip", "vip", "string", "Published by", ' style="width:190px"') : "") +
    sh.cols.map(function (c) {
      return th("v" + c.slot, "v" + c.slot, "number", c.label, ' data-sf-nofilter style="width:96px;text-align:right"');
    }).join("");
}

function _etBodyHTML(widgetId) {
  var sh = _etShape(widgetId);
  var cfg = sh.cfg;
  var rows = _etPageRows(widgetId).rows;
  if (!rows.length) {
    var span = 1 + (sh.showState ? 1 : 0) + (sh.showAddr ? 1 : 0) + (sh.showVip ? 1 : 0) + sh.cols.length;
    return '<tr><td colspan="' + span + '"><p class="empty-state" style="margin:0;padding:0.75rem 0">' +
      (sh.all.length ? "No row matches the filter." : "No rows yet \u2014 they arrive with the next poll.") + '</p></td></tr>';
  }
  return rows.map(function (r) {
    var stale = !r.current;
    var cells = '<td><a href="#" class="et-open" data-row-key="' + escapeHtml(r.rowKey) + '" style="text-decoration:none;font-weight:600">' + escapeHtml(r.label) + '</a>' +
      (stale ? ' <span class="hint" title="The device did not return this row at the last poll. It is kept until its history ages out.">not reported</span>' : '') + '</td>';
    if (sh.showState) cells += '<td>' + _etStateBadge(cfg, r.state) + '</td>';
    if (sh.showAddr) cells += '<td class="mono">' + escapeHtml(_etAddressText(r) || "\u2014") + '</td>';
    if (sh.showVip) cells += '<td>' + _etVipCellHTML(r.vips) + '</td>';
    sh.cols.forEach(function (c) {
      var v = (r.values || {})[String(c.slot)];
      var txt = escapeHtml(_etFormat(v, c.unit));
      // An idle or down-by-design row is never marked (rule 202): it is that way on purpose.
      var lvl = r.state === "idle" || r.state === "expected" ? "none" : _etColLevel(c, v);
      if (lvl !== "none") {
        txt = '<span class="widget-pill ' + (lvl === "critical" ? "widget-pill-red" : "widget-pill-orange") + '" title="' + escapeHtml(_etLevelCaption(c)) + '">' + txt + '</span>';
      }
      cells += '<td class="mono" style="text-align:right">' + txt + '</td>';
    });
    return '<tr data-row-key="' + escapeHtml(r.rowKey) + '"' + (stale ? ' style="opacity:0.6"' : '') + '>' + cells + '</tr>';
  }).join("");
}

function _etTableHTML(widgetId) {
  var st = _et.tables[widgetId];
  if (!st || !st.data) return "";
  return '<div class="table-wrapper" style="overflow:auto"><table id="et-table-' + escapeHtml(widgetId) + '"><thead><tr>' + _etHeadHTML(widgetId) +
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
      Object.keys(saved.sfFilters || {}).forEach(function (k) { if (keys[k]) filters[k] = saved.sfFilters[k]; });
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
    });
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
    pill(c.critical, "widget-pill-red", "Critical") + pill(c.warning, "widget-pill-orange", "Warning") +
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
      '<input type="text" class="et-filter" aria-label="Filter ' + escapeHtml(d.widget.name) + '" placeholder="Filter by name, state, address or firewall"' +
        ' value="' + escapeHtml(st.filter || "") + '" style="flex:1 1 260px;max-width:340px">' +
      '<span class="et-summary" style="display:contents">' + _etSummaryHTML(widgetId) + '</span>' +
    '</div>' +
    '<div class="et-table-host">' + _etTableHTML(widgetId) + '</div>' +
    '<div id="et-pages-' + escapeHtml(widgetId) + '"></div>' +
    cut +
    (current ? '<div class="hint" style="margin-top:6px">Click a name to open that row\'s page. Right-click a row for its menu. Click a column heading to sort or filter; the gear at the right of the heading row shows and hides columns.</div>' : '');
  _etWireTable(section, widgetId);
  if (typeof _wireDependencyTreeLinks === "function") _wireDependencyTreeLinks(section.querySelector(".et-table-host"));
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

/** Fill every placeholder on the open Custom MIB tab. Safe to call after any re-render of it. */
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
  ((row && row.vips) || []).forEach(function (v) {
    if (v.asset && v.asset.id) {
      items.push({ label: "Open firewall " + (v.device || v.asset.hostname || ""), onSelect: function () { openViewModal(v.asset.id); } });
    }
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

/**
 * One chart: a line per column. A poll with no reading breaks the line rather
 * than being drawn through, so a gap in the data is a gap on the chart.
 */
function _etChartSVG(series, cols, since, until, width) {
  // Drawn at the box's real width and the standard 200px chart height, one
  // unit per pixel. A fixed viewBox stretched to the panel scaled the height
  // and the axis text with it, so a wide panel drew a chart twice the size.
  var W = Number(width) > 0 ? Math.max(320, Math.round(Number(width))) : 760, H = 200, padL = 64, padR = 10, padT = 8, padB = 20;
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
  var unit = cols[0].unit;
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
        ' data-v="' + escapeHtml(c.label + ": " + _etFormat(v, c.unit)) + '"/>';
    });
    flush();
    [[c.warning, "var(--color-sev-warning)"], [c.critical, "var(--color-sev-critical)"]].forEach(function (pair) {
      if (!pair[0]) return;
      var y = yFor(pair[0].value).toFixed(1);
      levels += '<line x1="' + padL + '" x2="' + (W - padR) + '" y1="' + y + '" y2="' + y + '" stroke="' + pair[1] + '" stroke-width="1" stroke-dasharray="4 3"/>';
    });
  });
  return '<div class="cw-line" style="position:relative">' +
    '<svg width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' +
      escapeHtml(cols.map(function (c) { return c.label; }).join(" and ")) + '" style="display:block;max-width:100%;overflow:visible">' +
      grid +
      '<line x1="' + padL + '" y1="' + (padT + innerH) + '" x2="' + (W - padR) + '" y2="' + (padT + innerH) + '" stroke="rgba(127,127,127,0.4)"/>' +
      _chartXTicksSVG(since, until, padL, padT, innerW, innerH) +
      levels + lines + hits +
    '</svg>' + CHART_TOOLTIP_HTML +
  '</div>';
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
  (d.vips || []).forEach(function (v) {
    var gate = escapeHtml(v.device || "-");
    if (v.asset && v.asset.id) gate = '<a href="#" class="dep-tree-link" data-asset-id="' + escapeHtml(v.asset.id) + '">' + gate + '</a>';
    parts.push('<span>Published by ' + gate + (v.extip ? ' as <span class="mono">' + escapeHtml(v.extip) + '</span>' : '') +
      (v.name ? ' (' + (v.isVirtualServer ? "virtual server " : "VIP ") + escapeHtml(v.name) + ')' : '') + '</span>');
  });
  return parts.join(" ");
}

function _etRowBodyHTML(d, range, chartWidth) {
  var cfg = d.widget.config, row = d.row;
  var until = Date.now();
  var first = (d.series || [])[0];
  var since = until - _etRangeMs(range);
  if (first && first.t < since) since = first.t;
  var kpis = (cfg.columns || []).map(function (c) {
    var v = (row.values || {})[String(c.slot)];
    var lvl = row.state === "idle" || row.state === "expected" ? "none" : _etColLevel(c, v);
    var cap = _etLevelCaption(c);
    var color = lvl === "critical" ? ";color:var(--color-sev-critical)" : lvl === "warning" ? ";color:var(--color-sev-warning)" : "";
    return '<div class="kpi-card"><div class="kpi-label">' + escapeHtml(c.label) + (cap ? ' · ' + escapeHtml(cap) : '') + '</div>' +
      '<div class="kpi-value" style="font-size:1.25rem' + color + '">' + escapeHtml(_etFormat(v, c.unit)) + '</div></div>';
  }).join("");
  var charts = _etChartGroups(cfg).map(function (g) {
    var stats = g.cols.map(function (c) {
      var s = _etSeriesStats(d.series, c.slot);
      return '<span><strong>' + escapeHtml(c.label) + ' avg:</strong> ' + escapeHtml(_etFormat(s.avg, c.unit)) + '</span>' +
        '<span><strong>max:</strong> ' + escapeHtml(_etFormat(s.max, c.unit)) + '</span>';
    }).join("");
    var legend = g.cols.map(function (c, ci) {
      return '<span style="display:inline-flex;align-items:center;gap:4px"><span style="width:15px;height:2px;background:' + ET_SERIES_COLORS[ci % ET_SERIES_COLORS.length] + '"></span>' + escapeHtml(c.label) + '</span>';
    }).join("");
    return '<div style="display:flex;flex-direction:column;gap:6px;margin-top:14px" data-shot-section="et-chart:' + escapeHtml(g.name) + '" data-shot-label="' + escapeHtml(g.name) + '">' +
      '<h4 style="margin:0;font-size:0.95rem">' + escapeHtml(g.name) + '</h4>' +
      '<div style="display:flex;gap:1.25rem;flex-wrap:wrap;font-size:0.8rem;color:var(--color-text-secondary)">' + stats + '</div>' +
      '<div style="display:flex;gap:10px;font-size:0.72rem;color:var(--color-text-secondary)">' + legend + '</div>' +
      '<div class="chart-box">' + _etChartSVG(d.series, g.cols, since, until, chartWidth) + '</div>' +
    '</div>';
  }).join("");
  var ranges = ET_ROW_RANGES.map(function (r) {
    return '<button type="button" class="btn btn-sm ' + (r.value === range ? "btn-primary" : "btn-secondary") + ' et-row-range-btn" data-range="' + r.value + '">' + r.label + '</button>';
  }).join("");
  return '<div style="padding:1rem 1.25rem">' +
    '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px">' +
      (row.current !== false ? '' : '<span class="badge badge-readonly" title="The device did not return this row at the last poll">Not reported at the last poll</span>') +
      '<span class="hint">last reading ' + escapeHtml(timeAgo(row.lastSeen)) + '</span>' +
      '<div style="margin-left:auto;display:flex;gap:4px">' + ranges + '</div>' +
    '</div>' +
    (kpis ? '<div class="kpi-grid" style="margin-bottom:0">' + kpis + '</div>' : '') +
    (charts || '<p class="hint" style="margin-top:14px">No value column of this widget is given a chart name on the profile, so there is nothing to draw.</p>') +
  '</div>';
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
    var d = await api.assets.entityTableRow(asset.id, widgetId, rowKey, range);
    // The operator moved on (another row, back to the asset) while it loaded.
    if (_etRowOpen !== mine) return;
    titleEl.textContent = d.row.label || rowKey;
    metaEl.innerHTML = _etRowMetaHTML(asset, d);
    if (typeof _wireDependencyTreeLinks === "function") _wireDependencyTreeLinks(metaEl);
    // The page's side padding (1.25rem each) and the chart box's own padding and border.
    bodyEl.innerHTML = _etRowBodyHTML(d, range, (bodyEl.clientWidth || 0) - 58);
    bodyEl.querySelectorAll(".et-row-range-btn").forEach(function (b) {
      b.addEventListener("click", function () {
        var r = b.getAttribute("data-range");
        _setChartRangePref("assetEntityRow", r);
        openEntityRowPanel(asset, widgetId, rowKey, { walk: 0, keepBody: true, range: r, label: mine.label });
      });
    });
  } catch (err) {
    if (_etRowOpen !== mine) return;
    bodyEl.innerHTML = '<p class="empty-state" style="padding:1rem 1.25rem;color:var(--color-danger)">' +
      escapeHtml((err && err.message) || "Could not load this row") + '</p>';
  }
}
