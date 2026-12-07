/**
 * public/js/widgets/index.js — Dashboard widget registry + small shared helpers.
 *
 * Each widget module self-registers via PolarisWidgets.register({...}). The
 * dashboard orchestrator (public/js/dashboard.js) reads getAll() for the
 * library catalog and getByType(type) for instance rendering on the canvas.
 *
 * Widget module shape:
 *   {
 *     type:            string                              // stable id, used in saved layouts
 *     label:           string                              // display name
 *     description:     string                              // 1-line library blurb
 *     category?:       string                              // picker Group-By bucket (default "Other")
 *     defaultSize:     { width, height }                   // grid cells (width ∈ 3|4|6|12, height ∈ 1|2)
 *     minSize?:        { width, height }                   // optional resize floor
 *     requiredPermission?: { key, level }                  // gates library visibility AND instance render
 *     fetchData?:      (config) => Promise<any>            // optional — widgets fetch their own feed/section
 *                                                          // (getNocSummary(opts, feeds) / getSummary(opts))
 *     renderInstance:  (el, config, data, ctx)             // full render
 *     renderPreview:   (el, ctx)                           // mock-data mini for library
 *     renderConfig?:   (el, config, onChange)              // gear popover
 *     defaultConfig?:  object                              // seed config on add
 *     onMount?:        (el, ctx)                           // optional post-mount hook (timers etc.)
 *     onUnmount?:      (el, ctx)                           // cleanup hook
 *   }
 */

