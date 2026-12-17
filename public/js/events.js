/**
 * public/js/events.js — Events page logic
 */

var _eventsPageSize = 15;
var _eventsCurrentOffset = 0;
var _eventsCurrentTotal = 0;
var _eventsCurrentPage = [];
var _eventsLayout = null;
// TableSF instance — held at module scope so the PDF/CSV export helpers can
// read its current filter + sort state (they no longer have a DOM strip to
// scrape). The Events page operates TableSF in *server-side mode*: every row
// that reaches the tbody is already server-filtered/sorted, so sf.apply() is
// never called — onTableSFChange translates state into API params and
// re-fetches instead. Required by the 235k–350k-row Event table; see
// polaris-ui-canon → "Sortable + filterable data table (server-side mode)".
var _eventsSF = null;
// Rule 141 (h): "all" or "mine" — the All Tags / My Tags select on the tab row. Mine
// sends `mine=1`: only events about a device, or filed on a network, that
// carries one of the signed-in account's tags. Saved with the page's prefs.
var _eventsScope = "all";

(function () {
  var pageSize = _eventsPageSize;
  var currentOffset = 0;
  var currentTotal = 0;

  function _saveEventsPrefs() {
    if (typeof currentUsername === "undefined") return;
    // Persist filter + sort state alongside the column layout, matching the
    // other list pages. Written in the standard shape now; setPrefs still
    // reads the page's legacy filters/sort shape from older saved blobs.
    PolarisPrefs.save("events", currentUsername, Object.assign(
      { pageSize: pageSize, scope: _eventsScope, layout: _eventsLayout ? _eventsLayout.getPrefs() : null },
      _eventsSF ? _eventsSF.getPrefs() : {},
    ));
  }
  function _restoreEventsPrefs() {
    if (typeof currentUsername === "undefined") return;
    var p = PolarisPrefs.load("events", currentUsername);
    if (!p) return;
    if (p.pageSize) {
      pageSize = p.pageSize;
      _eventsPageSize = p.pageSize;
      var psSel = document.getElementById("filter-pagesize");
      if (psSel) psSel.value = String(p.pageSize);
    }
    _setScope(p.scope === "mine" ? "mine" : "all");
    if (_eventsLayout && p.layout) _eventsLayout.setPrefs(p.layout);
    if (_eventsSF) _eventsSF.setPrefs(p);
  }

  /** Adopt `scope` and show it in the All Tags / My Tags select. */
  function _setScope(scope) {
    _eventsScope = scope;
    var sel = document.getElementById("ev-scope");
    if (sel) sel.value = scope;
  }

  // Cached set of distinct resourceType values for the Resource-column
  // multi-select. Seeded once from GET /events/resource-types (the full
  // distinct set across the whole retention window, so every option is
  // selectable even when it isn't on the current page) and then merged with
  // each fetch's page-seen values so a brand-new type appears in the filter as
  // soon as it's written.
  var _resourceTypeOptions = [];

  // Seed the Resource filter with the full distinct set from the backend so
  // the dropdown shows every option, not just those on the current page.
  async function _seedResourceTypeOptions() {
    if (!_eventsSF) return;
    try {
      var data = await api.events.resourceTypes();
      var types = (data && data.resourceTypes) || [];
      if (!types.length) return;
      var seen = {};
      _resourceTypeOptions.forEach(function (v) { seen[v] = true; });
      types.forEach(function (v) { if (v) seen[v] = true; });
      _resourceTypeOptions = Object.keys(seen).sort();
      _eventsSF.setColumnOptions("resourceType", _resourceTypeOptions);
    } catch (_) {}
  }

  /**
   * Translate the live TableSF filter + sort state into API query params for
   * GET /api/v1/events. Server-side mode: every filter goes over the wire,
   * nothing client-side. Mirrors the parameter shape extended by the same
   * commit that adds this mode to the route (CSV multi-value enums,
   * <field>Op-aware text filters, sortBy/sortDir whitelist).
   */
  function _buildEventsQuery() {
    var filters = _eventsSF ? _eventsSF._filters || {} : {};
    var params = {
      limit: pageSize,
      offset: currentOffset,
    };
    if (_eventsScope === "mine") params.mine = "1";

    // Multi-select enums → CSV.
    if (Array.isArray(filters.level) && filters.level.length) {
      params.level = filters.level.join(",");
    }
    if (Array.isArray(filters.resourceType) && filters.resourceType.length) {
      params.resourceType = filters.resourceType.join(",");
    }

    // Text-column filters carry an operator. TableSF stores them as:
    //   plain string         → { value: s, op: "contains" }   (default)
    //   { op: "not-contains", q }
    //   { op: "empty" }
    //   { op: "notempty" }
    // The backend accepts contains | not_contains | empty | is_not_empty.
    function pushText(field, raw) {
      if (raw == null) return;
      if (typeof raw === "string") {
        var v = raw.trim();
        if (!v) return;
        params[field] = v;
        // op defaults to contains; no need to send it explicitly.
      } else if (typeof raw === "object") {
        if (raw.op === "empty") {
          params[field + "Op"] = "empty";
        } else if (raw.op === "notempty") {
          params[field + "Op"] = "is_not_empty";
        } else if (raw.op === "not-contains") {
          var q = (raw.q || "").trim();
          if (!q) return;
          params[field] = q;
          params[field + "Op"] = "not_contains";
        }
      }
    }
    pushText("action", filters.action);
    pushText("resourceName", filters.resourceName);
    pushText("actor", filters.actor);
    pushText("message", filters.message);
    pushText("device", filters.device);

    // Date-range filter on the timestamp column maps to since/until.
    if (filters.timestamp && filters.timestamp.type === "date") {
      if (filters.timestamp.from) params.since = filters.timestamp.from + "T00:00:00";
      if (filters.timestamp.to)   params.until = filters.timestamp.to   + "T23:59:59.999";
    }

    // Sort state → sortBy/sortDir. The route whitelists the column set;
    // sortBy=level dispatches to orderBy: { levelRank } server-side.
    if (_eventsSF && _eventsSF._sortKey) {
      params.sortBy = _eventsSF._sortKey;
      params.sortDir = _eventsSF._sortDir === "asc" ? "asc" : "desc";
    }
    return params;
  }

  async function loadEvents() {
    var params = _buildEventsQuery();
    try {
      var data = await api.events.list(params);

      var events = data.events || [];
      currentTotal = data.total || 0;
      _eventsPageSize = pageSize;
      _eventsCurrentOffset = currentOffset;
      _eventsCurrentTotal = currentTotal;
      _eventsCurrentPage = events;
      renderTable(events, data);
      renderPagination();

      // Refresh the dynamic Resource-column multi-select with the distinct
      // resourceType values seen so far. Merge with the prior set so a value
      // that fell off the current page doesn't disappear from the filter.
      if (_eventsSF) {
        var seen = {};
        _resourceTypeOptions.forEach(function (v) { seen[v] = true; });
        events.forEach(function (ev) {
          if (ev.resourceType) seen[ev.resourceType] = true;
        });
        var sorted = Object.keys(seen).sort();
        if (sorted.length) {
          _resourceTypeOptions = sorted;
          _eventsSF.setColumnOptions("resourceType", sorted);
        }
      }
    } catch (err) {
      document.getElementById("events-tbody").innerHTML =
        '<tr><td colspan="8" class="empty-state">Failed to load events</td></tr>';
    }
  }

  // Wire TableSF on the events table. Server-side mode: never call sf.apply();
  // the onChange callback resets offset to 0 and triggers a fresh fetch with
  // the live filter + sort state translated into API params.
  _eventsSF = new TableSF("events-tbody", function () {
    currentOffset = 0;
    loadEvents();
    _saveEventsPrefs();
  });

  // setupColumnLayout AFTER TableSF: TableSF._setup rebuilds each header th
  // via innerHTML, which would wipe the resize handles setupColumnLayout
  // appends (canonical order — see automations.js).
  var eventsTable = document.querySelector("#events-tbody").closest("table");
  _eventsLayout = setupColumnLayout(eventsTable, {
    onChange: _saveEventsPrefs,
  });

  var prefsReady;
  if (typeof userReady !== "undefined" && userReady && typeof userReady.then === "function") {
    prefsReady = userReady.then(_restoreEventsPrefs);
  } else {
    _restoreEventsPrefs();
    prefsReady = Promise.resolve();
  }

  function renderTable(events, data) {
    var tbody = document.getElementById("events-tbody");
    if (!events.length) {
      // An empty My view says why when the account has no tags to match on.
      var empty = data && data.mine && data.callerHasTags === false
        ? "Your account has no tags, so My Tags shows nothing. Choose All Tags, or ask an administrator to tag your account."
        : "No events found";
      tbody.innerHTML = '<tr><td colspan="8" class="empty-state">' + escapeHtml(empty) + '</td></tr>';
      return;
    }

    tbody.innerHTML = events.map(function (ev, idx) {
      var ts = new Date(ev.timestamp);
      var timeStr = formatShortDateTime(ts);

      var levelClass = "badge-level-" + (ev.level || "info");
      var levelLabel = (ev.level || "info").toUpperCase();

      // Resource type and resource name are separate columns so each can be
      // filtered on its own (type = multi-select, name = text contains).
      var resourceLabel = ev.resourceType || "-";
      var resourceName = ev.resourceName || "-";

      // Device = the asset the event is ABOUT (Event.assetId), named by its
      // current hostname. An alert's Resource Name is the automation, so this
      // is the only column that says which device fired. A deleted device
      // falls back to the name an asset row recorded for itself.
      var deviceName = ev.assetName || (ev.resourceType === "asset" && ev.resourceName) || "";
      // A live device is a row-menu trigger: left click opens its slide-over,
      // right click shows the asset's own menu (the Assets list's).
      var deviceCell = !deviceName
        ? "-"
        : (ev.assetName && permAtLeast("assets", "read")
            ? eventAssetTriggerHtml(ev.assetId, deviceName)
            : escapeHtml(deviceName));

      // An event that recorded a field-by-field change list opens it from the
      // Action text (and a double click on the row) — no Actions column.
      var hasChanges = !!(ev.details && ev.details.changes);
      var actionCell = hasChanges
        ? '<button type="button" class="row-menu-trigger ev-detail-trigger" data-event-idx="' + idx + '" ' +
            'aria-haspopup="menu" aria-expanded="false" title="View what changed">' + escapeHtml(ev.action || "") + '</button>'
        : escapeHtml(ev.action || "");

      return '<tr' + (hasChanges ? ' data-row-menu-row' : '') + '>' +
        '<td style="font-family:var(--font-mono);font-size:0.82rem;white-space:nowrap">' + escapeHtml(timeStr) + '</td>' +
        '<td><span class="badge ' + levelClass + '">' + levelLabel + '</span></td>' +
        '<td style="font-family:var(--font-mono);font-size:0.82rem">' + actionCell + '</td>' +
        '<td>' + escapeHtml(resourceLabel) + '</td>' +
        '<td class="cell-wrap">' + escapeHtml(resourceName) + '</td>' +
        '<td class="cell-wrap">' + deviceCell + '</td>' +
        '<td class="cell-wrap">' + escapeHtml(ev.message || "") + '</td>' +
        '<td>' + escapeHtml(ev.actor || "-") + '</td>' +
        '</tr>';
    }).join("");

  }

  // The shared list pager (app.js renderPageControls, CQ-F019). No size
  // selector or action buttons: Show N / Refresh / Clear Filters live in the
  // tab row (#filter-pagesize etc.), and there is no #pagination-top, so only
  // the bottom row renders. renderPageControls re-measures the sticky wrapper.
  function renderPagination() {
    var currentPage = Math.floor(currentOffset / pageSize) + 1;
    renderPageControls("pagination", currentTotal, pageSize, currentPage, function (page) {
      currentOffset = (page - 1) * pageSize;
      loadEvents();
    }, null, { itemLabel: "events" });
  }

  // Page size + Refresh — the only non-TableSF controls left. Every other
  // filter / sort lives on the column headers via TableSF and feeds into
  // loadEvents() through the onTableSFChange callback above.
  document.getElementById("filter-pagesize").addEventListener("change", function () {
    pageSize = parseInt(this.value, 10) || 15;
    _eventsPageSize = pageSize;
    currentOffset = 0;
    loadEvents();
    _saveEventsPrefs();
  });

  document.getElementById("btn-refresh").addEventListener("click", function () { loadEvents(); });

  // All Tags / My Tags (rule 141 (h)). A view choice, so Clear Filters leaves it.
  var evScopeSel = document.getElementById("ev-scope");
  if (evScopeSel) evScopeSel.addEventListener("change", function () {
    var next = evScopeSel.value === "mine" ? "mine" : "all";
    if (next === _eventsScope) return;
    _setScope(next);
    currentOffset = 0;
    loadEvents();
    _saveEventsPrefs();
  });

  // Clear Filters — the Assets list's button. clearFilters() only resets the
  // header inputs, so the fetch + prefs save is the onChange path's, by hand.
  var clearFiltersBtn = document.getElementById("btn-clear-filters");
  if (clearFiltersBtn) clearFiltersBtn.addEventListener("click", function () {
    _eventsSF.clearFilters();
    currentOffset = 0;
    loadEvents();
    _saveEventsPrefs();
  });

  // Row triggers: the Device name (asset slide-over / asset menu) and, on an
  // event with a change list, the Action text (View Changes).
  document.getElementById("events-tbody").addEventListener("click", function (e) {
    var deviceTrigger = e.target.closest("[data-event-asset]");
    if (deviceTrigger) {
      openEventAssetTrigger(deviceTrigger);
      return;
    }
    var detail = e.target.closest(".ev-detail-trigger");
    if (!detail) return;
    var ev = _eventsCurrentPage[parseInt(detail.getAttribute("data-event-idx"), 10)];
    if (!ev) return;
    showRowMenu(detail, [
      { label: "View Changes", primary: true, onSelect: function () { showEventDetail(ev); } },
    ], { label: "Actions for " + (ev.action || "event") });
  });

  // Settings button
  var settingsBtn = document.getElementById("btn-event-settings");
  if (settingsBtn) settingsBtn.addEventListener("click", openEventSettingsModal);

  // Initial load — wait for restored prefs so pageSize matches the dropdown.
  // Seed the Resource filter's full option set in parallel (independent of the
  // row fetch) so the dropdown lists every resourceType, not just the page's.
  prefsReady.then(loadEvents);
  prefsReady.then(_seedResourceTypeOptions);
})();

// ─── Settings Modal (Tabbed) ────────────────────────────────────────────────

var _activeSettingsTab = "archive";

async function openEventSettingsModal() {
  var archiveDefaults = { enabled: false, protocol: "scp", host: "", port: 22, username: "", password: "", keyPath: "", remotePath: "/var/archive/polaris" };
  var syslogDefaults = { enabled: false, protocol: "udp", host: "", port: 514, facility: "local0", severity: "info", format: "rfc5424", tlsCaPath: "", tlsCertPath: "", tlsKeyPath: "" };
  var retentionDefaults = { retentionDays: 7, minLevel: "info", alertHistoryDays: 365 };
  var alertsDefaults = { staleAfterDays: 60 };

  if (_activeSettingsTab === "assets") _activeSettingsTab = "archive";

  try {
    var results = await Promise.all([
      api.events.getArchiveSettings().catch(function () { return null; }),
      api.events.getSyslogSettings().catch(function () { return null; }),
      api.events.getRetentionSettings().catch(function () { return null; }),
      api.reservations.getStaleSettings().catch(function () { return null; }),
    ]);
    if (results[0]) {
      var s = results[0];
      archiveDefaults.enabled = s.enabled || false;
      archiveDefaults.protocol = s.protocol || "scp";
      archiveDefaults.host = s.host || "";
      archiveDefaults.port = s.port || 22;
      archiveDefaults.username = s.username || "";
      archiveDefaults.password = s.password || "";
      archiveDefaults.keyPath = s.keyPath || "";
      archiveDefaults.remotePath = s.remotePath || "/var/archive/polaris";
    }
    if (results[1]) {
      var sl = results[1];
      syslogDefaults.enabled = sl.enabled || false;
      syslogDefaults.protocol = sl.protocol || "udp";
      syslogDefaults.host = sl.host || "";
      syslogDefaults.port = sl.port || 514;
      syslogDefaults.facility = sl.facility || "local0";
      syslogDefaults.severity = sl.severity || "info";
      syslogDefaults.format = sl.format || "rfc5424";
      syslogDefaults.tlsCaPath = sl.tlsCaPath || "";
      syslogDefaults.tlsCertPath = sl.tlsCertPath || "";
      syslogDefaults.tlsKeyPath = sl.tlsKeyPath || "";
    }
    if (results[2]) {
      retentionDefaults.retentionDays = results[2].retentionDays || 7;
      retentionDefaults.minLevel = results[2].minLevel || "info";
      // 0 is a real value here (keep forever), so no `||` fallback.
      if (typeof results[2].alertHistoryDays === "number") retentionDefaults.alertHistoryDays = results[2].alertHistoryDays;
    }
    if (results[3]) {
      alertsDefaults.staleAfterDays = typeof results[3].staleAfterDays === "number" ? results[3].staleAfterDays : 60;
    }
  } catch (_) {}

  var body =
    // Tabs
    '<div class="settings-tabs">' +
      '<button class="settings-tab' + (_activeSettingsTab === "archive" ? ' active' : '') + '" data-tab="archive">Archive Export</button>' +
      '<button class="settings-tab' + (_activeSettingsTab === "syslog" ? ' active' : '') + '" data-tab="syslog">Syslog</button>' +
      '<button class="settings-tab' + (_activeSettingsTab === "retention" ? ' active' : '') + '" data-tab="retention">Retention</button>' +
      '<button class="settings-tab' + (_activeSettingsTab === "alerts" ? ' active' : '') + '" data-tab="alerts">Alerts</button>' +
    '</div>' +
    // Archive tab panel
    '<div class="settings-tab-panel' + (_activeSettingsTab === "archive" ? ' active' : '') + '" id="tab-archive">' +
      archiveFormHTML(archiveDefaults) +
    '</div>' +
    // Syslog tab panel
    '<div class="settings-tab-panel' + (_activeSettingsTab === "syslog" ? ' active' : '') + '" id="tab-syslog">' +
      syslogFormHTML(syslogDefaults) +
    '</div>' +
    // Retention tab panel
    '<div class="settings-tab-panel' + (_activeSettingsTab === "retention" ? ' active' : '') + '" id="tab-retention">' +
      retentionFormHTML(retentionDefaults) +
    '</div>' +
    // Alerts tab panel
    '<div class="settings-tab-panel' + (_activeSettingsTab === "alerts" ? ' active' : '') + '" id="tab-alerts">' +
      alertsFormHTML(alertsDefaults) +
    '</div>';

  var noTestTab = _activeSettingsTab === "retention" || _activeSettingsTab === "alerts";
  var footer =
    '<div id="settings-footer-left" style="margin-right:auto;display:flex;gap:8px">' +
      '<button class="btn btn-secondary" id="btn-settings-test"' + (noTestTab ? ' style="display:none"' : '') + '>Test Connection</button>' +
    '</div>' +
    '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
    '<button class="btn btn-primary" id="btn-settings-save">Save</button>';

  openModal("Event Settings", body, footer);

  // Tab switching
  document.querySelectorAll(".settings-tab").forEach(function (tab) {
    tab.addEventListener("click", function () {
      var target = tab.getAttribute("data-tab");
      _activeSettingsTab = target;
      document.querySelectorAll(".settings-tab").forEach(function (t) { t.classList.remove("active"); });
      document.querySelectorAll(".settings-tab-panel").forEach(function (p) { p.classList.remove("active"); });
      tab.classList.add("active");
      document.getElementById("tab-" + target).classList.add("active");
      var testBtn = document.getElementById("btn-settings-test");
      if (testBtn) testBtn.style.display = (target === "retention" || target === "alerts") ? "none" : "";
      updateSyslogTlsVisibility();
    });
  });

  // Syslog protocol change → toggle TLS fields + default port
  var sysProto = document.getElementById("f-syslog-protocol");
  if (sysProto) {
    sysProto.addEventListener("change", function () {
      updateSyslogTlsVisibility();
      var portEl = document.getElementById("f-syslog-port");
      if (this.value === "tls" && portEl.value === "514") portEl.value = "6514";
      if (this.value !== "tls" && portEl.value === "6514") portEl.value = "514";
    });
  }
  updateSyslogTlsVisibility();

  var forgetBtn = document.getElementById("btn-archive-forget-hostkey");
  if (forgetBtn) {
    forgetBtn.addEventListener("click", async function () {
      var ok = await showConfirm("Forget the archive server's pinned SSH host key?\n\nThe next export will trust and pin whatever server answers on that address.");
      if (!ok) return;
      try {
        await api.events.forgetArchiveHostKey();
        showToast("Host key forgotten — the next connection will pin the key it sees", "success");
      } catch (err) {
        showToast((err && err.message) || "Could not forget the host key", "error");
      }
    });
  }

  // Test Connection
  document.getElementById("btn-settings-test").addEventListener("click", async function () {
    var btn = this;
    btn.disabled = true;
    var resultId = _activeSettingsTab === "archive" ? "archive-test-result" : "syslog-test-result";
    var resultEl = document.getElementById(resultId);
    if (resultEl) resultEl.innerHTML = '<span style="color:var(--color-text-tertiary)">Testing connection...</span>';
    try {
      var result;
      if (_activeSettingsTab === "archive") {
        result = await api.events.testArchiveConnection(getArchiveFormData());
      } else {
        result = await api.events.testSyslogConnection(getSyslogFormData());
      }
      if (resultEl) {
        resultEl.innerHTML = result.ok
          ? '<span style="color:var(--color-success)">' + escapeHtml(result.message) + '</span>'
          : '<span style="color:var(--color-danger)">' + escapeHtml(result.message) + '</span>';
      }
    } catch (err) {
      if (resultEl) {
        resultEl.innerHTML = err.name === "AbortError"
          ? '<span style="color:var(--color-text-tertiary)">Test aborted</span>'
          : '<span style="color:var(--color-danger)">' + escapeHtml(err.message) + '</span>';
      }
    } finally {
      btn.disabled = false;
    }
  });

  // Save
  document.getElementById("btn-settings-save").addEventListener("click", async function () {
    var btn = this;
    btn.disabled = true;
    try {
      if (_activeSettingsTab === "archive") {
        await api.events.updateArchiveSettings(getArchiveFormData());
        showToast("Archive settings saved");
      } else if (_activeSettingsTab === "syslog") {
        await api.events.updateSyslogSettings(getSyslogFormData());
        showToast("Syslog settings saved");
      } else if (_activeSettingsTab === "retention") {
        await api.events.updateRetentionSettings(getRetentionFormData());
        showToast("Retention settings saved");
      } else if (_activeSettingsTab === "alerts") {
        await api.reservations.updateStaleSettings(getAlertsFormData());
        showToast("Alert settings saved");
      }
      closeModal();
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      btn.disabled = false;
    }
  });
}

