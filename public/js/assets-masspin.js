/**
 * public/js/assets-masspin.js
 *
 * "Mass Pinning" tab of the Assets page Settings modal — a manual way to
 * pin AND unpin monitoring targets across many devices at once: fast-cadence
 * interfaces (incl. FortiGate IPsec tunnels) and storage mounts, and the
 * Services-tab Monitor / Map pins of service units and process programs.
 *
 *   1. Device filter: the same nested AND/OR condition builder the automation
 *      wizard's Devices step uses (shared public/js/condition-builder.js),
 *      with a debounced matched-device count. Vocabulary comes from
 *      GET /assets/pin-filter-schema (assets:read — deliberately NOT the
 *      automationManagement-gated /automations/schema).
 *   2. Facet picker: Interfaces (IPsec tunnels ride along, routed to
 *      monitoredIpsecTunnels via the row's isIpsecTunnel provenance), Storage
 *      mounts, or Services (units; process programs too with "Include
 *      processes" — the asset Services tab's own switch).
 *   3. "Load matching devices" fetches POST /assets/pin-inventory — the
 *      matched assets' inventory aggregated by name, each row a TRI-STATE
 *      checkbox (checked = pinned on every reporting device, indeterminate =
 *      some, unchecked = none) expandable to per-device checkboxes. A Services
 *      row has TWO such checkboxes, Monitor and Map, each with its own count.
 *   4. Toggles STAGE locally (a Map of diffs vs the server state — staging a
 *      value back to what the server holds deletes the key); Apply sends the
 *      whole batch to POST /assets/mass-pins behind a confirm.
 *
 * Tri-state click semantics (explicit, because an indeterminate checkbox
 * reports checked === false): unchecked/partial click → pin on ALL devices of
 * the row; fully-checked click → unpin on ALL — the house "one more click
 * takes all of them" answer (assets.js alerts bulk-bar precedent).
 *
 * Services facet, unit rows: Map needs Monitor (business rule 206). As on the
 * asset's Services tab, a device's Map box is disabled until its Monitor is
 * on — ticking Map never turns Monitor on by itself (the rule's rejected
 * alternative) — and staging Monitor off stages its Map off. The row's Map box
 * and count cover the devices that can be mapped (monitored, or already
 * mapped). Process rows keep the two boxes independent, as the tab does.
 *
 * Pure helpers (stageKey/rowState/cycleRow/toggleDevice/buildApplyPayload/
 * summarize/rowChanged) are exposed on window.PolarisMassPin for the happy-dom
 * unit suite; everything DOM-bound lives in init(), which the Settings modal
 * calls when the tab is opened (idempotent via a dataset stamp that dies with
 * the section DOM, so the re-render an override delete triggers rebuilds
 * cleanly).
 *
 * Depends on globals: api (api.js), escapeHtml/showToast/showConfirm (app.js),
 * calloutHTML (integrations.js — loaded before this file on assets.html),
 * window.PolarisConditionBuilder (condition-builder.js).
 */

/* global api, escapeHtml, showToast, showConfirm, calloutHTML */