(function () {
  var registry = [];

  window.PolarisWidgets = {
    register: function (widget) {
      // Defensive: replace if same type re-registered (hot reload, dup includes).
      registry = registry.filter(function (w) { return w.type !== widget.type; });
      registry.push(widget);
    },
    getAll: function () { return registry.slice(); },
    getByType: function (type) {
      for (var i = 0; i < registry.length; i++) if (registry[i].type === type) return registry[i];
      return null;
    },
    // Filter to widgets the current user is allowed to see. Uses the
    // permAtLeast() helper exposed by app.js.
    getAllowed: function () {
      return registry.filter(function (w) {
        if (!w.requiredPermission) return true;
        if (typeof permAtLeast !== "function") return true;
        return permAtLeast(w.requiredPermission.key, w.requiredPermission.level || "read");
      });
    },
  };

  // The built-in asset types, in display order. A widget's asset-type filter is
  // "all on" by default; only a strict subset is sent to the server (so
  // operator-added custom types always show through). MUST stay in lockstep
  // with BUILT_IN_ASSET_TYPES in src/utils/assetTypes.ts — the server derives
  // the HIDDEN set as (its built-ins − the ones we send), so a name this list
  // lacks is a type the operator can never filter on.
  window.PolarisWidgets.BUILTIN_ASSET_TYPES = [
    "server", "switch", "router", "firewall", "workstation", "printer", "access_point", "other",
    "hypervisor",         // vCenter (migration 20260709000000)
    "kubernetes_cluster", // Azure Arc connected clusters (migration 20260807020000)
    "container",          // Unraid containers / TrueNAS Apps (migration 20261007000000)
    "storage",            // Cohesity / Pure Storage (migration 20261205100000)
  ];

  // The eight types that existed before the registry grew. A stored widget
  // config predates a new built-in if it names every one of these and nothing
  // else — see effectiveAssetTypes below.
  var LEGACY_ASSET_TYPES = [
    "server", "switch", "router", "firewall", "workstation", "printer", "access_point", "other",
  ];

  // Read a stored `config.assetTypes` in TODAY's terms.
  //
  // The filter is stored as the ENABLED list, so a config saved before a built-in
  // existed simply doesn't mention it — indistinguishable, by shape alone, from
  // an operator who just switched it off. We resolve that in favor of showing
  // the data: a list carrying ALL EIGHT legacy types is "everything was on when
  // this was saved", so it widens to every built-in and the caller's all-on test
  // then suppresses the param entirely. Without this, adding a built-in would
  // silently hide it in every widget whose config was already all-on — the
  // list would go from 8-of-8 (unfiltered) to 8-of-10 (a strict subset), and
  // the server would start excluding the two it never heard about.
  //
  // Known limit: an operator who unchecks ONLY the newer types, leaving all
  // eight legacy ones on, saves a list this reads as all-on and widens back.
  // Anything else — any narrower pick — is passed through untouched.
  function effectiveAssetTypes(list) {
    if (!Array.isArray(list)) return null;
    var all = window.PolarisWidgets.BUILTIN_ASSET_TYPES;
    for (var i = 0; i < LEGACY_ASSET_TYPES.length; i++) {
      if (list.indexOf(LEGACY_ASSET_TYPES[i]) === -1) return list;
    }
    return all.slice();
  }
  window.PolarisWidgets.effectiveAssetTypes = effectiveAssetTypes;

  // The types a config wants HIDDEN, which is what the server is actually told.
  // Two stored shapes, unioned:
  //
  //   • `assetTypesOff` — what the grid writes today: the UNCHECKED names,
  //     built-in or custom. Naming the hidden set is what lets a custom type be
  //     switched off at all, and it means a type added to the registry later
  //     isn't in any existing config's list, so it shows until an operator says
  //     otherwise — the same "new types stay visible" property the widening
  //     rule below buys for the legacy shape, without the guesswork. It also
  //     retires that rule's known limit: unchecking ONLY the newer built-ins is
  //     now stored as a hidden list and survives, where before it read as
  //     all-on and widened back.
  //   • `assetTypes` — the LEGACY enabled list (built-ins only), from a config
  //     saved before the grid learned the registry. Hidden is
  //     (built-ins − effectiveAssetTypes(list)), so an all-on legacy config
  //     stays unfiltered.
  //
  // Returns [] when nothing is hidden — callers then send no param at all.
  function hiddenAssetTypes(config) {
    config = config || {};
    var out = [];
    var add = function (t) { if (t && out.indexOf(t) === -1) out.push(t); };
    if (Array.isArray(config.assetTypesOff)) config.assetTypesOff.forEach(add);
    var enabled = effectiveAssetTypes(config.assetTypes);
    if (enabled && enabled.length > 0) {
      window.PolarisWidgets.BUILTIN_ASSET_TYPES.forEach(function (t) {
        if (enabled.indexOf(t) === -1) add(t);
      });
    }
    return out;
  }
  window.PolarisWidgets.hiddenAssetTypes = hiddenAssetTypes;

  // Widget refresh cadence, by how fast the underlying thing actually moves:
  //   fast   — in-flight progress (a running discovery)
  //   normal — outage state (down assets/interfaces, active alerts)
  //   slow   — ranked metrics, forecasts, maps, history
  // NOTE: NOC_TTL_MS is 15000, so `fast` refetches faster than the shared memo
  // TTL and gets cached data two ticks out of three. That is tolerable for a
  // progress readout; do not copy the pattern to a widget that needs fresh data.
  window.PolarisWidgets.REFRESH = { fast: 10000, normal: 30000, slow: 60000 };

  // A widget's refresh loop: EVERY periodic data read in a widget goes through
  // this, never a bare setInterval (CQ-F040). A hidden tab (another browser
  // tab, a minimised window, a wallboard screen that went to sleep) skips its
  // ticks — 31 widgets polling on 30 s / 60 s whether or not anyone was looking
  // was server load for nothing. Coming back refreshes at once only when a tick
  // was actually skipped, so a quick tab switch does not fire every widget on
  // the dashboard together. The timer and the visibility listener are both
  // released through ctx.onUnmount; the returned function stops it early.
  // app.js keeps its own pollVisible for the sidebar pollers: most pages that
  // load app.js never load this file, and /dash loads this one without app.js.
  window.PolarisWidgets.pollVisible = function (ctx, fn, ms) {
    var missed = false;
    var stopped = false;
    var timer = setInterval(function () {
      if (document.hidden) { missed = true; return; }
      fn();
    }, ms);
    function onVisibility() {
      if (document.hidden || !missed) return;
      missed = false;
      fn();
    }
    document.addEventListener("visibilitychange", onVisibility);
    function stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    }
    if (ctx && typeof ctx.onUnmount === "function") ctx.onUnmount(stop);
    return stop;
  };

  // Shared NOC-summary accessor. Each widget fetches ONLY its own feed(s)
  // (?feeds=topCpu) so it renders as soon as its data exists instead of
  // gating on the slowest feed in a monolithic payload. Results are memoized
  // for a short TTL keyed by (feeds, filter, limit) with in-flight dedupe, so
  // two widgets sharing a feed + filter still make one fetch. The server adds
  // its own short per-feed cache on top, so extra requests from many widgets /
  // tabs / kiosk walls stay cheap. Pass the opts object from
  // PolarisWidgets.nocFilterOpts(config); omit it for the unfiltered payload.
  var _nocCache = {}; // key -> { at, data, inflight }
  var NOC_TTL_MS = 15000;

  // Translate a widget config into a stable query string for /noc-summary.
  // The asset-type filter goes out as ?hideAssetTypes= (the switched-off
  // names) and only when something is off — all-on = omit = unfiltered.
  // regionScope "mine" expands to the caller's
  // effective region names (app.js global currentEffectiveRegions); "custom"
  // uses the widget's own picked region list (config.regions). fortigateScope
  // "custom" sends the picked FortiGate device names (config.fortigates) —
  // the per-site narrowing below regions. An empty list any way means
  // "unrestricted", so no param is sent.
  function nocQueryString(opts) {
    opts = opts || {};
    var parts = [];
    // One param carries the asset-type filter, and it names what to HIDE —
    // hiddenAssetTypes folds both stored shapes (the grid's `assetTypesOff`
    // and a legacy enabled `assetTypes` list) into that one set, so a config
    // that was all-on when it was saved sends nothing and the built-ins added
    // since it was written keep showing.
    var hidden = hiddenAssetTypes(opts);
    if (hidden.length > 0) {
      parts.push("hideAssetTypes=" + encodeURIComponent(hidden.slice().sort().join(",")));
    }
    var regions = null;
    if (opts.regionScope === "custom") regions = Array.isArray(opts.regions) ? opts.regions : [];
    else if (opts.regionScope === "mine") regions = (typeof currentEffectiveRegions !== "undefined" && currentEffectiveRegions) || [];
    if (regions && regions.length) parts.push("regionTags=" + encodeURIComponent(regions.slice().sort().join(",")));
    if (opts.fortigateScope === "custom" && Array.isArray(opts.fortigates) && opts.fortigates.length) {
      parts.push("fortigates=" + encodeURIComponent(opts.fortigates.slice().sort().join(",")));
    }
    // Ask the server for a larger cap only when a widget wants more than the
    // default payload holds (>100 → the 1000-row option). Numeric limits ≤100
    // are omitted so those widgets keep sharing the one default-capped payload
    // and clip client-side; only the 1000-row widgets fetch their own.
    if (opts.limit) parts.push("limit=" + encodeURIComponent(opts.limit));
    // Per-asset averaging count for the sample-averaged top-N feeds (Highest
    // Avg CPU/Memory). Only sent when it differs from the server default (10)
    // so default-config widgets keep sharing one cached payload.
    if (opts.samples) parts.push("samples=" + encodeURIComponent(opts.samples));
    // Down Assets only: ask the server to keep dependency-suppressed assets in
    // the feed. Sent only when on, so the default-config widget keeps sharing
    // the one cached payload.
    if (opts.includeDependencyDown) parts.push("includeDependencyDown=1");
    return parts.join("&");
  }

  // Drop every memoized /noc-summary answer, so the next getNocSummary really
  // goes to the server. For a widget that WRITES something the feed reports —
  // creating a maintenance schedule from the Active Maintenance widget — the
  // 15s memo is otherwise between the act and its result, and the operator
  // watches the thing they just made fail to appear. The route's own 10s TTL
  // still applies, so this shortens the wait rather than removing it; a widget
  // that needs the result to STICK regardless holds a local override instead
  // (activeAlerts' acked/cleared sets).
  window.PolarisWidgets.invalidateNocSummary = function () {
    _nocCache = {};
  };

  // feeds: array of feed names the caller renders (e.g. ["topCpu"], or
  // ["downInterfaces","downIpsecTunnels"]). Omit/empty = the full payload.
  window.PolarisWidgets.getNocSummary = function (opts, feeds) {
    var qs = nocQueryString(opts);
    if (Array.isArray(feeds) && feeds.length) {
      qs = (qs ? qs + "&" : "") + "feeds=" + encodeURIComponent(feeds.slice().sort().join(","));
    }
    var key = qs || "_default";
    var now = Date.now();
    var slot = _nocCache[key];
    if (slot && slot.data && now - slot.at < NOC_TTL_MS) return Promise.resolve(slot.data);
    if (slot && slot.inflight) return slot.inflight;
    slot = _nocCache[key] = slot || { at: 0, data: null, inflight: null };
    slot.inflight = api.dashboard.nocSummary(qs)
      .then(function (data) {
        slot.at = Date.now();
        slot.data = data;
        slot.inflight = null;
        return data;
      })
      .catch(function (err) {
        slot.inflight = null;
        throw err;
      });
    return slot.inflight;
  };

  // Shared /dashboard/summary accessor for the IP-space widgets, same memo +
  // in-flight-dedupe pattern as getNocSummary. Widgets fetch only their own
  // section (?sections=blocks|recent|assetTypes) so each renders as soon as
  // its data exists — nothing depends on the dashboard orchestrator having
  // pre-fetched a shared payload. opts: { sections, sourceTypes, recentLimit }.
  var _summaryCache = {}; // key -> { at, data, inflight }
  window.PolarisWidgets.getSummary = function (opts) {
    opts = opts || {};
    var key = JSON.stringify([opts.sections || [], opts.sourceTypes || [], opts.recentLimit == null ? "" : opts.recentLimit]);
    var now = Date.now();
    var slot = _summaryCache[key];
    if (slot && slot.data && now - slot.at < NOC_TTL_MS) return Promise.resolve(slot.data);
    if (slot && slot.inflight) return slot.inflight;
    slot = _summaryCache[key] = slot || { at: 0, data: null, inflight: null };
    slot.inflight = api.dashboard.summary(opts)
      .then(function (data) {
        slot.at = Date.now();
        slot.data = data;
        slot.inflight = null;
        return data;
      })
      .catch(function (err) {
        slot.inflight = null;
        throw err;
      });
    return slot.inflight;
  };

  // Shared /map/sites accessor — same memo + in-flight-dedupe as the two
  // above. The Device Map and Site Map widgets each called api.map.sites()
  // raw on their own 60s timer, so a dashboard carrying both (or two copies
  // of one, which a wallboard commonly does) made that many independent
  // full-fleet fetches every minute. Keyed on the region list so differently
  // scoped instances still get their own answer.
  var _mapSitesCache = {}; // key -> { at, data, inflight }
  window.PolarisWidgets.getMapSites = function (regions) {
    var list = Array.isArray(regions) ? regions : (regions ? [regions] : []);
    var key = JSON.stringify(list.slice().sort());
    var now = Date.now();
    var slot = _mapSitesCache[key];
    if (slot && slot.data && now - slot.at < NOC_TTL_MS) return Promise.resolve(slot.data);
    if (slot && slot.inflight) return slot.inflight;
    slot = _mapSitesCache[key] = slot || { at: 0, data: null, inflight: null };
    slot.inflight = api.map.sites(regions)
      .then(function (data) {
        slot.at = Date.now();
        slot.data = data;
        slot.inflight = null;
        return data;
      })
      .catch(function (err) {
        slot.inflight = null;
        throw err;
      });
    return slot.inflight;
  };

  // Extract the NOC filter opts a widget should pass to getNocSummary / its
  // own fetch. Centralized so every widget reads the same config keys.
  window.PolarisWidgets.nocFilterOpts = function (config) {
    config = config || {};
    var n = window.PolarisWidgets.serverRowLimit(config.rowLimit);
    // sampleCount (Highest Avg CPU/Memory "Average over" control): sent only
    // when it deviates from the server default of 10, so default-config
    // widgets share the one cached payload. Other widgets carry no
    // sampleCount config and omit the param entirely.
    var s = parseInt(config.sampleCount, 10);
    return {
      assetTypes: config.assetTypes,
      // The grid's switched-off list (built-in or custom). Read together with
      // `assetTypes` by hiddenAssetTypes — see the two stored shapes there.
      assetTypesOff: config.assetTypesOff,
      regionScope: config.regionScope,
      regions: config.regions,
      fortigateScope: config.fortigateScope,
      fortigates: config.fortigates,
      // Only widgets wanting MORE than the default payload holds (the 1000-row
      // option) request a larger server cap; ≤100 shares the default payload.
      limit: n > 100 ? n : undefined,
      samples: s > 0 && s !== 10 ? s : undefined,
      // Only the Down Assets widget carries this key; every other widget's
      // config leaves it undefined and sends no param.
      includeDependencyDown: config.includeDependencyDown ? true : undefined,
    };
  };

  // ─── Shared row-limit control ───────────────────────────────────────────
  // Every list widget's "Row limit" dropdown uses the same numeric options
  // (5/10/20/50/100/1000). Helpers centralize option HTML, parsing, client-side
  // clipping, and the server-limit translation. 1000 is the hard ceiling — the
  // server sends at most that many rows per feed.
  window.PolarisWidgets.ROW_LIMIT_OPTIONS = [
    { value: "5", label: "5 rows" },
    { value: "10", label: "10 rows" },
    { value: "20", label: "20 rows" },
    { value: "50", label: "50 rows" },
    { value: "100", label: "100 rows" },
    { value: "1000", label: "1000 rows" },
  ];

  // Build the <option> tags for a Row-limit <select>, marking the current value.
  window.PolarisWidgets.rowLimitOptionsHTML = function (current) {
    var cur = current == null ? 10 : current;
    return window.PolarisWidgets.ROW_LIMIT_OPTIONS.map(function (o) {
      return '<option value="' + o.value + '"' + (String(cur) === o.value ? " selected" : "") + '>' + o.label + '</option>';
    }).join("");
  };

  // Parse a Row-limit <select> value into the stored config form (a number).
  window.PolarisWidgets.parseRowLimit = function (v) {
    return parseInt(v, 10);
  };

  // Clip a row array to a rowLimit config value; null/NaN = no clip.
  window.PolarisWidgets.clip = function (rows, rowLimit) {
    rows = rows || [];
    if (rowLimit == null) return rows.slice();
    var n = parseInt(rowLimit, 10);
    return isNaN(n) ? rows.slice() : rows.slice(0, n);
  };

  // Translate a rowLimit config value into a server-side row cap (the number).
  window.PolarisWidgets.serverRowLimit = function (rowLimit) {
    return parseInt(rowLimit, 10) || 0;
  };

  // Stamp (or clear) a row of pills on the widget's header title — the same
  // style the group headers use, so "[4] Down Assets (Firewall)" reads as the
  // overall total. The pills lead the title: it is a single ellipsized line, so
  // a count appended after the name is the first thing a narrow column drops —
  // and the count is the part an operator scans the wall for. `el` is the
  // widget body; resolves the shell header via closest(). No-ops outside a
  // dashboard shell (e.g. the widget library preview renders without the
  // .dashboard-widget wrapper). An empty list removes the pills. Re-call on
  // every render tick — updateConfig rewrites the title's textContent, which
  // drops them until the next render re-stamps.
  //
  // `pills` is [{ text, className, title?, toggle?, off? }]; the whole set is
  // re-rendered every call, so counts AND colors track the current data.
  //
  // A pill carrying `toggle` (a key) is drawn as a BUTTON: clicking it calls
  // opts.onToggle(key), and `off: true` draws it dimmed and struck through
  // (`aria-pressed="false"`) — the Active Alerts severity pills, which hide and
  // re-show a severity's rows. The handler is held on the host and replaced
  // every call, so the one delegated listener always reaches the latest render.
  window.PolarisWidgets.setHeaderPills = function (el, pills, opts) {
    var article = el && el.closest ? el.closest(".dashboard-widget") : null;
    var title = article ? article.querySelector(".dashboard-widget-title") : null;
    if (!title) return;
    var host = title.querySelector(".widget-header-count");
    if (!pills || !pills.length) { if (host) host.remove(); return; }
    if (!host) {
      host = document.createElement("span");
      host.className = "widget-header-count";
      host.style.marginRight = "6px";
      host.style.display = "inline-flex";
      host.style.gap = "4px";
      host.style.verticalAlign = "middle";
      host.addEventListener("click", function (ev) {
        var b = ev.target && ev.target.closest ? ev.target.closest("[data-pill-toggle]") : null;
        if (!b || !host.__polarisPillToggle) return;
        ev.preventDefault();
        ev.stopPropagation();
        host.__polarisPillToggle(b.getAttribute("data-pill-toggle"));
      });
    }
    host.__polarisPillToggle = opts && typeof opts.onToggle === "function" ? opts.onToggle : null;
    // Always re-seat at the head: a host built before this ordering (or left
    // behind by an in-place title rewrite) would otherwise keep trailing.
    if (title.firstChild !== host) title.insertBefore(host, title.firstChild);
    host.innerHTML = pills.map(function (p) {
      var cls = "widget-pill " + (p.className || "widget-pill-red");
      var tip = p.title ? ' title="' + escapeHtml(p.title) + '"' : "";
      if (p.toggle != null && host.__polarisPillToggle) {
        return '<button type="button" class="' + cls + ' widget-pill-toggle' + (p.off ? " widget-pill-off" : "") + '"' +
          ' data-pill-toggle="' + escapeHtml(String(p.toggle)) + '" aria-pressed="' + (p.off ? "false" : "true") + '"' + tip + '>' +
          escapeHtml(String(p.text)) + '</button>';
      }
      return '<span class="' + cls + '"' + tip + '>' + escapeHtml(String(p.text)) + '</span>';
    }).join("");
  };

  // Single total pill — optional `severity` colors it to the highest active
  // alert severity in the set (see countPillClass) so it agrees with the
  // per-row severity pills underneath it; omit it for the plain red count.
  window.PolarisWidgets.setHeaderCount = function (el, count, severity) {
    window.PolarisWidgets.setHeaderPills(el, !count ? [] : [{
      text: count,
      className: window.PolarisWidgets.alertSeverityPillClass(severity) || "widget-pill-red",
    }]);
  };

  // Per-severity breakdown of a row set's ACTIVE alerts, most-severe first.
  // Returns [{ severity, count }]; rows carrying no alert are excluded — the
  // caller decides whether those get a bucket of their own.
  window.PolarisWidgets.alertSeverityCounts = function (rows, severityOf) {
    var sevOf = severityOf || function (r) { return r && r.alertSeverity; };
    var counts = {};
    (rows || []).forEach(function (r) {
      var sev = sevOf(r);
      if (!sev || !window.PolarisWidgets.ALERT_SEVERITY_RANK[sev]) return;
      counts[sev] = (counts[sev] || 0) + 1;
    });
    return Object.keys(counts).map(function (sev) {
      return { severity: sev, count: counts[sev] };
    }).sort(function (a, b) {
      var d = window.PolarisWidgets.ALERT_SEVERITY_RANK[b.severity] - window.PolarisWidgets.ALERT_SEVERITY_RANK[a.severity];
      return d !== 0 ? d : a.severity.localeCompare(b.severity);
    });
  };

  // Header pills as a SEVERITY BREAKDOWN — one pill per active-alert severity
  // in the set, colored to that severity, most severe first, so the operator
  // reads "2 critical, 12 serious" off the title instead of one number colored
  // to the worst of them.
  //
  // CONVENTION (2026-08): callers pass the rows they are ABOUT TO RENDER — post
  // severity filter, post row limit / horizon / red guarantee — so the pills
  // count what is on screen at that moment. That deliberately differs from the
  // CSV export provider, which stays on the full matched set (its own menu
  // states the tier counts), and it means a row limit shrinks the pills: a
  // 10-row panel over a 40-node outage reads 10, not 40.
  //
  // opts.unalerted decides what happens to rows carrying no active alert:
  //   "neutral" (default) — a trailing grey pill counts them, so the pills
  //     still sum to the row total (Down Assets / Down Interfaces, where the
  //     total IS the headline). A set with NO alerting row at all keeps the
  //     plain red total pill rather than greying the whole count out.
  //   "omit" — dropped entirely (ranked top-N widgets, where the row count is
  //     just the operator's Row limit and a grey bucket is noise).
  // opts.severityOf overrides the feed-standard row.alertSeverity.
  //
  // CLICK-TO-HIDE (2026-12): pass opts.hide — the result of
  // splitHiddenSeverities() below — and every pill becomes a button that hides
  // / shows its rows. The caller split the hidden rows out BEFORE its row
  // limit and passes only what it is rendering as `rows`; opts.hide.hidden
  // ({ key: count }) gives each hidden key its pill back, dimmed and struck
  // through, with the number it is hiding — at 0 too, since the pill is the
  // only way back. The un-alerted bucket's key is "none" (the grey pill, or the
  // red total pill when nothing in the set alerts).
  window.PolarisWidgets.setHeaderSeverityCounts = function (el, rows, opts) {
    opts = opts || {};
    rows = rows || [];
    var rank = window.PolarisWidgets.ALERT_SEVERITY_RANK;
    var counts = window.PolarisWidgets.alertSeverityCounts(rows, opts.severityOf);
    var hide = opts.hide && typeof opts.hide.onToggle === "function" ? opts.hide : null;
    var hidden = (hide && hide.hidden) || {};
    var entries = counts.map(function (c) { return { severity: c.severity, count: c.count, off: false }; });
    Object.keys(hidden).forEach(function (sev) {
      if (!rank[sev]) return;
      entries.push({ severity: sev, count: hidden[sev] || 0, off: true });
    });
    entries.sort(function (a, b) {
      var d = rank[b.severity] - rank[a.severity];
      return d !== 0 ? d : a.severity.localeCompare(b.severity);
    });
    var hint = hide ? " — click to hide" : "";
    var pills = entries.map(function (c) {
      var p = {
        text: c.count,
        className: window.PolarisWidgets.alertSeverityPillClass(c.severity) || "widget-pill-watch",
        title: c.off
          ? c.count + " " + c.severity + " hidden — click to show"
          : c.count + " with an active " + c.severity + " alert" + hint,
      };
      if (hide) { p.toggle = c.severity; p.off = c.off; }
      return p;
    });
    if (opts.unalerted !== "omit") {
      var quiet = rows.length - counts.reduce(function (n, c) { return n + c.count; }, 0);
      var quietOff = hide && Object.prototype.hasOwnProperty.call(hidden, "none");
      if (quietOff) {
        var n = hidden.none || 0;
        pills.push({ text: n, className: "widget-pill-neutral", title: n + " with no active alert hidden — click to show", toggle: "none", off: true });
      } else if (!pills.length) {
        // Nothing alerts: the plain red total, as before — a button when toggling.
        if (!hide) { window.PolarisWidgets.setHeaderCount(el, rows.length, null); return; }
        if (rows.length) pills.push({ text: rows.length, className: "widget-pill-red", title: rows.length + " with no active alert" + hint, toggle: "none", off: false });
      } else if (quiet > 0) {
        var q = { text: quiet, className: "widget-pill-neutral", title: quiet + " with no active alert" + hint };
        if (hide) { q.toggle = "none"; q.off = false; }
        pills.push(q);
      }
    }
    window.PolarisWidgets.setHeaderPills(el, pills, hide ? { onToggle: hide.onToggle } : null);
  };

  // ─── Header-pill click-to-hide state ─────────────────────────────────────
  // widget id → { key: true }, key = an alert severity or "none" (no active
  // alert). Module scope, keyed by the shell's data-id, so a gear change (which
  // remounts the instance) keeps it; a page reload resets it. A VIEW choice for
  // this screen — never written to the saved layout, so a shared dashboard or
  // the wallboard is not changed for anyone else.
  var HIDDEN_SEVERITIES = {};
  function hiddenSeverityState(el) {
    var article = el && el.closest ? el.closest(".dashboard-widget") : null;
    if (!article) return null; // library preview: plain counts
    var id = article.getAttribute("data-id");
    if (id) return HIDDEN_SEVERITIES[id] || (HIDDEN_SEVERITIES[id] = {});
    return article.__polarisHiddenSeverities || (article.__polarisHiddenSeverities = {});
  }

  // Split a widget's rows by the header pills' hide state. Call it on the
  // rows that survived the widget's own filters and sort, BEFORE the row limit
  // — so a hidden severity's rows free their places for the next one down —
  // and render / clip `shown`. opts: { severityOf, repaint() } — repaint
  // re-runs the render that made this split (the toggle calls it). Returns
  // { shown, hidden: { key: count } | null, hiddenTotal, onToggle | null }; pass
  // it as setHeaderSeverityCounts' opts.hide. Outside a dashboard shell, or
  // without repaint, nothing is hidden and the pills stay plain.
  window.PolarisWidgets.splitHiddenSeverities = function (el, rows, opts) {
    opts = opts || {};
    rows = rows || [];
    var state = hiddenSeverityState(el);
    if (!state || typeof opts.repaint !== "function") return { shown: rows, hidden: null, hiddenTotal: 0, onToggle: null };
    var rank = window.PolarisWidgets.ALERT_SEVERITY_RANK;
    var sevOf = opts.severityOf || function (r) { return r && r.alertSeverity; };
    var hidden = {};
    Object.keys(state).forEach(function (k) { if (state[k]) hidden[k] = 0; });
    var hiddenTotal = 0;
    var shown = rows.filter(function (r) {
      var s = sevOf(r);
      var key = s && rank[s] ? s : "none";
      if (!state[key]) return true;
      hidden[key]++;
      hiddenTotal++;
      return false;
    });
    return {
      shown: shown,
      hidden: hidden,
      hiddenTotal: hiddenTotal,
      onToggle: function (key) {
        if (state[key]) delete state[key]; else state[key] = true;
        opts.repaint();
      },
    };
  };

  // Empty-state text for a widget the header pills emptied, or null.
  window.PolarisWidgets.hiddenSeveritiesEmptyText = function (split, noun) {
    if (!split || !split.hiddenTotal || split.shown.length) return null;
    var n = split.hiddenTotal;
    noun = noun || "rows";
    return (n === 1 ? "The 1 " + noun.replace(/s$/, "") + " here is hidden" : "All " + n + " " + noun + " here are hidden") +
      " — click a dimmed count above to show " + (n === 1 ? "it" : "them") + " again";
  };

  // The same breakdown for a widget whose rows carry their OWN severity
  // vocabulary rather than the automation-alert ladder (Capacity Health's
  // ok/watch/amber/red reasons). Kept generic instead of teaching
  // ALERT_SEVERITY_RANK a second ladder — those two vocabularies must not blend,
  // or a capacity "red" would start ranking against an automation "critical" in
  // the minimum-severity filter and the export tiers.
  //
  // opts: { keyOf(row) → tier key, order: [most severe … least], classOf(key) →
  // widget-pill-* class, noun: "…" for the pill tooltip }. Tiers absent from the
  // set get no pill; an unknown key is ignored (same posture as the alert
  // ladder's unknown-severity drop).
  window.PolarisWidgets.setHeaderTierCounts = function (el, rows, opts) {
    opts = opts || {};
    var keyOf = opts.keyOf || function (r) { return r && r.severity; };
    var order = opts.order || [];
    var classOf = opts.classOf || function () { return "widget-pill-watch"; };
    var counts = {};
    (rows || []).forEach(function (r) {
      var k = keyOf(r);
      if (!k || order.indexOf(k) === -1) return;
      counts[k] = (counts[k] || 0) + 1;
    });
    window.PolarisWidgets.setHeaderPills(el, order.filter(function (k) { return counts[k]; }).map(function (k) {
      return {
        text: counts[k],
        className: classOf(k),
        title: counts[k] + " " + (opts.noun ? opts.noun + " " : "") + "at " + k,
      };
    }));
  };

  // ─── Severity-tier CSV export (widget header ⤓ button) ───────────────────
  // Client-side mirror of the server's ALERT_SEVERITY_RANK in
  // nocDashboardService.ts — the automation-alert ladder, with the audit-Event
  // levels folded in at their pill-equivalent ranks (info = informational,
  // error = critical), matching ALERT_SEV_PILL below.
  window.PolarisWidgets.ALERT_SEVERITY_RANK = {
    notice: 1, informational: 2, info: 2, warning: 3, serious: 4, error: 5, critical: 5,
  };

  // The severity ladder as operator-facing tiers, least→most severe. ONE list
  // feeds both the CSV-export menu and the gear popover's "Minimum severity"
  // display filter, so the two can never disagree about what "Serious and up"
  // means. `all` (rank 0) is the no-filter tier — every other tier requires a
  // row to carry an active alert at least that severe.
  window.PolarisWidgets.SEVERITY_TIERS = [
    { key: "all", label: "All rows", minRank: 0 },
    { key: "notice", label: "Notice and up", minRank: 1 },
    { key: "informational", label: "Informational and up", minRank: 2 },
    { key: "warning", label: "Warning and up", minRank: 3 },
    { key: "serious", label: "Serious and up", minRank: 4 },
    { key: "critical", label: "Critical only", minRank: 5 },
  ];

  function tierByKey(key) {
    var tiers = window.PolarisWidgets.SEVERITY_TIERS;
    for (var i = 0; i < tiers.length; i++) if (tiers[i].key === key) return tiers[i];
    return tiers[0];
  }

  // Export menu keeps its four historical tiers, in most-severe-first order.
  var EXPORT_TIERS = ["all", "critical", "serious", "warning"].map(tierByKey);

  // ─── Shared minimum-severity display filter ──────────────────────────────
  // `config.minSeverity` holds a SEVERITY_TIERS key ("all" = unset = show
  // everything). Every widget whose feed attaches an active-alert severity
  // (Down Assets, Down Interfaces, the top-N metric widgets, Storage Forecast)
  // renders the control via renderMinSeverityConfig and filters through
  // filterByMinSeverity. Filtering happens on the FETCHED set — before the row
  // limit, the red-guarantee pass, the header count and the CSV export — so
  // every number the widget shows agrees with what's on screen.
  //
  // Filtering client-side is safe because every one of those feeds is sorted
  // severity-first SERVER-side (severityFirst in nocDashboardService), so the
  // rows that qualify are the ones that survive the server's row cap.
  //
  // Note the semantics an operator gets above "All rows": a row with no active
  // alert ranks 0, so any real minimum hides un-alerted rows entirely. That's
  // the point of the control (a down-assets panel narrowed to what's actually
  // alerting), and the popover hint says so.
  window.PolarisWidgets.minSeverityRank = function (config) {
    if (!config || !config.minSeverity || config.minSeverity === "all") return 0;
    return tierByKey(config.minSeverity).minRank;
  };

  // rows → rows at/above the configured tier. severityOf defaults to the
  // feed-standard row.alertSeverity; the Active Alerts widget passes its own
  // (audit-Event level). Always returns a new array; no-ops at tier "all".
  window.PolarisWidgets.filterByMinSeverity = function (rows, config, severityOf) {
    rows = rows || [];
    var min = window.PolarisWidgets.minSeverityRank(config);
    if (!min) return rows.slice();
    var sevOf = severityOf || function (r) { return r.alertSeverity; };
    return rows.filter(function (r) {
      return (window.PolarisWidgets.ALERT_SEVERITY_RANK[sevOf(r)] || 0) >= min;
    });
  };

  // Inverse of minSeverityRank: the tier key a numeric rank floor maps to
  // (largest tier at/below the rank). Used to render pre-existing configs that
  // stored severity some other way — the Active Alerts widget's legacy
  // `severities` checkbox array folds into a tier through this.
  window.PolarisWidgets.severityTierForRank = function (rank) {
    var tiers = window.PolarisWidgets.SEVERITY_TIERS;
    var key = tiers[0].key;
    for (var i = 0; i < tiers.length; i++) if (tiers[i].minRank <= (rank || 0)) key = tiers[i].key;
    return key;
  };

  // Empty-state text for a widget emptied BY the severity filter — so the
  // operator reads "nothing at this severity" instead of "nothing is wrong".
  // Returns null at tier "all" (caller keeps its own empty text).
  window.PolarisWidgets.minSeverityEmptyText = function (config) {
    if (!window.PolarisWidgets.minSeverityRank(config)) return null;
    // Every tier key past "all" IS the severity name, so one phrasing covers
    // the whole ladder (critical being the top makes "or above" a no-op there).
    return "No rows at or above " + tierByKey(config.minSeverity).key + " severity";
  };

  // The active tier's operator-facing label ("Warning and up"), or null at tier
  // "all". Widget HEADERS append it so a severity-narrowed widget says what it
  // is now showing — a top-N metric widget filtered to alerting rows is no
  // longer "the highest N in the fleet", it's "the alerting ones, ranked".
  window.PolarisWidgets.severityTierLabel = function (config) {
    if (!window.PolarisWidgets.minSeverityRank(config)) return null;
    return tierByKey(config.minSeverity).label;
  };

  window.PolarisWidgets.minSeverityOptionsHTML = function (current) {
    var cur = current || "all";
    return window.PolarisWidgets.SEVERITY_TIERS.map(function (t) {
      return '<option value="' + t.key + '"' + (cur === t.key ? " selected" : "") + '>' + escapeHtml(t.label) + '</option>';
    }).join("");
  };

  // Append the "Minimum severity" control to a gear popover. Call it after the
  // widget's own controls and before renderNocFilterConfig, so the popover reads
  // widget-specific → severity → scope. `hint` overrides the default note.
  window.PolarisWidgets.renderMinSeverityConfig = function (el, config, onChange, hint) {
    config = config || {};
    var cur = config.minSeverity || "all";
    el.insertAdjacentHTML("beforeend", ''
      + '<label>Minimum severity</label>'
      + '<select data-minsev>' + window.PolarisWidgets.minSeverityOptionsHTML(cur) + '</select>'
      + '<p class="widget-config-hint" data-minsev-hint' + (cur === "all" ? ' style="display:none"' : '') + '>'
      + escapeHtml(hint || "Only rows with an active alert at or above this severity are shown.")
      + '</p>');
    var sel = el.querySelector("[data-minsev]");
    var note = el.querySelector("[data-minsev-hint]");
    if (!sel) return;
    sel.addEventListener("change", function () {
      if (note) note.style.display = sel.value === "all" ? "none" : "";
      onChange("minSeverity", sel.value);
    });
  };

  // downloadCsv is canonical in api.js (loaded on every surface incl. the
  // Dash wallboard) since the 2026-08 audit — the fallback copy is gone.
  function csvDownload(headers, rows, filename) {
    downloadCsv(headers, rows, filename);
  }

  // ─── Widget-header menus (export tiers, sort order) ─────────────────────
  // ONE dismiss / scroll / toggle implementation for every small anchored menu
  // a header button opens. The chrome class stays `.widget-export-menu` even
  // for the sort menu: the published design system's pages name it, and
  // renaming it would rename a documented class for no gain — the second class
  // says what the menu actually is.
  function closeHeaderMenu() {
    var m = document.querySelector(".widget-export-menu");
    if (m) m.remove();
    document.removeEventListener("click", headerMenuDismiss, true);
    document.removeEventListener("keydown", headerMenuKey, true);
    document.removeEventListener("scroll", headerMenuScroll, true);
  }
  // Page scroll detaches the fixed-position menu from its button — close it.
  // Scrolls INSIDE a widget body are ignored: the NOC auto-scroll creeps
  // overflowing widget bodies continuously and must not dismiss the menu.
  function headerMenuScroll(ev) {
    var t = ev.target;
    if (t && t.closest && t.closest(".dashboard-widget-body")) return;
    closeHeaderMenu();
  }
  // Outside-click dismiss ignores the header buttons themselves so a click on
  // the owning button toggles (its own handler closes) instead of close+reopen.
  function headerMenuDismiss(ev) {
    var t = ev.target;
    if (t && t.closest && (t.closest(".widget-export-menu") || t.closest(".widget-header-menu-btn"))) return;
    closeHeaderMenu();
  }
  function headerMenuKey(ev) { if (ev.key === "Escape") closeHeaderMenu(); }

  // spec: { className, title, items: [{ label, note?, disabled?, checked?, onPick }] }
  // A second click on the owning button closes instead of reopening.
  function openHeaderMenu(btn, spec) {
    var existing = document.querySelector(".widget-export-menu");
    var wasMine = existing && existing.__owner === btn;
    closeHeaderMenu();
    if (wasMine) return;
    if (!spec || !spec.items || !spec.items.length) return;

    var menu = document.createElement("div");
    menu.className = "widget-export-menu" + (spec.className ? " " + spec.className : "");
    menu.__owner = btn;
    menu.innerHTML = (spec.title ? '<div class="widget-export-menu-title">' + escapeHtml(spec.title) + '</div>' : "") +
      spec.items.map(function (it, i) {
        return '<button type="button" data-i="' + i + '"' + (it.disabled ? " disabled" : "") +
          (it.checked ? ' aria-checked="true"' : "") + '>' +
          '<span>' + escapeHtml(it.label) + '</span>' +
          (it.note == null ? "" : '<span class="widget-export-count">' + escapeHtml(String(it.note)) + '</span>') +
          '</button>';
      }).join("");
    document.body.appendChild(menu);
    var rect = btn.getBoundingClientRect();
    menu.style.top = (rect.bottom + 4) + "px";
    menu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8)) + "px";

    menu.querySelectorAll("button[data-i]").forEach(function (b) {
      b.addEventListener("click", function () {
        var it = spec.items[parseInt(b.getAttribute("data-i"), 10)];
        closeHeaderMenu();
        if (it && it.onPick) it.onPick();
      });
    });
    document.addEventListener("click", headerMenuDismiss, true);
    document.addEventListener("keydown", headerMenuKey, true);
    document.addEventListener("scroll", headerMenuScroll, true);
  }

  function openExportMenu(btn) {
    var provider = btn.__polarisExport;
    if (!provider || !provider.rows || !provider.rows.length) return;
    var sevOf = provider.severityOf || function (r) { return r.alertSeverity; };
    function rankOf(r) { return window.PolarisWidgets.ALERT_SEVERITY_RANK[sevOf(r)] || 0; }

    openHeaderMenu(btn, {
      title: "Export CSV",
      items: EXPORT_TIERS.map(function (t) {
        var rows = provider.rows.filter(function (r) { return rankOf(r) >= t.minRank; });
        return {
          label: t.label,
          note: rows.length,
          disabled: !rows.length,
          onPick: function () {
            var headers = provider.columns.map(function (c) { return c.header; }).concat(["Severity"]);
            var data = rows.map(function (r) {
              return provider.columns.map(function (c) { return c.get(r); }).concat([sevOf(r) || ""]);
            });
            var filename = "polaris-" + provider.filename +
              (t.key === "all" ? "" : "-" + t.key) + "-" +
              new Date().toISOString().slice(0, 10) + ".csv";
            csvDownload(headers, data, filename);
            if (typeof showToast === "function") {
              showToast("Exported " + rows.length + " row" + (rows.length === 1 ? "" : "s") + " to " + filename);
            }
          },
        };
      }),
    });
  }

  // Is this widget's canvas in EDIT mode? dashboard.js stamps `is-editing` on
  // the canvas whenever the operator is customizing (and clears it for a
  // published dashboard, which is never editable). The two header buttons
  // divide on it: ⇅ sort while editing, ⤓ export while viewing.
  function isEditingWidget(article) {
    return !!(article && article.closest && article.closest(".dashboard-canvas.is-editing"));
  }

  // Stamp (or remove) a CSV-export button (⤓) on the widget's header, next to
  // the title. Re-call on every render tick with the FULL fetched row set —
  // pre row-limit clip, so "Warning and up" reaches rows the visual cap hides.
  // The menu offers severity tiers (All / Critical only / Serious and up /
  // Warning and up) filtered on each row's active-alert severity.
  // provider: {
  //   columns:    [{ header, get(row) }] — a trailing "Severity" column is
  //               appended automatically from severityOf
  //   rows:       the exportable row array
  //   filename:   kebab slug for the file name; defaults from the widget's
  //               data-type (topCpu → top-cpu)
  //   severityOf: (row) => severity string; default row.alertSeverity
  // }
  // No-ops outside a dashboard shell (library preview); zero rows removes the
  // button (mirrors setHeaderCount).
  //
  // VIEW MODE ONLY. In edit mode the same slot carries the ⇅ sort button
  // (setHeaderSort): the header already holds the grip, the severity pills,
  // the height toggle, the gear and the remove ×, and the two verbs belong to
  // different moments — you configure a board while editing it and pull data
  // out of it while watching it. Both helpers run on every render tick and
  // entering/leaving edit mode re-renders every widget, so the swap is
  // automatic.
  window.PolarisWidgets.setHeaderExport = function (el, provider) {
    var article = el && el.closest ? el.closest(".dashboard-widget") : null;
    var header = article ? article.querySelector(".dashboard-widget-header") : null;
    var title = header ? header.querySelector(".dashboard-widget-title") : null;
    if (!title) return;
    var btn = header.querySelector(".widget-header-export");
    if (!provider || !provider.rows || !provider.rows.length || isEditingWidget(article)) {
      if (btn) btn.remove();
      return;
    }
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dashboard-widget-action widget-header-menu-btn widget-header-export";
      btn.title = "Export CSV…";
      btn.setAttribute("aria-label", "Export CSV");
      // The download line-icon Server Settings' backup buttons draw, at the
      // 18px the edit-mode gear uses — the ⤓ text glyph it replaced rendered
      // at text size, smaller than the edit-mode controls.
      btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
        '<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';
      title.insertAdjacentElement("afterend", btn);
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        openExportMenu(btn);
      });
    }
    if (!provider.filename) {
      provider.filename = String(article.getAttribute("data-type") || "widget")
        .replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
    }
    btn.__polarisExport = provider;
  };

  // ─── Sort order (gear-free, edit-mode header control) ───────────────────
  //
  // Every listing widget ships a hardcoded order — severity-first, then its own
  // secondary key (newest outage / highest value / soonest full). That order is
  // right for a NOC wall and wrong for several other jobs the same widget does:
  // the alert nobody has touched in three days is at the BOTTOM of a
  // severity-first feed, and a wallboard re-sorting itself every 30s is hard to
  // read at all. So the order is now the operator's, stored per widget as
  // `config.sortBy` and picked from the ⇅ header button while editing.
  //
  // IT IS NOT ONLY AN ORDER. Every one of these widgets clips to a Row limit
  // AFTER sorting, so the sort decides which rows are cut, not just where they
  // sit — which is why the menu says so and why the first option (index 0) is
  // always the widget's historical default: an existing dashboard carries no
  // `sortBy` key and must keep behaving exactly as it did.
  //
  // Comparator builders, so eleven option lists across six files can't each
  // invent their own null handling. The rule throughout: a row with NO value
  // for the sort key sinks to the bottom, in either direction — an unknown
  // timestamp is not "the oldest" and a nameless row is not "first".
  function sortTime(v) {
    if (!v) return null;
    var t = new Date(v).getTime();
    return isNaN(t) ? null : t;
  }
  function nullsLast(x, y, cmp) {
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return cmp(x, y);
  }
  window.PolarisWidgets.sortCmp = {
    /** Newest timestamp first. */
    newest: function (get) {
      return function (a, b) { return nullsLast(sortTime(get(a)), sortTime(get(b)), function (x, y) { return y - x; }); };
    },
    /** Oldest timestamp first — "longest outstanding". */
    oldest: function (get) {
      return function (a, b) { return nullsLast(sortTime(get(a)), sortTime(get(b)), function (x, y) { return x - y; }); };
    },
    /** Text A–Z, case- and digit-aware (port10 after port9). */
    text: function (get) {
      return function (a, b) {
        var x = get(a), y = get(b);
        return nullsLast(x || null, y || null, function (p, q) {
          return String(p).localeCompare(String(q), undefined, { sensitivity: "base", numeric: true });
        });
      };
    },
    /** Highest number first. */
    high: function (get) {
      return function (a, b) { return nullsLast(get(a), get(b), function (x, y) { return y - x; }); };
    },
    /** Lowest number first. */
    low: function (get) {
      return function (a, b) { return nullsLast(get(a), get(b), function (x, y) { return x - y; }); };
    },
    /** Most severe active alert first (falls back to the shared alertRank). */
    severity: function (get) {
      var rank = get || function (r) { return r && r.alertRank; };
      return function (a, b) { return (rank(b) || 0) - (rank(a) || 0); };
    },
    /** Rows matching the predicate first (used for "Unacknowledged first"). */
    flagFirst: function (pred) {
      return function (a, b) { return (pred(a) ? 0 : 1) - (pred(b) ? 0 : 1); };
    },
    /** First non-zero of the given comparators. */
    then: function () {
      var cmps = Array.prototype.slice.call(arguments);
      return function (a, b) {
        for (var i = 0; i < cmps.length; i++) {
          var d = cmps[i](a, b);
          if (d) return d;
        }
        return 0;
      };
    },
  };

  /**
   * Resolve a stored `config.sortBy` against a widget's option list. An
   * unknown key (a config written by a newer build, or an option this widget
   * dropped) falls back to options[0] — the widget's own default — rather than
   * leaving the rows in whatever order the feed happened to send.
   */
  window.PolarisWidgets.sortOption = function (options, key) {
    var list = options || [];
    for (var i = 0; i < list.length; i++) if (list[i].key === key) return list[i];
    return list[0] || null;
  };

  /**
   * Sort a row array by the config's chosen option. Array#sort is stable, so
   * ties keep the server's own order — which is what makes "Hostname A–Z" a
   * STABLE order on a wallboard rather than one that reshuffles equal rows on
   * every 30s refresh.
   */
  window.PolarisWidgets.applySort = function (rows, options, config) {
    var opt = window.PolarisWidgets.sortOption(options, config && config.sortBy);
    var out = (rows || []).slice();
    return opt && opt.cmp ? out.sort(opt.cmp) : out;
  };

  /** True when the widget is on a sort other than its default (options[0]). */
  window.PolarisWidgets.isCustomSort = function (options, config) {
    var opt = window.PolarisWidgets.sortOption(options, config && config.sortBy);
    return !!(opt && options && options.length && opt !== options[0]);
  };

  // Stamp (or remove) the ⇅ sort button on the widget's header, in the slot the
  // ⤓ export button holds while viewing. EDIT MODE ONLY — this writes the saved
  // layout, and a published dashboard or the /dash wallboard's read-only view
  // has nothing to write to. Picking an option goes through the dashboard's own
  // `setWidgetConfig`, which persists and re-renders exactly as the gear does;
  // without that seam (a library preview, an isolated harness) no button is
  // stamped at all rather than one that silently does nothing.
  //
  // spec: { options: [{ key, label }], config }
  window.PolarisWidgets.setHeaderSort = function (el, spec) {
    var article = el && el.closest ? el.closest(".dashboard-widget") : null;
    var header = article ? article.querySelector(".dashboard-widget-header") : null;
    var title = header ? header.querySelector(".dashboard-widget-title") : null;
    if (!title) return;
    var btn = header.querySelector(".widget-header-sort");
    var dash = window.PolarisDashboard;
    var id = article.getAttribute("data-id");
    var options = (spec && spec.options) || [];
    if (options.length < 2 || !isEditingWidget(article) || !id || !dash || !dash.setWidgetConfig) {
      if (btn) btn.remove();
      return;
    }
    var current = window.PolarisWidgets.sortOption(options, spec.config && spec.config.sortBy);
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dashboard-widget-action widget-header-menu-btn widget-header-sort";
      btn.textContent = "⇅";
      title.insertAdjacentElement("afterend", btn);
      btn.addEventListener("click", function (ev) {
        ev.stopPropagation();
        var s = btn.__polarisSort;
        openHeaderMenu(btn, {
          className: "widget-sort-menu",
          title: "Sort rows",
          items: s.options.map(function (o) {
            return {
              label: o.label,
              checked: o === s.current,
              onPick: function () { window.PolarisDashboard.setWidgetConfig(s.id, "sortBy", o.key); },
            };
          }),
        });
      });
    }
    // The current order is in the tooltip, not the label: the button sits in a
    // header that already ellipsizes its title, and on a narrow column an
    // order spelled out in full would push the name off the widget.
    btn.title = "Sort rows — " + current.label + " (also decides which rows the Row limit cuts)";
    btn.__polarisSort = { id: id, options: options, current: current };
  };

  // The caller's effective region names, or [] when unrestricted. Used by the
  // Status Map (which fetches /map/sites, not /noc-summary).
  window.PolarisWidgets.myRegionNames = function () {
    return ((typeof currentEffectiveRegions !== "undefined" && currentEffectiveRegions) || []).slice();
  };

  // Resolve a widget config's region scope into the region-name list its own
  // fetch should filter by: "custom" → the widget's picked regions, "mine" →
  // the caller's effective regions, else null (= unfiltered). Used by the
  // Status Map / Device Map widgets, which fetch /map/sites directly instead
  // of riding getNocSummary.
  window.PolarisWidgets.regionNamesForConfig = function (config) {
    config = config || {};
    if (config.regionScope === "custom") return Array.isArray(config.regions) ? config.regions.slice() : [];
    if (config.regionScope === "mine") return window.PolarisWidgets.myRegionNames();
    return null;
  };

  // Picker options for the shared filter config, memoized for the page
  // lifetime (retried on failure). Sourced from /dashboard/filter-options —
  // one fetch feeds both the "Selected regions" list (the distinct
  // region:<name> tags reconcileMapRegions keeps stamped on live assets) and
  // the "Selected FortiGates" list (live firewall device names). The endpoint
  // is mounted on the dash listener's API allowlist, so both pickers also
  // work on the unauthenticated /dash wallboard.
  var _filterOptionsPromise = null;
  function getFilterOptions() {
    if (_filterOptionsPromise) return _filterOptionsPromise;
    // A widget rendered without the app shell's API client (an isolated
    // harness) gets empty pickers rather than a ReferenceError.
    if (typeof api === "undefined" || !api.dashboard || !api.dashboard.filterOptions) {
      return Promise.resolve({});
    }
    _filterOptionsPromise = api.dashboard.filterOptions()
      .catch(function () { _filterOptionsPromise = null; return {}; });
    return _filterOptionsPromise;
  }
  window.PolarisWidgets.getRegionOptions = function () {
    return getFilterOptions().then(function (d) { return (d && d.regions) || []; });
  };
  window.PolarisWidgets.getFortigateOptions = function () {
    return getFilterOptions().then(function (d) { return (d && d.fortigates) || []; });
  };
  // The fleet's tags, `region:` tags excluded — the Active Alerts widget's
  // "Selected tags" picker.
  window.PolarisWidgets.getTagOptions = function () {
    return getFilterOptions().then(function (d) { return (d && d.tags) || []; });
  };
  // Every automation as {id, name, enabled, triggerType} — the alert widgets'
  // "Automations" picker. Empty for a caller without alerts:read.
  window.PolarisWidgets.getAutomationOptions = function () {
    return getFilterOptions().then(function (d) { return (d && d.automations) || []; });
  };

  // The asset-type vocabulary the gear grid offers, as [{value, label}]: every
  // built-in plus every CUSTOM type the asset-type registry carries (one the
  // fleet does not wear yet included), labelled by its registry row. Rides the SAME one-shot /dashboard/filter-options fetch
  // as the region and FortiGate pickers, so the grid costs no extra request
  // and works on the unauthenticated /dash wallboard.
  //
  // Why this exists: the grid used to be drawn from the static
  // BUILTIN_ASSET_TYPES list, so an operator-added type (network_camera, …)
  // had no checkbox — it showed in every widget's rows and could not be
  // switched off, no matter how many of them the fleet held. The static list
  // is still the seed and the fallback (a failed fetch, a logged-out page, a
  // pre-{name,label} server answering `string[]`).
  //
  // Registry labels are folded into ASSET_TYPE_LABELS by MUTATING it — the row
  // renderers (downNodes, downInterfaces) captured that object at load, so a
  // re-assignment would never reach them — and an existing key is never
  // overwritten, so the compact "AP" the widgets show survives the registry's
  // longer "Access Point".
  window.PolarisWidgets.getAssetTypeOptions = function () {
    var BUILTIN = window.PolarisWidgets.BUILTIN_ASSET_TYPES;
    var labels = window.PolarisWidgets.ASSET_TYPE_LABELS;
    var seed = function () {
      return BUILTIN.map(function (t) { return { value: t, label: labels[t] || t }; });
    };
    return getFilterOptions().then(function (d) {
      var rows = (d && d.assetTypes) || [];
      var out = [];
      var seen = {};
      rows.forEach(function (r) {
        var name = typeof r === "string" ? r : (r && r.name);
        if (!name || seen[name]) return;
        seen[name] = true;
        var label = (r && typeof r === "object" && r.label) || null;
        if (label && !Object.prototype.hasOwnProperty.call(labels, name)) labels[name] = label;
        out.push({ value: name, label: labels[name] || label || name });
      });
      // Every built-in is offered even on a fleet that owns none of that type,
      // so the grid doesn't gain and lose checkboxes as inventory changes.
      BUILTIN.forEach(function (t) {
        if (!seen[t]) { seen[t] = true; out.push({ value: t, label: labels[t] || t }); }
      });
      return out.length ? out : seed();
    }).catch(function () { return seed(); });
  };

  // Open an asset's details slide-in in place. The canonical slide-over
  // (openViewModal from assets-panel.js) is loaded statically on the Assets
  // page, prefetched when idle on the dashboard (and every other page that
  // offers it, CQ-F041), and
  // on demand everywhere else (PolarisPanels in app-panels.js, which also owns
  // the navigation fallback when its scripts can't load). Returns true when the opener was reached synchronously. opts.tab
  // names the slide-over tab to land on (openViewModal's opts.tab); the deep
  // link carries it as #view=asset:<id>&tab=<key>, which processSearchHash
  // hands back to openViewModal on the Assets page.
  window.PolarisWidgets.openAssetDetail = function (id, opts) {
    if (!id) return false;
    opts = opts || {};
    if (typeof window.openViewModal === "function") { window.openViewModal(id, opts); return true; }
    // Dash wallboard (dash.html): the asset slide-over isn't loaded and there
    // is no session — navigating would bounce the kiosk to the login page.
    // Make the click a no-op instead.
    if (window.POLARIS_DASH_LOCAL) return false;
    if (window.PolarisPanels && typeof window.PolarisPanels.openAsset === "function") {
      window.PolarisPanels.openAsset(id, opts);
      return false;
    }
    window.location.href = "/assets.html#view=asset:" + encodeURIComponent(id) +
      (opts.tab ? "&tab=" + encodeURIComponent(opts.tab) : "");
    return false;
  };

  // ── Clicking a row that carries an ALERT ──────────────────────────────────
  //
  // A row on an outage widget is a prompt to do one of two things — put your
  // name on the alert, or go look at the device. A plain click goes to the
  // device ("Open device" is the menu's primary item, which showRowMenu runs
  // on a left click); a RIGHT click is the menu, with Acknowledge on it when
  // acknowledging is meaningful: an alert nobody has yet, on a surface that
  // can show a dialog, for an operator whose role may actually acknowledge.
  //
  // Ways the Acknowledge verb is left off, and each is deliberate:
  //   • no live alert on the row      — a down device with no automation
  //                                     covering it (business rule 36's
  //                                     `passive`) has nothing to acknowledge
  //   • already acknowledged          — someone owns it; the row's own pill
  //                                     says so, and re-acknowledging is a
  //                                     no-op the server would skip
  //   • no showRowMenu / no modal     — the /dash wallboard loads neither
  //                                     app.js nor the ack modules
  //   • alerts < write                — withholding the verb beats a menu item
  //                                     that 403s (the row-menu canon: a verb
  //                                     you can't perform isn't offered).
  //                                     A COURTESY only — the route is the
  //                                     control, and the modal renders its
  //                                     refusal as a state either way
  //
  // opts: { assetId, alertId, alertAcknowledged, onAcknowledged }
  window.PolarisWidgets.openAssetRow = function (anchor, opts) {
    opts = opts || {};
    var openDevice = function () { window.PolarisWidgets.openAssetDetail(opts.assetId); };
    var canAck = typeof window.permAtLeast !== "function" || window.permAtLeast("alerts", "write");
    if (typeof window.showRowMenu !== "function") {
      openDevice();
      return false;
    }
    var items = [{ label: "Open device", primary: true, onSelect: openDevice }];
    if (opts.alertId && !opts.alertAcknowledged && canAck
        && window.PolarisAlertAckModal && window.openModal) {
      items.push({
        label: "Acknowledge alert",
        title: "Put your name on this alert without leaving the dashboard",
        onSelect: function () {
          window.PolarisAlertAckModal.open(opts.alertId, {
            onAcknowledged: opts.onAcknowledged,
            onOpenDevice: openDevice,
          });
        },
      });
    }
    window.showRowMenu(anchor, items, { label: "Alert actions" });
    return true;
  };

  // ── Clicking a row that IS an alert ───────────────────────────────────────
  //
  // openAssetRow above is for a row that is a DEVICE carrying an alert, so its
  // fallback is the device page. This one is for a row that is the ALERT —
  // Active Alerts — where the device is the optional part: an event-triggered
  // or host_metric alert has no asset at all, and before this it was rendered
  // as an inert <div> the operator could not act on from the one widget whose
  // whole job is to list the things needing action. The verbs are the asset
  // Alerts tab's, so an alert about Polaris itself or about a failed sync can
  // be acknowledged and cleared exactly where it is seen.
  //
  // Verbs are offered only where they would work — the row menu canon: a verb
  // you can't perform isn't offered, which is a COURTESY (both routes are the
  // control, and a refusal still renders as a state/toast):
  //   • Acknowledge… — `alerts:write`, and only on an unacknowledged alert
  //   • Clear        — `alertClear:write`, confirmed first (it ends the alert,
  //                    runs the automation's reset actions and stops
  //                    escalation — the same sentence the asset tab confirms
  //                    with, because it is the same act)
  //   • Open device  — only when the alert names one; first, and the PRIMARY
  //                    item, so a plain click opens the device and the right
  //                    click is the menu. A device-less grouped alert makes
  //                    its group list primary instead; a device-less alert
  //                    with neither has nothing to open, so its menu shows on
  //                    either button.
  // With no verb left to offer the click falls back to the device (today's
  // behaviour for a read-only role), and an alert with neither verb nor device
  // does nothing rather than opening an empty menu. The /dash wallboard loads
  // neither app.js nor the ack modules, so it lands in that fallback too.
  //
  // opts: { alertId, assetId, acknowledged, onChanged(kind, alertId) }
  window.PolarisWidgets.openAlertRow = function (anchor, opts) {
    opts = opts || {};
    var openDevice = function () {
      if (opts.assetId) window.PolarisWidgets.openAssetDetail(opts.assetId, { tab: "notifications" });
    };
    var at = function (level) { return typeof window.permAtLeast !== "function" || window.permAtLeast("alerts", level); };
    var dialogs = typeof window.showRowMenu === "function" && !window.POLARIS_DASH_LOCAL;
    // onChanged(kind, alertId, fresh?) — `fresh` is the re-read alert the ack
    // modal hands back (it re-reads after the write, so acknowledgedBy is the
    // server's answer and not an assumption about who clicked).
    var changed = function (kind, fresh) {
      if (typeof opts.onChanged === "function") opts.onChanged(kind, opts.alertId, fresh);
    };
    var items = [];
    if (opts.assetId) items.push({ label: "Open device", primary: true, onSelect: openDevice });
    // A GROUPED alert (business rule 75) is one row naming many problems; this
    // opens the list of them. Right after Open device, because on a grouped
    // row it is the question the click is usually asking. Reads GET
    // /alerts/:id — the same read, and the same alerts:read gate, as the
    // acknowledge dialog.
    if (dialogs && opts.alertId && opts.grouped && at("read") && typeof window.openAlertMembers === "function") {
      items.push({
        label: "Show alerts in this group",
        primary: !opts.assetId,
        title: "List the components this alert is made of — which are still affected and which have recovered",
        onSelect: function () {
          window.openAlertMembers(opts.alertId, { onOpenDevice: opts.assetId ? openDevice : undefined });
        },
      });
    }
    if (dialogs && opts.alertId && !opts.acknowledged && at("write") && window.PolarisAlertAckModal && window.openModal) {
      items.push({
        label: "Acknowledge alert",
        title: "Put your name on this alert without leaving the dashboard",
        onSelect: function () {
          window.PolarisAlertAckModal.open(opts.alertId, {
            onAcknowledged: function (fresh) { changed("acknowledged", fresh); },
            onOpenDevice: opts.assetId ? openDevice : undefined,
          });
        },
      });
    }
    if (dialogs && opts.alertId && (typeof window.permAtLeast !== "function" || window.permAtLeast("alertClear", "write")) && typeof window.showConfirm === "function") {
      items.push({
        label: "Clear alert",
        title: "End this alert — it stops escalation and runs the automation's reset actions",
        onSelect: function () { clearAlertFromRow(opts.alertId, changed); },
      });
    }
    if (!items.length) return false;
    if (typeof window.showRowMenu !== "function") { openDevice(); return false; }
    window.showRowMenu(anchor, items, { label: "Alert actions" });
    return true;
  };

  // Clear one alert, reporting what the SERVER did (the route skips rows
  // already cleared, and a success toast over a no-op is how "I clicked it and
  // nothing happened" starts) — the asset Alerts tab's contract, kept here so
  // both surfaces say the same thing about the same act.
  function clearAlertFromRow(alertId, changed) {
    window.showConfirm("Clear this alert? It stops escalation and runs the automation's reset actions. A still-true condition can raise a new alert.")
      .then(function (ok) {
        if (!ok) return;
        return api.alerts.clear([alertId]).then(function (res) {
          var n = res && typeof res.cleared === "number" ? res.cleared : 1;
          if (typeof window.showToast === "function") {
            window.showToast(n ? "Alert cleared" : "That alert was already cleared", n ? "success" : "error");
          }
          changed("cleared");
        });
      })
      .catch(function (err) {
        if (typeof window.showToast === "function") {
          window.showToast((err && err.message) || "Couldn't clear the alert", "error");
        }
      });
  }

  // ─── Filter picker modal + pill field ──────────────────────────────────
  // The gear popover's list filters (Regions, FortiGates, Asset types, Tags)
  // are each ONE field: the current pick as removable pills (× drops one
  // picked by accident), or the unfiltered state in words ("All regions").
  // Clicking the field opens openFilterPicker — a modal with the full list,
  // a search box, Select all / Clear, and Save — rather than unrolling a
  // checkbox grid inside a 260px popover, which stopped scaling at a few
  // hundred FortiGates.
  //
  // The modal is a STANDALONE stacked overlay (the showConfirm recipe), not
  // openModal: the /dash wallboard runs this file without app.js, and the
  // gear popover underneath must survive it. dashboard.js's outside-click
  // handler ignores clicks inside `.widget-filter-picker`, or picking a
  // checkbox would close the popover the modal was opened from.

  // opts: { title, scopes?: [{value,label}], scope?, options: Promise|[{value,label}],
  //         selected: string[] | (options) => string[], emptyMsg, note? }
  // `selected` as a function is resolved once the options land — for a pick
  // stored as its complement (asset types are saved as the OFF list, so a
  // custom type only the fetch knows about is ticked unless switched off).
  // Resolves { scope, values } on Save, null on Cancel / Escape.
  window.PolarisWidgets.openFilterPicker = function (opts) {
    return new Promise(function (resolve) {
      var scopes = opts.scopes || null;
      var scope = opts.scope || (scopes ? scopes[0].value : "custom");
      var picked = typeof opts.selected === "function" ? [] : (opts.selected || []).slice();
      var options = [];
      var overlay = document.createElement("div");
      overlay.className = "modal-overlay widget-filter-picker";
      overlay.style.zIndex = "1300";
      overlay.innerHTML =
        '<div class="modal" role="dialog" aria-modal="true" aria-label="' + escapeHtml(opts.title) + '" tabindex="-1">' +
          '<div class="modal-header"><h3>' + escapeHtml(opts.title) + '</h3></div>' +
          '<div class="modal-body">' +
            (scopes
              ? '<div class="wfp-scopes" role="radiogroup">' + scopes.map(function (s) {
                  return '<label class="wfp-scope"><input type="radio" name="wfp-scope" value="' + escapeHtml(s.value) + '"' +
                    (s.value === scope ? " checked" : "") + '> ' + escapeHtml(s.label) + '</label>';
                }).join("") + '</div>'
              : '') +
            '<div class="wfp-pick">' +
              '<div class="wfp-tools">' +
                '<input type="text" class="wfp-search" placeholder="Search…" aria-label="Search the list">' +
                '<button type="button" class="btn btn-secondary btn-sm" data-wfp="all">Select all</button>' +
                '<button type="button" class="btn btn-secondary btn-sm" data-wfp="none">Clear</button>' +
              '</div>' +
              '<div class="wfp-list"><p class="wfp-empty">Loading…</p></div>' +
              '<p class="wfp-count"></p>' +
            '</div>' +
            (opts.note ? '<p class="wfp-note">' + escapeHtml(opts.note) + '</p>' : '') +
          '</div>' +
          '<div class="modal-footer">' +
            '<button type="button" class="btn btn-secondary" data-wfp="cancel">Cancel</button>' +
            '<button type="button" class="btn btn-primary" data-wfp="save">Save</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(overlay);
      var dialog = overlay.querySelector(".modal");
      var pickEl = overlay.querySelector(".wfp-pick");
      var listEl = overlay.querySelector(".wfp-list");
      var searchEl = overlay.querySelector(".wfp-search");
      var countEl = overlay.querySelector(".wfp-count");
      var prevFocus = document.activeElement;
      var settled = false;

      function scopeIsCustom() { return !scopes || scope === "custom"; }
      function matches(o) {
        var q = searchEl.value.trim().toLowerCase();
        return !q || o.label.toLowerCase().indexOf(q) !== -1 || o.value.toLowerCase().indexOf(q) !== -1;
      }
      function paintCount() {
        countEl.textContent = options.length ? picked.length + " of " + options.length + " selected" : "";
      }
      function paintList() {
        var on = scopeIsCustom();
        pickEl.classList.toggle("is-disabled", !on);
        searchEl.disabled = !on;
        Array.prototype.forEach.call(pickEl.querySelectorAll("button"), function (b) { b.disabled = !on; });
        if (!options.length) {
          listEl.innerHTML = '<p class="wfp-empty">' + escapeHtml(opts.emptyMsg || "Nothing to pick from.") + '</p>';
          paintCount();
          return;
        }
        var shown = options.filter(matches);
        listEl.innerHTML = shown.length
          ? shown.map(function (o) {
              return '<label class="wfp-opt"><input type="checkbox" data-wfp-v="' + escapeHtml(o.value) + '"' +
                (picked.indexOf(o.value) !== -1 ? " checked" : "") + (on ? "" : " disabled") + '> ' +
                '<span>' + escapeHtml(o.label) + '</span></label>';
            }).join("")
          : '<p class="wfp-empty">No match.</p>';
        paintCount();
      }
      function setPicked(value, on) {
        var i = picked.indexOf(value);
        if (on && i === -1) picked.push(value);
        if (!on && i !== -1) picked.splice(i, 1);
      }
      listEl.addEventListener("change", function (e) {
        var v = e.target && e.target.getAttribute && e.target.getAttribute("data-wfp-v");
        if (v == null) return;
        setPicked(v, e.target.checked);
        paintCount();
      });
      searchEl.addEventListener("input", paintList);
      // Select all / Clear act on what the search shows, so "type 'knox',
      // Select all" picks every Knoxville gate and nothing else.
      overlay.querySelector('[data-wfp="all"]').addEventListener("click", function () {
        options.filter(matches).forEach(function (o) { setPicked(o.value, true); });
        paintList();
      });
      overlay.querySelector('[data-wfp="none"]').addEventListener("click", function () {
        options.filter(matches).forEach(function (o) { setPicked(o.value, false); });
        paintList();
      });
      Array.prototype.forEach.call(overlay.querySelectorAll('input[name="wfp-scope"]'), function (r) {
        r.addEventListener("change", function () { if (r.checked) { scope = r.value; paintList(); } });
      });

      function done(val) {
        if (settled) return;
        settled = true;
        document.removeEventListener("keydown", onKey, true);
        overlay.classList.remove("open");
        setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 200);
        if (prevFocus && typeof prevFocus.focus === "function") {
          try { prevFocus.focus(); } catch (_) { /* element gone */ }
        }
        resolve(val);
      }
      function onKey(e) {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); done(null); }
      }
      document.addEventListener("keydown", onKey, true);
      overlay.querySelector('[data-wfp="cancel"]').addEventListener("click", function () { done(null); });
      overlay.querySelector('[data-wfp="save"]').addEventListener("click", function () {
        // Keep the operator's order out of it: the pick is saved in list order.
        var order = options.map(function (o) { return o.value; });
        var values = picked.slice().sort(function (a, b) {
          var ia = order.indexOf(a), ib = order.indexOf(b);
          return (ia === -1 ? 1e9 : ia) - (ib === -1 ? 1e9 : ib);
        });
        done({ scope: scope, values: scopeIsCustom() ? values : [] });
      });

      Promise.resolve(opts.options).then(function (list) {
        options = (list || []).map(function (e) { return typeof e === "string" ? { value: e, label: e } : e; });
        if (typeof opts.selected === "function") picked = (opts.selected(options) || []).slice();
        // A saved pick the list no longer offers stays listed (and ticked) so
        // it can be unticked, rather than being silently kept or dropped.
        picked.forEach(function (v) {
          if (!options.some(function (o) { return o.value === v; })) options.push({ value: v, label: v });
        });
        paintList();
      }, function () { paintList(); });
      paintList();

      var reveal = function () {
        if (overlay.classList.contains("open")) return;
        overlay.classList.add("open");
        try { (scopeIsCustom() ? searchEl : dialog).focus(); } catch (_) { /* hidden tab */ }
      };
      if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(reveal);
      setTimeout(reveal, 50);
    });
  };

  // One filter field in the gear popover. spec: { key, label, render() →
  // { text } | { chips: [{value,label}] }, onRemove(value), onEdit() }.
  // Returns repaint(). The whole value box opens the picker; a pill's × only
  // removes that pill (it stops the click so the picker doesn't open too).
  function renderFilterField(el, spec) {
    el.insertAdjacentHTML("beforeend",
      '<label class="widget-config-label">' + escapeHtml(spec.label) + '</label>' +
      '<div class="widget-filter-field" data-filter="' + escapeHtml(spec.key) + '" role="button" tabindex="0" ' +
        'title="' + escapeHtml("Choose " + spec.label.toLowerCase() + "…") + '"></div>');
    var box = el.querySelector('.widget-filter-field[data-filter="' + spec.key + '"]');
    function repaint() {
      var v = spec.render();
      if (v.chips && v.chips.length) {
        box.innerHTML = '<span class="tag-chip-list">' + v.chips.map(function (c) {
          return '<span class="tag-chip">' + escapeHtml(c.label) +
            '<button type="button" class="tag-chip-delete" data-chip="' + escapeHtml(c.value) + '" ' +
            'aria-label="' + escapeHtml("Remove " + c.label) + '" title="Remove">×</button></span>';
        }).join("") + '</span>';
      } else {
        box.innerHTML = '<span class="widget-filter-all">' + escapeHtml(v.text || "") + '</span>';
      }
      box.insertAdjacentHTML("beforeend", '<span class="widget-filter-edit" aria-hidden="true">Edit…</span>');
    }
    box.addEventListener("click", function (e) {
      var x = e.target.closest && e.target.closest(".tag-chip-delete");
      if (x) {
        e.stopPropagation();
        spec.onRemove(x.getAttribute("data-chip"));
        repaint();
        return;
      }
      spec.onEdit();
    });
    box.addEventListener("keydown", function (e) {
      if (e.target !== box) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); spec.onEdit(); }
    });
    repaint();
    return repaint;
  }

  // Append the shared per-widget filter controls into a gear-popover container.
  // Every NOC widget gets Regions (All / My regions / Selected regions); the
  // widgets that ride the noc-summary filter (includeAssetTypes — every NOC
  // widget except the maps, which fetch /map/sites) also get FortiGates (All /
  // Selected — narrows to assets behind the picked gates, e.g. one site's
  // switches/APs) and Asset types. Each is a pill field + picker modal (see
  // above). On the unauthenticated /dash wallboard "My regions" is not offered
  // — there is no viewer identity to resolve it against (a saved "mine"
  // renders and behaves as "all" there).
  //
  // Stored shapes are unchanged: regionScope + regions, fortigateScope +
  // fortigates (the "__none__" sentinel = "(No FortiGate)"), and asset types
  // as the switched-OFF list `assetTypesOff` (what lets a custom type be
  // hidden at all) with the checked list `assetTypes` kept in step for the
  // header title and for older bundles. A "Selected" scope with nothing
  // picked is unfiltered, so removing the last pill returns the field to All.
  // onChange(key, value) is the widget's config setter. Appends, so a widget
  // can render its own controls first, then call this.
  //
  // opts (optional): { fortigates: true } offers the FortiGates field to a
  // widget that takes no asset types (the Device Map, whose gate pick decides
  // between a map and one gate's topology), with `fortigateNote` as its picker
  // note. Such a widget is offered gates only — no "(No FortiGate)" sentinel.
  window.PolarisWidgets.renderNocFilterConfig = function (el, config, onChange, includeAssetTypes, opts) {
    config = config || {};
    opts = opts || {};
    var onDash = window.POLARIS_DASH_LOCAL === true;
    var W = window.PolarisWidgets;
    // Live copy of the keys this popover edits — updateConfig replaces the
    // widget's config object, so the snapshot we closed over goes stale after
    // the first change.
    var live = {
      regionScope: config.regionScope === "custom" ? "custom"
        : (config.regionScope === "mine" && !onDash) ? "mine" : "all",
      regions: Array.isArray(config.regions) ? config.regions.slice() : [],
      fortigateScope: config.fortigateScope === "custom" ? "custom" : "all",
      fortigates: Array.isArray(config.fortigates) ? config.fortigates.slice() : [],
      assetTypesOff: hiddenAssetTypes(config),
    };
    function set(key, value) { live[key] = value; onChange(key, value); }
    // An empty "Selected" pick is unfiltered — say so by returning to All.
    function setPick(scopeKey, listKey, scope, values) {
      if (scope === "custom" && !values.length) scope = "all";
      set(listKey, scope === "custom" ? values : []);
      set(scopeKey, scope);
    }

    // ── Regions ──
    var regionScopes = [{ value: "all", label: "All regions" }];
    if (!onDash) regionScopes.push({ value: "mine", label: "My regions" });
    regionScopes.push({ value: "custom", label: "Selected regions" });
    var repaintRegions = renderFilterField(el, {
      key: "regions",
      label: "Regions",
      render: function () {
        if (live.regionScope === "mine") return { text: "My regions" };
        if (live.regionScope === "custom" && live.regions.length) {
          return { chips: live.regions.map(function (r) { return { value: r, label: r }; }) };
        }
        return { text: "All regions" };
      },
      onRemove: function (v) {
        setPick("regionScope", "regions", "custom", live.regions.filter(function (r) { return r !== v; }));
        pruneFortigates();
      },
      onEdit: function () {
        W.openFilterPicker({
          title: "Regions",
          scopes: regionScopes,
          scope: live.regionScope,
          options: W.getRegionOptions(),
          selected: live.regions,
          emptyMsg: "No regions found — draw regions on the Device Map first.",
        }).then(function (r) {
          if (!r) return;
          setPick("regionScope", "regions", r.scope, r.values);
          repaintRegions();
          pruneFortigates();
        });
      },
    });

    if (!includeAssetTypes && !opts.fortigates) return;

    // ── FortiGates ──
    // The gates on offer narrow to the widget's CURRENT region scope (a gate
    // matches when it carries any selected region's tag); no region narrowing
    // = every gate. "(No FortiGate)" (server sentinel __none__) is always
    // offered so switches/APs with no associated gate stay selectable.
    function fortigateOptions() {
      return W.getFortigateOptions().then(function (gates) {
        if (!gates.length) return [];
        var regions = null;
        if (live.regionScope === "custom") regions = live.regions;
        else if (live.regionScope === "mine" && !onDash) regions = W.myRegionNames();
        var offered = gates;
        if (regions && regions.length) {
          offered = gates.filter(function (g) {
            var rs = g.regions || [];
            for (var i = 0; i < rs.length; i++) if (regions.indexOf(rs[i]) !== -1) return true;
            return false;
          });
        }
        var gateOpts = offered.map(function (g) { return { value: g.name, label: g.name }; });
        if (!includeAssetTypes) return gateOpts;
        return [{ value: "__none__", label: "(No FortiGate)" }].concat(gateOpts);
      });
    }
    function gateLabel(v) { return v === "__none__" ? "(No FortiGate)" : v; }
    // A region change can take gates out of the offered list; drop them from
    // the pick so the saved config mirrors what the operator can see. Skipped
    // when the fetch came back empty (a failed fetch must not wipe a pick).
    function pruneFortigates() {
      if (live.fortigateScope !== "custom" || !live.fortigates.length) return;
      fortigateOptions().then(function (opts) {
        if (!opts.length) return;
        var keep = live.fortigates.filter(function (v) {
          return opts.some(function (o) { return o.value === v; });
        });
        if (keep.length === live.fortigates.length) return;
        setPick("fortigateScope", "fortigates", "custom", keep);
        repaintGates();
      });
    }
    var repaintGates = renderFilterField(el, {
      key: "fortigates",
      label: "FortiGates",
      render: function () {
        if (live.fortigateScope === "custom" && live.fortigates.length) {
          return { chips: live.fortigates.map(function (g) { return { value: g, label: gateLabel(g) }; }) };
        }
        return { text: "All FortiGates" };
      },
      onRemove: function (v) {
        setPick("fortigateScope", "fortigates", "custom", live.fortigates.filter(function (g) { return g !== v; }));
      },
      onEdit: function () {
        W.openFilterPicker({
          title: "FortiGates",
          options: fortigateOptions(),
          selected: live.fortigateScope === "custom" ? live.fortigates : [],
          emptyMsg: "No FortiGates found — run a FortiManager / FortiGate discovery first.",
          note: opts.fortigateNote || "Shows assets behind any ticked FortiGate. Nothing ticked = all FortiGates.",
        }).then(function (r) {
          if (!r) return;
          setPick("fortigateScope", "fortigates", "custom", r.values);
          repaintGates();
        });
      },
    });

    if (!includeAssetTypes) return;

    // ── Asset types ──
    // Pills are the types SHOWN, once any is switched off; all on reads "All
    // asset types". The labels start from the built-in map and pick up the
    // registry's once /dashboard/filter-options answers.
    var typeOptions = W.BUILTIN_ASSET_TYPES.map(function (t) { return { value: t, label: W.assetTypeLabel(t) }; });
    function typeLabel(t) {
      for (var i = 0; i < typeOptions.length; i++) if (typeOptions[i].value === t) return typeOptions[i].label;
      return W.assetTypeLabel(t);
    }
    function shownTypes() {
      return typeOptions.map(function (o) { return o.value; })
        .filter(function (t) { return live.assetTypesOff.indexOf(t) === -1; });
    }
    function setTypesOff(off) {
      // Every type off = nothing to show, which no one means: read it as All.
      var offered = typeOptions.map(function (o) { return o.value; });
      if (offered.every(function (t) { return off.indexOf(t) !== -1; })) off = [];
      set("assetTypesOff", off);
      // The checked list is what the header title names and what an older
      // bundle filters on — keep the two in step.
      onChange("assetTypes", shownTypes());
    }
    var repaintTypes = renderFilterField(el, {
      key: "assetTypes",
      label: "Asset types",
      render: function () {
        if (!live.assetTypesOff.length) return { text: "All asset types" };
        return { chips: shownTypes().map(function (t) { return { value: t, label: typeLabel(t) }; }) };
      },
      onRemove: function (v) {
        setTypesOff(live.assetTypesOff.concat([v]));
      },
      onEdit: function () {
        W.openFilterPicker({
          title: "Asset types",
          options: W.getAssetTypeOptions().then(function (o) { if (o && o.length) typeOptions = o; return typeOptions; }),
          selected: function () { return shownTypes(); },
          note: "Shows only the ticked types. Nothing ticked = all asset types.",
        }).then(function (r) {
          if (!r) return;
          var offered = typeOptions.map(function (o) { return o.value; });
          var off = offered.filter(function (t) { return r.values.indexOf(t) === -1; });
          // A type the list doesn't offer (switched off while it was in the
          // fleet, since gone) stays hidden rather than switching back on.
          live.assetTypesOff.forEach(function (t) { if (offered.indexOf(t) === -1 && off.indexOf(t) === -1) off.push(t); });
          if (!r.values.length) off = [];
          setTypesOff(off);
          repaintTypes();
        });
      },
    });
    W.getAssetTypeOptions().then(function (o) {
      if (o && o.length > typeOptions.length) { typeOptions = o; repaintTypes(); }
    }).catch(function () { /* keep the built-in labels */ });
  };

  // The Active Alerts widget's Tags filter (config.tagScope "custom" +
  // config.tags) — the same pill field + picker as the NOC filters above,
  // offered the fleet's tags minus region: ones (regions are their own field).
  window.PolarisWidgets.renderTagFilterConfig = function (el, config, onChange, note) {
    config = config || {};
    var live = {
      scope: config.tagScope === "custom" ? "custom" : "all",
      tags: Array.isArray(config.tags) ? config.tags.slice() : [],
    };
    function save(values) {
      live.scope = values.length ? "custom" : "all";
      live.tags = values;
      onChange("tags", values);
      onChange("tagScope", live.scope);
    }
    var repaint = renderFilterField(el, {
      key: "tags",
      label: "Tags",
      render: function () {
        if (live.scope === "custom" && live.tags.length) {
          return { chips: live.tags.map(function (t) { return { value: t, label: t }; }) };
        }
        return { text: "All tags" };
      },
      onRemove: function (v) { save(live.tags.filter(function (t) { return t !== v; })); },
      onEdit: function () {
        window.PolarisWidgets.openFilterPicker({
          title: "Tags",
          options: window.PolarisWidgets.getTagOptions(),
          selected: live.scope === "custom" ? live.tags : [],
          emptyMsg: "No tags found — tag assets on the Assets page first.",
          note: note,
        }).then(function (r) {
          if (!r) return;
          save(r.values);
          repaint();
        });
      },
    });
  };

  // The alert widgets' Automations filter (config.automationScope "custom" +
  // config.automations, rule ids) — the Tags field's pill + picker, offered the
  // automations `owns` accepts (the widget's own kind: Active Alerts lists every
  // trigger type but event, Event Alerts only event). Ids are stored, not names,
  // so renaming an automation keeps the widget narrowed to it; the chips read
  // their names off the picker list once it answers.
  window.PolarisWidgets.renderAutomationFilterConfig = function (el, config, onChange, opts) {
    config = config || {};
    opts = opts || {};
    var live = {
      scope: config.automationScope === "custom" ? "custom" : "all",
      ids: Array.isArray(config.automations) ? config.automations.slice() : [],
    };
    var names = null; // id → label, once the options arrive
    function labelOf(id) {
      if (!names) return "…";
      return names[id] || "Deleted automation";
    }
    function save(values) {
      live.scope = values.length ? "custom" : "all";
      live.ids = values;
      onChange("automations", values);
      onChange("automationScope", live.scope);
    }
    var options = window.PolarisWidgets.getAutomationOptions().then(function (list) {
      var out = list
        .filter(function (a) { return !opts.owns || opts.owns(a); })
        .map(function (a) { return { value: a.id, label: a.name + (a.enabled ? "" : " (disabled)") }; });
      // An empty answer is a failed fetch as often as an empty install, so it
      // must not relabel every saved pick "Deleted automation".
      if (list.length) {
        names = {};
        out.forEach(function (o) { names[o.value] = o.label; });
      }
      return out;
    });
    var repaint = renderFilterField(el, {
      key: "automations",
      label: "Automations",
      render: function () {
        if (live.scope === "custom" && live.ids.length) {
          return { chips: live.ids.map(function (id) { return { value: id, label: labelOf(id) }; }) };
        }
        return { text: "All automations" };
      },
      onRemove: function (v) { save(live.ids.filter(function (id) { return id !== v; })); },
      onEdit: function () {
        window.PolarisWidgets.openFilterPicker({
          title: "Automations",
          options: options,
          selected: live.scope === "custom" ? live.ids : [],
          emptyMsg: "No automations found — create one on the Automations page first.",
          note: opts.note,
        }).then(function (r) {
          if (!r) return;
          save(r.values);
          repaint();
        });
      },
    });
    options.then(repaint).catch(function () { /* chips keep their placeholder */ });
  };

  // RFC4122 v4 (good-enough; not crypto). Used for widget instance ids.
  window.PolarisWidgets.uuid = function () {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  };

  // Shared label/color maps for asset types (used by Monitor Alerts + Assets by Type).
  window.PolarisWidgets.ASSET_TYPE_LABELS = {
    server: "Server", switch: "Switch", router: "Router", firewall: "Firewall",
    workstation: "Workstation", printer: "Printer", access_point: "AP", other: "Other",
    hypervisor: "Hypervisor", kubernetes_cluster: "K8s Cluster", container: "Container",
    storage: "Storage",
  };
  window.PolarisWidgets.ASSET_TYPE_COLORS = {
    server: "#4fc3f7", switch: "#26c6da", router: "#7e57c2", firewall: "#ef5350",
    workstation: "#66bb6a", printer: "#ffa726", access_point: "#ab47bc", other: "#90a4ae",
    hypervisor: "#5c6bc0", kubernetes_cluster: "#00897b", container: "#26a69a",
    storage: "#8d6e63",
  };

  // Display name for ANY asset type, including one this bundle has never heard
  // of. A row used to print an operator-added type's stored value verbatim
  // ("network_camera") because the static map was the only source; a custom
  // type is now humanized ("Network Camera") and, once a gear popover has
  // pulled /dashboard/filter-options, named by its actual registry label.
  window.PolarisWidgets.assetTypeLabel = function (t, fallback) {
    if (!t) return fallback || "";
    var labels = window.PolarisWidgets.ASSET_TYPE_LABELS;
    if (labels[t]) return labels[t];
    return String(t).replace(/_/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  };

  // ─── Widget header title ─────────────────────────────────────────────────
  // The name a widget INSTANCE wears on the canvas, derived from its
  // registration plus the two gear controls that change what it's showing:
  //
  //   • asset-type filter — a narrowed grid is named in parens, whichever way
  //     is shorter: the types SHOWN ("Highest Avg CPU (Server, Switch)") or,
  //     when fewer are off than on, the ones switched off ("Down Assets (excl.
  //     Printer, Camera)"). Hiding one type out of a dozen shouldn't spend the
  //     whole header listing the eleven that remain. All-on / unset → bare.
  //   • minimum severity — the tier is appended ("… — Warning and up"), and a
  //     widget may declare a `severityLabel` to swap its base label: a top-N
  //     metric widget narrowed to alerting rows is no longer showing the
  //     fleet's highest values (nor even ranking purely by value — those feeds
  //     sort severity-first), so keeping the superlative would name something
  //     the widget is not doing. Widgets whose label carries no superlative
  //     ("Down Assets", "Packet Loss") declare none and just gain the tier.
  //
  // Lives here rather than in dashboard.js because it reads the registry's own
  // catalogs, and because dashboard.js is a boot IIFE with no seam to test.
  window.PolarisWidgets.widgetTitle = function (module, w) {
    var cfg = (w && w.config) || {};
    var tier = window.PolarisWidgets.severityTierLabel(cfg);
    var base = module
      ? ((tier && module.severityLabel) || module.label)
      : ((w && w.type) + " (unknown widget)");
    var BUILTIN = window.PolarisWidgets.BUILTIN_ASSET_TYPES || [];
    var hidden = hiddenAssetTypes(cfg);
    if (hidden.length > 0) {
      var name = function (t) { return window.PolarisWidgets.assetTypeLabel(t); };
      // Built-ins first in canonical order, then custom types — the grid's own
      // order, so the header reads in the order the checkboxes are laid out.
      var inGridOrder = function (list) {
        return BUILTIN.filter(function (t) { return list.indexOf(t) !== -1; })
          .concat(list.filter(function (t) { return BUILTIN.indexOf(t) === -1; }));
      };
      // What's left ON: the grid's checked list when it wrote one (it names
      // custom types too), else the built-ins that aren't hidden.
      var shown = inGridOrder((Array.isArray(cfg.assetTypes) && cfg.assetTypes.length > 0
        ? cfg.assetTypes
        : BUILTIN
      ).filter(function (t) { return hidden.indexOf(t) === -1; }));
      hidden = inGridOrder(hidden);
      if (shown.length === 0) base += " (no types)";
      else if (hidden.length < shown.length) base += " (excl. " + hidden.map(name).join(", ") + ")";
      else base += " (" + shown.map(name).join(", ") + ")";
    }
    if (tier) base += " — " + tier;
    return base;
  };

  // Severity pill for rows whose asset carries an active automation alert
  // (feeds attach alertSeverity/alertRank and sort severity-first). Palette
  // mirrors the canonical badge-level-* scale used on the Automations page /
  // wizard / Alerts tab so a severity reads identically everywhere: notice →
  // grey, informational → blue, warning → yellow, serious → ORANGE,
  // critical → RED. (Previously serious collapsed into the same red as
  // critical, which disagreed with the Automations page.)
  var ALERT_SEV_PILL = {
    notice: "widget-pill-neutral",
    informational: "widget-pill-watch", info: "widget-pill-watch",
    warning: "widget-pill-amber",
    serious: "widget-pill-orange",
    critical: "widget-pill-red", error: "widget-pill-red",
  };
  window.PolarisWidgets.alertSeverityPill = function (sev) {
    if (!sev) return "";
    var cls = ALERT_SEV_PILL[sev] || "widget-pill-watch";
    return '<span class="widget-pill ' + cls + '" title="Highest active alert: ' + escapeHtml(sev) + '" style="margin-right:4px;flex:0 0 auto">' + escapeHtml(String(sev)) + '</span>';
  };

  // Hover text for an "ack <owner>" pill (Active Alerts, Down Assets): who
  // acknowledged it, then the note they typed on its own line. Plain text —
  // callers escape it into the title attribute. The note is absent on /dash
  // (the feed withholds it from a caller that did not sign in) and on an
  // acknowledgement made without one, so the owner line always stands alone.
  // `via` names the root-cause device whose down alert a dependency-down alert
  // inherited its acknowledgement from (business rule 78a): the note shown is
  // that alert's, and the hover says so rather than passing it off as this one's.
  // `sameAsset` marks one carried over from another down automation's alert on
  // the SAME device (business rule 78b) — there is no root cause to name.
  window.PolarisWidgets.ackPillTitle = function (by, note, via, sameAsset) {
    var head = "Acknowledged" + (by ? " by " + by : "");
    if (sameAsset) head += "\nCarried over from another automation's down alert on this device";
    else if (via) head += "\nInherited from the root cause's alert on " + via;
    var text = note == null ? "" : String(note).trim();
    return text ? head + "\n" + text : head;
  };

  // Just the pill class for a severity (null when unknown/absent) — lets count
  // pills reuse the row palette without rendering a labeled pill.
  window.PolarisWidgets.alertSeverityPillClass = function (sev) {
    return (sev && ALERT_SEV_PILL[sev]) || null;
  };

  // Highest active-alert severity across a row set (null when no row carries
  // one). Rows attach `alertSeverity` from the noc-summary feeds.
  window.PolarisWidgets.maxAlertSeverity = function (rows) {
    var best = null;
    var bestRank = 0;
    (rows || []).forEach(function (r) {
      var sev = r && r.alertSeverity;
      var rank = (sev && window.PolarisWidgets.ALERT_SEVERITY_RANK[sev]) || 0;
      if (sev && rank > bestRank) { best = sev; bestRank = rank; }
    });
    return best;
  };

  // Full class string for a count pill summarizing a row set: colored to the
  // set's most severe active alert so a group of `serious` rows gets an orange
  // count instead of the flat red that read as `critical`. Falls back to red
  // when NO row carries an alert — there's no severity to honor there, and red
  // stays the widgets' generic "these are down" count.
  window.PolarisWidgets.countPillClass = function (rows) {
    var cls = window.PolarisWidgets.alertSeverityPillClass(window.PolarisWidgets.maxAlertSeverity(rows));
    return "widget-pill " + (cls || "widget-pill-red");
  };

  // Bar-fill color for an alerting row, matching the pill's own text color
  // one-for-one (keep in lockstep with ALERT_SEV_PILL above + the
  // .widget-pill-* rules in styles.css). The _topnBar / Storage Forecast bars
  // color by static value thresholds, which disagrees with the pill whenever an
  // operator's automation threshold isn't the widget's — a 77 °C row pilled
  // `critical` drew the widget's yellow 65–80 band. When a row carries an
  // active alert the ALERT is the authoritative signal, so its severity wins;
  // un-alerted rows keep their value-threshold color.
  var ALERT_SEV_BAR = {
    notice: "var(--color-sev-notice)",
    informational: "#4fc3f7", info: "#4fc3f7",
    warning: "#ffd54f",
    serious: "var(--color-sev-serious)",
    critical: "#ef5350", error: "#ef5350",
  };
  window.PolarisWidgets.alertSeverityBarColor = function (sev) {
    if (!sev) return null;
    return ALERT_SEV_BAR[sev] || null;
  };

  // "5m 03s" / "2h 17m" / "3d 4h" — same shape the legacy dashboard used.
  window.PolarisWidgets.durationSince = function (iso) {
    if (!iso) return "—";
    var diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (diff < 60) return diff + "s";
    if (diff < 3600) {
      var m = Math.floor(diff / 60);
      var s = diff % 60;
      return m + "m " + (s < 10 ? "0" + s : s) + "s";
    }
    if (diff < 86400) {
      var h = Math.floor(diff / 3600);
      var rm = Math.floor((diff % 3600) / 60);
      return h + "h " + (rm < 10 ? "0" + rm : rm) + "m";
    }
    var d = Math.floor(diff / 86400);
    var rh = Math.floor((diff % 86400) / 3600);
    return d + "d " + rh + "h";
  };
})();