// ─── Archive Tab Form ───────────────────────────────────────────────────────

function archiveFormHTML(d) {
  return '<div class="form-group">' +
    '<label style="display:flex;align-items:center;gap:8px;cursor:pointer">' +
      '<input type="checkbox" id="f-archive-enabled"' + (d.enabled ? ' checked' : '') + '>' +
      '<span>Enable automatic archive export</span>' +
    '</label>' +
    '<p class="hint">When enabled, events are archived and sent to the remote server before being pruned per the configured retention period.</p>' +
  '</div>' +
  '<hr style="border:none;border-top:1px solid var(--color-border);margin:1rem 0">' +
  '<p style="font-size:0.75rem;text-transform:uppercase;letter-spacing:1px;color:var(--color-text-tertiary);margin-bottom:0.75rem">Connection</p>' +
  '<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 16px">' +
    '<div class="form-group"><label>Protocol</label>' +
      '<select id="f-archive-protocol">' +
        '<option value="scp"' + (d.protocol === "scp" ? ' selected' : '') + '>SCP</option>' +
        '<option value="sftp"' + (d.protocol === "sftp" ? ' selected' : '') + '>SFTP</option>' +
      '</select>' +
    '</div>' +
    '<div class="form-group"><label>Port</label><input type="number" id="f-archive-port" value="' + escapeHtml(String(d.port)) + '" min="1" max="65535"></div>' +
  '</div>' +
  '<div class="form-group"><label>Host / IP</label><input type="text" id="f-archive-host" value="' + escapeHtml(d.host) + '" placeholder="e.g. archive.corp.local or 10.0.5.100"></div>' +
  '<hr style="border:none;border-top:1px solid var(--color-border);margin:1rem 0">' +
  '<p style="font-size:0.75rem;text-transform:uppercase;letter-spacing:1px;color:var(--color-text-tertiary);margin-bottom:0.75rem">Authentication</p>' +
  '<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 16px">' +
    '<div class="form-group"><label>Username</label><input type="text" id="f-archive-username" value="' + escapeHtml(d.username) + '" placeholder="e.g. polaris-svc"></div>' +
    '<div class="form-group"><label>Password</label><input type="password" id="f-archive-password" value="' + escapeHtml(d.password) + '" placeholder="Leave blank for key auth"></div>' +
  '</div>' +
  '<div class="form-group"><label>SSH Key Path</label><input type="text" id="f-archive-keypath" value="' + escapeHtml(d.keyPath) + '" placeholder="e.g. /home/polaris/.ssh/id_rsa"><p class="hint">Path on the Polaris server. Used instead of password when provided.</p></div>' +
  '<hr style="border:none;border-top:1px solid var(--color-border);margin:1rem 0">' +
  '<p style="font-size:0.75rem;text-transform:uppercase;letter-spacing:1px;color:var(--color-text-tertiary);margin-bottom:0.75rem">Destination</p>' +
  '<div class="form-group"><label>Remote Path</label><input type="text" id="f-archive-remotepath" value="' + escapeHtml(d.remotePath) + '" placeholder="e.g. /var/archive/polaris"><p class="hint">Directory on the remote server where archive files will be stored.</p></div>' +
  '<div id="archive-test-result" style="margin-top:0.5rem"></div>' +
  '<div class="form-group" style="margin-top:0.75rem">' +
    '<button type="button" class="btn btn-sm btn-secondary" id="btn-archive-forget-hostkey">Forget host key</button>' +
    '<p class="hint">Polaris pins the archive server\'s SSH host key on the first connection and refuses to export to a server whose key has changed. Forget it only when the server was legitimately rebuilt or re-keyed.</p>' +
  '</div>';
}

function getArchiveFormData() {
  return {
    enabled: document.getElementById("f-archive-enabled").checked,
    protocol: document.getElementById("f-archive-protocol").value,
    host: document.getElementById("f-archive-host").value.trim(),
    port: parseInt(document.getElementById("f-archive-port").value, 10) || 22,
    username: document.getElementById("f-archive-username").value.trim(),
    password: document.getElementById("f-archive-password").value,
    keyPath: document.getElementById("f-archive-keypath").value.trim(),
    remotePath: document.getElementById("f-archive-remotepath").value.trim() || "/var/archive/polaris",
  };
}

// ─── Syslog Tab Form ────────────────────────────────────────────────────────

function syslogFormHTML(d) {
  return '<div class="form-group">' +
    '<label style="display:flex;align-items:center;gap:8px;cursor:pointer">' +
      '<input type="checkbox" id="f-syslog-enabled"' + (d.enabled ? ' checked' : '') + '>' +
      '<span>Enable syslog forwarding</span>' +
    '</label>' +
    '<p class="hint">When enabled, events are forwarded to a remote syslog server in real time.</p>' +
  '</div>' +
  '<hr style="border:none;border-top:1px solid var(--color-border);margin:1rem 0">' +
  '<p style="font-size:0.75rem;text-transform:uppercase;letter-spacing:1px;color:var(--color-text-tertiary);margin-bottom:0.75rem">Connection</p>' +
  '<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 16px">' +
    '<div class="form-group"><label>Protocol</label>' +
      '<select id="f-syslog-protocol">' +
        '<option value="udp"' + (d.protocol === "udp" ? ' selected' : '') + '>UDP</option>' +
        '<option value="tcp"' + (d.protocol === "tcp" ? ' selected' : '') + '>TCP</option>' +
        '<option value="tls"' + (d.protocol === "tls" ? ' selected' : '') + '>TLS (Secure)</option>' +
      '</select>' +
    '</div>' +
    '<div class="form-group"><label>Port</label><input type="number" id="f-syslog-port" value="' + escapeHtml(String(d.port)) + '" min="1" max="65535"></div>' +
  '</div>' +
  '<div class="form-group"><label>Host / IP</label><input type="text" id="f-syslog-host" value="' + escapeHtml(d.host) + '" placeholder="e.g. syslog.corp.local or 10.0.5.200"></div>' +
  '<hr style="border:none;border-top:1px solid var(--color-border);margin:1rem 0">' +
  '<p style="font-size:0.75rem;text-transform:uppercase;letter-spacing:1px;color:var(--color-text-tertiary);margin-bottom:0.75rem">Syslog Options</p>' +
  '<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 16px">' +
    '<div class="form-group"><label>Facility</label>' +
      '<select id="f-syslog-facility">' +
        syslogFacilityOptions(d.facility) +
      '</select>' +
    '</div>' +
    '<div class="form-group"><label>Minimum Severity</label>' +
      '<select id="f-syslog-severity">' +
        '<option value="info"' + (d.severity === "info" ? ' selected' : '') + '>Info (all events)</option>' +
        '<option value="warning"' + (d.severity === "warning" ? ' selected' : '') + '>Warning and above</option>' +
        '<option value="error"' + (d.severity === "error" ? ' selected' : '') + '>Error only</option>' +
      '</select>' +
    '</div>' +
  '</div>' +
  '<div class="form-group"><label>Message Format</label>' +
    '<select id="f-syslog-format">' +
      '<option value="rfc5424"' + (d.format === "rfc5424" ? ' selected' : '') + '>RFC 5424 (modern)</option>' +
      '<option value="rfc3164"' + (d.format === "rfc3164" ? ' selected' : '') + '>RFC 3164 (BSD/legacy)</option>' +
    '</select>' +
  '</div>' +
  '<div id="syslog-tls-fields">' +
    '<hr style="border:none;border-top:1px solid var(--color-border);margin:1rem 0">' +
    '<p style="font-size:0.75rem;text-transform:uppercase;letter-spacing:1px;color:var(--color-text-tertiary);margin-bottom:0.75rem">TLS Certificates</p>' +
    '<div class="form-group"><label>CA Certificate Path</label><input type="text" id="f-syslog-tlsca" value="' + escapeHtml(d.tlsCaPath) + '" placeholder="e.g. /etc/polaris/ca.pem"><p class="hint">Certificate authority to verify the syslog server. Leave blank to use the system trust store plus the Trusted Certificate Authorities in Server Settings.</p></div>' +
    '<div style="display:grid;grid-template-columns:1fr 1fr;gap:0 16px">' +
      '<div class="form-group"><label>Client Certificate</label><input type="text" id="f-syslog-tlscert" value="' + escapeHtml(d.tlsCertPath) + '" placeholder="Optional"></div>' +
      '<div class="form-group"><label>Client Key</label><input type="text" id="f-syslog-tlskey" value="' + escapeHtml(d.tlsKeyPath) + '" placeholder="Optional"></div>' +
    '</div>' +
  '</div>' +
  '<div id="syslog-test-result" style="margin-top:0.5rem"></div>';
}

function syslogFacilityOptions(selected) {
  var facilities = ["local0","local1","local2","local3","local4","local5","local6","local7"];
  return facilities.map(function (f) {
    return '<option value="' + f + '"' + (selected === f ? ' selected' : '') + '>' + f.toUpperCase() + '</option>';
  }).join("");
}

function updateSyslogTlsVisibility() {
  var protoEl = document.getElementById("f-syslog-protocol");
  var tlsFields = document.getElementById("syslog-tls-fields");
  if (protoEl && tlsFields) {
    tlsFields.style.display = protoEl.value === "tls" ? "block" : "none";
  }
}

function getSyslogFormData() {
  return {
    enabled: document.getElementById("f-syslog-enabled").checked,
    protocol: document.getElementById("f-syslog-protocol").value,
    host: document.getElementById("f-syslog-host").value.trim(),
    port: parseInt(document.getElementById("f-syslog-port").value, 10) || 514,
    facility: document.getElementById("f-syslog-facility").value,
    severity: document.getElementById("f-syslog-severity").value,
    format: document.getElementById("f-syslog-format").value,
    tlsCaPath: document.getElementById("f-syslog-tlsca").value.trim(),
    tlsCertPath: document.getElementById("f-syslog-tlscert").value.trim(),
    tlsKeyPath: document.getElementById("f-syslog-tlskey").value.trim(),
  };
}

// ─── Retention Tab Form ─────────────────────────────────────────────────────

function retentionFormHTML(d) {
  return '<div class="form-group">' +
    '<label>Retention Period (days)</label>' +
    '<input type="number" id="f-retention-days" value="' + escapeHtml(String(d.retentionDays)) + '" min="1" max="365" style="max-width:120px">' +
    '<p class="hint">Events older than this many days are automatically deleted. ' +
      'If archive export is enabled, events are archived before being removed. ' +
      'Default is 7 days.</p>' +
  '</div>' +
  '<div class="form-group">' +
    '<label>Minimum Event Level to Retain</label>' +
    '<select id="f-retention-minlevel" style="max-width:300px">' +
      '<option value="info"' + (d.minLevel === "info" ? ' selected' : '') + '>Info — store all events (recommended)</option>' +
      '<option value="warning"' + (d.minLevel === "warning" ? ' selected' : '') + '>Warning — drop info events permanently</option>' +
      '<option value="error"' + (d.minLevel === "error" ? ' selected' : '') + '>Error — drop info and warning events permanently</option>' +
    '</select>' +
    '<p class="hint" id="f-retention-minlevel-hint"><strong>This is a retention filter, not a display filter.</strong> Events below the selected level are never written to the database and cannot be recovered later — they will also be missing from syslog and SFTP archive exports. To hide events from the page without losing the data, use the Level dropdown at the top of the Events page instead. Default is Info (all events stored).</p>' +
  '</div>' +
  // Business rule 157: cleared alerts are history too, and were never pruned.
  '<div class="form-group">' +
    '<label for="f-alert-history-days">Alert History (days)</label>' +
    '<input type="number" id="f-alert-history-days" value="' + escapeHtml(String(d.alertHistoryDays)) + '" min="0" max="3650" style="max-width:120px">' +
    '<p class="hint">Alerts that have <strong>cleared</strong> are deleted this many days after they cleared, with their delivery records. ' +
      'An alert that is still open is never deleted, however old. ' +
      'Enter <strong>0</strong> to keep alert history forever; otherwise 30 to 3650. Default is 365 days.</p>' +
  '</div>';
}

/** The Alert History field as a number; a blank or unreadable field is sent as
 *  typed (NaN → the server's 400 names the allowed range) rather than guessed. */
function _alertHistoryDaysFromForm() {
  var el = document.getElementById("f-alert-history-days");
  var raw = el ? String(el.value).trim() : "";
  return raw === "" ? 365 : Number(raw);
}

function getRetentionFormData() {
  return {
    retentionDays: Math.max(1, parseInt(document.getElementById("f-retention-days").value, 10) || 7),
    minLevel: document.getElementById("f-retention-minlevel").value || "info",
    alertHistoryDays: _alertHistoryDaysFromForm(),
  };
}

// ─── Alerts Tab Form ────────────────────────────────────────────────────────

function alertsFormHTML(d) {
  return '<div class="form-group">' +
    '<label>Stale DHCP reservation threshold (days)</label>' +
    '<input type="number" id="f-alerts-staleAfterDays" value="' + escapeHtml(String(d.staleAfterDays)) + '" min="0" max="3650" style="max-width:120px">' +
    '<p class="hint">Polaris flags a discovered <code>dhcp_reservation</code> as stale when its target client has not been seen within this many days &mdash; counting both DHCP lease activity <em>and</em> network presence of a correlated asset (matched by MAC, then IP), so a statically-addressed device that never pulls a lease but is online stays out of the list. ' +
      'When a row is flagged it appears in the Alerts panel and a one-time <code>reservation.stale</code> Event is written to the audit log. ' +
      'Set to <strong>0</strong> to disable stale-reservation detection entirely. Default is 60 days.</p>' +
    '<p class="hint" style="color:var(--color-text-tertiary)">A reservation re-arms automatically: if discovery sees the IP active again, the alert is cleared and a future stretch of inactivity will fire one fresh notification rather than being suppressed by the prior one.</p>' +
  '</div>';
}

function getAlertsFormData() {
  return {
    staleAfterDays: Math.max(0, parseInt(document.getElementById("f-alerts-staleAfterDays").value, 10) || 0),
  };
}

/* ─── Conflict views (rendered inside the Alerts panel) ──────────────────── */

// An asset name on this page (the Device column, every conflict card) is a
// row-menu trigger: a left click opens the asset slide-over in place, a right
// click shows the same menu the asset's row has on the Assets list
// (_assetMenuItems).
function eventAssetTriggerHtml(assetId, name) {
  return '<button type="button" class="row-menu-trigger" data-event-asset="' + escapeHtml(assetId) + '" ' +
    'aria-haspopup="menu" aria-expanded="false" title="Open this asset — right-click for its menu">' +
    escapeHtml(name) + "</button>";
}

// The menu needs the full asset record (its verbs depend on type, MAC,
// status and management access) and assets.js, which this page loads only
// with the asset slide-over — so only the right click pays for the fetch;
// a left click opens the panel straight away. The gesture is read
// synchronously: the forced-menu flag lives only for the replayed click.
function openEventAssetTrigger(trigger) {
  var id = trigger.getAttribute("data-event-asset");
  var at = typeof rowMenuGesture === "function" ? rowMenuGesture() : null;
  if (!id || typeof PolarisPanels === "undefined") return;
  if (!at) { PolarisPanels.openAsset(id); return; }
  PolarisPanels.ensure("asset").then(function () {
    return api.assets.get(id);
  }).then(function (a) {
    if (!a || typeof window._assetMenuItems !== "function" || !document.body.contains(trigger)) return;
    showRowMenu(trigger, window._assetMenuItems(a), { label: "Actions for " + (a.hostname || "asset"), menuAt: at });
  }).catch(function (err) {
    showToast((err && err.message) || "Couldn't load this asset", "error");
  });
}