(function () {
  "use strict";

  // ── Pure helpers ───────────────────────────────────────────────────────────
  // \x1f (unit separator) can't appear in an ifName/mountPath, so the key
  // round-trips names containing ":" or "|" safely.
  var SEP = "\x1f";

  function stageKey(field, assetId, name) {
    return field + SEP + assetId + SEP + name;
  }

  function parseStageKey(key) {
    var i1 = key.indexOf(SEP);
    var i2 = key.indexOf(SEP, i1 + 1);
    return {
      field: key.slice(0, i1),
      assetId: key.slice(i1 + 1, i2),
      name: key.slice(i2 + 1),
    };
  }

  /**
   * Which Asset array a row's pins target. `col` is "monitor" (default) or
   * "map"; only the services facet has a Map column.
   */
  function fieldForRow(facet, row, col) {
    if (facet === "services") {
      return (row.kind === "process" ? "process" : "service") + (col === "map" ? "Map" : "Monitor");
    }
    if (facet === "storage") return "storage";
    return row.isIpsecTunnel ? "ipsecTunnels" : "interfaces";
  }

  /** The server-side value of one device entry for a column. */
  function serverValue(dev, col) {
    return col === "map" ? dev.mapped === true : dev.pinned === true;
  }

  /** Stage a desired value as a DIFF: equal to the server state ⇒ delete the key. */
  function setStaged(staged, key, desired, serverPinned) {
    if (desired === serverPinned) staged.delete(key);
    else staged.set(key, desired);
  }

  /** Effective (server + staged) pinned state of one device entry on a row. */
  function devicePinned(facet, row, inventory, staged, dev, col) {
    var key = stageKey(fieldForRow(facet, row, col), inventory.assets[dev.a].id, row.name);
    return staged.has(key) ? staged.get(key) : serverValue(dev, col);
  }

  /** Rule 206 applies to unit rows only. */
  function mapNeedsMonitor(facet, row) {
    return facet === "services" && row.kind !== "process";
  }

  /**
   * Can this device's box in this column be set? Always, except a unit's Map
   * box, which needs the unit monitored (or already mapped, so a legacy pin
   * can still be cleared).
   */
  function deviceEditable(facet, row, inventory, staged, dev, col) {
    if (col !== "map" || !mapNeedsMonitor(facet, row)) return true;
    return devicePinned(facet, row, inventory, staged, dev, "monitor") ||
      devicePinned(facet, row, inventory, staged, dev, "map");
  }

  /** Tri-state math over effective values: {on, total, state}; total counts editable devices. */
  function rowState(facet, row, inventory, staged, col) {
    var on = 0, total = 0;
    for (var i = 0; i < row.devices.length; i++) {
      var dev = row.devices[i];
      if (!deviceEditable(facet, row, inventory, staged, dev, col)) continue;
      total += 1;
      if (devicePinned(facet, row, inventory, staged, dev, col)) on += 1;
    }
    return {
      on: on,
      total: total,
      state: on === 0 ? "unchecked" : on === total ? "checked" : "indeterminate",
    };
  }

  /**
   * Stage one device's column to `desired`. A device whose box is not
   * editable is left alone; un-monitoring a unit un-maps it too (rule 206).
   */
  function setDevice(facet, row, inventory, staged, dev, col, desired) {
    var id = inventory.assets[dev.a].id;
    var c = col || "monitor";
    if (!deviceEditable(facet, row, inventory, staged, dev, c)) return;
    setStaged(staged, stageKey(fieldForRow(facet, row, c), id, row.name), desired, serverValue(dev, c));
    if (c === "monitor" && !desired && mapNeedsMonitor(facet, row)) {
      setStaged(staged, stageKey(fieldForRow(facet, row, "map"), id, row.name), false, serverValue(dev, "map"));
    }
  }

  /**
   * Aggregate-row click: not-all-pinned → pin on every device; all-pinned →
   * unpin on every device. Mutates `staged`; returns the value it staged.
   */
  function cycleRow(facet, row, inventory, staged, col) {
    var st = rowState(facet, row, inventory, staged, col);
    var desired = st.on < st.total;
    for (var i = 0; i < row.devices.length; i++) {
      setDevice(facet, row, inventory, staged, row.devices[i], col, desired);
    }
    return desired;
  }

  /** Per-device checkbox click: flip that one device's effective state (no-op when not editable). */
  function toggleDevice(facet, row, inventory, staged, dev, col) {
    var desired = !devicePinned(facet, row, inventory, staged, dev, col);
    if (!deviceEditable(facet, row, inventory, staged, dev, col)) return !desired;
    setDevice(facet, row, inventory, staged, dev, col, desired);
    return desired;
  }

  /** True when any device of the row has a staged change in any column. */
  function rowChanged(facet, row, inventory, staged) {
    var cols = facet === "services" ? ["monitor", "map"] : ["monitor"];
    for (var i = 0; i < row.devices.length; i++) {
      var id = inventory.assets[row.devices[i].a].id;
      for (var c = 0; c < cols.length; c++) {
        if (staged.has(stageKey(fieldForRow(facet, row, cols[c]), id, row.name))) return true;
      }
    }
    return false;
  }

  /** Staged diffs → the POST /assets/mass-pins body. */
  function buildApplyPayload(staged) {
    var pin = [];
    var unpin = [];
    staged.forEach(function (desired, key) {
      var p = parseStageKey(key);
      (desired ? pin : unpin).push({ assetId: p.assetId, name: p.name, field: p.field });
    });
    return { pin: pin, unpin: unpin };
  }

  /**
   * {pins, unpins, devices, monitor:{pins,unpins}, map:{pins,unpins}} —
   * devices = distinct assetIds touched; monitor/map split the services
   * facet's keys by column (units and processes together).
   */
  function summarize(staged) {
    var pins = 0, unpins = 0;
    var devices = {};
    var monitor = { pins: 0, unpins: 0 };
    var map = { pins: 0, unpins: 0 };
    staged.forEach(function (desired, key) {
      if (desired) pins += 1; else unpins += 1;
      var p = parseStageKey(key);
      devices[p.assetId] = true;
      var bucket = /Map$/.test(p.field) ? map : /Monitor$/.test(p.field) ? monitor : null;
      if (bucket) { if (desired) bucket.pins += 1; else bucket.unpins += 1; }
    });
    return { pins: pins, unpins: unpins, devices: Object.keys(devices).length, monitor: monitor, map: map };
  }

  /** "Monitor +9 / −1 · Map +6" for the services facet; "+N pin(s) / −M unpin(s)" otherwise. */
  function summaryLabel(facet, s) {
    if (facet !== "services") return "+" + s.pins + " pin(s) / −" + s.unpins + " unpin(s)";
    var part = function (label, b) {
      if (b.pins + b.unpins === 0) return null;
      return label + " " + (b.pins ? "+" + b.pins : "") + (b.pins && b.unpins ? " / " : "") + (b.unpins ? "−" + b.unpins : "");
    };
    return [part("Monitor", s.monitor), part("Map", s.map)].filter(Boolean).join(" · ");
  }

  // ── Tab shell (rendered by _monsetRender; content built in init) ───────────
  // The whole Mass Pinning tab of the Settings modal (the tab label is its
  // heading). init() runs on the tab's first open and replaces #mp-root.
  function sectionHTML() {
    return '<div id="mp-section">' +
      '<div id="mp-root"><div class="empty-state" style="padding:1rem 0">Loading&hellip;</div></div>' +
    '</div>';
  }

  // ── DOM wiring ─────────────────────────────────────────────────────────────
  function init() {
    var panel = document.getElementById("mp-section");
    if (!panel || panel.dataset.mpInited === "1") return;
    panel.dataset.mpInited = "1";

    var root = panel.querySelector("#mp-root");
    if (!root) return;

    var CB = window.PolarisConditionBuilder;
    if (!CB) {
      root.innerHTML = '<p class="hint">Condition builder failed to load — reload the page.</p>';
      return;
    }

    // Per-open state. Dies with the panel DOM on every modal re-render.
    var schema = null;        // /assets/pin-filter-schema payload
    var condBuilder = null;
    var staged = new Map();   // stageKey → desired bool (diffs vs server only)
    var inventory = null;     // last-loaded PinInventory
    var lastScope = null;     // scope body of the last successful Load (Apply re-uses it)
    var lastIncludeProcesses = false; // the Include processes value of that Load
    var countTimer = null;

    api.assets.pinFilterSchema().then(function (s) {
      schema = s;
      buildUI();
    }).catch(function (err) {
      root.innerHTML = '<p class="hint">' + escapeHtml(err.message || "Failed to load the device-filter vocabulary") + '</p>' +
        '<button class="btn btn-secondary" id="mp-retry">Retry</button>';
      var retry = root.querySelector("#mp-retry");
      if (retry) retry.addEventListener("click", function () {
        delete panel.dataset.mpInited;
        init();
      });
    });

    function valueOptions(field) {
      var fm = ((schema.scopeCondition || {}).fields || []).find(function (f) { return f.field === field; }) || {};
      if (fm.values) return fm.values.map(function (v) { return { value: v, label: v }; });
      var o = schema.options || {};
      switch (fm.optionsFrom) {
        case "assetTypes":    return (o.assetTypes || []).map(function (t) { return { value: t.name, label: t.label || t.name }; });
        case "manufacturers": return (o.manufacturers || []).map(function (m) { return { value: m, label: m }; });
        case "models":        return (o.models || []).map(function (m) { return { value: m, label: m }; });
        case "interfaceNames": return (o.interfaceNames || []).map(function (n) { return { value: n, label: n }; });
        case "ssids":         return (o.ssids || []).map(function (n) { return { value: n, label: n }; });
        case "nativeVlans":   return (o.nativeVlans || []).slice(); // already { value, label }
        case "tags":          return (o.tags || []).map(function (t) { return { value: t, label: t }; });
        case "subnets":       return (o.subnets || []).map(function (sn) { return { value: sn.cidr, label: sn.name + " — " + sn.cidr, name: sn.name }; });
        case "ipBlocks":      return (o.ipBlocks || []).map(function (b) { return { value: b.cidr, label: b.name + " — " + b.cidr }; });
        default: return [];
      }
    }

    function buildUI() {
      condBuilder = CB.create({
        meta: schema.scopeCondition,
        valueOptions: valueOptions,
        onChange: scheduleCount,
      });
      root.innerHTML =
        '<p class="hint" style="margin:0 0 0.75rem">Pin or unpin fast-cadence polling targets across many devices at once. ' +
        'Filter the devices, load their inventory, toggle the checkboxes, then Apply — nothing changes until Apply.</p>' +
        '<div class="form-group" style="margin-bottom:0.5rem">' +
          '<label style="font-weight:600"><input type="checkbox" id="mp-all-assets"> All assets</label>' +
          '<p class="hint" style="margin:2px 0 0 24px">Leave unchecked to filter which devices are affected.</p>' +
        '</div>' +
        '<div id="mp-cond-wrap">' +
          '<div id="mp-cond-root">' + condBuilder.groupHtml({ op: "and", children: [] }, 0) + '</div>' +
        '</div>' +
        '<p class="hint" id="mp-count" style="margin:0.5rem 0"></p>' +
        '<div style="display:flex;align-items:center;gap:1rem;flex-wrap:wrap;margin:0.75rem 0">' +
          '<label style="display:flex;align-items:center;gap:4px"><input type="radio" name="mp-facet" value="interfaces" checked style="width:auto"> Interfaces</label>' +
          '<label style="display:flex;align-items:center;gap:4px"><input type="radio" name="mp-facet" value="storage" style="width:auto"> Storage mounts</label>' +
          '<label style="display:flex;align-items:center;gap:4px"><input type="radio" name="mp-facet" value="services" style="width:auto"> Services</label>' +
          '<label id="mp-incproc-wrap" style="display:none;align-items:center;gap:4px;padding-left:0.75rem;border-left:1px solid var(--color-border)"><input type="checkbox" id="mp-incproc" style="width:auto"> Include processes</label>' +
          '<span class="hint" id="mp-facet-hint">Interfaces include FortiGate IPsec tunnels.</span>' +
          '<button class="btn btn-secondary" id="mp-load" style="margin-left:auto">Load matching devices</button>' +
        '</div>' +
        '<input type="text" id="mp-filter" placeholder="Filter names" aria-label="Filter names" style="display:none;margin-bottom:0.5rem;max-width:280px">' +
        '<div id="mp-list"></div>' +
        '<div id="mp-warn" style="margin-top:0.5rem"></div>' +
        '<div style="display:flex;align-items:center;gap:1rem;margin-top:0.75rem">' +
          '<span id="mp-summary" class="hint">No staged changes.</span>' +
          '<button class="btn btn-primary" id="mp-apply" disabled style="margin-left:auto">Apply</button>' +
        '</div>';
      wire();
      // Seed a starter condition row so the operator lands on something
      // editable (All assets defaults UNCHECKED — an accidental tab click
      // must never queue a fleet-wide load).
      condBuilder.seedIfEmpty(root.querySelector("#mp-cond-root"));
    }

    function currentFacet() {
      var r = root.querySelector('input[name="mp-facet"]:checked');
      return r ? r.value : "interfaces";
    }

    function includeProcesses() {
      var cb = root.querySelector("#mp-incproc");
      return !!(cb && cb.checked);
    }

    /** Show the Include processes switch and the right hint for the facet. */
    function syncFacetControls() {
      var f = currentFacet();
      root.querySelector("#mp-incproc-wrap").style.display = f === "services" ? "flex" : "none";
      var hint = root.querySelector("#mp-facet-hint");
      hint.textContent = f === "interfaces" ? "Interfaces include FortiGate IPsec tunnels." : "";
      hint.style.display = f === "interfaces" ? "" : "none";
    }

    /**
     * Current scope body, or null with a reason when unloadable. Read the
     * checkbox's .checked PROPERTY, never a :checked selector (happy-dom
     * resolves the selector from the attribute).
     */
    function collectScope() {
      var allCb = root.querySelector("#mp-all-assets");
      if (allCb && allCb.checked) return { scope: { allAssets: true } };
      var rootGroup = root.querySelector("#mp-cond-root > .scg-group");
      if (!rootGroup) return { error: "Add a condition or check All assets." };
      var tree = condBuilder.collect(rootGroup);
      if (!tree.children.length) return { error: 'Add at least one condition, or check "All assets".' };
      var problem = condBuilder.validate(tree);
      if (problem) return { error: problem };
      return { scope: { condition: tree } };
    }

    function scheduleCount() {
      if (countTimer) clearTimeout(countTimer);
      countTimer = setTimeout(runCount, 400);
    }

    async function runCount() {
      var box = root.querySelector("#mp-count");
      if (!box) return;
      var s = collectScope();
      if (s.error) { box.textContent = ""; return; }
      try {
        var res = await api.assets.pinInventory(Object.assign({ facet: currentFacet(), mode: "count" }, s.scope));
        var cap = schema.maxAssets || 1000;
        box.innerHTML = '<strong>' + res.matchedCount + '</strong> device(s) match this filter.' +
          (res.matchedCount > cap ? ' <span style="color:var(--color-warning,#b7791f)">Over the ' + cap + '-device limit — narrow the filter before loading.</span>' : "");
      } catch (err) {
        box.textContent = err.message || "Preview unavailable";
      }
    }

    async function confirmDiscardStaged() {
      if (staged.size === 0) return true;
      var s = summarize(staged);
      return showConfirm("Discard " + (s.pins + s.unpins) + " staged pin change(s)? They have not been applied.");
    }

    /** Drop the loaded list (its rows no longer match the controls). */
    function clearLoaded() {
      staged.clear();
      inventory = null;
      root.querySelector("#mp-list").innerHTML = "";
      root.querySelector("#mp-filter").style.display = "none";
      syncFooter();
    }

    function wire() {
      var allCb = root.querySelector("#mp-all-assets");
      allCb.addEventListener("change", function () {
        var wrap = root.querySelector("#mp-cond-wrap");
        wrap.style.display = allCb.checked ? "none" : "block";
        if (!allCb.checked) condBuilder.seedIfEmpty(root.querySelector("#mp-cond-root"));
        scheduleCount();
      });
      condBuilder.wire(root, "#mp-cond-root");

      // Facet switch discards staged edits (the row set changes underneath
      // them; silently carrying invisible staged writes would be worse).
      root.querySelectorAll('input[name="mp-facet"]').forEach(function (radio) {
        radio.addEventListener("change", async function () {
          if (staged.size > 0 && !(await confirmDiscardStaged())) {
            // Revert: re-check the other radio to match the loaded facet.
            var back = root.querySelector('input[name="mp-facet"][value="' + (inventory ? inventory.facet : "interfaces") + '"]');
            if (back) back.checked = true;
            syncFacetControls();
            return;
          }
          clearLoaded();
          syncFacetControls();
          scheduleCount();
        });
      });

      // Include processes changes the row set too — same discard rule.
      var incProc = root.querySelector("#mp-incproc");
      incProc.addEventListener("change", async function () {
        if (!inventory) return;
        if (staged.size > 0 && !(await confirmDiscardStaged())) {
          incProc.checked = lastIncludeProcesses;
          return;
        }
        clearLoaded();
      });

      root.querySelector("#mp-load").addEventListener("click", async function () {
        var s = collectScope();
        if (s.error) { showToast(s.error, "error"); return; }
        if (!(await confirmDiscardStaged())) return;
        await doLoad(s.scope, includeProcesses());
      });

      root.querySelector("#mp-filter").addEventListener("input", applyNameFilter);

      // One delegated listener for every aggregate + device checkbox and the
      // expand chevrons — the list can carry tens of thousands of entries.
      root.querySelector("#mp-list").addEventListener("change", function (e) {
        var t = e.target;
        var col = t.getAttribute("data-mp-col") || "monitor";
        if (t.hasAttribute("data-mp-row")) {
          var rowIdx = Number(t.getAttribute("data-mp-row"));
          cycleRow(inventory.facet, inventory.rows[rowIdx], inventory, staged, col);
          syncRow(rowIdx);
          syncFooter();
        } else if (t.hasAttribute("data-mp-dev")) {
          var parts = t.getAttribute("data-mp-dev").split(":");
          var ri = Number(parts[0]), di = Number(parts[1]);
          toggleDevice(inventory.facet, inventory.rows[ri], inventory, staged, inventory.rows[ri].devices[di], col);
          syncRow(ri);
          syncFooter();
        }
      });
      root.querySelector("#mp-list").addEventListener("click", function (e) {
        var btn = e.target.closest("[data-mp-expand]");
        if (!btn) return;
        var rowIdx = Number(btn.getAttribute("data-mp-expand"));
        var sub = root.querySelector('[data-mp-sublist="' + rowIdx + '"]');
        if (!sub) return;
        if (sub.style.display === "none") {
          // Sublists render lazily on first expand — 1000 assets × dozens of
          // names would otherwise be tens of thousands of hidden DOM rows.
          if (!sub.dataset.built) { sub.innerHTML = sublistHTML(rowIdx); sub.dataset.built = "1"; }
          sub.style.display = "block";
          btn.textContent = "▾";
        } else {
          sub.style.display = "none";
          btn.textContent = "▸";
        }
      });

      root.querySelector("#mp-apply").addEventListener("click", doApply);
    }

    async function doLoad(scope, incProc) {
      var list = root.querySelector("#mp-list");
      var btn = root.querySelector("#mp-load");
      btn.disabled = true;
      list.innerHTML = '<p class="hint">Loading&hellip;</p>';
      try {
        var body = Object.assign({ facet: currentFacet(), mode: "full" }, scope);
        if (body.facet === "services") body.includeProcesses = !!incProc;
        var res = await api.assets.pinInventory(body);
        if (res.overCap) {
          inventory = null;
          list.innerHTML = '<p class="hint" style="color:var(--color-warning,#b7791f)">' + res.matchedCount +
            ' devices match — over the ' + (schema.maxAssets || 1000) + '-device limit. Narrow the filter.</p>';
          root.querySelector("#mp-filter").style.display = "none";
          return;
        }
        inventory = res.inventory;
        lastScope = scope;
        lastIncludeProcesses = !!incProc;
        staged.clear();
        renderList();
        syncFooter();
      } catch (err) {
        list.innerHTML = '<p class="hint">' + escapeHtml(err.message || "Failed to load inventory") + '</p>';
      } finally {
        btn.disabled = false;
      }
    }

    // Services facet grid: chevron | name | kind | Monitor | Map.
    var SVC_GRID = "display:grid;grid-template-columns:18px minmax(0,1fr) 74px 104px 104px;align-items:center;column-gap:8px";

    function emptyMessage() {
      var count = inventory ? inventory.assets.length : 0;
      var f = currentFacet();
      if (f === "services") {
        return 'No services' + (lastIncludeProcesses ? ' or processes' : '') + ' reported across the ' + count +
          ' matched device(s). Services are reported by the Polaris Agent.';
      }
      var facetLabel = f === "storage" ? "storage mounts" : "interfaces";
      return 'No ' + facetLabel + ' reported in the last 72 hours across the ' + count +
        ' matched device(s) — devices with stale inventory are omitted.';
    }

    function changedTag(i) {
      return '<span class="hint" data-mp-changed="' + i + '" style="display:none;color:var(--color-accent)">changed</span>';
    }

    function renderList() {
      var list = root.querySelector("#mp-list");
      var filterInput = root.querySelector("#mp-filter");
      if (!inventory || inventory.rows.length === 0) {
        list.innerHTML = '<p class="hint">' + emptyMessage() + '</p>';
        filterInput.style.display = "none";
        return;
      }
      var services = inventory.facet === "services";
      var html = inventory.rows.map(function (row, i) {
        var chevron = '<button type="button" class="btn-icon" data-mp-expand="' + i + '" title="Show devices" aria-label="Show devices" ' +
          'style="border:none;background:none;cursor:pointer;width:18px;padding:0;color:var(--color-text-tertiary)">▸</button>';
        var head;
        if (services) {
          var label = escapeHtml(row.name);
          var box = function (col) {
            return '<label style="display:flex;align-items:center;gap:6px;font-size:0.78rem;color:var(--color-text-secondary)">' +
              '<input type="checkbox" data-mp-row="' + i + '" data-mp-col="' + col + '" style="width:auto;margin:0" ' +
              'aria-label="' + (col === "map" ? "Map " : "Monitor ") + label + ' on every device">' +
              '<span data-mp-rowcount="' + i + ':' + col + '"></span></label>';
          };
          head = '<div style="' + SVC_GRID + ';font-size:0.86rem">' + chevron +
            '<span style="display:flex;align-items:center;gap:6px;min-width:0">' +
              '<span class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + label + '">' + label + '</span>' + changedTag(i) +
            '</span>' +
            '<span class="badge ' + (row.kind === "process" ? "badge-readonly" : "badge-active") + '" style="justify-self:start">' +
              (row.kind === "process" ? "Process" : "Service") + '</span>' +
            box("monitor") + box("map") +
          '</div>';
        } else {
          var typeTag = row.isIpsecTunnel
            ? ' <span class="hint" style="font-size:0.78rem">[IPsec]</span>'
            : (row.ifType ? ' <span class="hint" style="font-size:0.78rem">[' + escapeHtml(row.ifType) + ']</span>' : "");
          head = '<div style="display:flex;align-items:center;gap:6px;font-size:0.86rem">' + chevron +
            '<input type="checkbox" data-mp-row="' + i + '" style="width:auto" aria-label="Pin ' + escapeHtml(row.name) + ' on every device">' +
            '<span style="font-family:monospace">' + escapeHtml(row.name) + '</span>' + typeTag + changedTag(i) +
            '<span class="hint" data-mp-rowcount="' + i + ':monitor" style="margin-left:auto;font-size:0.78rem"></span>' +
          '</div>';
        }
        return '<div class="mp-row" data-mp-name="' + escapeHtml(row.name.toLowerCase()) + '" style="padding:2px 0">' + head +
          '<div data-mp-sublist="' + i + '" style="display:none;margin:2px 0 4px ' + (services ? "26px;padding-left:10px;border-left:1px solid var(--color-border-light)" : "42px") + '"></div>' +
        '</div>';
      }).join("");
      var header = services
        ? '<div style="' + SVC_GRID + ';padding:0 0 6px;margin-bottom:4px;border-bottom:1px solid var(--color-border-light);font-size:0.72rem;font-weight:600;color:var(--color-text-secondary)">' +
            '<span></span><span>Name</span><span></span><span>Monitor</span><span>Map</span></div>'
        : "";
      list.innerHTML =
        '<div style="max-height:340px;overflow:auto;border:1px solid var(--color-border);border-radius:var(--radius-sm);padding:0.5rem;background:var(--color-bg-tertiary)">' +
        header + html + '</div>';
      filterInput.style.display = "block";
      applyNameFilter();
      for (var i = 0; i < inventory.rows.length; i++) syncRow(i);
    }

    function sublistHTML(rowIdx) {
      var row = inventory.rows[rowIdx];
      var services = inventory.facet === "services";
      return row.devices.map(function (dev, di) {
        var a = inventory.assets[dev.a];
        var host = escapeHtml(a.hostname || a.id);
        var ip = a.ipAddress ? '<span class="hint" style="font-size:0.78rem">(' + escapeHtml(a.ipAddress) + ')</span>' : "";
        var box = function (col) {
          return '<input type="checkbox" data-mp-dev="' + rowIdx + ':' + di + '" data-mp-col="' + col + '" style="width:auto;margin:0"' +
            ' aria-label="' + (col === "map" ? "Map" : "Monitor") + ' on ' + host + '"' +
            (devicePinned(inventory.facet, row, inventory, staged, dev, col) ? " checked" : "") +
            (deviceEditable(inventory.facet, row, inventory, staged, dev, col) ? "" : " disabled") + '>';
        };
        if (services) {
          return '<div style="' + SVC_GRID + ';font-size:0.82rem;padding:1px 0">' +
            '<span></span><span style="display:flex;gap:6px;align-items:baseline;min-width:0">' + host + ip + '</span><span></span>' +
            '<span>' + box("monitor") + '</span><span>' + box("map") + '</span>' +
          '</div>';
        }
        return '<label style="display:flex;align-items:center;gap:6px;padding:1px 0;font-size:0.82rem">' +
          '<input type="checkbox" data-mp-dev="' + rowIdx + ':' + di + '" style="width:auto"' +
            (devicePinned(inventory.facet, row, inventory, staged, dev) ? " checked" : "") + '>' +
          '<span>' + host + '</span>' + ip +
        '</label>';
      }).join("");
    }

    /** Re-derive one row's aggregate checkbox(es) + count(s) + open sublist. */
    function syncRow(rowIdx) {
      var row = inventory.rows[rowIdx];
      var facet = inventory.facet;
      var cols = facet === "services" ? ["monitor", "map"] : ["monitor"];
      cols.forEach(function (col) {
        var st = rowState(facet, row, inventory, staged, col);
        var cb = facet === "services"
          ? root.querySelector('input[data-mp-row="' + rowIdx + '"][data-mp-col="' + col + '"]')
          : root.querySelector('input[data-mp-row="' + rowIdx + '"]');
        if (cb) {
          cb.checked = st.state === "checked";
          cb.indeterminate = st.state === "indeterminate";
          cb.disabled = st.total === 0;
          cb.title = st.total === 0 && col === "map" ? "Monitor it first — a service is mapped only while it is monitored" : "";
        }
        var count = root.querySelector('[data-mp-rowcount="' + rowIdx + ':' + col + '"]');
        if (count) {
          count.textContent = facet === "services"
            ? st.on + " / " + st.total
            : "pinned on " + st.on + " / " + st.total + " device" + (st.total === 1 ? "" : "s");
        }
      });
      var changed = root.querySelector('[data-mp-changed="' + rowIdx + '"]');
      if (changed) changed.style.display = rowChanged(facet, row, inventory, staged) ? "" : "none";
      var sub = root.querySelector('[data-mp-sublist="' + rowIdx + '"]');
      if (sub && sub.dataset.built) {
        sub.querySelectorAll("input[data-mp-dev]").forEach(function (dcb) {
          var di = Number(dcb.getAttribute("data-mp-dev").split(":")[1]);
          var col = dcb.getAttribute("data-mp-col") || "monitor";
          dcb.checked = devicePinned(facet, row, inventory, staged, row.devices[di], col);
          dcb.disabled = !deviceEditable(facet, row, inventory, staged, row.devices[di], col);
        });
      }
    }

    /** View-only substring filter — hidden rows keep their checkbox state. */
    function applyNameFilter() {
      var q = (root.querySelector("#mp-filter").value || "").trim().toLowerCase();
      root.querySelectorAll(".mp-row").forEach(function (rowEl) {
        rowEl.style.display = !q || rowEl.getAttribute("data-mp-name").indexOf(q) !== -1 ? "" : "none";
      });
    }

    function unpinWarning(facet) {
      if (facet === "services") {
        return calloutHTML("warning", "Unpinning stops collection",
          "Clearing Monitor stops a service’s log tailing, and a process’s CPU and memory history and logs. " +
          "Clearing Map takes it off the Application Map and removes the connections collected for it. Other history already collected is kept.");
      }
      return calloutHTML("warning", "Unpinning stops fast polling",
        "Unpinned interfaces and tunnels stop collecting fast-cadence history (new samples keep only 24 hours) and stop being eligible for interface alerting. Storage mounts keep evaluating on slow samples.");
    }

    function syncFooter() {
      var s = summarize(staged);
      var facet = inventory ? inventory.facet : currentFacet();
      var summaryEl = root.querySelector("#mp-summary");
      var warnEl = root.querySelector("#mp-warn");
      var applyBtn = root.querySelector("#mp-apply");
      if (s.pins + s.unpins === 0) {
        summaryEl.textContent = "No staged changes.";
        warnEl.innerHTML = "";
        applyBtn.disabled = true;
        return;
      }
      summaryEl.innerHTML = "<strong>" + escapeHtml(summaryLabel(facet, s)) + "</strong> across " + s.devices + " device(s)";
      warnEl.innerHTML = s.unpins > 0 && typeof calloutHTML === "function" ? unpinWarning(facet) : "";
      applyBtn.disabled = false;
    }

    function confirmMessage(facet, s) {
      if (facet !== "services") {
        return "Apply +" + s.pins + " pin(s) / −" + s.unpins + " unpin(s) across " + s.devices + " device(s)?";
      }
      var line = function (label, b) { return label + ": +" + b.pins + " / −" + b.unpins; };
      return "Apply " + (s.pins + s.unpins) + " pin change(s) across " + s.devices + " device(s)?\n\n" +
        line("Monitor", s.monitor) + "\n" + line("Map", s.map) + "\n\n" +
        "Removing a pin stops new collection. History already collected is kept, except a removed Map pin’s connections.";
    }

    async function doApply() {
      var s = summarize(staged);
      var facet = inventory ? inventory.facet : currentFacet();
      var ok = await showConfirm(confirmMessage(facet, s));
      if (!ok) return;
      var btn = root.querySelector("#mp-apply");
      btn.disabled = true;
      try {
        var res = await api.assets.applyMassPins(buildApplyPayload(staged));
        showToast("Updated " + res.updatedAssets + " asset(s): +" + res.pinsAdded + " pin(s) / −" + res.pinsRemoved + " unpin(s)");
        if (res.skipped && res.skipped.length) {
          showToast(res.skipped.length + " asset(s) skipped (pin cap, a map without its monitor, or an error) — see the Events page for detail", "error");
        }
        staged.clear();
        // Reload against the scope of the LAST load, not whatever the builder
        // holds now — the checklist must show the post-apply server truth for
        // the set the operator just edited.
        if (lastScope) await doLoad(lastScope, lastIncludeProcesses);
        syncFooter();
      } catch (err) {
        showToast(err.message || "Apply failed", "error");
        btn.disabled = false;
      }
    }
  }

  window.PolarisMassPin = {
    sectionHTML: sectionHTML,
    init: init,
    // Pure helpers, exposed for the unit suite.
    stageKey: stageKey,
    parseStageKey: parseStageKey,
    fieldForRow: fieldForRow,
    setStaged: setStaged,
    devicePinned: devicePinned,
    rowState: rowState,
    cycleRow: cycleRow,
    toggleDevice: toggleDevice,
    rowChanged: rowChanged,
    deviceEditable: deviceEditable,
    buildApplyPayload: buildApplyPayload,
    summarize: summarize,
    summaryLabel: summaryLabel,
  };
})();