// Discovery conflicts have no slide-over of their own: they are the
// "Conflicts — …" views of the Alerts panel below, which owns opening, closing,
// the view selector and the badge. This block only draws a conflict list into
// that panel's body and wires its cards. `status` is null while another view is
// showing, so a card action that finishes after the operator switched views
// does not paint conflicts over it.
(function () {
  var body = document.getElementById("alerts-panel-body");
  var countEl = document.getElementById("alerts-panel-count");
  if (!body) return;
  var status = null;
  // "My conflicts" (business rule 141 (g)): only conflicts naming an asset
  // that carries one of the operator's tags. A view filter, not a gate.
  var mine = false;

  function refreshBadge() {
    if (typeof window.refreshEventsAlertsBadge === "function") window.refreshEventsAlertsBadge();
  }

  window.PolarisEventsConflicts = {
    load: function (st, onlyMine) { status = st; mine = !!onlyMine; return loadConflicts(); },
    deactivate: function () { status = null; },
  };

  // Every address on a conflict card copies on click (the shared .copy-cell
  // affordance — hover tint, flash, toast).
  function copyIpHtml(ip, strong) {
    if (!ip) return "";
    var tag = strong ? "strong" : "span";
    return "<" + tag + ' class="copy-cell mono" title="Click to copy" data-copy="' + escapeHtml(ip) + '">' +
      escapeHtml(ip) + "</" + tag + ">";
  }

  // Every asset name on a conflict card is the shared asset trigger
  // (eventAssetTriggerHtml): left click opens the slide-over, right click
  // shows the asset's menu. A name with no asset behind it stays text.
  function assetNameHtml(assetId, name) {
    if (!assetId) return escapeHtml(name);
    return eventAssetTriggerHtml(assetId, name);
  }

  // Bound once: the body is repainted on every load, the listener survives it.
  body.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || typeof t.closest !== "function") return;
    var copy = t.closest(".conflict-card [data-copy]");
    if (copy && body.contains(copy)) {
      var text = copy.getAttribute("data-copy");
      if (!text || typeof copyTextToClipboard !== "function") return;
      copyTextToClipboard(text).then(function (ok) {
        if (!ok) return;
        copy.classList.add("copy-cell-flash");
        setTimeout(function () { copy.classList.remove("copy-cell-flash"); }, 600);
        showToast("Copied " + text);
      });
      return;
    }
    var trigger = t.closest("[data-event-asset]");
    if (!trigger || !body.contains(trigger)) return;
    e.preventDefault();
    openEventAssetTrigger(trigger);
  });

  // The card verbs. Delegated from the body and bound once (CQ-F042): a
  // pending list can run to thousands of cards and every verb repaints the
  // whole list, so binding a dozen listeners per card on each paint cost a
  // full-body walk per verb kind. Each handler gets the element the selector
  // matched, the same element its per-card listener used to be bound to.

  // Whole-swap verbs: adopt (optionally merging the old gate's record into
  // the new one) or dismiss every network the swap raised.
  async function onChassisSwapAction(el) {
    var card = el.closest(".conflict-card");
    var payload = {
      oldSerial: el.getAttribute("data-old-serial"),
      newSerial: el.getAttribute("data-new-serial"),
    };
    el.disabled = true;
    try {
      if (el.getAttribute("data-chassis-swap-action") === "adopt") {
        var mergeBox = card && card.querySelector("[data-chassis-swap-merge]");
        payload.mergeOldAsset = !!(mergeBox && mergeBox.checked);
        var out = await api.conflicts.adoptChassisSwap(payload);
        var msg = "New FortiGate chassis adopted for " + out.adopted + " network" + (out.adopted !== 1 ? "s" : "");
        if (out.mergedAssetId) msg += " — old gate merged into the new one";
        else if (out.mergeSkipped) msg += " — old gate not merged (" + CHASSIS_MERGE_SKIPPED[out.mergeSkipped] + ")";
        showToast(msg);
      } else {
        var rej = await api.conflicts.rejectChassisSwap(payload);
        showToast("Dismissed for " + rej.rejected + " network" + (rej.rejected !== 1 ? "s" : "") + " — this chassis change won't be reported again");
      }
      var scrollTop = body.scrollTop;
      await loadConflicts(true);
      body.scrollTop = scrollTop;
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
    }
  }

  // Per-row winner pickers (asset conflicts only). Toggling a pill updates
  // the winning side's highlight in the same row.
  function onConflictWinner(el) {
    var row = el.closest("tr");
    if (!row) return;
    var side = el.getAttribute("data-conflict-winner");
    row.setAttribute("data-winner", side);
    row.querySelectorAll("[data-conflict-winner]").forEach(function (b) {
      b.classList.toggle("is-active", b.getAttribute("data-conflict-winner") === side);
    });
  }

  // Duplicate-IP conflicts: per-asset "give this one a new address". The
  // input lives in the same row; Enter submits it like the button does.
  async function onDupIpApply(el) {
    var conflictId = el.getAttribute("data-conflict-id");
    var assetId = el.getAttribute("data-asset-id");
    var row = el.closest("tr");
    var input = row ? row.querySelector("[data-dupip-input]") : null;
    var value = input ? input.value.trim() : "";
    if (!value) {
      showToast("Enter the new IP address for this asset", "error");
      if (input) input.focus();
      return;
    }
    el.disabled = true;
    if (input) input.disabled = true;
    try {
      var out = await api.conflicts.reassignIp(conflictId, { assetId: assetId, ipAddress: value });
      showToast(out && out.resolved
        ? "Address updated — duplicate resolved"
        : "Address updated — " + ((out && out.remaining) || 0) + " assets still share the old address");
      var scrollTop = body.scrollTop;
      await loadConflicts(true);
      body.scrollTop = scrollTop;
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
      if (input) input.disabled = false;
    }
  }

  // Duplicate-IP conflicts, offline variant (rule 40(j)): blank the row's
  // address; discovery fills it when the device turns up elsewhere.
  async function onDupIpClear(el) {
    var conflictId = el.getAttribute("data-conflict-id");
    var assetId = el.getAttribute("data-asset-id");
    el.disabled = true;
    try {
      var out = await api.conflicts.clearIp(conflictId, { assetId: assetId });
      showToast(out && out.resolved
        ? "Address cleared — duplicate resolved; discovery will fill in the new address"
        : "Address cleared — " + ((out && out.remaining) || 0) + " assets still share the old address");
      var scrollTop = body.scrollTop;
      await loadConflicts(true);
      body.scrollTop = scrollTop;
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
    }
  }

  // Duplicate-IP conflicts, the other cause: one device recorded twice.
  // "Merge into this" keeps the clicked row and absorbs the rest through the
  // operator merge engine. Destructive and irreversible, so the confirm
  // NAMES every record that will be deleted rather than counting them, and
  // points at the asset page's Merge modal for per-field control.
  // The duplicate-SERIAL card (business rule 83) reaches the same endpoint
  // with the same body — one device recorded twice is one device recorded
  // twice, whether the give-away was the address or the serial — so it
  // shares this wiring and only the wording differs.
  async function onDupMerge(el) {
    var conflictId = el.getAttribute("data-conflict-id");
    var survivorId = el.getAttribute("data-asset-id");
    var bySerial = el.hasAttribute("data-dupserial-merge");
    var rowSelector = bySerial ? "[data-dupserial-merge]" : "[data-dupip-merge]";
    var subject = bySerial ? "serial number" : "address";
    var card = el.closest(".conflict-card");
    var rows = card ? Array.prototype.slice.call(card.querySelectorAll(rowSelector)) : [];
    var others = rows
      .map(function (b) {
        return {
          id: b.getAttribute("data-asset-id"),
          label: (b.closest("tr") || {}).firstElementChild
            ? b.closest("tr").firstElementChild.textContent.trim()
            : b.getAttribute("data-asset-id"),
        };
      })
      .filter(function (r) { return r.id && r.id !== survivorId; });
    if (!others.length) { showToast("Nothing to merge — only one asset on this " + subject, "error"); return; }
    var survivorLabel = (el.closest("tr") && el.closest("tr").firstElementChild)
      ? el.closest("tr").firstElementChild.textContent.trim()
      : survivorId;

    // showConfirm renders with white-space:pre-wrap, so the line breaks
    // below survive into the dialog.
    var msg = [
      'Merge into "' + survivorLabel + '"?',
      "",
      "These records will be absorbed and then DELETED:",
      others.map(function (o) { return "  • " + o.label; }).join("\n"),
      "",
      'Their sources, MACs, IP history, sightings and dependency links move to "' +
        survivorLabel + '"; their monitoring history is permanently lost. ' +
        "Only do this if they are the same physical device.",
      "",
      "For per-field control over which values survive, use Merge on the asset's Sources tab instead.",
    ].join("\n");
    var ok = typeof showConfirm === "function" ? await showConfirm(msg) : window.confirm(msg);
    if (!ok) return;

    el.disabled = true;
    try {
      var out = await api.conflicts.merge(conflictId, {
        survivorAssetId: survivorId,
        absorbAssetIds: others.map(function (o) { return o.id; }),
      });
      showToast(out && out.resolved
        ? "Merged — duplicate resolved, moved " + ((out && out.movedSources) || 0) + " source(s)"
        : "Merged — " + ((out && out.remaining) || 0) + " assets still share the " + subject);
      var scrollTop = body.scrollTop;
      await loadConflicts(true);
      body.scrollTop = scrollTop;
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
    }
  }

  // Duplicate-reservation Keep (business rule 139): confirm which bindings
  // go, then release them through the conflict.
  async function onDupResKeep(el) {
    var conflictId = el.getAttribute("data-conflict-id");
    var keepId = el.getAttribute("data-reservation-id");
    var card = el.closest(".conflict-card");
    var others = (card ? Array.prototype.slice.call(card.querySelectorAll("[data-dupres-keep]")) : [])
      .filter(function (b) { return b.getAttribute("data-reservation-id") !== keepId; })
      .map(function (b) { return b.getAttribute("data-label"); });
    var msg = [
      'Keep ' + el.getAttribute("data-label") + '?',
      "",
      "These will be RELEASED:",
      others.map(function (o) { return "  • " + o; }).join("\n"),
      "",
      "A released reservation is deleted from the FortiGate, and a lease revoked, when DHCP Push is on for " +
        "its integration; the device stops being linked to the address.",
    ].join("\n");
    var ok = typeof showConfirm === "function" ? await showConfirm(msg) : window.confirm(msg);
    if (!ok) return;
    el.disabled = true;
    try {
      var out = await api.conflicts.keepReservation(conflictId, { reservationId: keepId });
      showToast(out && out.resolved
        ? "Released " + ((out && out.released && out.released.length) || 0) + " binding(s)"
        : ((out && out.failed && out.failed.length) || 0) + " release(s) failed — the conflict stays open", out && out.resolved ? undefined : "error");
      var scrollTop = body.scrollTop;
      await loadConflicts(true);
      body.scrollTop = scrollTop;
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
    }
  }

  // Duplicate-reservation Release / Revoke lease: just this one binding.
  async function onDupResRelease(el) {
    var isLease = el.getAttribute("data-lease") === "1";
    var msg = (isLease ? "Revoke the " : "Release the ") + el.getAttribute("data-label") + "?\n\n" +
      (isLease
        ? "The lease is revoked on the FortiGate when DHCP Push is on for its integration; the device asks for a new address."
        : "The reservation is deleted from the FortiGate when DHCP Push is on for its integration.") +
      " The device stops being linked to the address.";
    var ok = typeof showConfirm === "function" ? await showConfirm(msg) : window.confirm(msg);
    if (!ok) return;
    el.disabled = true;
    try {
      var out = await api.conflicts.releaseReservation(el.getAttribute("data-conflict-id"), { reservationId: el.getAttribute("data-reservation-id") });
      showToast((isLease ? "Lease revoked" : "Reservation released") + (out && out.resolved ? " — conflict resolved" : ""));
      var scrollTop = body.scrollTop;
      await loadConflicts(true);
      body.scrollTop = scrollTop;
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
    }
  }

  // The network opens its slide-in at the address, in place over this
  // panel. (The FortiGate is an asset-name trigger, wired above.)
  function onDupResNetworkLink(el, e) {
    e.preventDefault();
    if (typeof PolarisPanels === "undefined") return;
    PolarisPanels.openNetwork(el.getAttribute("data-subnet-id"), {
      focusIp: el.getAttribute("data-ip") || undefined,
      subnetCidr: el.getAttribute("data-cidr") || undefined,
    });
  }

  // Duplicate-IP / duplicate-serial "Review & merge" — the same merge
  // engine the row verb uses, reached through the full comparison modal so
  // the operator sees polling history, sources and dependency edges and
  // picks per-field winners before confirming. The modal lives in
  // asset-merge-modal.js, which this page loads for exactly this button.
  //
  // It merges ASSETS, not the conflict. POST /assets/:id/merge settles the
  // card it resolved before it responds: the duplicate-serial card is
  // closed (awaited — so the reload below no longer lists it), the
  // duplicate-ip card is re-evaluated fire-and-forget, so a duplicate-ip
  // card can still show for a moment until that reconcile lands. The
  // sweeps remain the backstop for both.
  function onDupReview(el) {
    var thisId = el.getAttribute("data-asset-id");
    var otherId = el.getAttribute("data-other-id");
    if (!thisId || !otherId) {
      showToast("This conflict is missing an asset reference — use the row actions instead", "error");
      return;
    }
    if (typeof openAssetMergeModal !== "function") {
      showToast("Merge is unavailable on this page — open the asset's Sources tab", "error");
      return;
    }
    openAssetMergeModal(thisId, otherId, {
      onMerged: async function () {
        var scrollTop = body.scrollTop;
        await loadConflicts(true);
        body.scrollTop = scrollTop;
        refreshBadge();
      },
    });
  }

  // Chassis-replacement: load the per-address diff on demand. It is a
  // separate read because discovery syncs subnets in Phase 1 and
  // reservations in Phases 3–5, so it cannot be snapshotted at raise time
  // without comparing the old chassis against itself.
  async function onChassisDiff(el) {
    var id = el.getAttribute("data-chassis-diff");
    var panel = body.querySelector('[data-chassis-diff-panel="' + id + '"]');
    if (!panel) return;
    if (panel.innerHTML) { panel.innerHTML = ""; el.textContent = "Review reservations"; return; }
    el.disabled = true;
    try {
      var res = await api.conflicts.chassisDiff(id);
      panel.innerHTML = renderChassisDiffPanel(id, res.lines || []);
      el.textContent = "Hide reservations";
      bindChassisMigrate(body, panel);
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      el.disabled = false;
    }
  }

  // Accept / reject / merge.
  async function onConflictAction(el) {
    var id = el.getAttribute("data-conflict-id");
    var action = el.getAttribute("data-conflict-action");
    el.disabled = true;
    try {
      var kind = el.getAttribute("data-conflict-kind");
      if (action === "accept") {
        await api.conflicts.accept(id);
        showToast(kind === "subnet"
          ? "New FortiGate chassis adopted for this network"
          : kind === "decommissioned-agent"
            ? "Asset reactivated — archived thumbprint reinstated"
            : kind === "address-in-use"
              ? "Address reserved for the virtual server"
              : "Conflict accepted — discovered values applied");
      } else if (action === "merge") {
        var card = el.closest(".conflict-card");
        var fieldWinners = {};
        if (card) {
          card.querySelectorAll("tr[data-winner][data-field]").forEach(function (row) {
            var field = row.getAttribute("data-field");
            var winner = row.getAttribute("data-winner");
            if (field && (winner === "existing" || winner === "proposed")) {
              fieldWinners[field] = winner;
            }
          });
        }
        await api.conflicts.merge(id, { fieldWinners: fieldWinners });
        showToast("Conflict merged with selected values");
      } else {
        await api.conflicts.reject(id);
        showToast(kind === "subnet"
          ? "Dismissed — this chassis change won't be reported again"
          : kind === "contested-serial"
            ? "Acknowledged — this pair of gates won't be reported again"
            : kind === "address-in-use" || kind === "address-in-use-dismiss"
              ? "Dismissed — this address won't be reported again while it is held"
              : "Conflict rejected — existing values kept");
      }
      var scrollTop = body.scrollTop;
      await loadConflicts(true);
      body.scrollTop = scrollTop;
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
    }
  }

  var CARD_ACTIONS = [
    ["[data-chassis-swap-action]", onChassisSwapAction],
    ["[data-conflict-winner]", onConflictWinner],
    ["[data-dupip-apply]", onDupIpApply],
    ["[data-dupip-clear]", onDupIpClear],
    ["[data-dupip-merge], [data-dupserial-merge]", onDupMerge],
    ["[data-dupres-keep]", onDupResKeep],
    ["[data-dupres-release]", onDupResRelease],
    [".dupres-network-link", onDupResNetworkLink],
    ["[data-dupip-review], [data-dupserial-review]", onDupReview],
    ["[data-chassis-diff]", onChassisDiff],
    ["[data-conflict-action]", onConflictAction],
  ];
  body.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || typeof t.closest !== "function") return;
    for (var i = 0; i < CARD_ACTIONS.length; i++) {
      var el = t.closest(CARD_ACTIONS[i][0]);
      if (el && body.contains(el)) { CARD_ACTIONS[i][1](el, e); return; }
    }
  });
  // Enter in a duplicate-IP row's address box submits it like the row's button.
  body.addEventListener("keydown", function (e) {
    if (e.key !== "Enter") return;
    var input = e.target && typeof e.target.closest === "function" ? e.target.closest("[data-dupip-input]") : null;
    var row = input && body.contains(input) ? input.closest("tr") : null;
    var btn = row ? row.querySelector("[data-dupip-apply]") : null;
    if (!btn) return;
    e.preventDefault();
    onDupIpApply(btn);
  });

  async function loadConflicts(silent) {
    if (status === null) return;
    if (!silent) body.innerHTML = '<div class="empty-state" style="padding:2rem">Loading...</div>';
    try {
      var requested = status;
      var requestedMine = mine;
      var data = await api.conflicts.list({ status: requested, limit: 5000, mine: requestedMine ? 1 : undefined });
      // The operator moved to another view (or another status or scope) while
      // this was in flight; that view owns the body now.
      if (status !== requested || mine !== requestedMine) return;
      var conflicts = data.conflicts || [];
      // One FortiGate swap raises one row per subnet; it is one decision, so
      // it is one card (business rule 41(a)) and one in the count.
      var items = groupChassisSwaps(conflicts);
      countEl.textContent = items.length + " conflict" + (items.length !== 1 ? "s" : "") + (status !== "all" ? " (" + status + ")" : "");
      if (!items.length) {
        body.innerHTML = '<div class="empty-state" style="padding:2rem">' +
          (mine ? "No conflicts on devices carrying your tags. Choose All conflicts to see every one." : "No conflicts found.") +
          '</div>';
        return;
      }
      body.innerHTML = items.map(function (it) {
        return it.swap ? renderChassisSwapCard(it.swap) : renderConflictCard(it.conflict);
      }).join("");
    } catch (err) {
      body.innerHTML = '<div class="empty-state" style="padding:2rem;color:var(--color-danger)">' + escapeHtml(err.message) + '</div>';
    }
  }

  // Resolved-status markup shared by both conflict card variants: a
  // colored Accepted/Rejected badge, the resolver, and the resolve time.
  function resolvedActionsHtml(c) {
    var statusClass = c.status === "accepted"
      ? "badge-active"
      : (c.status === "rejected" ? "badge-conflict" : "badge-" + c.status);
    var meta = "";
    if (c.resolvedBy) meta += " by " + escapeHtml(c.resolvedBy);
    if (c.resolvedAt) {
      var ts = new Date(c.resolvedAt);
      meta += " · " + ts.toLocaleDateString(undefined, Object.assign({ month: "short", day: "numeric", year: "numeric" }, timeZoneOpts())) +
        " " + ts.toLocaleTimeString(undefined, Object.assign({ hour: "2-digit", minute: "2-digit" }, timeZoneOpts()));
    }
    return '<span class="badge ' + statusClass + '" style="text-transform:capitalize">' + escapeHtml(c.status) + '</span>' +
      (meta ? ' <span style="color:var(--color-text-tertiary);font-size:0.75rem">' + meta + '</span>' : '');
  }

  function sourceBadgeClass(sourceType) {
    if (!sourceType) return "badge-source-device";
    if (sourceType === "vip") return "badge-source-vip";
    if (sourceType.startsWith("dhcp")) return "badge-source-dhcp";
    if (sourceType === "interface_ip") return "badge-source-interface";
    return "badge-source-device";
  }

  function sourceLabel(sourceType) {
    var map = {
      vip: "VIP", dhcp_reservation: "DHCP Reservation", dhcp_lease: "DHCP Lease",
      interface_ip: "Interface IP", fortiswitch: "FortiSwitch", fortinap: "FortiAP",
      fortimanager: "FortiManager", manual: "Manual", external: "External IPAM",
      observed: "Observed (IPv6)", virtual_server: "Virtual server",
      dns_resolved: "DNS resolved", fortigate: "FortiGate",
    };
    return map[sourceType] || sourceType || "Unknown";
  }

  // Fold pending chassis-replacement rows that share an (old, new) serial pair
  // into one item, at the position of the pair's first (newest) row. A pair
  // with a single network keeps the single-network card; resolved rows stay
  // one per network, since they are history and each was resolved on its own.
  function chassisSwapKeyOf(c) {
    var p = c.proposedSubnetFields || {};
    if (c.entityType !== "subnet" || c.status !== "pending" || p.collisionReason !== "chassis-replaced") return null;
    if (!p.oldSerial || !p.newSerial) return null;
    return String(p.oldSerial).trim().toUpperCase() + ">" + String(p.newSerial).trim().toUpperCase();
  }

  function groupChassisSwaps(conflicts) {
    var byKey = {};
    conflicts.forEach(function (c) {
      var key = chassisSwapKeyOf(c);
      if (key) (byKey[key] = byKey[key] || []).push(c);
    });
    var items = [];
    var placed = {};
    conflicts.forEach(function (c) {
      var key = chassisSwapKeyOf(c);
      if (!key || byKey[key].length < 2) { items.push({ conflict: c }); return; }
      if (placed[key]) return;
      placed[key] = true;
      items.push({ swap: byKey[key] });
    });
    return items;
  }

  var CHASSIS_MERGE_SKIPPED = {
    "old-asset-not-found": "no asset carries the old serial",
    "new-asset-not-found": "the new gate has not been discovered as an asset yet",
    "same-asset": "both serials are on the same asset",
  };

  // One card for a whole FortiGate swap: the identity summary once, every
  // network it serves underneath (each with its own reservation review, which
  // is genuinely per network), and the decision taken once for all of them.
  function renderChassisSwapCard(rows) {
    var first = rows[0];
    var p = first.proposedSubnetFields || {};
    var dash = '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>';
    var val = function (v) { return v ? escapeHtml(String(v)) : dash; };
    var gateName = p.newDeviceName || p.oldDeviceName || "FortiGate";
    var canMerge = typeof permAtLeast === "function" && permAtLeast("assetMerge", "write");

    var identity = [
      ["Chassis serial", val(p.oldSerial), "<strong>" + val(p.newSerial) + "</strong>"],
      ["FortiGate name", val(p.oldDeviceName), val(p.newDeviceName)],
    ].map(function (r) {
      return '<tr><td class="conflict-field">' + r[0] + '</td><td>' + r[1] + '</td><td>' + r[2] + '</td></tr>';
    }).join("");

    var networks = rows.slice().sort(function (a, b) {
      var ca = (a.proposedSubnetFields || {}).cidr || "";
      var cb = (b.proposedSubnetFields || {}).cidr || "";
      return ca.localeCompare(cb, undefined, { numeric: true });
    }).map(function (c) {
      var cp = c.proposedSubnetFields || {};
      var subnet = c.subnet || {};
      return '<div style="border-top:1px solid var(--color-border);padding:0.375rem 0.75rem">' +
        '<div style="display:flex;align-items:center;gap:0.5rem">' +
          '<strong class="mono">' + escapeHtml(cp.cidr || subnet.cidr || "(unknown subnet)") + '</strong>' +
          '<span class="conflict-card-subnet" style="flex:1">' + escapeHtml(subnet.name || "") + '</span>' +
          '<button class="btn btn-secondary btn-sm" data-chassis-diff="' + c.id + '">Review reservations</button>' +
        '</div>' +
        '<div data-chassis-diff-panel="' + c.id + '"></div>' +
      '</div>';
    }).join("");

    var swapAttrs = ' data-old-serial="' + escapeHtml(p.oldSerial) + '" data-new-serial="' + escapeHtml(p.newSerial) + '"';
    var mergeOpt = canMerge
      ? '<label style="display:flex;align-items:center;gap:0.375rem;font-size:0.8125rem;margin-right:auto">' +
          '<input type="checkbox" data-chassis-swap-merge checked>' +
          "Merge the old gate's asset into the new one" +
        '</label>'
      : '<span style="font-size:0.75rem;color:var(--color-text-tertiary);margin-right:auto">' +
          "The old gate's asset is retired by discovery; merging it needs full read-write on Assets." +
        '</span>';

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-conflict">Chassis replaced</span>' +
        '<strong>' + escapeHtml(gateName) + '</strong>' +
        '<span class="conflict-card-subnet">' + rows.length + ' networks</span>' +
      '</div>' +
      '<div style="padding:0.5rem 0.75rem;color:var(--color-text-secondary);font-size:0.8125rem">' +
        'This FortiGate was replaced with new hardware. Every network it serves is listed below; ' +
        'their previous reservations are archived — nothing was changed or removed. ' +
        "Merging carries the old gate's notes, location, monitoring settings and dependent devices " +
        "onto the new one; its monitoring history is not carried." +
      '</div>' +
      '<div class="conflict-table" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Field</th>' +
          '<th>Previous gate</th>' +
          '<th>Now serving</th>' +
        '</tr></thead><tbody>' + identity + '</tbody></table>' +
      '</div>' +
      networks +
      '<div class="conflict-card-actions">' +
        mergeOpt +
        '<button class="btn btn-secondary btn-sm" data-chassis-swap-action="reject"' + swapAttrs + '>Dismiss all</button>' +
        '<button class="btn btn-primary btn-sm" data-chassis-swap-action="adopt"' + swapAttrs + '>Adopt for all ' + rows.length + ' networks</button>' +
      '</div>' +
    '</div>';
  }

  function renderConflictCard(c) {
    if (c.entityType === "asset") return renderAssetConflictCard(c);
    if (c.entityType === "subnet") return renderSubnetConflictCard(c);
    if (c.addressClaim) return renderAddressClaimCard(c);
    return renderReservationConflictCard(c);
  }

  // Business rule 218: "address in use" — a load balancer's virtual server
  // (a table-with-history row whose widget reserves its addresses) wants an
  // address another reservation holds. The holder is the card's reservation;
  // `addressClaim` carries the virtual server. A holder that is a device's own
  // address (canTake false) offers Dismiss only: discovery writes it back.
  function addressClaimServerText(claim) {
    var holders = claim.holders || [];
    var assets = [], widgets = [];
    holders.forEach(function (h) {
      if (assets.indexOf(h.assetName) < 0) assets.push(h.assetName);
      if (h.widgetName && widgets.indexOf(h.widgetName) < 0) widgets.push(h.widgetName);
    });
    return "Virtual server · " + assets.join(", ") + (widgets.length ? " · " + widgets.join(", ") : "");
  }

  // "Manual reservation" -> "manual reservation", but "DHCP reservation" keeps its acronym.
  function labelInSentence(label) {
    return /^[A-Z][A-Z]/.test(label) ? label : label.charAt(0).toLowerCase() + label.slice(1);
  }

  function renderAddressClaimCard(c) {
    var claim = c.addressClaim || {};
    var res = c.reservation || {};
    var subnet = res.subnet || {};
    var subnetLabel = (subnet.cidr || "") + (subnet.name ? " — " + subnet.name : "");
    var holders = claim.holders || [];
    var first = holders[0] || {};
    var isResolved = c.status !== "pending";
    var dash = '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>';
    var cell = function (v, mono) { return v ? '<td' + (mono ? ' class="mono"' : '') + '>' + escapeHtml(String(v)) + '</td>' : '<td>' + dash + '</td>'; };
    var pushedGate = res.pushStatus && subnet.fortigateDevice ? subnet.fortigateDevice : null;
    var holderSource = (claim.holderLabel || sourceLabel(claim.holderSourceType)) + (pushedGate ? " · pushed to " + pushedGate : "");
    var names = holders.map(function (h) { return h.label; }).filter(function (v, i, a) { return a.indexOf(v) === i; });
    var ports = holders.map(function (h) { return h.port; }).filter(function (v, i, a) { return v != null && a.indexOf(v) === i; });
    var why = claim.canTake
      ? 'The virtual server <strong>' + escapeHtml(names.join(", ")) + '</strong> on <strong>' + escapeHtml(first.assetName || "") + '</strong> uses this address, but IP management already has it reserved for someone else.'
      : 'The virtual server <strong>' + escapeHtml(names.join(", ")) + '</strong> on <strong>' + escapeHtml(first.assetName || "") + '</strong> uses an address that is the ' +
        escapeHtml(labelInSentence(claim.holderLabel || "device address")) + (res.hostname ? ' of <strong>' + escapeHtml(res.hostname) + '</strong>' : '') +
        '. One of the two devices is configured wrongly: fix it on the device. Polaris cannot give the address to the virtual server, because discovery writes it back on every pass.';
    var rows =
      '<tr class="conflict-changed"><td class="conflict-field">Source</td><td>' + escapeHtml(holderSource) + '</td><td><strong>' + escapeHtml(addressClaimServerText(claim)) + '</strong></td></tr>' +
      '<tr class="conflict-changed"><td class="conflict-field">Hostname</td>' + cell(res.hostname) + '<td><strong>' + escapeHtml(claim.hostname || "") + '</strong></td></tr>' +
      (res.macAddress ? '<tr><td class="conflict-field">MAC</td>' + cell(res.macAddress, true) + '<td>' + dash + '</td></tr>' : '') +
      (ports.length ? '<tr><td class="conflict-field">Port</td><td>' + dash + '</td>' + cell(ports.join(", "), true) + '</tr>' : '');
    var actions;
    if (isResolved) actions = resolvedActionsHtml(c);
    else if (c.canResolve === false) actions = '<span class="hint" title="Resolving needs a member you added or that carries one of your tags, or Full Read-Write on Discovery Conflicts">Not yours to resolve</span>';
    else if (claim.canTake) {
      actions = '<span class="hint" style="margin-right:auto">' +
        (pushedGate ? 'Accept removes the ' + escapeHtml(labelInSentence(claim.holderLabel || "reservation")) + ' from ' + escapeHtml(pushedGate) + ', then reserves the address for the virtual server.'
          : 'Accept releases the ' + escapeHtml(labelInSentence(claim.holderLabel || "reservation")) + ', then reserves the address for the virtual server.') + '</span>' +
        '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-kind="address-in-use" data-conflict-id="' + c.id + '">Reject</button>' +
        '<button class="btn btn-primary btn-sm" data-conflict-action="accept" data-conflict-kind="address-in-use" data-conflict-id="' + c.id + '">Accept</button>';
    } else {
      actions = '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-kind="address-in-use-dismiss" data-conflict-id="' + c.id + '">Dismiss</button>';
    }
    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-source-device">Virtual server</span>' +
        (claim.ipAddress ? copyIpHtml(claim.ipAddress, true) : '') +
        '<span class="conflict-card-subnet">' + escapeHtml(subnetLabel) + '</span>' +
        '<span class="badge badge-level-warning" style="margin-left:auto">Address in use</span>' +
      '</div>' +
      '<p class="hint" style="margin:0;padding:8px 14px 0;font-size:0.82rem">' + why + '</p>' +
      '<div class="conflict-table" style="padding:0">' +
        '<table><thead><tr><th class="conflict-field">Field</th><th>Held by now</th><th>Virtual server</th></tr></thead>' +
        '<tbody>' + rows + '</tbody></table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // Copy the checked addresses onto the new gate. Deliberately does NOT close
  // the conflict — an operator may copy a few, look again, and copy more — so
  // the panel is reloaded rather than the whole list.
  function bindChassisMigrate(body, panel) {
    var btn = panel.querySelector("[data-chassis-migrate]");
    if (!btn) return;
    btn.addEventListener("click", async function () {
      var id = btn.getAttribute("data-chassis-migrate");
      var ips = Array.prototype.slice
        .call(panel.querySelectorAll("[data-chassis-ip]"))
        .filter(function (cb) { return cb.checked; })
        .map(function (cb) { return cb.getAttribute("data-chassis-ip"); });
      if (!ips.length) { showToast("Select at least one address to copy", "error"); return; }
      btn.disabled = true;
      try {
        var out = await api.conflicts.migrateReservations(id, { ips: ips });
        var msg = "Copied " + (out.created + out.updated) + " reservation(s) to the new gate";
        if (out.queuedForPush) msg += " — " + out.queuedForPush + " queued for push";
        if (out.skipped && out.skipped.length) msg += "; " + out.skipped.length + " skipped";
        showToast(msg);
        var res = await api.conflicts.chassisDiff(id);
        panel.innerHTML = renderChassisDiffPanel(id, res.lines || []);
        bindChassisMigrate(body, panel);
      } catch (err) {
        showToast(err.message, "error");
        btn.disabled = false;
      }
    });
  }

  // Subnet chassis-replacement conflict (business rule 41): the FortiGate
  // serving this subnet answered with a serial that is neither the stored one
  // nor any member of its HA cluster, so the physical box was swapped.
  //
  // This renderer exists because the dispatcher above falls through to the
  // RESERVATION card for any non-asset entity type. A subnet conflict has no
  // `c.reservation`, so it came out as a blank "(full subnet)" card with four
  // dashes and two working buttons — an operator told nothing about what
  // happened, but able to resolve it anyway.
  //
  // The per-address migration picker is loaded on demand (the diff is a
  // separate read — see GET /conflicts/:id/chassis-diff), so the card starts
  // as the identity summary and expands.
  function renderSubnetConflictCard(c) {
    var p = c.proposedSubnetFields || {};
    var subnet = c.subnet || {};
    var isResolved = c.status !== "pending";
    var cidr = p.cidr || subnet.cidr || "(unknown subnet)";
    var dash = '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>';
    var val = function (v) { return v ? escapeHtml(String(v)) : dash; };

    var rows = [
      ["Chassis serial", val(p.oldSerial), "<strong>" + val(p.newSerial) + "</strong>"],
      ["FortiGate name", val(p.oldDeviceName), val(p.newDeviceName)],
    ].map(function (r) {
      return '<tr><td class="conflict-field">' + r[0] + '</td><td>' + r[1] + '</td><td>' + r[2] + '</td></tr>';
    }).join("");

    var actions = isResolved
      ? resolvedActionsHtml(c)
      : '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-id="' + c.id + '" data-conflict-kind="subnet">Dismiss</button>' +
        '<button class="btn btn-secondary btn-sm" data-chassis-diff="' + c.id + '">Review reservations</button>' +
        '<button class="btn btn-primary btn-sm" data-conflict-action="accept" data-conflict-id="' + c.id + '" data-conflict-kind="subnet">Adopt new chassis</button>';

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-conflict">Chassis replaced</span>' +
        '<strong>' + escapeHtml(cidr) + '</strong>' +
        '<span class="conflict-card-subnet">' + escapeHtml(subnet.name || "") + '</span>' +
      '</div>' +
      '<div style="padding:0.5rem 0.75rem;color:var(--color-text-secondary);font-size:0.8125rem">' +
        'A different FortiGate now serves this network. Its previous reservations are ' +
        'archived — nothing was changed or removed.' +
      '</div>' +
      '<div class="conflict-table" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Field</th>' +
          '<th>Previous gate</th>' +
          '<th>Now serving</th>' +
        '</tr></thead><tbody>' + rows + '</tbody></table>' +
      '</div>' +
      '<div data-chassis-diff-panel="' + c.id + '"></div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // The archived old chassis's reservations against what the new gate reports.
  // Only `manual` / `dhcp_reservation` lines can be carried forward; the rest
  // are shown with why, because hiding one leaves an operator hunting for an
  // address they remember.
  var CHASSIS_REFUSAL_LABEL = {
    "device-owned": "on the device",
    "observed": "observed only",
    "device-managed": "managed device",
  };

  function renderChassisDiffPanel(id, lines) {
    if (!lines.length) {
      return '<div style="padding:0.5rem 0.75rem;color:var(--color-text-tertiary);font-size:0.8125rem">' +
        'Neither gate reports any reservations for this network.</div>';
    }
    var verdictLabel = {
      "only-old": "Missing on the new gate",
      "only-new": "New gate only",
      "differs": "Differs",
      "same": "Matches",
    };
    var rows = lines.map(function (l) {
      var ip = l.ip || "(full subnet)";
      var pick = l.migratable
        ? '<input type="checkbox" data-chassis-ip="' + escapeHtml(ip) + '"' +
          (l.verdict === "only-old" || l.verdict === "differs" ? " checked" : "") + ">"
        : '<span style="color:var(--color-text-tertiary);font-size:0.75rem">' +
          escapeHtml(CHASSIS_REFUSAL_LABEL[l.notMigratableReason] || "—") + "</span>";
      var oldSide = l.old ? escapeHtml(l.old.hostname || l.old.ipAddress || "") : "—";
      var newSide = l.new ? escapeHtml(l.new.hostname || l.new.ipAddress || "") : "—";
      return "<tr><td>" + pick + "</td><td>" + (l.ip ? copyIpHtml(l.ip, true) : "<strong>" + escapeHtml(ip) + "</strong>") + "</td>" +
        "<td>" + oldSide + "</td><td>" + newSide + "</td>" +
        '<td style="font-size:0.75rem;color:var(--color-text-secondary)">' +
        escapeHtml(verdictLabel[l.verdict] || l.verdict) + "</td></tr>";
    }).join("");

    return '<div class="conflict-table" style="padding:0">' +
      '<table><thead><tr><th style="width:34px"></th><th>Address</th>' +
      "<th>Previous gate</th><th>Now serving</th><th>Status</th></tr></thead>" +
      "<tbody>" + rows + "</tbody></table></div>" +
      '<div style="padding:0.5rem 0.75rem;display:flex;gap:0.5rem;align-items:center">' +
      '<button class="btn btn-primary btn-sm" data-chassis-migrate="' + escapeHtml(id) + '">Copy selected to the new gate</button>' +
      '<span style="color:var(--color-text-tertiary);font-size:0.75rem">' +
      "Copied reservations are queued for push when DHCP push is enabled." +
      "</span></div>";
  }

  function renderReservationConflictCard(c) {
    var res = c.reservation || {};
    var subnet = res.subnet || {};
    var ip = res.ipAddress || "(full subnet)";
    var subnetLabel = subnet.cidr || "";
    if (subnet.name) subnetLabel += " — " + subnet.name;
    var isResolved = c.status !== "pending";

    var fields = ["hostname", "owner", "projectRef", "notes"];
    var rows = fields.map(function (f) {
      var existingVal = res[f] || null;
      var proposedKey = "proposed" + f.charAt(0).toUpperCase() + f.slice(1);
      var proposedVal = c[proposedKey] || null;
      var changed = (c.conflictFields || []).includes(f);
      return '<tr class="' + (changed ? "conflict-changed" : "") + '">' +
        '<td class="conflict-field">' + formatFieldName(f) + '</td>' +
        '<td>' + (existingVal ? escapeHtml(existingVal) : '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>') + '</td>' +
        '<td>' + (proposedVal ? (changed ? '<strong>' + escapeHtml(proposedVal) + '</strong>' : escapeHtml(proposedVal)) : '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>') + '</td>' +
        '</tr>';
    }).join("");

    var actions = isResolved
      ? resolvedActionsHtml(c)
      : (c.canResolve === false
        // Rule 141 (e): none of this conflict's records is one the caller added or that carries one of their tags.
        ? '<span class="hint" title="Resolving needs a member you added or that carries one of your tags, or Full Read-Write on Discovery Conflicts">Not yours to resolve</span>'
        : '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-id="' + c.id + '">Reject</button>' +
          '<button class="btn btn-primary btn-sm" data-conflict-action="accept" data-conflict-id="' + c.id + '">Accept</button>');

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge ' + sourceBadgeClass(c.proposedSourceType) + '">' + escapeHtml(sourceLabel(c.proposedSourceType)) + '</span>' +
        (res.ipAddress ? copyIpHtml(res.ipAddress, true) : '<strong>' + escapeHtml(ip) + '</strong>') +
        '<span class="conflict-card-subnet">' + escapeHtml(subnetLabel) + '</span>' +
      '</div>' +
      '<div class="conflict-table" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Field</th>' +
          '<th>Current (Manual)</th>' +
          '<th>Discovered</th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // IP-override conflict: a discovery write proposed an IP that differs from
  // the asset's operator IP pin (Asset.ipOverride). Single-field card with
  // plain Accept/Reject — no per-field merge picker. Accept adopts the
  // discovered address and releases the pin; Reject keeps the pin (the same
  // discovered address won't re-raise).
  function renderIpOverrideConflictCard(c) {
    var existing = c.existingAssetSnapshot || c.asset || {};
    var proposed = c.proposedAssetFields || {};
    var isResolved = c.status !== "pending";
    // A BLANK pin (the operator cleared the address) has no address to show.
    var blankPinned = !!(proposed.blankPinned || (existing.ipBlankPinned && !existing.ipOverride));
    var pinned = blankPinned ? null : (proposed.overrideIp || existing.ipOverride || existing.ipAddress || null);
    var discovered = proposed.ipAddress || null;
    var hostLabel = existing.hostname || proposed.hostname || "(asset)";
    // The hostname opens the asset, so the operator can review the discovery
    // (sources, IP history) before choosing Accept or Reject.
    var assetId = c.assetId || existing.id || null;
    var hostLink = assetNameHtml(assetId, hostLabel);

    var rows =
      '<tr class="conflict-changed">' +
        '<td class="conflict-field">IP Address</td>' +
        '<td>' + (pinned ? copyIpHtml(pinned)
          : blankPinned ? '<span style="font-style:italic">no address (cleared)</span>'
          : '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>') + '</td>' +
        '<td>' + (discovered ? copyIpHtml(discovered, true) : '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>') + '</td>' +
      '</tr>';

    var explainer = blankPinned
      ? 'IP override conflict — discovery reports an address' +
        (proposed.ipSource ? ' (via ' + escapeHtml(proposed.ipSource) + ')' : '') +
        ' for this asset, but its address was manually cleared. <strong>Accept</strong> to adopt the discovered address; <strong>Reject</strong> to keep the asset with no address (the same discovered address won\'t re-raise, but a new one will).'
      : 'IP override conflict — discovery reports a different address' +
        (proposed.ipSource ? ' (via ' + escapeHtml(proposed.ipSource) + ')' : '') +
        ' than this asset\'s manually pinned IP. <strong>Accept</strong> to adopt the discovered address and release the override; <strong>Reject</strong> to keep the pinned address (the same discovered address won\'t re-raise, but a new one will).';

    var actions = isResolved
      ? resolvedActionsHtml(c)
      : '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-id="' + c.id + '" title="Keep the pinned address">Reject (keep override)</button>' +
        '<button class="btn btn-primary btn-sm" data-conflict-action="accept" data-conflict-id="' + c.id + '" title="Adopt the discovered address and release the override">Accept discovered IP</button>';

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-warning">IP Override</span>' +
        '<strong>' + hostLink + '</strong>' +
        (pinned ? '<span class="conflict-card-subnet" style="font-family:var(--font-mono);font-size:0.78rem">pinned ' + copyIpHtml(pinned) + '</span>'
          : blankPinned ? '<span class="conflict-card-subnet" style="font-size:0.78rem">address cleared</span>' : '') +
      '</div>' +
      '<div style="padding:6px 14px;font-size:0.78rem;color:var(--color-text-secondary)">' + explainer + '</div>' +
      '<div class="conflict-table" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Field</th>' +
          '<th>Pinned (Manual Override)</th>' +
          '<th>Discovered</th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // Decommissioned agent checked in (business rule 123): the asset was
  // decommissioned, which archived the SSH thumbprint / TLS certificate Polaris
  // had pinned for it, and then its Polaris Agent authenticated again. Accept
  // reactivates the asset and reinstates those pins; Reject keeps it
  // decommissioned (this decommission won't re-raise). Accept changes the
  // asset's status, so it also needs assets:write — the route enforces it.
  function renderDecommissionedAgentConflictCard(c) {
    var existing = c.existingAssetSnapshot || c.asset || {};
    var proposed = c.proposedAssetFields || {};
    var isResolved = c.status !== "pending";
    var hostLabel = existing.hostname || proposed.hostname || "(asset)";
    var assetId = c.assetId || null;
    var hostLink = assetNameHtml(assetId, hostLabel);
    var pins = Array.isArray(proposed.pins) ? proposed.pins : [];
    var muted = function (t) { return '<span style="color:var(--color-text-tertiary);font-style:italic">' + escapeHtml(t) + '</span>'; };

    var rows =
      '<tr><td class="conflict-field">Decommissioned</td><td>' +
        (existing.statusChangedAt ? escapeHtml(formatDateTime(existing.statusChangedAt)) : muted("—")) +
        (existing.statusChangedBy ? ' <span style="color:var(--color-text-secondary)">by ' + escapeHtml(existing.statusChangedBy) + '</span>' : '') +
      '</td></tr>' +
      '<tr class="conflict-changed"><td class="conflict-field">Agent checked in</td><td>' +
        (proposed.lastCheckinAt ? escapeHtml(formatDateTime(proposed.lastCheckinAt)) : muted("—")) +
        (proposed.checkinIp ? ' from ' + copyIpHtml(proposed.checkinIp) : '') +
        (proposed.agentVersion ? ' <span style="color:var(--color-text-secondary)">(agent v' + escapeHtml(proposed.agentVersion) + ')</span>' : '') +
      '</td></tr>' +
      (pins.length
        ? pins.map(function (p) {
            return '<tr><td class="conflict-field">' + (p.kind === "ssh" ? "SSH thumbprint" : "TLS certificate") +
              '<div class="mono" style="font-size:0.75rem;font-weight:400">' + escapeHtml(p.host + ":" + p.port) + '</div></td>' +
              '<td><code class="mono" style="font-size:0.75rem;word-break:break-all">' + escapeHtml(p.fingerprint) + '</code>' +
              (p.kind === "ssh" && p.keyType ? ' <span style="color:var(--color-text-secondary)">(' + escapeHtml(p.keyType) + ')</span>' : '') +
              '</td></tr>';
          }).join("")
        : '<tr><td class="conflict-field">Archived pins</td><td>' + muted("none — nothing was pinned for this host when it was decommissioned") + '</td></tr>');

    var canReactivate = typeof permAtLeast !== "function" || permAtLeast("assets", "write");
    var actions = isResolved
      ? resolvedActionsHtml(c)
      : '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-id="' + c.id + '" title="Keep the asset decommissioned and its pins archived">Reject (keep decommissioned)</button>' +
        '<button class="btn btn-primary btn-sm" data-conflict-action="accept" data-conflict-kind="decommissioned-agent" data-conflict-id="' + c.id + '"' +
          (canReactivate
            ? ' title="Set the asset back to Active and reinstate its archived SSH thumbprint / TLS certificate">'
            : ' disabled title="Reactivating an asset needs read-write on Assets">') +
          'Reactivate &amp; reinstate thumbprint</button>';

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-warning">Decommissioned Agent</span>' +
        '<strong>' + hostLink + '</strong>' +
        (existing.ipAddress ? '<span class="conflict-card-subnet" style="font-family:var(--font-mono);font-size:0.78rem">' + copyIpHtml(existing.ipAddress) + '</span>' : '') +
      '</div>' +
      '<div style="padding:6px 14px;font-size:0.78rem;color:var(--color-text-secondary)">' +
        'This asset is decommissioned, but its Polaris Agent checked in. Decommissioning archived the SSH thumbprint' +
        (pins.length !== 1 ? 's' : '') + ' Polaris had pinned for it. <strong>Accept</strong> to set it back to Active and reinstate ' +
        (pins.length === 1 ? 'that thumbprint' : 'them') + ' (monitoring stays off until you turn it on; a key some other machine has pinned on the address since is left in place). ' +
        '<strong>Reject</strong> to keep it decommissioned — uninstall the agent from its Agent card to stop it reporting.' +
      '</div>' +
      '<div class="conflict-table" style="padding:0">' +
        '<table><thead><tr><th class="conflict-field">Field</th><th>Value</th></tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // Duplicate-address conflict (business rule 40): N network-present assets
  // recording ONE ipAddress. There is nothing to accept — the resolution is to
  // give one of them a different address — so the card renders a per-asset
  // "new IP" field instead of the winner pickers, plus Dismiss.
  function renderDuplicateIpConflictCard(c) {
    var proposed = c.proposedAssetFields || {};
    var ip = proposed.ipAddress || "—";
    var members = Array.isArray(proposed.members) ? proposed.members : [];
    var isResolved = c.status !== "pending";
    // Both merge verbs on this card delete an asset row, so both gate on the
    // assets key's full read-write level — the level the endpoints behind them
    // require. Reassign (the "New IP address" column) is an edit and stays
    // available to anyone who may resolve conflicts and write assets.
    var canMerge = typeof permAtLeast === "function" && permAtLeast("assetMerge", "write");

    var rows = members.map(function (m) {
      var name = m.hostname || m.assetId || "(unnamed)";
      var link = assetNameHtml(m.assetId, name);
      var claimBits = [];
      if (m.pinned) claimBits.push("pinned by operator");
      else if (m.ipSource) claimBits.push("via " + m.ipSource);
      var confirmed = m.ipLastSeen || m.lastSeen;
      if (confirmed) claimBits.push("confirmed " + timeAgo(confirmed));
      var claim = claimBits.length
        ? escapeHtml(claimBits.join(" · "))
        : '<span style="color:var(--color-text-tertiary);font-style:italic">unknown</span>';
      var newIpCell = isResolved
        ? '<td></td>'
        : '<td class="conflict-action-cell">' +
            '<div class="conflict-inline-controls">' +
              '<input type="text" class="form-input" ' +
                'placeholder="new IP address" data-dupip-input="' + escapeHtml(m.assetId || "") + '">' +
              '<button class="btn btn-primary btn-sm" data-dupip-apply data-conflict-id="' + c.id + '" ' +
                'data-asset-id="' + escapeHtml(m.assetId || "") + '" ' +
                'title="Assign this address to ' + escapeHtml(name) + ' and pin it">Apply</button>' +
              // Rule 40(j): the device is offline, so there is no new address
              // to type — blank it and let discovery fill in whatever it
              // reports next.
              '<button class="btn btn-secondary btn-sm" data-dupip-clear data-conflict-id="' + c.id + '" ' +
                'data-asset-id="' + escapeHtml(m.assetId || "") + '" ' +
                'title="' + escapeHtml(name) + ' is offline — blank its address until discovery reports a new one">Clear</button>' +
            '</div>' +
          '</td>';
      // The other cause of a shared address: one device recorded twice. Keeping
      // THIS row absorbs the others through the same merge engine the asset
      // page's Merge modal uses.
      var mergeCell = (isResolved || !canMerge)
        ? '<td></td>'
        : '<td class="conflict-action-cell">' +
            '<button class="btn btn-secondary btn-sm" data-dupip-merge data-conflict-id="' + c.id + '" ' +
              'data-asset-id="' + escapeHtml(m.assetId || "") + '" ' +
              'title="These records are the same device — keep ' + escapeHtml(name) + ' and absorb the other' +
              (members.length > 2 ? 's' : '') + '">Merge into this</button>' +
          '</td>';
      return '<tr class="conflict-changed">' +
        '<td class="conflict-field">' + link + '</td>' +
        '<td>' + escapeHtml(m.assetType || "—") + '</td>' +
        '<td>' + escapeHtml(m.status || "—") + (m.monitored ? "" : ' <span style="color:var(--color-text-tertiary);font-size:0.7rem">(unmonitored)</span>') + '</td>' +
        '<td style="font-size:0.75rem">' + claim + '</td>' +
        newIpCell +
        mergeCell +
        '</tr>';
    }).join("");

    // Which eligibility clause raised this. `cross-source` means the address is
    // deliberately assigned in IPAM (a VIP, an interface IP, a DHCP reservation
    // or a manual row) AND the claimants came from integrations that share no
    // source kind — overwhelmingly one device two integrations never
    // cross-linked, so the card leads with the merge rather than with
    // renumbering. Absent on conflicts raised before that clause shipped.
    var crossSource = proposed.qualifiedBy === "cross-source";
    // `operator-addressed` (rule 40(i)): somebody TYPED this address onto one
    // of the records — usually the asset form, which raised this card at save
    // time. Nothing about the device types made it a conflict; the person's
    // choice did.
    var operatorAddressed = proposed.qualifiedBy === "operator-addressed";
    var lead = crossSource
      ? copyIpHtml(ip, true) + ' is recorded on ' + members.length +
        ' assets that were discovered by <strong>different integrations</strong>, and IPAM says the address ' +
        'was assigned on purpose rather than leased from a pool. That is usually ONE device recorded twice ' +
        'because nothing cross-linked the records. '
      : operatorAddressed
      ? copyIpHtml(ip, true) + ' was <strong>typed onto one of these ' +
        members.length + ' assets by an operator</strong> while another network-present asset already ' +
        'recorded it. A chosen address held by two devices is a fault whatever the devices are; if the ' +
        'records are one device, merge them instead. '
      : copyIpHtml(ip, true) + ' is recorded on ' +
        members.length + ' assets that are all in a network-present status. Two devices, or one device ' +
        'recorded twice — resolve it whichever way it actually is. ';
    var explainer = lead +
      '<strong>Two devices:</strong> enter a new address on the row of whichever one should move; it is saved ' +
      'as a manual pin (discovery reporting the same address later releases the pin by itself). If that ' +
      'device is offline and its new address is not known yet, <em>Clear</em> blanks it instead; the next ' +
      'discovery run that reports it on a different address fills the blank in. ' +
      '<strong>One device:</strong> use <em>Merge into this</em> on the record to keep — the other' +
      (members.length > 2 ? 's are' : ' is') + ' absorbed into it and deleted — or ' +
      '<em>Review &amp; merge</em> below to compare the two records field by field first. ' +
      '<strong>Reject</strong> dismisses the conflict and changes nothing; the same set will not re-raise, ' +
      'a changed one will.';

    // "Review & merge" opens the full comparison modal (asset-merge-modal.js,
    // shared with the asset page's Sources tab) instead of the one-click row
    // verb: it shows polling history, sources, dependency edges and per-field
    // winners before anything is deleted. Gated on assets full read-write,
    // matching the modal's own gate and the level the endpoint behind it
    // requires.
    //
    // With more than two claimants it seeds the first two and the modal's own
    // "Choose a different asset" link re-targets — the alternative was a button
    // per row, which is the one-click verb the row already has.
    var reviewBtn = "";
    if (!isResolved && members.length >= 2 && canMerge) {
      reviewBtn =
        '<button class="btn btn-secondary btn-sm" data-dupip-review ' +
          'data-conflict-id="' + c.id + '" ' +
          'data-asset-id="' + escapeHtml(members[0].assetId || "") + '" ' +
          'data-other-id="' + escapeHtml(members[1].assetId || "") + '" ' +
          'title="Compare the two records field by field, then merge — nothing is deleted until you confirm">' +
          'Review &amp; merge</button>';
    }

    var actions = isResolved
      ? resolvedActionsHtml(c)
      : reviewBtn +
        '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-id="' + c.id + '" title="Keep both records on this address">Reject (dismiss)</button>';

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-conflict">Duplicate IP</span>' +
        (proposed.ipAddress ? copyIpHtml(ip, true) : '<strong>' + escapeHtml(ip) + '</strong>') +
        '<span class="conflict-card-subnet" style="font-size:0.78rem">' + members.length + ' assets</span>' +
      '</div>' +
      '<div style="padding:6px 14px;font-size:0.78rem;color:var(--color-text-secondary)">' + explainer + '</div>' +
      '<div class="conflict-table conflict-table-dupip" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Asset</th>' +
          '<th>Type</th>' +
          '<th>Status</th>' +
          '<th>Address claim</th>' +
          '<th>' + (isResolved ? '' : 'New IP address') + '</th>' +
          '<th>' + (isResolved ? '' : 'Same device') + '</th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // One managed device, two controller FortiGates (business rule 83).
  //
  // Report-only: there is no verb that makes one gate right, because whether
  // this is a completed move or a stale roster entry is a fact about the gates'
  // configuration. The card's whole job is to say WHICH gates are arguing and
  // when each last said so, so an operator can go and look.
  function renderSerialClaimConflictCard(c) {
    var proposed = c.proposedAssetFields || {};
    var serial = proposed.deviceSerial || "—";
    var claimants = Array.isArray(proposed.claimants) ? proposed.claimants : [];
    var isResolved = c.status !== "pending";
    var deviceLabel = proposed.hostname || serial;
    var kindLabel = proposed.sourceKind === "fortiap" ? "FortiAP" : "FortiSwitch";

    var rows = claimants.map(function (g, i) {
      var name = g.controllerDevice || g.controllerSerial || "(unnamed gate)";
      var link = assetNameHtml(g.controllerAssetId, name);
      // The claim list arrives newest-first, so the first row is the gate whose
      // stamp the asset is carrying right now — which is the single most useful
      // thing on this card and the only reason the order matters.
      var owns = i === 0
        ? ' <span class="badge badge-conflict" style="font-size:0.65rem">owns the record</span>'
        : "";
      return '<tr class="conflict-changed">' +
        '<td class="conflict-field">' + link + owns + '</td>' +
        '<td class="mono" style="font-size:0.75rem">' + escapeHtml(g.controllerSerial || "—") + '</td>' +
        '<td style="font-size:0.75rem">' + escapeHtml(g.integrationName || "—") + '</td>' +
        '<td style="font-size:0.75rem">' + (g.firstSeen ? timeAgo(g.firstSeen) : "—") + '</td>' +
        '<td style="font-size:0.75rem">' + (g.lastSeen ? timeAgo(g.lastSeen) : "—") + '</td>' +
        '</tr>';
    }).join("");

    var explainer =
      '<strong class="mono">' + escapeHtml(serial) + '</strong> is on the managed roster of ' +
      claimants.length + ' FortiGates at once, so <strong>whichever one ran discovery last owns the ' +
      'record</strong> — and with it the dependency parent, the Device Map placement, the region tags and ' +
      'the description-sync target, which change back and forth on every pass. ' +
      '<strong>If the ' + kindLabel + ' was moved:</strong> remove it from the configuration of the gate it ' +
      'left, and this card closes itself once that gate stops reporting it. ' +
      '<strong>If it was not moved:</strong> one of these gates has a stale entry — the "last confirmed" ' +
      'column says which one is still being told about it. ' +
      'Polaris changes nothing on the devices either way. ' +
      '<strong>Acknowledge</strong> dismisses the card; the same pair of gates will not re-raise, a different ' +
      'pair will.';

    var actions = isResolved
      ? resolvedActionsHtml(c)
      : '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-kind="contested-serial" data-conflict-id="' + c.id + '" ' +
          'title="Dismiss — both gates keep the device on their roster">Acknowledge</button>';

    var deviceLink = assetNameHtml(c.assetId, deviceLabel);

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-conflict">Contested serial</span>' +
        '<strong>' + deviceLink + '</strong>' +
        '<span class="conflict-card-subnet" style="font-size:0.78rem">' +
          escapeHtml(kindLabel) + ' · ' + claimants.length + ' controllers' +
        '</span>' +
      '</div>' +
      '<div style="padding:6px 14px;font-size:0.78rem;color:var(--color-text-secondary)">' + explainer + '</div>' +
      '<div class="conflict-table conflict-table-serial-claim" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Controller FortiGate</th>' +
          '<th>Chassis serial</th>' +
          '<th>Integration</th>' +
          '<th>First claimed</th>' +
          '<th>Last confirmed</th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // Two asset records, one serial number (business rule 83) — one device
  // recorded twice, so the card's only verb is a merge. Same buttons and the
  // same endpoint body as the duplicate-IP card's "one device" half.
  function renderDuplicateSerialConflictCard(c) {
    var proposed = c.proposedAssetFields || {};
    var serial = proposed.serialNumber || "—";
    var members = Array.isArray(proposed.members) ? proposed.members : [];
    var isResolved = c.status !== "pending";
    var canMerge = typeof permAtLeast === "function" && permAtLeast("assetMerge", "write");

    var rows = members.map(function (m) {
      var name = m.hostname || m.assetId || "(unnamed)";
      var link = assetNameHtml(m.assetId, name);
      var mergeCell = (isResolved || !canMerge)
        ? '<td></td>'
        : '<td class="conflict-action-cell">' +
            '<button class="btn btn-secondary btn-sm" data-dupserial-merge data-conflict-id="' + c.id + '" ' +
              'data-asset-id="' + escapeHtml(m.assetId || "") + '" ' +
              'title="Keep ' + escapeHtml(name) + ' and absorb the other' +
              (members.length > 2 ? 's' : '') + '">Merge into this</button>' +
          '</td>';
      return '<tr class="conflict-changed">' +
        '<td class="conflict-field">' + link + '</td>' +
        '<td>' + escapeHtml(m.assetType || "—") + '</td>' +
        '<td>' + escapeHtml(m.status || "—") + '</td>' +
        '<td class="mono" style="font-size:0.75rem">' + (m.ipAddress ? copyIpHtml(m.ipAddress) : "—") + '</td>' +
        '<td style="font-size:0.75rem">' + (m.lastSeen ? timeAgo(m.lastSeen) : "—") + '</td>' +
        mergeCell +
        '</tr>';
    }).join("");

    var explainer =
      '<strong class="mono">' + escapeHtml(serial) + '</strong> is recorded on ' + members.length +
      ' assets. A serial number identifies one physical unit, so this is almost always <strong>one device ' +
      'recorded twice</strong> — two integrations that never cross-linked, or a record that outlived a ' +
      're-enrolment. Use <em>Merge into this</em> on the record to keep — the other' +
      (members.length > 2 ? 's are' : ' is') + ' absorbed into it and deleted — or ' +
      '<em>Review &amp; merge</em> to compare them field by field first. ' +
      '<strong>Reject</strong> if they really are different units reporting the same serial (some vendors ' +
      'ship a placeholder); the same set will not re-raise.';

    var reviewBtn = "";
    if (!isResolved && members.length >= 2 && canMerge) {
      reviewBtn =
        '<button class="btn btn-secondary btn-sm" data-dupserial-review ' +
          'data-conflict-id="' + c.id + '" ' +
          'data-asset-id="' + escapeHtml(members[0].assetId || "") + '" ' +
          'data-other-id="' + escapeHtml(members[1].assetId || "") + '" ' +
          'title="Compare the two records field by field, then merge — nothing is deleted until you confirm">' +
          'Review &amp; merge</button>';
    }

    var actions = isResolved
      ? resolvedActionsHtml(c)
      : reviewBtn +
        '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-id="' + c.id + '" ' +
          'title="Keep both records — they are different devices">Reject (dismiss)</button>';

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-conflict">Duplicate serial</span>' +
        '<strong class="mono">' + escapeHtml(serial) + '</strong>' +
        '<span class="conflict-card-subnet" style="font-size:0.78rem">' + members.length + ' assets</span>' +
      '</div>' +
      '<div style="padding:6px 14px;font-size:0.78rem;color:var(--color-text-secondary)">' + explainer + '</div>' +
      '<div class="conflict-table conflict-table-dupserial" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Asset</th>' +
          '<th>Type</th>' +
          '<th>Status</th>' +
          '<th>IP</th>' +
          '<th>Last seen</th>' +
          '<th>' + (isResolved ? '' : 'Same device') + '</th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // One asset, two or more DHCP bindings with a reservation among them
  // (business rule 139). Two verbs per row: Keep (release every other binding)
  // and Release / Revoke lease (just this one) — off the gate when DHCP
  // writeback is on, and off the asset. The network opens its slide-in, the
  // FortiGate its asset (resolved server-side, never by hostname), the MAC
  // copies on click.
  function renderDuplicateReservationConflictCard(c) {
    var proposed = c.proposedAssetFields || {};
    var held = Array.isArray(proposed.reservations) ? proposed.reservations : [];
    var isResolved = c.status !== "pending";
    var canKeep = typeof permAtLeast === "function" && permAtLeast("reservations", "write");
    var assetLabel = proposed.hostname || proposed.assetIpAddress || c.assetId || "(unnamed)";

    var rows = held.map(function (r) {
      var isLease = r.kind === "lease";
      var netText = escapeHtml(r.subnetName || r.subnetCidr || "—");
      var network = r.subnetId
        ? '<a href="#" class="dupres-network-link" data-subnet-id="' + escapeHtml(r.subnetId) + '" ' +
            'data-ip="' + escapeHtml(r.ipAddress || "") + '" data-cidr="' + escapeHtml(r.subnetCidr || "") + '" ' +
            'title="Open ' + escapeHtml(r.subnetCidr || "this network") + '">' + netText + '</a>'
        : netText;
      if (r.subnetName && r.subnetCidr) network += ' <span style="color:var(--color-text-tertiary)">' + escapeHtml(r.subnetCidr) + '</span>';
      var gate = r.gate
        ? assetNameHtml(r.gateAssetId, r.gate)
        : "—";
      var mac = r.macAddress
        ? '<span class="copy-cell" title="Click to copy" data-copy="' + escapeHtml(r.macAddress) + '">' + escapeHtml(r.macAddress) + '</span>'
        : "—";
      var kind = isLease ? "Lease" : (r.sourceType === "dhcp_reservation" ? "Reservation (on the gate)" : "Reservation (pushed by Polaris)");
      // The asset panel's own Primary pill (styles.css .address-primary-badge).
      var primary = r.isPrimary
        ? '<div><span class="address-primary-badge" title="The address monitoring probes">&#9733; Primary</span></div>'
        : "";
      var label = (isLease ? "lease " : "reservation ") + (r.ipAddress || "") + (r.gate ? " on " + r.gate : "");
      // Rule 141 (f): the verbs show only when this caller may release here.
      var actionCell = (isResolved || !canKeep || c.canRelease === false || r.inScope === false)
        ? '<td></td>'
        : '<td class="conflict-action-cell" style="white-space:nowrap">' +
            '<button class="btn btn-secondary btn-sm" data-dupres-keep data-conflict-id="' + c.id + '" ' +
              'data-reservation-id="' + escapeHtml(r.reservationId || "") + '" data-label="' + escapeHtml(label) + '" ' +
              'title="Keep this ' + (isLease ? 'lease' : 'reservation') + ' and release every other binding">Keep</button> ' +
            '<button class="btn btn-secondary btn-sm" data-dupres-release data-conflict-id="' + c.id + '" ' +
              'data-reservation-id="' + escapeHtml(r.reservationId || "") + '" data-label="' + escapeHtml(label) + '" ' +
              'data-lease="' + (isLease ? '1' : '') + '" ' +
              'title="' + (isLease ? 'Revoke this lease' : 'Release this reservation') + ' and keep the others">' +
              (isLease ? 'Revoke lease' : 'Release') + '</button>' +
          '</td>';
      return '<tr class="conflict-changed">' +
        '<td class="conflict-field mono" style="white-space:nowrap">' + (r.ipAddress ? copyIpHtml(r.ipAddress) : "—") + primary + '</td>' +
        '<td style="font-size:0.75rem">' + network + '</td>' +
        '<td style="font-size:0.75rem">' + gate + '</td>' +
        '<td class="mono" style="font-size:0.75rem;white-space:nowrap">' + mac + '</td>' +
        '<td style="font-size:0.75rem">' + kind + '</td>' +
        '<td style="font-size:0.75rem">' + (r.createdAt ? timeAgo(r.createdAt) : "—") + '</td>' +
        actionCell +
        '</tr>';
    }).join("");

    var explainer =
      '<strong>' + escapeHtml(assetLabel) + '</strong> holds ' + held.length + ' DHCP bindings, at least one a ' +
      'reservation. A reservation says which address a device gets, so a second binding usually means one was ' +
      'left behind when the device was re-addressed or moved sites, or the device is not using its reservation. ' +
      '<em>Keep</em> keeps that binding and releases every other one; <em>Release</em> / <em>Revoke lease</em> ' +
      'removes just that one. Each is taken off the FortiGate when DHCP Push is on, and the device stops being ' +
      'linked to it. <strong>Reject</strong> if every binding is deliberate (a wired and a Wi-Fi card, say); the ' +
      'same set will not re-raise.';

    var actions = isResolved
      ? resolvedActionsHtml(c)
      : '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-id="' + c.id + '" ' +
          'title="Keep every reservation — they are deliberate">Reject (dismiss)</button>';

    var assetLink = assetNameHtml(c.assetId, assetLabel);

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge badge-conflict">Duplicate reservations</span>' +
        '<strong>' + assetLink + '</strong>' +
        '<span class="conflict-card-subnet" style="font-size:0.78rem">' + held.length + ' bindings</span>' +
      '</div>' +
      '<div style="padding:6px 14px;font-size:0.78rem;color:var(--color-text-secondary)">' + explainer + '</div>' +
      '<div class="conflict-table conflict-table-dupres" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Address</th>' +
          '<th>Network</th>' +
          '<th>FortiGate</th>' +
          '<th>MAC</th>' +
          '<th>Kind</th>' +
          '<th>Created</th>' +
          '<th></th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  function renderAssetConflictCard(c) {
    var proposedKind = c.proposedAssetFields || {};
    if (proposedKind.collisionReason === "duplicate-reservation") return renderDuplicateReservationConflictCard(c);
    if (proposedKind.collisionReason === "ip-override") return renderIpOverrideConflictCard(c);
    if (proposedKind.collisionReason === "decommissioned-agent-checkin") return renderDecommissionedAgentConflictCard(c);
    if (proposedKind.collisionReason === "duplicate-ip") return renderDuplicateIpConflictCard(c);
    if (proposedKind.collisionReason === "serial-two-controllers") return renderSerialClaimConflictCard(c);
    if (proposedKind.collisionReason === "duplicate-serial") return renderDuplicateSerialConflictCard(c);
    // Prefer the conflict-time snapshot of the existing asset so a resolved
    // card shows what the asset looked like when the conflict was raised, not
    // the post-merge live row. Conflicts predating the snapshot column fall
    // back to the live asset relation.
    var existing = c.existingAssetSnapshot || c.asset || {};
    var proposed = c.proposedAssetFields || {};
    var isResolved = c.status !== "pending";

    var fields = [
      ["hostname", "Hostname"],
      ["serialNumber", "Serial"],
      ["macAddress", "MAC"],
      ["ipAddress", "IP"],
      ["manufacturer", "Manufacturer"],
      ["model", "Model"],
      ["os", "OS"],
      ["osVersion", "OS Version"],
      ["assignedTo", "Primary User"],
    ];

    // os/osVersion default to proposed-wins on Accept (authoritative from
    // Entra/AD). Never highlight them as a conflict — just informational.
    // ipAddress isn't written by the merge path; show it read-only.
    var autoUpdateFields = new Set(["os", "osVersion"]);
    var readOnlyFields = new Set(["ipAddress"]);
    // Default winner per row matches today's accept logic so an
    // untouched merge produces the same result as Accept.
    var existingHostLower = (existing.hostname || "").toLowerCase();
    var proposedHostLower = (proposed.hostname || "").toLowerCase();
    var isNetbiosUpgrade =
      proposed.matchedVia === "netbios" &&
      proposedHostLower.length > existingHostLower.length &&
      existingHostLower.length > 0 &&
      proposedHostLower.indexOf(existingHostLower) === 0;
    var defaultWinnerFor = function (key, existingVal, proposedVal) {
      if (key === "hostname") {
        return ((!existingVal && proposedVal) || isNetbiosUpgrade) ? "proposed" : "existing";
      }
      if (key === "os" || key === "osVersion") return "proposed";
      return (!existingVal && proposedVal) ? "proposed" : "existing";
    };
    var isResolvedForRows = c.status !== "pending";
    var rows = fields.map(function (pair) {
      var key = pair[0], label = pair[1];
      var existingVal = existing[key] || null;
      var proposedVal = proposed[key] || null;
      var differs = !autoUpdateFields.has(key) && existingVal && proposedVal && String(existingVal).toLowerCase() !== String(proposedVal).toLowerCase();
      var autoUpdate = autoUpdateFields.has(key) && proposedVal && String(existingVal || "").toLowerCase() !== String(proposedVal).toLowerCase();
      var readOnly = readOnlyFields.has(key);
      var winner = defaultWinnerFor(key, existingVal, proposedVal);
      var rowAttrs = readOnly || isResolvedForRows
        ? ''
        : ' data-field="' + escapeHtml(key) + '" data-winner="' + winner + '"';
      var existingCellClass = winner === "existing" ? "conflict-winner-cell" : "conflict-loser-cell";
      var proposedCellClass = winner === "proposed" ? "conflict-winner-cell" : "conflict-loser-cell";
      // Picker cell — hidden for read-only fields and for resolved conflicts.
      var pickerCell;
      if (readOnly) {
        pickerCell = '<td class="conflict-picker"><span style="color:var(--color-text-tertiary);font-size:0.7rem">read-only</span></td>';
      } else if (isResolvedForRows) {
        pickerCell = '<td class="conflict-picker"></td>';
      } else {
        pickerCell = '<td class="conflict-picker">' +
          '<button type="button" class="conflict-winner-btn' + (winner === "existing" ? " is-active" : "") + '" data-conflict-winner="existing" title="Keep current value">◀</button>' +
          '<button type="button" class="conflict-winner-btn' + (winner === "proposed" ? " is-active" : "") + '" data-conflict-winner="proposed" title="Use discovered value">▶</button>' +
          '</td>';
      }
      return '<tr class="' + (differs ? "conflict-changed" : "") + '"' + rowAttrs + '>' +
        '<td class="conflict-field">' + escapeHtml(label) + (autoUpdate ? ' <span style="color:var(--color-text-tertiary);font-size:0.7rem">(auto)</span>' : '') + '</td>' +
        '<td class="' + (readOnly || isResolvedForRows ? '' : existingCellClass) + '">' + (existingVal ? (key === "ipAddress" ? copyIpHtml(String(existingVal)) : escapeHtml(existingVal)) : '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>') + '</td>' +
        pickerCell +
        '<td class="' + (readOnly || isResolvedForRows ? '' : proposedCellClass) + '">' + (proposedVal ? (key === "ipAddress" ? copyIpHtml(String(proposedVal), differs) : differs ? '<strong>' + escapeHtml(proposedVal) + '</strong>' : escapeHtml(proposedVal)) : '<span style="color:var(--color-text-tertiary);font-style:italic">—</span>') + '</td>' +
        '</tr>';
    }).join("");

    // Source-aware labels (Entra vs AD vs vCenter) — older Entra-only
    // conflicts predate assetTagPrefix and default to Entra in the backend,
    // so the same default applies here. vCenter conflicts carry
    // sourceType="vcenter" with assetType discriminating VM vs ESXi host.
    // The server names the source the same way Accept resolves it
    // (conflictResolutionService → assetConflictSourceDescriptor), so an Azure
    // Arc, Proxmox or Generic API card no longer reads "Entra ID". The local
    // fallback covers a response from a server that predates `source`.
    var isVcenter = proposed.sourceType === "vcenter";
    var isAd = !isVcenter && proposed.assetTagPrefix === "ad:";
    var src = c.source || null;
    var sourceLabel = src ? src.platform : isVcenter ? "vCenter" : isAd ? "Active Directory" : "Entra ID";
    var sourceShort = src ? src.device : isVcenter
      ? (proposed.assetType === "hypervisor" ? "vCenter ESXi host" : "vCenter VM")
      : isAd ? "AD computer" : "Entra device";
    var rightColLabel = src ? src.column : isVcenter ? "vCenter" : isAd ? "Active Directory" : "Entra / Intune";

    // Collision reason + match mechanism shape the explainer copy.
    var reason = proposed.collisionReason || "untagged-collision";
    var via = proposed.matchedVia === "netbios" ? "netbios" : "exact";

    var explainer;
    if (proposed.bothAssetsExist) {
      explainer = "Duplicate assets — this " + escapeHtml(sourceShort) + " already has its own Polaris asset, and the asset shown here shares its hostname with no " + escapeHtml(sourceLabel) + " link. <strong>Apply merge</strong> combines them into one asset (the " + escapeHtml(sourceShort) + "'s duplicate is absorbed and removed); <strong>Reject</strong> keeps both assets as-is — nothing is created or deleted.";
    } else if (reason === "duplicate-registration") {
      explainer = "Duplicate registration — another " + sourceShort + " with a different ID already exists under this hostname. <strong>Accept</strong> to merge into the existing record (replaces its assetTag with the new ID; the prior ID is preserved as a <code>prev-…</code> tag); <strong>Reject</strong> to keep them as separate assets.";
    } else if (reason === "mac-collision") {
      explainer = "MAC collision — the MAC reported by this " + sourceShort + " matches a MAC ever seen on an existing asset. <strong>Note:</strong> MAC randomization on modern Windows/iOS makes this a softer signal than hostname — confirm before accepting. <strong>Accept</strong> to merge into the existing record; <strong>Reject</strong> to keep them separate.";
    } else {
      explainer = "Hostname collision — this " + sourceShort + " shares a name with an existing asset that has no " + sourceLabel + " link. <strong>Accept</strong> to adopt the existing asset; <strong>Reject</strong> to create a separate asset for the " + sourceShort + ".";
    }
    if (via === "netbios") {
      explainer += ' <span style="color:var(--color-text-tertiary)">(matched via 15-char NetBIOS truncation — the longer canonical name will replace the truncated one on Accept.)</span>';
    }

    var badges = [];
    if (proposed.bothAssetsExist) {
      badges.push('<span class="badge badge-warning">Duplicate assets</span>');
    } else if (reason === "duplicate-registration") {
      badges.push('<span class="badge badge-warning">Duplicate registration</span>');
    } else if (reason === "mac-collision") {
      badges.push('<span class="badge" style="background:rgba(255,152,0,0.12);color:#ff9800;border:1px solid rgba(255,152,0,0.3)">MAC collision</span>');
    }
    if (via === "netbios") {
      badges.push('<span class="badge" style="background:rgba(255,193,7,0.12);color:#ffc107;border:1px solid rgba(255,193,7,0.3)">NetBIOS-truncated match</span>');
    }
    if (proposed.trustType) badges.push('<span class="badge" style="background:rgba(79,195,247,0.1);color:var(--color-accent);border:1px solid rgba(79,195,247,0.2)">' + escapeHtml(proposed.trustType) + '</span>');
    if (proposed.complianceState) badges.push('<span class="badge ' + (proposed.complianceState === "compliant" ? "badge-active" : "badge-warning") + '">' + escapeHtml(proposed.complianceState) + '</span>');

    var rejectTitle = proposed.bothAssetsExist
      ? "Keep both assets separate (nothing is created or deleted)"
      : "Create a separate asset for this " + sourceShort;
    var acceptTitle = proposed.bothAssetsExist
      ? "Merge the " + sourceShort + "'s duplicate asset into this one"
      : reason === "duplicate-registration"
        ? "Merge into the existing " + sourceShort
        : "Adopt the existing asset as this " + sourceShort;

    var actions = isResolved
      ? resolvedActionsHtml(c)
      : '<button class="btn btn-secondary btn-sm" data-conflict-action="reject" data-conflict-id="' + c.id + '" title="' + escapeHtml(rejectTitle) + '">Reject (keep separate)</button>' +
        '<button class="btn btn-primary btn-sm" data-conflict-action="merge" data-conflict-id="' + c.id + '" title="' + escapeHtml(acceptTitle) + '">Apply merge</button>';

    return '<div class="conflict-card">' +
      '<div class="conflict-card-header">' +
        '<span class="badge" style="background:rgba(79,195,247,0.12);color:var(--color-accent);border:1px solid rgba(79,195,247,0.3)">' + escapeHtml(sourceLabel) + '</span>' +
        '<strong>' + assetNameHtml(c.assetId || existing.id || null, existing.hostname || proposed.hostname || "(asset)") + '</strong>' +
        '<span class="conflict-card-subnet" style="font-family:var(--font-mono);font-size:0.78rem">' + escapeHtml(c.proposedDeviceId || "") + '</span>' +
        (badges.length ? '<span style="margin-left:auto;display:flex;gap:4px">' + badges.join("") + '</span>' : '') +
      '</div>' +
      '<div style="padding:6px 14px;font-size:0.78rem;color:var(--color-text-secondary)">' + explainer + (isResolved ? '' : ' Use ◀ / ▶ between the columns to pick the winning value per field — defaults match the legacy Accept behavior.') + '</div>' +
      '<div class="conflict-table conflict-table-picker" style="padding:0">' +
        '<table><thead><tr>' +
          '<th class="conflict-field">Field</th>' +
          '<th>Existing Asset</th>' +
          '<th class="conflict-picker"></th>' +
          '<th>' + escapeHtml(rightColLabel) + '</th>' +
        '</tr></thead>' +
        '<tbody>' + rows + '</tbody>' +
        '</table>' +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }
})();

/* ─── Alerts Panel: conflicts, push queue, stale reservations ────────────── */

(function () {
  var overlay = document.getElementById("alerts-overlay");
  var panel = document.getElementById("alerts-panel");
  var closeBtn = document.getElementById("alerts-panel-close");
  var filterSel = document.getElementById("alerts-panel-filter");
  var body = document.getElementById("alerts-panel-body");
  var countEl = document.getElementById("alerts-panel-count");
  var badge = document.getElementById("alerts-badge");
  var btn = document.getElementById("btn-alerts");
  var statusSel = document.getElementById("alerts-conflict-status");
  var scopeSel = document.getElementById("alerts-conflict-scope");
  if (!btn || !overlay) return;
  // My conflicts / All conflicts (business rule 141 (g)) is kept on the
  // ACCOUNT: GET /conflicts/count returns it (refreshBadge sets the selector
  // from it) and counts by it, so the badge, the Conflicts view's count and
  // the sidebar dot follow the choice. A change is saved, then everything
  // that counts is refreshed.
  async function onScopeChange() {
    try {
      await api.conflicts.setScope(scopeSel.value);
    } catch (err) {
      if (typeof showToast === "function") showToast(err.message, "error");
    }
    await loadAlerts();
    refreshBadge();
  }

  // The Conflicts view needs the conflicts gate; without it the Alerts panel is
  // the reservation views only. Removed rather than hidden: a hidden <option>
  // is still selectable from the keyboard in some browsers.
  var reviewConflicts = typeof canReviewConflicts !== "function" || canReviewConflicts();
  var conflictGroup = document.getElementById("alerts-filter-conflicts");
  if (!reviewConflicts && conflictGroup) conflictGroup.remove();

  // Latest figures behind the badge — also what decides which view opens.
  var counts = { conflicts: 0, failed: 0, queued: 0, stale: 0, ignored: 0 };

  // "Push queue (2)": every view says how many it holds before it is opened.
  // Conflicts counts the pending ones — the ones the badge counts.
  function labelViews() {
    if (!filterSel) return;
    var byView = { conflicts: counts.conflicts, "push-queue": counts.queued, active: counts.stale, ignored: counts.ignored };
    Array.prototype.forEach.call(filterSel.options, function (opt) {
      var label = opt.getAttribute("data-label") || opt.textContent;
      opt.textContent = label + " (" + (byView[opt.value] || 0) + ")";
    });
  }

  // One badge for every view in the panel. Red when anything needs an operator
  // (a pending conflict or a push that failed for good, both drawn red in their
  // views), yellow when it is only stale reservations or pushes still retrying.
  async function refreshBadge() {
    try {
      var r = await Promise.all([
        reviewConflicts
          ? api.conflicts.count().catch(function () { return { count: 0 }; })
          : Promise.resolve({ count: 0 }),
        api.reservations.pushQueueCount().catch(function () { return { count: 0, failed: 0 }; }),
        api.reservations.alertsCount().catch(function () { return { count: 0 }; }),
        // Ignored rows have no count route and never drive the badge; the list
        // is short (an operator put each one there) and only read here.
        api.reservations.listAlerts("ignored").catch(function () { return { alerts: [] }; }),
      ]);
      counts.conflicts = (r[0] && r[0].count) || 0;
      if (scopeSel && r[0] && (r[0].scope === "mine" || r[0].scope === "all")) scopeSel.value = r[0].scope;
      counts.queued = (r[1] && r[1].count) || 0;
      counts.failed = (r[1] && r[1].failed) || 0;
      counts.stale = (r[2] && r[2].count) || 0;
      counts.ignored = (r[3] && r[3].alerts && r[3].alerts.length) || 0;
      labelViews();
      var n = counts.conflicts + counts.queued + counts.stale;
      if (n > 0) {
        var danger = counts.conflicts > 0 || counts.failed > 0;
        badge.textContent = n > 99 ? "99+" : String(n);
        badge.style.background = danger ? "var(--color-danger)" : "var(--color-warning, #ffc107)";
        badge.style.color = danger ? "#fff" : "#000";
        badge.style.display = "block";
      } else {
        badge.style.display = "none";
      }
      // The sidebar dot reads the same three figures; refresh it with the badge
      // so the two never disagree after an operator action.
      if (typeof window.refreshConflictDot === "function") window.refreshConflictDot();
    } catch (_) { /* badge stays hidden if request fails */ }
  }
  refreshBadge();
  window.refreshEventsAlertsBadge = refreshBadge;

  // The view the panel opens on: the first one holding something, most urgent
  // first. With nothing anywhere it stays on whatever the operator last chose.
  function pickView() {
    if (counts.conflicts > 0) return "conflicts";
    if (counts.failed > 0) return "push-queue";
    if (counts.stale > 0) return "active";
    if (counts.queued > 0) return "push-queue";
    return null;
  }

  async function openPanel() {
    if (typeof raiseSlideover === "function") raiseSlideover(overlay);   // DOM order is stacking order
    overlay.classList.add("open");
    body.innerHTML = '<div class="empty-state" style="padding:2rem">Loading...</div>';
    await recheckAlerts();
    await refreshBadge();
    var view = pickView();
    if (view && filterSel) filterSel.value = view;
    // Opening on Conflicts because something is pending means the pending ones.
    if (view === "conflicts" && statusSel) statusSel.value = "pending";
    loadAlerts();
  }
  function closePanel() {
    overlay.classList.remove("open");
    if (window.PolarisEventsConflicts) window.PolarisEventsConflicts.deactivate();
    refreshBadge();
  }

  // Ask the server whether the conflicts still apply (POST /conflicts/recheck
  // runs the duplicate-IP / duplicate-reservation / serial sweeps now, rather
  // than on the scheduler's 10-30 min pass). Cards that no longer apply close
  // as auto-resolved; the counts read after this see it. Never throws: a
  // failed recheck still leaves the stored alerts to show.
  async function recheckAlerts() {
    if (!reviewConflicts || !api.conflicts.recheck) return;
    try {
      var r = await api.conflicts.recheck();
      if (r && r.closed > 0 && typeof showToast === "function") {
        showToast(r.closed + " conflict" + (r.closed === 1 ? " no longer applies" : "s no longer apply") + " and closed", "success");
      }
    } catch (err) {
      if (typeof showToast === "function") showToast("Could not re-check conflicts: " + err.message, "error");
    }
  }

  // Header Refresh: re-check, then re-read the counts (so the view labels and
  // badge move too) and repaint the view the operator is on — never re-picks
  // the view.
  var refreshBtn = document.getElementById("alerts-panel-refresh");
  if (refreshBtn) refreshBtn.addEventListener("click", async function () {
    refreshBtn.disabled = true;
    try {
      await recheckAlerts();
      await refreshBadge();
      await loadAlerts();
    } finally {
      refreshBtn.disabled = false;
    }
  });

  btn.addEventListener("click", openPanel);
  closeBtn.addEventListener("click", closePanel);
  overlay.addEventListener("click", function (e) { if (e.target === overlay) closePanel(); });
  // Escape closes it when topmost, like every other slide-over (CQ-F025).
  if (typeof wireSlideoverEscape === "function") wireSlideoverEscape(overlay, closePanel);
  if (filterSel) filterSel.addEventListener("change", loadAlerts);
  if (statusSel) statusSel.addEventListener("change", loadAlerts);
  if (scopeSel) scopeSel.addEventListener("change", onScopeChange);

  // The push-queue and stale-reservation card verbs, delegated from the body
  // and bound once (CQ-F042): the list repaints after every verb, and the
  // Conflicts view draws into this same body with its own (disjoint) verbs.
  async function onPushQueueAction(el) {
    var id = el.getAttribute("data-pq-id");
    var action = el.getAttribute("data-pq-action");
    var name = el.getAttribute("data-pq-name") || id;
    el.disabled = true;
    try {
      if (action === "retry") {
        var result = await api.reservations.retryPush(id);
        var outcome = result && result.outcome;
        var msg;
        if (outcome === "synced") msg = "Pushed to FortiGate";
        else if (outcome === "transient") msg = "FortiGate still unreachable — kept queued";
        else if (outcome === "permanent") msg = "Push hit a permanent error — see reservation for details";
        else if (outcome === "superseded") msg = "Another row already has this IP — release this one to free the queue";
        else if (outcome === "cancelled") msg = "Subnet config changed — queue cleared, reservation kept as manual";
        else msg = "Retry: " + (outcome || "no change");
        showToast(msg, outcome === "synced" ? "success" : outcome === "transient" ? "info" : "error");
      } else if (action === "free") {
        var ok = await showConfirm("Release reservation " + name + "? If it was pushed to a FortiGate, the device entry will also be removed.");
        if (!ok) { el.disabled = false; return; }
        await api.reservations.release(id);
        showToast("Reservation released");
      }
      await loadAlerts();
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
    }
  }

  // Snooze / Free / Ignore / Un-ignore.
  async function onStaleAction(el) {
    var id = el.getAttribute("data-alert-id");
    var action = el.getAttribute("data-alert-action");
    var name = el.getAttribute("data-alert-name") || id;
    el.disabled = true;
    try {
      if (action === "snooze") {
        var r = await api.reservations.snoozeAlert(id);
        showToast("Snoozed for " + r.daysAdded + " day" + (r.daysAdded === 1 ? "" : "s"));
      } else if (action === "free") {
        var ok = await showConfirm("Release reservation " + name + "? If it was pushed to a FortiGate, the device entry will also be removed.");
        if (!ok) { el.disabled = false; return; }
        await api.reservations.release(id);
        showToast("Reservation released");
      } else if (action === "ignore") {
        var ok2 = await showConfirm("Permanently ignore stale alerts for " + name + "? The row will never appear in the Alerts panel again until an admin un-ignores it. The reservation itself stays active.");
        if (!ok2) { el.disabled = false; return; }
        await api.reservations.ignoreAlert(id);
        showToast("Alert ignored");
      } else if (action === "unignore") {
        await api.reservations.unignoreAlert(id);
        showToast("Alert un-ignored");
      }
      await loadAlerts();
      refreshBadge();
    } catch (err) {
      showToast(err.message, "error");
      el.disabled = false;
    }
  }

  body.addEventListener("click", function (e) {
    var t = e.target;
    if (!t || typeof t.closest !== "function") return;
    var el = t.closest("[data-pq-action]");
    if (el && body.contains(el)) { onPushQueueAction(el); return; }
    el = t.closest("[data-alert-action]");
    if (el && body.contains(el)) onStaleAction(el);
  });

  // Drag-resizable like every other slide-over; the width persists per user.
  // It keeps the old Conflict Review panel's key: the duplicate-IP conflict
  // card (six columns, two holding controls) is the widest thing in here, so
  // that is the width an operator has already set for it.
  if (typeof initSlideoverResize === "function") {
    initSlideoverResize(panel, "polaris.panel.width.conflicts");
  }

  async function loadAlerts() {
    var filterVal = filterSel && filterSel.value;
    var onConflicts = filterVal === "conflicts" && !!window.PolarisEventsConflicts;
    if (statusSel) statusSel.style.display = onConflicts ? "" : "none";
    if (scopeSel) scopeSel.style.display = onConflicts ? "" : "none";
    if (onConflicts) return window.PolarisEventsConflicts.load(statusSel ? statusSel.value : "pending", !!scopeSel && scopeSel.value === "mine");
    if (window.PolarisEventsConflicts) window.PolarisEventsConflicts.deactivate();
    body.innerHTML = '<div class="empty-state" style="padding:2rem">Loading...</div>';
    var show = filterVal === "ignored" ? "ignored"
      : filterVal === "push-queue" ? "push-queue"
      : "active";
    if (show === "push-queue") {
      try {
        var data = await api.reservations.listPushQueue();
        var rows = (data && data.reservations) || [];
        countEl.textContent = rows.length + " queued push" + (rows.length !== 1 ? "es" : "");
        if (!rows.length) {
          body.innerHTML = '<div class="empty-state" style="padding:2rem">'
            + 'No push-queued reservations.<br>'
            + '<span style="color:var(--color-text-tertiary);font-size:0.85rem">'
            + 'When you reserve an IP on a push-eligible network and the FortiGate is unreachable, '
            + 'the reservation is saved here and retried automatically when the gate recovers.'
            + '</span></div>';
          return;
        }
        body.innerHTML = rows.map(renderPushQueueCard).join("");
      } catch (err) {
        body.innerHTML = '<div class="empty-state" style="padding:2rem;color:var(--color-danger)">' + escapeHtml(err.message) + '</div>';
      }
      return;
    }
    try {
      // Pull settings alongside the list so the Snooze button label can show
      // the actual snooze duration ("Snooze 60d") rather than a generic verb.
      var both = await Promise.all([
        api.reservations.listAlerts(show),
        api.reservations.getStaleSettings().catch(function () { return { staleAfterDays: 60 }; }),
      ]);
      var data = both[0];
      var settings = both[1] || { staleAfterDays: 60 };
      var alerts = (data && data.alerts) || [];
      var label = show === "ignored" ? "ignored" : "stale";
      countEl.textContent = alerts.length + " " + label + " reservation" + (alerts.length !== 1 ? "s" : "");
      if (!alerts.length) {
        var empty = show === "ignored"
          ? 'No reservations are currently set to ignore stale alerts.'
          : 'No stale reservations.<br><span style="color:var(--color-text-tertiary);font-size:0.85rem">A reservation is flagged when its target client has not been seen actively holding the IP within the configured threshold (Settings &rarr; Alerts).</span>';
        body.innerHTML = '<div class="empty-state" style="padding:2rem">' + empty + '</div>';
        return;
      }
      // Rule 141 (e): the stale verbs are staleReservations:write on a
      // reservation this caller created or whose network carries their tag.
      var canIgnore = typeof permAtLeast === "function" && permAtLeast("staleReservations", "write");
      body.innerHTML = alerts.map(function (a) { return renderAlertCard(a, settings, show, canIgnore && a.canEdit !== false); }).join("");
    } catch (err) {
      body.innerHTML = '<div class="empty-state" style="padding:2rem;color:var(--color-danger)">' + escapeHtml(err.message) + '</div>';
    }
  }

  // canManageNetworks() is the same role gate the rest of the Events page
  // uses for admin-only buttons; defined in app.js. Falls back to false if
  // the helper isn't loaded yet so the Ignore button is hidden, not broken.
  function canManageNetworks() {
    return typeof window.canManageNetworks === "function" ? !!window.canManageNetworks() : false;
  }

  function renderAlertCard(a, settings, show, canIgnore) {
    var ip = a.ipAddress || "(no IP)";
    var hostname = a.hostname || "(no hostname)";
    var mac = a.macAddress || "—";
    var subnet = (a.subnetName ? escapeHtml(a.subnetName) + " — " : "") + escapeHtml(a.subnetCidr);
    var device = a.fortigateDevice ? '<div><strong>FortiGate:</strong> ' + escapeHtml(a.fortigateDevice) + '</div>' : "";
    var pushed = a.pushedToName ? '<div><strong>Pushed by:</strong> ' + escapeHtml(a.pushedToName) + '</div>' : "";
    var lastSeen = a.lastSeenLeased
      ? '<div><strong>Last seen leased:</strong> ' + formatDateTime(a.lastSeenLeased) + '</div>'
      : '<div><strong>Last seen leased:</strong> <span style="color:var(--color-text-tertiary)">never</span></div>';
    // ARP presence evidence (only rendered when it ever fired): the last time
    // discovery saw the owning FortiGate's ARP table bind this IP to the
    // reserved MAC. A stale row showing an old ARP confirmation means the
    // device WAS provably on the wire then and has gone quiet since.
    var arpSeen = a.lastSeenArp
      ? '<div><strong>Last ARP confirmation:</strong> ' + formatDateTime(a.lastSeenArp) + '</div>'
      : '';
    // Cross-signal: when an asset correlated (by MAC/IP) the row is only stale
    // because that asset is also absent — show its lastSeen so the operator
    // sees the device is gone from every signal, not just DHCP.
    var assetSeen = a.assetPresenceMatch
      ? '<div><strong>Matched asset (by ' + escapeHtml(String(a.assetPresenceMatch).toUpperCase()) + '):</strong> ' +
          (a.assetLastSeen ? 'last seen ' + formatDateTime(a.assetLastSeen) : '<span style="color:var(--color-text-tertiary)">never seen</span>') + '</div>'
      : '';
    var sinceLine = '<div style="color:var(--color-warning, #ffc107);font-weight:500;margin-top:4px">' + a.daysSinceSeen + ' day' + (a.daysSinceSeen === 1 ? "" : "s") + ' without verified presence</div>';
    var labelName = (a.hostname || ip).replace(/"/g, "&quot;");
    var snoozeDays = (settings && settings.staleAfterDays) || 60;
    var snoozeLabel = "Snooze " + snoozeDays + "d";
    var actions;
    if (show === "ignored") {
      // Ignored view — only un-ignore is meaningful (snooze/free still
      // possible but redundant for a row that's already silenced). Keep
      // un-ignore admin-gated so non-admins can't reactivate alerts.
      actions = canIgnore
        ? '<button class="btn btn-sm btn-secondary" data-alert-action="unignore" data-alert-id="' + escapeHtml(a.id) + '" data-alert-name="' + escapeHtml(labelName) + '" title="Resume stale-alerting on this reservation">Un-ignore</button>'
        : '<span class="hint" style="color:var(--color-text-tertiary)">Admin only</span>';
    } else {
      var ignoreBtn = canIgnore
        ? ' <button class="btn btn-sm btn-secondary" data-alert-action="ignore" data-alert-id="' + escapeHtml(a.id) + '" data-alert-name="' + escapeHtml(labelName) + '" title="Permanently ignore stale alerts on this reservation (admin/networkadmin only). The reservation itself stays active.">Ignore</button>'
        : "";
      actions =
        '<button class="btn btn-sm btn-secondary" data-alert-action="snooze" data-alert-id="' + escapeHtml(a.id) + '" data-alert-name="' + escapeHtml(labelName) + '" title="Hide this alert for ' + snoozeDays + ' more day(s); will refire if still stale after that, or clear automatically if the IP comes back online">' + escapeHtml(snoozeLabel) + '</button>' +
        ignoreBtn +
        ' <button class="btn btn-sm btn-danger" data-alert-action="free" data-alert-id="' + escapeHtml(a.id) + '" data-alert-name="' + escapeHtml(labelName) + '" title="Release this reservation entirely (also removes it from the FortiGate if pushed)">Free</button>';
    }
    var borderColor = show === "ignored" ? "var(--color-text-tertiary)" : "var(--color-warning, #ffc107)";
    return '<div class="conflict-card" style="border-left:4px solid ' + borderColor + '">' +
      '<div class="conflict-card-header">' +
        '<div>' +
          '<div style="font-weight:600">' + escapeHtml(ip) + ' &mdash; ' + escapeHtml(hostname) + '</div>' +
          '<div style="color:var(--color-text-tertiary);font-size:0.82rem">' + subnet + '</div>' +
        '</div>' +
        '<span class="badge badge-source-dhcp">DHCP Reservation</span>' +
      '</div>' +
      '<div class="conflict-card-body" style="font-size:0.85rem;line-height:1.6">' +
        '<div><strong>MAC:</strong> ' + escapeHtml(mac) + '</div>' +
        device +
        pushed +
        lastSeen +
        arpSeen +
        assetSeen +
        '<div><strong>Created:</strong> ' + formatDateTime(a.createdAt) + '</div>' +
        sinceLine +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }

  // Push-queue card: same visual language as the stale-alert card so the
  // Alerts panel reads consistently. Two action buttons — Retry (operator
  // override of the readiness gates; works on both pending and
  // failed_permanent rows) and Free (release the reservation entirely).
  function renderPushQueueCard(r) {
    var ip = r.ipAddress || "(no IP)";
    var hostname = r.hostname || "(no hostname)";
    var mac = r.macAddress || "—";
    var subnetName = r.subnet && r.subnet.name ? r.subnet.name : "";
    var subnetCidr = r.subnet && r.subnet.cidr ? r.subnet.cidr : "";
    var subnet = (subnetName ? escapeHtml(subnetName) + " — " : "") + escapeHtml(subnetCidr);
    var device = r.subnet && r.subnet.fortigateDevice
      ? '<div><strong>Target FortiGate:</strong> ' + escapeHtml(r.subnet.fortigateDevice) + '</div>'
      : "";
    var integrationName = r.pushedTo && r.pushedTo.name ? r.pushedTo.name : null;
    var integration = integrationName
      ? '<div><strong>Pushed via:</strong> ' + escapeHtml(integrationName)
        + (r.pushedTo && r.pushedTo.enabled === false ? ' <span style="color:var(--color-danger)">(disabled)</span>' : '')
        + '</div>'
      : "";
    var queuedAt = r.pushQueuedAt
      ? '<div><strong>Queued:</strong> ' + formatDateTime(r.pushQueuedAt) + '</div>'
      : "";
    var attempts = typeof r.pushAttempts === "number"
      ? '<div><strong>Attempts:</strong> ' + r.pushAttempts + '</div>'
      : "";
    var lastError = r.pushError
      ? '<div style="margin-top:6px;padding:6px 8px;background:var(--color-bg-subtle, rgba(0,0,0,0.04));border-radius:4px;font-family:var(--font-mono, monospace);font-size:0.78rem">'
        + escapeHtml(r.pushError) + '</div>'
      : "";
    var isPermanent = r.pushStatus === "failed_permanent";
    var statusBadge = isPermanent
      ? '<span class="badge" style="background:var(--color-danger);color:#fff">Push failed</span>'
      : '<span class="badge" style="background:var(--color-warning, #ffc107);color:#000">Queued for push</span>';
    var borderColor = isPermanent ? "var(--color-danger)" : "var(--color-warning, #ffc107)";
    var labelName = (r.hostname || ip).replace(/"/g, "&quot;");
    var actions =
      '<button class="btn btn-sm btn-secondary" data-pq-action="retry" data-pq-id="' + escapeHtml(r.id) + '" data-pq-name="' + escapeHtml(labelName) + '" title="Retry pushing this reservation to the FortiGate now (bypasses the readiness gate)">Retry</button>' +
      ' <button class="btn btn-sm btn-danger" data-pq-action="free" data-pq-id="' + escapeHtml(r.id) + '" data-pq-name="' + escapeHtml(labelName) + '" title="Release this reservation entirely">Free</button>';
    return '<div class="conflict-card" style="border-left:4px solid ' + borderColor + '">' +
      '<div class="conflict-card-header">' +
        '<div>' +
          '<div style="font-weight:600">' + escapeHtml(ip) + ' &mdash; ' + escapeHtml(hostname) + '</div>' +
          '<div style="color:var(--color-text-tertiary);font-size:0.82rem">' + subnet + '</div>' +
        '</div>' +
        statusBadge +
      '</div>' +
      '<div class="conflict-card-body" style="font-size:0.85rem;line-height:1.6">' +
        '<div><strong>MAC:</strong> ' + escapeHtml(mac) + '</div>' +
        device +
        integration +
        queuedAt +
        attempts +
        lastError +
      '</div>' +
      '<div class="conflict-card-actions">' + actions + '</div>' +
    '</div>';
  }
})();

/* ─── PDF Export ──────────────────────────────────────────────────────────── */

(function () {
  var menu = document.getElementById("export-menu");
  var btn  = document.getElementById("btn-export");
  if (!btn || !menu) return;

  btn.addEventListener("click", function (e) {
    e.stopPropagation();
    menu.classList.toggle("open");
  });
  document.addEventListener("click", function () { menu.classList.remove("open"); });
  menu.addEventListener("click", function (e) { e.stopPropagation(); });

  menu.querySelectorAll("button[data-export]").forEach(function (item) {
    item.addEventListener("click", async function () {
      menu.classList.remove("open");
      await handleEventExport(this.getAttribute("data-export"), this.getAttribute("data-fmt"));
    });
  });
})();

// Pulled by the "Export → All filtered results" path so the exported set
// honors whatever the operator has selected on the table headers. Reads
// TableSF state via the same translation _buildEventsQuery uses; mirrors
// the multi-value-CSV / <field>Op-aware shape the route accepts.
function _getEventFilters() {
  var sf = _eventsSF;
  if (!sf) return {};
  var filters = sf._filters || {};
  var out = {};
  if (Array.isArray(filters.level) && filters.level.length) {
    out.level = filters.level.join(",");
  }
  if (Array.isArray(filters.resourceType) && filters.resourceType.length) {
    out.resourceType = filters.resourceType.join(",");
  }
  function pushText(field, raw) {
    if (raw == null) return;
    if (typeof raw === "string") {
      var v = raw.trim();
      if (v) out[field] = v;
    } else if (typeof raw === "object") {
      if (raw.op === "empty") out[field + "Op"] = "empty";
      else if (raw.op === "notempty") out[field + "Op"] = "is_not_empty";
      else if (raw.op === "not-contains") {
        var q = (raw.q || "").trim();
        if (q) { out[field] = q; out[field + "Op"] = "not_contains"; }
      }
    }
  }
  pushText("action", filters.action);
  pushText("resourceName", filters.resourceName);
  pushText("actor", filters.actor);
  pushText("message", filters.message);
  pushText("device", filters.device);
  if (_eventsScope === "mine") out.mine = "1";
  if (filters.timestamp && filters.timestamp.type === "date") {
    if (filters.timestamp.from) out.since = filters.timestamp.from + "T00:00:00";
    if (filters.timestamp.to)   out.until = filters.timestamp.to   + "T23:59:59.999";
  }
  if (sf._sortKey) {
    out.sortBy  = sf._sortKey;
    out.sortDir = sf._sortDir === "asc" ? "asc" : "desc";
  }
  return out;
}

async function handleEventExport(mode, fmt) {
  var events, label, ok;

  if (mode === "page") {
    events = _eventsCurrentPage;
    var pageNum = Math.floor(_eventsCurrentOffset / _eventsPageSize) + 1;
    label = "page " + pageNum;
  } else if (mode === "filtered") {
    var total = _eventsCurrentTotal;
    label = total + " filtered events";
    if (total > 100) {
      ok = await showConfirm("This will export " + total + " events. Continue?");
      if (!ok) return;
    }
  } else if (mode === "all") {
    ok = await showConfirm("Export the entire event log? This may take a moment.");
    if (!ok) return;
  }

  await trackedPdfExport("Exporting events " + fmt.toUpperCase(), async function (signal) {
    // GET /events caps limit at 200 (the Zod schema REJECTS larger values
    // rather than clamping), so multi-page exports fetch in 200-row chunks
    // up to a 10k export ceiling.
    async function fetchAllPages(baseParams) {
      var out = [];
      var offset = 0;
      var total = Infinity;
      while (offset < total && out.length < 10000) {
        var q = Object.assign({}, baseParams, { limit: 200, offset: offset });
        var data = await request("GET", "/events" + toQuery(q), undefined, signal);
        if (signal.aborted) return out;
        var chunk = (data && data.events) || [];
        out = out.concat(chunk);
        total = (data && data.total) || out.length;
        if (chunk.length === 0) break;
        offset += chunk.length;
      }
      return out;
    }
    if (mode === "filtered") {
      events = await fetchAllPages(_getEventFilters());
      label = events.length + " filtered events";
    } else if (mode === "all") {
      events = await fetchAllPages({});
      label = "all " + events.length + " events";
    }
    if (signal.aborted) return;
    if (!events || events.length === 0) { showToast("No events to export", "error"); return; }
    if (fmt === "csv") generateEventCsv(events);
    else generateEventPdf(events, label);
  });
}

function generateEventPdf(events, label) {
  if (!window.jspdf || !window.jspdf.jsPDF) {
    throw new Error("PDF library not loaded. Check your internet connection and reload the page.");
  }
  var jsPDF = window.jspdf.jsPDF;
  var doc = new jsPDF({ orientation: "landscape", unit: "pt", format: "letter" });

  var now = new Date();
  var timestamp = now.toLocaleDateString(undefined, timeZoneOpts()) + " " + now.toLocaleTimeString(undefined, timeZoneOpts());

  doc.setFontSize(16);
  doc.setTextColor(40, 40, 40);
  doc.text((_branding ? _branding.appName : "Polaris") + " \u2014 Event Log", 40, 36);
  doc.setFontSize(9);
  doc.setTextColor(120, 120, 120);
  doc.text("Generated: " + timestamp + "  |  Scope: " + label + "  |  Count: " + events.length, 40, 52);

  var head = [["Timestamp", "Level", "Action", "Resource", "Message", "User"]];
  var body = events.map(function (ev) {
    var ts = new Date(ev.timestamp);
    var timeStr = formatShortDateTime(ts);
    var resource = ev.resourceType || "-";
    if (ev.resourceName) resource += " (" + ev.resourceName + ")";
    return [
      timeStr,
      (ev.level || "info").toUpperCase(),
      ev.action || "-",
      resource,
      ev.message || "-",
      ev.actor || "-",
    ];
  });

  doc.autoTable({
    startY: 64,
    head: head,
    body: body,
    theme: "grid",
    styles: { fontSize: 7.5, cellPadding: 4, overflow: "linebreak" },
    headStyles: { fillColor: [30, 30, 54], textColor: [230, 230, 230], fontStyle: "bold" },
    alternateRowStyles: { fillColor: [245, 245, 250] },
    margin: { left: 40, right: 40 },
    columnStyles: {
      0: { cellWidth: 100 },
      1: { cellWidth: 42 },
      2: { cellWidth: 90 },
      3: { cellWidth: 80 },
      5: { cellWidth: 60 },
    },
    didDrawPage: function (data) {
      var pageNum = doc.internal.getNumberOfPages();
      doc.setFontSize(8);
      doc.setTextColor(150, 150, 150);
      doc.text(
        "Page " + data.pageNumber + " of " + pageNum + "  |  " + (_branding ? _branding.appName : "Polaris") + " Event Log",
        doc.internal.pageSize.getWidth() / 2,
        doc.internal.pageSize.getHeight() - 20,
        { align: "center" }
      );
    },
  });

  var filename = "polaris-events-" + now.toISOString().slice(0, 10) + ".pdf";
  doc.save(filename);
  showToast("Exported " + events.length + " events to " + filename);
}

function showEventDetail(ev) {
  var changes = ev.details && ev.details.changes ? ev.details.changes : {};
  var keys = Object.keys(changes);
  if (!keys.length) return;

  var rows = keys.map(function (field) {
    var c = changes[field];
    var from = c.from === null || c.from === "" ? '<span style="color:var(--color-text-tertiary);font-style:italic">empty</span>' : escapeHtml(formatDetailValue(c.from));
    var to = c.to === null || c.to === "" ? '<span style="color:var(--color-text-tertiary);font-style:italic">empty</span>' : escapeHtml(formatDetailValue(c.to));
    return '<tr>' +
      '<td style="font-weight:500;white-space:nowrap">' + escapeHtml(formatFieldName(field)) + '</td>' +
      '<td style="color:var(--color-danger)">' + from + '</td>' +
      '<td style="color:var(--color-success)">' + to + '</td>' +
      '</tr>';
  }).join("");

  var ts = new Date(ev.timestamp);
  var timeStr = formatDateTime(ts);

  var body =
    '<div style="margin-bottom:1rem;font-size:0.85rem;color:var(--color-text-secondary)">' +
      '<span style="font-family:var(--font-mono)">' + escapeHtml(ev.action) + '</span> by <strong>' + escapeHtml(ev.actor || "unknown") + '</strong> at ' + escapeHtml(timeStr) +
    '</div>' +
    '<table style="width:100%">' +
      '<thead><tr>' +
        '<th style="width:120px">Field</th>' +
        '<th>Before</th>' +
        '<th>After</th>' +
      '</tr></thead>' +
      '<tbody>' + rows + '</tbody>' +
    '</table>';

  var title = "Change Detail" + (ev.resourceName ? " — " + ev.resourceName : "");
  openModal(title, body, '<button class="btn btn-secondary" onclick="closeModal()">Close</button>');
}

function formatFieldName(field) {
  return field.replace(/([A-Z])/g, " $1").replace(/^./, function (c) { return c.toUpperCase(); });
}

function formatDetailValue(val) {
  if (Array.isArray(val)) return val.join(", ") || "none";
  if (val instanceof Object) return JSON.stringify(val);
  return String(val);
}

function generateEventCsv(events) {
  var headers = ["Timestamp", "Level", "Action", "Resource Type", "Resource Name", "Message", "User"];
  var rows = events.map(function (ev) {
    var ts = new Date(ev.timestamp);
    var timeStr = formatDateTime(ts);
    return [
      timeStr, (ev.level || "info").toUpperCase(), ev.action || "",
      ev.resourceType || "", ev.resourceName || "", ev.message || "", ev.actor || "",
    ];
  });
  var filename = "polaris-events-" + new Date().toISOString().slice(0, 10) + ".csv";
  downloadCsv(headers, rows, filename);
  showToast("Exported " + events.length + " events to " + filename);
}

// ─── Events | Calendar tabs ─────────────────────────────────────────────────
//
// The Calendar tab is the operations calendar (public/js/ops-calendar.js):
// maintenance windows, reboots and firmware upgrades, booked and past. It is
// mounted on first open, and #calendar opens on it (the Maintenance modal's
// Schedules tab links here). A click opens the thing itself through the asset
// panel bundle, loaded on demand: a maintenance window in the Maintenance
// modal, a reboot or firmware item in its asset's own dialog. An empty day
// schedules a maintenance window, for a caller who may write one.
(function () {
  var tabs = document.getElementById("ev-tabs");
  if (!tabs) return;
  var mounted = false;

  function onItem(item) {
    if (item.kind === "maintenance") {
      PolarisPanels.ensure("asset").then(function () {
        window.openMaintenanceModal({ scheduleId: item.raw.scheduleId });
      }, function () { showToast("Could not open the Maintenance dialog", "error"); });
      return;
    }
    var o = item.raw;
    PolarisPanels.openAsset(o.assetId, {
      openBooking: { kind: item.kind, scheduleId: o.scheduleId, runId: o.runId, status: o.status, groupId: o.groupId || null },
    });
  }

  function onDay(day, hour) {
    PolarisPanels.ensure("asset").then(function () {
      window.openMaintenanceModal({ newOnDay: { day: day, hour: hour } });
    }, function () { showToast("Could not open the Maintenance dialog", "error"); });
  }

  function show(key) {
    tabs.querySelectorAll(".page-tab").forEach(function (b) { b.classList.toggle("active", b.getAttribute("data-tab") === key); });
    ["log", "calendar"].forEach(function (k) {
      var panel = document.getElementById("ev-tab-" + k);
      if (panel) panel.classList.toggle("active", k === key);
    });
    // Export, Conflicts and Alerts are about the log.
    var exp = document.getElementById("btn-export");
    if (exp && exp.parentNode) exp.parentNode.style.display = key === "log" ? "" : "none";
    if (key === "calendar") {
      if (!mounted) {
        mounted = true;
        // The role is not known until the session read lands (a #calendar
        // page load gets here first); creating from a day needs write.
        userReady.then(function () {
          window.PolarisOpsCalendar.mount(document.getElementById("ops-calendar-host"), {
            onItem: onItem,
            onDay: permAtLeast("maintenanceManagement", "write") ? onDay : null,
          });
        });
      } else {
        window.PolarisOpsCalendar.refresh();
      }
    }
    var want = key === "calendar" ? "#calendar" : "";
    if ((location.hash || "") !== want && history.replaceState) history.replaceState(null, "", location.pathname + location.search + want);
  }

  tabs.addEventListener("click", function (e) {
    var b = e.target.closest ? e.target.closest(".page-tab") : null;
    if (b) show(b.getAttribute("data-tab"));
  });
  // A booking changed anywhere on this page (the asset dialog a calendar
  // click opened): re-read what the calendar shows.
  window.addEventListener("polaris:bookings-changed", function () {
    if (mounted) window.PolarisOpsCalendar.refresh();
  });
  if (location.hash === "#calendar") show("calendar");
  // A link to #calendar from this same page is a hash change, not a load.
  window.addEventListener("hashchange", function () {
    show(location.hash === "#calendar" ? "calendar" : "log");
  });
})();
