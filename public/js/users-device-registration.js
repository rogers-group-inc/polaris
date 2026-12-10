/**
 * public/js/users-device-registration.js — the Browser Registration tab of the
 * Users page's Settings modal (business rules 212(c) and 212(d)).
 *
 * Shown to ADMIN-EQUIVALENT accounts only (Full Read-Write on Users and
 * Roles); the server refuses everyone else (routes/devices.ts). It edits:
 *   - Require Browser Registration (the gate);
 *   - lifetimes and limits: idle expiry days, code minutes, registered
 *     browsers per person, waiting requests per person, old-cookie grace;
 *   - Self-Registration ("Email me a code" on the registration screen);
 *   - Auto-Registration, with which addresses count as internal: private
 *     ranges (RFC 1918); Discovered networks — the networks in IP management,
 *     all of them or those a "Which networks?" condition tree selects (the
 *     shared condition builder, with a live count from the server, which never
 *     ships the whole list); or Custom — typed CIDRs, addresses and ranges;
 *   - the approver list, headed "Notify" while Self-Registration is on, and
 *     who may approve their own browsers (rule 212(e)).
 * A value set in the server's .env wins: it is drawn disabled with a lock and
 * the variable's name.
 *
 * Saving: the gate's settings go first, without asking; a change that lets
 * more in is emailed to every approver by the server. Turning the gate on can
 * come back 409 gate_enable_refused with why; the tab explains, saves nothing,
 * and save() resolves to "cancelled", so the modal stays open.
 *
 * Save is also held while nobody on the approver list has an email address.
 * The choosers open as stacked overlays (buildOverlay) because openModal
 * would overwrite the Settings modal's body.
 */
var PolarisDeviceRegistrationSettings = (function () {
  var state = null;
  var LOCK_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">' +
    '<rect x="5" y="11" width="14" height="10" rx="2"></rect><path d="M8 11V7a4 4 0 0 1 8 0v4"></path></svg>';
  var RFC1918 = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"];
  // The server's cap (MAX_AUTO_REGISTER_CIDRS in src/utils/deviceGateConfig.ts).
  var MAX_RANGES = 200;
  var NUMBERS = [
    { key: "lifetimeDays", id: "dr-life", label: "Expire a browser not seen for (days)",
      hint: "A registered browser that hasn't been used for this many days expires and must register again. It stays in the person's Browsers list as Expired." },
    { key: "enrollCodeMinutes", id: "dr-code", label: "Codes last (minutes)", hint: "Enrollment codes and emailed codes." },
    { key: "maxActive", id: "dr-max", label: "Registered browsers per person",
      hint: "At the limit, a new browser can't register itself; an approver can approve it by de-registering one of the person's others." },
    { key: "pendingMax", id: "dr-pend", label: "Waiting requests per person", hint: "More are refused until one is approved, rejected or expires." },
    { key: "graceSeconds", id: "dr-grace", label: "Old cookie still accepted for (seconds)",
      hint: "After a browser's cookie is renewed, so a tab that missed the renewal isn't locked out." },
  ];

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
  function accountLabel(a) { return a.displayName ? a.username + " (" + a.displayName + ")" : a.username; }

  /** Is the signed-in account admin-equivalent? The only accounts the tab is for. */
  function canSee() {
    return typeof permAtLeast !== "function" || (permAtLeast("users", "fullwrite") && permAtLeast("roles", "fullwrite"));
  }

  // ─── IPv4 helpers for "Polaris sees your address as X (inside these ranges)" ──
  function ip4(s) {
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(s || "").replace(/^::ffff:/i, ""));
    if (!m) return null;
    var n = 0;
    for (var i = 1; i <= 4; i++) { var o = +m[i]; if (o > 255) return null; n = n * 256 + o; }
    return n;
  }
  function inCidr(ip, cidr) {
    var p = String(cidr).split("/");
    var base = ip4(p[0]);
    var bits = p.length > 1 ? +p[1] : 32;
    if (ip == null || base == null || !(bits >= 0 && bits <= 32)) return false;
    var size = Math.pow(2, 32 - bits);
    return Math.floor(ip / size) === Math.floor(base / size);
  }
  /** An IPv4 range "a-b" (or "a-50") as [lo, hi], else null. */
  function range4(q) {
    var p = String(q).split("-");
    if (p.length !== 2) return null;
    var lo = ip4(p[0].trim());
    var b = p[1].trim();
    var hi = /^\d{1,3}$/.test(b) && lo != null ? (Number(b) <= 255 ? Math.floor(lo / 256) * 256 + Number(b) : null) : ip4(b);
    return lo != null && hi != null && hi >= lo ? [lo, hi] : null;
  }
  function inEntry(ip, entry) {
    if (ip == null) return false;
    var r = String(entry).indexOf("-") >= 0 ? range4(entry) : null;
    return r ? ip >= r[0] && ip <= r[1] : inCidr(ip, entry);
  }
  var CIDR4 = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
  var CIDR6 = /^[0-9a-f:]+(\/\d{1,3})?$/i;
  /** Why a typed Custom entry can't be added, or null. The server checks again. */
  function entryProblem(q) {
    if (!q) return "Type a CIDR, an address or a range.";
    if (q.indexOf("-") >= 0) {
      var r = range4(q);
      if (!r) return "A range runs first to last, like 10.20.4.10-10.20.4.50.";
      if (r[0] === 0 && r[1] === 4294967295) return "That range covers every address, which would register every browser on the internet.";
      return null;
    }
    if (CIDR4.test(q)) {
      var parts = q.split("/");
      if (ip4(parts[0]) == null || (parts.length > 1 && +parts[1] > 32)) return "That isn't a valid address or CIDR.";
    } else if (!(q.indexOf(":") >= 0 && CIDR6.test(q))) {
      return "Type a CIDR (10.20.0.0/16), an address (10.20.4.17) or a range (10.20.4.10-10.20.4.50).";
    }
    if (/\/0+$/.test(q)) return "That range covers every address, which would register every browser on the internet.";
    return null;
  }

  // ─── State ───────────────────────────────────────────────────────────────────

  function gateSettings() {
    var s = state.settings;
    return {
      enabled: s.enabled, lifetimeDays: s.lifetimeDays, graceSeconds: s.graceSeconds, pendingMax: s.pendingMax,
      enrollCodeMinutes: s.enrollCodeMinutes, maxActive: s.maxActive, selfRegistration: s.selfRegistration,
      autoRegister: {
        enabled: s.autoRegister.enabled, scope: s.autoRegister.scope,
        cidrs: s.autoRegister.scope === "custom" ? s.autoRegister.cidrs.slice() : [],
        networkFilter: s.autoRegister.scope === "discovered" && !state.filterAll ? state.filterTree : null,
      },
      selfApproval: s.selfApproval,
    };
  }
  function approverConfig() {
    return { admins: state.admins, roleIds: state.roleIds.slice(), tags: state.tags.slice(), userIds: state.userIds.slice() };
  }
  function approverSnapshot(cfg) {
    return JSON.stringify({ admins: cfg.admins, roleIds: cfg.roleIds.slice().sort(), tags: cfg.tags.slice().sort(), userIds: cfg.userIds.slice().sort() });
  }
  function gateSnapshot(s) { return JSON.stringify(s); }
  function isLocked(field) { return !!state.locked[field]; }

  /**
   * The tab's HTML. `data` is GET /devices/settings and `approvers` GET
   * /devices/approvers; either null when it failed. Empty for anyone but an
   * administrator (the tab button is not drawn either).
   */
  function tabHtml(data, approvers) {
    if (!data || !approvers) {
      state = null;
      return '<p class="hint">Could not load the browser registration settings.</p>';
    }
    var locked = {};
    (data.locked || []).forEach(function (l) { locked[l.field] = l.envVar; });
    var s = data.settings;
    state = {
      settings: {
        enabled: s.enabled === true, lifetimeDays: s.lifetimeDays, graceSeconds: s.graceSeconds, pendingMax: s.pendingMax,
        enrollCodeMinutes: s.enrollCodeMinutes, maxActive: s.maxActive, selfRegistration: s.selfRegistration === true,
        autoRegister: { enabled: !!(s.autoRegister && s.autoRegister.enabled), scope: (s.autoRegister && s.autoRegister.scope) || "rfc1918", cidrs: ((s.autoRegister && s.autoRegister.cidrs) || []).slice() },
        selfApproval: s.selfApproval || "off",
      },
      locked: locked,
      limits: data.limits || {},
      yourIp: data.yourIp || "",
      // "Which networks?": null stored = every discovered network.
      filterAll: !(s.autoRegister && s.autoRegister.networkFilter),
      filterTree: (s.autoRegister && s.autoRegister.networkFilter) || { op: "and", children: [] },
      builder: null,
      filterMeta: data.networkFilterMeta || null,
      netPreview: null, netPreviewTimer: null, netPreviewSeq: 0, netProblem: null,
      typedProblem: null,
      admins: approvers.config.admins !== false,
      // Only roles Choose Roles offers (never readonly / restricted, a role an
      // API token is bound to, or an admin-equivalent one): the server drops
      // any other stored id when it resolves the list.
      roleIds: (approvers.config.roleIds || []).filter(function (id) {
        return (approvers.roles || []).some(function (r) { return r.id === id && r.choosable; });
      }),
      tags: (approvers.config.tags || []).slice(),
      userIds: (approvers.config.userIds || []).slice(),
      roles: approvers.roles || [],
      accounts: approvers.accounts || [],
      summary: approvers.summary || { approvers: 0, withoutEmail: 0, unreachable: 0 },
      gateOriginal: "", apprOriginal: "",
      onValidity: null, previewTimer: null, previewSeq: 0,
    };
    state.gateOriginal = gateSnapshot(gateSettings());
    state.apprOriginal = approverSnapshot(approverConfig());

    var st = state.settings;
    var anyLocked = Object.keys(locked).length > 0;
    // One wording for every field the .env sets: a lock, the words, the
    // variable. A block (not a flex row), so a narrow column wraps it as text
    // instead of stacking each piece on its own line.
    function lockLine(field) {
      return '<div class="dr-lock">' + LOCK_SVG + "Set in the server's .env file (" +
        '<code>' + escapeHtml(locked[field]) + '</code>)</div>';
    }
    function toggle(id, label, on, field) {
      var dis = field && isLocked(field) ? " disabled" : "";
      return '<div class="dr-sw">' +
        '<label class="toggle-switch"><input type="checkbox" id="' + id + '"' + (on ? " checked" : "") + dis + ' aria-label="' + escapeHtml(label) + '"><span class="toggle-slider"></span></label>' +
        '<div><div class="dr-swt">' + escapeHtml(label) + '</div>' + (field && isLocked(field) ? lockLine(field) : "") + '</div></div>';
    }
    var numbers = NUMBERS.map(function (n) {
      var lim = state.limits[n.key] || [1, 100000];
      var dis = isLocked(n.key) ? " disabled" : "";
      return '<div class="form-group"><label for="' + n.id + '">' + escapeHtml(n.label) + '</label>' +
        '<input id="' + n.id + '" type="number" data-dr-num="' + n.key + '" value="' + escapeHtml(String(st[n.key])) + '" min="' + lim[0] + '" max="' + lim[1] + '" step="1"' + dis + '>' +
        (isLocked(n.key) ? lockLine(n.key) : '<div class="hint">' + escapeHtml(n.hint) + '</div>') + '</div>';
    }).join("");

    var adminMembers = state.roles.filter(function (r) { return r.adminEquivalent; }).reduce(function (n, r) { return n + r.members; }, 0);

    return '' +
      (anyLocked ? '<div class="dr-info">Some of these settings are set in the server\'s .env file, which wins over this tab: each shows the value .env sets, locked. Delete a line from .env and restart Polaris, and that setting goes back to its default here (Require Browser Registration: off).</div>' : "") +
      '<div style="margin-top:.9rem">' + toggle("dr-enabled", "Require Browser Registration", st.enabled, "enabled") + '</div>' +
      '<p class="dr-sec">Lifetimes and limits</p>' +
      '<div class="dr-num">' + numbers + '</div>' +
      '<div style="margin-top:.9rem">' + toggle("dr-self", "Self-Registration", st.selfRegistration, null) + '</div>' +
      toggle("dr-auto", "Auto-Registration", st.autoRegister.enabled, "autoRegister") +
      '<div class="dr-auto" id="dr-auto-panel"></div>' +
      '<div id="dr-appr-head"></div>' +
      '<label class="dr-row"><input type="checkbox" id="dr-admins"' + (state.admins ? " checked" : "") + ' aria-label="Administrators"> Administrators' +
        ' <span class="dr-meta">' + plural(adminMembers, "person", "people") + '</span></label>' +
      '<div class="dr-chips" id="dr-chips" style="margin-top:.4rem"></div>' +
      '<div style="display:flex;gap:.5rem;flex-wrap:wrap">' +
        '<button class="btn btn-sm btn-secondary" type="button" id="dr-choose-roles">Choose Roles</button>' +
        '<button class="btn btn-sm btn-secondary" type="button" id="dr-choose-tags">Choose Tags</button>' +
        '<button class="btn btn-sm btn-secondary" type="button" id="dr-choose-people">Choose People</button>' +
        '<button class="btn btn-sm btn-secondary" type="button" id="dr-reset-approvers" style="margin-left:auto">Reset to default</button>' +
      '</div>' +
      '<p class="dr-sum" id="dr-summary" aria-live="polite"></p>' +
      '<fieldset class="dr-selfapp"><legend class="dr-sec">Approving their own browsers</legend>' +
        selfRadio("off", "Nobody", "another approver must approve it (default)") +
        selfRadio("admins", "Administrators", "admin-equivalent accounts only") +
        selfRadio("approvers", "Any approver", "") +
        '<p class="hint" id="dr-selfapp-hint" style="margin:.3rem 0 0"></p>' +
      '</fieldset>';
  }

  function selfRadio(value, label, meta) {
    return '<label class="dr-row"><input type="radio" name="dr-selfapp" value="' + value + '"' +
      (state.settings.selfApproval === value ? " checked" : "") + '> ' + escapeHtml(label) +
      (meta ? ' <span class="dr-meta">' + escapeHtml(meta) + '</span>' : "") + '</label>';
  }

  var SELF_HINTS = {
    off: "",
    admins: "An administrator signing in on a new browser can approve it on the registration screen, or from another of their browsers. Other approvers ask like anyone else. Every approver is emailed each time.",
    approvers: "Anyone on this list signing in on a new browser can approve it on the registration screen, or from another of their browsers. Every approver is emailed each time.",
  };
  function drawSelfHint() {
    var el = document.getElementById("dr-selfapp-hint");
    if (!el) return;
    el.textContent = SELF_HINTS[state.settings.selfApproval] || "";
    el.hidden = !el.textContent;
  }

  // ─── Approvers / Notify ──────────────────────────────────────────────────────

  function drawApproverHead() {
    var el = document.getElementById("dr-appr-head");
    if (!el) return;
    // How they hear: each person's own choice in the account menu
    // (Notifications: email, push or both), email when push can't reach them.
    var how = ' Each is notified the way they chose in their account menu: email, push or both.';
    el.innerHTML = state.settings.selfRegistration
      ? '<p class="dr-sec">Notify</p><p class="hint" style="margin:0 0 .4rem">Notified every time someone registers a browser, so one nobody expected can be revoked. They can still approve requests and issue enrollment codes. At least one selection must be made.' + how + '</p>'
      : '<p class="dr-sec">Approvers</p><p class="hint" style="margin:0 0 .4rem">Select Browser Registration Approvers. At least one selection must be made.' + how + '</p>';
  }

  function chipHtml(kind, value, label) {
    return '<span class="badge dr-chip">' + escapeHtml(label) +
      ' <button type="button" data-dr-remove-' + kind + '="' + escapeHtml(value) + '" aria-label="Remove ' + escapeHtml(label) + '">&times;</button></span>';
  }

  function drawChips() {
    var box = document.getElementById("dr-chips");
    if (!box) return;
    var chips = state.roleIds.map(function (id) {
      var r = state.roles.find(function (x) { return x.id === id; });
      return chipHtml("role", id, "Role: " + (r ? r.name : id));
    }).concat(state.tags.map(function (t) { return chipHtml("tag", t, "Tag: " + t); }))
      .concat(state.userIds.map(function (id) {
        var a = state.accounts.find(function (x) { return x.id === id; });
        return chipHtml("user", id, a ? accountLabel(a) : id);
      }));
    box.innerHTML = chips.join("");
  }

  function unreachable(s) { return s.unreachable != null ? s.unreachable : s.withoutEmail; }

  function blocked() {
    return !!state && state.summary.approvers - unreachable(state.summary) < 1;
  }

  function drawSummary() {
    var el = document.getElementById("dr-summary");
    if (!el) return;
    var s = state.summary;
    var ok = !blocked();
    el.classList.toggle("dr-err", !ok);
    el.setAttribute("role", ok ? "status" : "alert");
    var u = unreachable(s);
    if (!ok) {
      el.textContent = s.approvers
        ? "Nobody on this list can be notified (no email address, and no push device), so nobody would hear about a browser. Choose at least one person who can before you save."
        : "Nobody is selected. Choose at least one approver before you save.";
    } else {
      var parts = [];
      if (s.byEmail != null) {
        if (s.byEmail) parts.push(s.byEmail + " by email");
        if (s.byPush) parts.push(s.byPush + " by push");
      }
      el.textContent = plural(s.approvers, "person", "people") + (parts.length ? " (" + parts.join(", ") + ")" : "") + "." +
        (u ? " " + u + (u === 1 ? " has" : " have") + " no email address or push device, so they won't be notified." : "");
    }
    if (state.onValidity) state.onValidity(ok);
  }

  function schedulePreview() {
    if (state.previewTimer) clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(async function () {
      var seq = ++state.previewSeq;
      try {
        var s = await api.devices.previewApprovers(approverConfig());
        if (seq !== state.previewSeq) return;
        state.summary = s;
        drawSummary();
      } catch (_) {
        // Leave the last summary; Save still meets the server's own check.
      }
    }, 200);
  }

  function approversChanged() { drawChips(); schedulePreview(); }

  // ─── Auto-Registration panel ─────────────────────────────────────────────────

  function ensureBuilder() {
    if (state.builder || !state.filterMeta || !window.PolarisConditionBuilder) return state.builder;
    state.builder = window.PolarisConditionBuilder.create({
      meta: state.filterMeta,
      // Typed values only: no list of networks is offered (or shipped).
      valueOptions: function () { return []; },
      onChange: function () { collectFilter(); scheduleNetPreview(); },
    });
    return state.builder;
  }

  /** The builder's DOM → state.filterTree (the DOM order IS the tree). */
  function collectFilter() {
    var root = document.querySelector("#dr-net-root > .scg-group");
    if (root && state.builder) state.filterTree = state.builder.collect(root);
  }

  function drawAuto() {
    var el = document.getElementById("dr-auto-panel");
    if (!el) return;
    var a = state.settings.autoRegister;
    if (!a.enabled) { el.innerHTML = ""; return; }
    var dis = isLocked("autoRegister") ? " disabled" : "";
    function radio(value, label, meta) {
      return '<label class="dr-row"><input type="radio" name="dr-scope" value="' + value + '"' + (a.scope === value ? " checked" : "") + dis + '> ' +
        escapeHtml(label) + ' <span class="dr-meta">' + escapeHtml(meta) + '</span></label>';
    }
    var html = '<fieldset><legend>Which addresses count as internal</legend>' +
      radio("rfc1918", "Private ranges (RFC 1918)", RFC1918.join(", ")) +
      radio("discovered", "Discovered networks", "the networks in IP management, read at sign-in") +
      radio("custom", "Custom", "type CIDRs, addresses or ranges") +
      '</fieldset>';
    if (a.scope === "discovered") {
      var b = ensureBuilder();
      html += '<label class="dr-row" style="margin-top:.35rem"><input type="checkbox" id="dr-net-all"' + (state.filterAll ? " checked" : "") + dis + '> All discovered networks</label>';
      if (!state.filterAll) {
        html += b
          ? '<p class="dr-sec" style="margin-top:.5rem">Which networks?</p>' +
            '<p class="hint" style="margin:0 0 .4rem">A network counts when the conditions select it. Use "is not" conditions to leave networks out.</p>' +
            '<div id="dr-net-root">' + b.groupHtml(state.filterTree, 0) + '</div>'
          : '<p class="hint dr-err">The condition builder could not load. Reload the page.</p>';
      }
      html += '<div class="dr-netprev" id="dr-net-preview" aria-live="polite"></div>';
    } else if (a.scope === "custom") {
      if (a.cidrs.length > MAX_RANGES) {
        html += '<p class="hint dr-err" role="alert">' + a.cidrs.length + " ranges are listed; at most " + MAX_RANGES + " can be saved. Remove some, or choose a wider range that covers them.</p>";
      }
      html += '<div id="dr-ic-list">' + a.cidrs.map(function (c) {
        return '<div class="ic-net"><span class="mono">' + escapeHtml(c) + '</span>' +
          (dis ? "" : '<button class="ic-x" type="button" data-dr-ic-remove="' + escapeHtml(c) + '" aria-label="Remove ' + escapeHtml(c) + '">&times;</button>') + '</div>';
      }).join("") + '</div>';
      if (!dis) {
        html += '<div class="dr-typed">' +
          '<label for="dr-ic-q" class="hint" style="display:block;margin-bottom:.2rem">Add: a CIDR (10.70.0.0/16), an address (10.70.4.17) or a range (10.70.4.10-10.70.4.50)</label>' +
          '<div style="display:flex;gap:.5rem"><input id="dr-ic-q" type="text" placeholder="10.70.0.0/16" autocomplete="off"' + (a.cidrs.length >= MAX_RANGES ? " disabled" : "") + '>' +
          '<button class="btn btn-sm btn-secondary" type="button" id="dr-ic-add"' + (a.cidrs.length >= MAX_RANGES ? " disabled" : "") + '>Add</button></div>' +
          '<p class="hint dr-err" id="dr-ic-err" role="alert"' + (state.typedProblem ? "" : " hidden") + '>' + escapeHtml(state.typedProblem || "") + '</p></div>';
      }
    }
    html += '<p class="hint" id="dr-yourip" style="margin:.3rem 0 0"></p>';
    el.innerHTML = html;
    if (a.scope === "discovered" && !state.filterAll && state.builder) {
      var root = document.getElementById("dr-net-root");
      if (root) state.builder.seedIfEmpty(root);
      if (dis) root.querySelectorAll("input,select,button").forEach(function (x) { x.disabled = true; });
    }
    if (a.scope === "discovered") { drawNetPreview(); scheduleNetPreview(true); }
    drawYourIp();
  }

  /** "Polaris sees your address as X (inside / outside)". */
  function drawYourIp() {
    var el = document.getElementById("dr-yourip");
    if (!el || !state.yourIp) return;
    var a = state.settings.autoRegister;
    var inside = null;
    if (a.scope === "discovered") inside = state.netPreview ? state.netPreview.ipInside : null;
    else {
      var me = ip4(state.yourIp);
      if (me != null) inside = (a.scope === "custom" ? a.cidrs : RFC1918).some(function (r) { return inEntry(me, r); });
    }
    el.textContent = "Polaris sees your address as " + state.yourIp +
      (inside === true ? " (inside these networks)." : inside === false ? " (outside these networks)." : ".");
  }

  function drawNetPreview() {
    var el = document.getElementById("dr-net-preview");
    if (!el) return;
    if (state.netProblem) {
      el.innerHTML = '<p class="hint dr-err" role="alert">' + escapeHtml(state.netProblem) + '</p>';
      return;
    }
    var p = state.netPreview;
    if (!p) { el.innerHTML = '<p class="hint">Counting networks…</p>'; return; }
    var head = state.filterAll
      ? "All " + plural(p.total, "network", "networks") + " in IP management."
      : plural(p.count, "network", "networks") + " of " + p.total + " in IP management match.";
    var more = p.count > p.matched.length ? '<p class="hint" style="margin:.2rem 0 0">Showing the first ' + p.matched.length + ".</p>" : "";
    el.innerHTML = '<p class="dr-netcount">' + escapeHtml(head) + '</p>' +
      (p.matched.length
        ? '<div class="dr-netlist">' + p.matched.map(function (n) {
            return '<div class="ic-net"><span class="mono">' + escapeHtml(n.cidr) + '</span><span class="ic-name">' + escapeHtml(n.name || "") + '</span></div>';
          }).join("") + '</div>' + more
        : '<p class="hint">' + (p.total ? "No network matches, so no browser would be registered automatically." : "No networks are in IP management yet.") + '</p>');
  }

  /** Ask the server what the filter selects (debounced; `now` skips the wait). */
  function scheduleNetPreview(now) {
    if (state.netPreviewTimer) clearTimeout(state.netPreviewTimer);
    var run = async function () {
      var filter = state.filterAll ? null : state.filterTree;
      var problem = filter && state.builder ? state.builder.validate(filter) : null;
      state.netProblem = problem;
      if (problem) { drawNetPreview(); return; }
      var seq = ++state.netPreviewSeq;
      try {
        var res = await api.devices.previewNetworks({ networkFilter: filter });
        if (seq !== state.netPreviewSeq) return;
        state.netPreview = res;
      } catch (err) {
        if (seq !== state.netPreviewSeq) return;
        state.netProblem = (err && err.message) || "Could not count the networks.";
      }
      drawNetPreview();
      drawYourIp();
    };
    if (now) run(); else state.netPreviewTimer = setTimeout(run, 300);
  }

  function addTyped() {
    var input = document.getElementById("dr-ic-q");
    if (!input) return;
    var a = state.settings.autoRegister;
    var c = input.value.trim();
    var problem = entryProblem(c);
    if (!problem && a.cidrs.indexOf(c) >= 0) problem = c + " is already listed.";
    if (!problem && a.cidrs.length >= MAX_RANGES) problem = "At most " + MAX_RANGES + " can be listed.";
    state.typedProblem = problem;
    if (!problem) a.cidrs.push(c);
    drawAuto();
    var again = document.getElementById("dr-ic-q");
    if (again) { if (problem) again.value = c; again.focus(); }
  }

  // ─── Choosers ────────────────────────────────────────────────────────────────

  async function openTagChooser() {
    var catalog = [];
    var failed = false;
    try {
      var res = await api.serverSettings.tagCatalog();
      catalog = ((res && res.tags) || []).filter(function (t) { return t && t.name; });
    } catch (_) { failed = true; }
    var selected = state.tags.slice();
    var cats = {};
    var known = {};
    catalog.forEach(function (t) {
      var cat = t.category || "General";
      (cats[cat] = cats[cat] || []).push(t);
      known[t.name.toLowerCase()] = true;
    });
    var chips = "";
    Object.keys(cats).sort().forEach(function (cat) {
      chips += '<div class="tag-picker-category"><span class="tag-picker-cat-label">' + escapeHtml(cat) + '</span>';
      cats[cat].forEach(function (t) { chips += _tagChipHTML(t.name, t.color, selected.indexOf(t.name) >= 0); });
      chips += '</div>';
    });
    // A chosen tag no longer in the catalogue stays offered, so OK keeps it.
    var orphans = selected.filter(function (n) { return !known[n.toLowerCase()]; });
    if (orphans.length) {
      chips += '<div class="tag-picker-category"><span class="tag-picker-cat-label">Not in the tag list</span>';
      orphans.forEach(function (n) { chips += _tagChipHTML(n, "", true); });
      chips += '</div>';
    }
    if (!chips) chips = '<p class="hint" style="margin:0">' + (failed ? "Could not load the tag list." : "No tags yet.") + '</p>';

    var ov = buildOverlay(1300, "Choose Tags",
      '<p class="hint" style="margin:0 0 .75rem">Everyone whose account carries a chosen tag is on the list. Click a tag to select it.</p>' +
      '<div class="tag-picker" id="dr-tag-picker">' + chips + '</div>',
      '<span class="dr-count" id="dr-tag-count"></span>' +
      '<button type="button" class="btn btn-secondary" data-dr-cancel>Cancel</button>' +
      '<button type="button" class="btn btn-primary" data-dr-ok>OK</button>');
    var root = ov.overlay;
    var picker = root.querySelector("#dr-tag-picker");
    // Not f-tags-cb: getTagFieldValue reads that name across the document.
    picker.querySelectorAll('input[name="f-tags-cb"]').forEach(function (cb) { cb.name = "dr-tag-cb"; });
    function ticked() {
      return Array.prototype.map.call(picker.querySelectorAll('input[type="checkbox"]:checked'), function (cb) { return cb.value; });
    }
    function count() {
      var n = ticked().length;
      root.querySelector("#dr-tag-count").textContent = n ? plural(n, "tag", "tags") + " selected" : "";
    }
    picker.addEventListener("change", function (e) {
      var cb = e.target;
      if (!cb || cb.type !== "checkbox") return;
      var label = cb.parentElement;
      label.classList.toggle("selected", cb.checked);
      if (label.classList.contains("hue-pill")) {
        label.classList.toggle("hue-strong", cb.checked);
        label.classList.toggle("hue-off", !cb.checked);
      }
      count();
    });
    count();
    root.querySelector("[data-dr-cancel]").addEventListener("click", function () { ov.close(); });
    root.querySelector("[data-dr-ok]").addEventListener("click", function () {
      state.tags = ticked();
      ov.close();
      approversChanged();
    });
  }

  /** Choose Roles: the roles the server marks choosable, as a tickable list. */
  function openRoleChooser() {
    var selected = state.roleIds.slice();
    var offered = state.roles.filter(function (r) { return r.choosable; });
    var rows = offered.map(function (r) {
      var on = selected.indexOf(r.id) >= 0;
      return '<tr data-dr-role-row="' + escapeHtml(r.id) + '"' + (on ? ' class="selected"' : "") + '>' +
        '<td class="cb"><input type="checkbox"' + (on ? " checked" : "") + ' aria-label="Select ' + escapeHtml(r.name) + '"></td>' +
        '<td>' + escapeHtml(r.name) + '</td><td>' + plural(r.members, "person", "people") + '</td></tr>';
    }).join("");
    var ov = buildOverlay(1300, "Choose Roles",
      '<p class="hint" style="margin:0 0 .6rem">Everyone in a chosen role becomes an approver. Administrators are covered by their own box; read-only, restricted and roles an API token uses aren\'t offered.</p>' +
      '<div class="table-wrapper dr-people-table"><table><thead><tr><th class="cb"></th><th>Role</th><th>Members</th></tr></thead>' +
      '<tbody id="dr-role-body">' + (rows || '<tr><td colspan="3" class="hint">No roles can be chosen.</td></tr>') + '</tbody></table></div>',
      '<span class="dr-count" id="dr-role-count"></span>' +
      '<button type="button" class="btn btn-secondary" data-dr-cancel>Cancel</button>' +
      '<button type="button" class="btn btn-primary" data-dr-ok>Done</button>', null, true);
    var root = ov.overlay;
    var body = root.querySelector("#dr-role-body");
    function count() {
      root.querySelector("#dr-role-count").textContent = selected.length ? selected.length + " selected" : "";
    }
    body.addEventListener("click", function (e) {
      var tr = e.target.closest("tr[data-dr-role-row]");
      if (!tr) return;
      var box = tr.querySelector("input");
      var on = e.target === box ? box.checked : !box.checked;
      var id = tr.getAttribute("data-dr-role-row");
      var i = selected.indexOf(id);
      if (on && i < 0) selected.push(id);
      if (!on && i >= 0) selected.splice(i, 1);
      tr.classList.toggle("selected", on);
      box.checked = on;
      count();
    });
    count();
    root.querySelector("[data-dr-cancel]").addEventListener("click", function () { ov.close(); });
    root.querySelector("[data-dr-ok]").addEventListener("click", function () {
      state.roleIds = state.roleIds.filter(function (id) { return selected.indexOf(id) >= 0; })
        .concat(selected.filter(function (id) { return state.roleIds.indexOf(id) < 0; }));
      ov.close();
      approversChanged();
    });
  }

  function openPeopleChooser() {
    var selected = state.userIds.slice();
    var rows = state.accounts.map(function (a) {
      var on = selected.indexOf(a.id) >= 0;
      var name = a.displayName || a.username;
      return '<tr data-dr-acct="' + escapeHtml(a.id) + '"' + (on ? ' class="selected"' : "") +
        ' data-dr-search="' + escapeHtml((name + " " + a.username + " " + (a.email || "") + " " + a.role).toLowerCase()) + '">' +
        '<td class="cb"><input type="checkbox"' + (on ? " checked" : "") + ' aria-label="Select ' + escapeHtml(name) + '"></td>' +
        '<td>' + escapeHtml(name) + '</td><td>' + escapeHtml(a.username) + '</td><td>' + escapeHtml(a.role) + '</td>' +
        '<td>' + (a.email ? escapeHtml(a.email) : '<span class="hint">no email address</span>') + '</td></tr>';
    }).join("");
    var ov = buildOverlay(1300, "Address book · Polaris users",
      '<p class="hint" style="margin:0 0 .6rem">Only accounts on this Polaris install. Contacts, directory people and lists aren\'t offered: everyone on the list must be able to sign in.</p>' +
      '<div class="form-group" style="margin-bottom:8px"><input type="text" class="input" id="dr-people-search" placeholder="Search accounts" aria-label="Search accounts"></div>' +
      '<div class="table-wrapper dr-people-table"><table><thead><tr><th class="cb"></th><th>Name</th><th>Username</th><th>Role</th><th>Email</th></tr></thead>' +
      '<tbody id="dr-people-body">' + (rows || '<tr><td colspan="5" class="hint">No accounts.</td></tr>') + '</tbody></table></div>',
      '<span class="dr-count" id="dr-people-count"></span>' +
      '<button type="button" class="btn btn-secondary" data-dr-cancel>Cancel</button>' +
      '<button type="button" class="btn btn-primary" data-dr-ok>Add</button>', null, true);
    var root = ov.overlay;
    var body = root.querySelector("#dr-people-body");
    function count() {
      root.querySelector("#dr-people-count").textContent = selected.length ? selected.length + " selected" : "";
    }
    function setRow(tr, on) {
      var id = tr.getAttribute("data-dr-acct");
      var i = selected.indexOf(id);
      if (on && i < 0) selected.push(id);
      if (!on && i >= 0) selected.splice(i, 1);
      tr.classList.toggle("selected", on);
      tr.querySelector("input").checked = on;
      count();
    }
    // One delegated listener: a click anywhere on the row toggles it.
    body.addEventListener("click", function (e) {
      var tr = e.target.closest("tr[data-dr-acct]");
      if (!tr) return;
      var box = tr.querySelector("input");
      setRow(tr, e.target === box ? box.checked : !box.checked);
    });
    root.querySelector("#dr-people-search").addEventListener("input", function () {
      var q = this.value.trim().toLowerCase();
      body.querySelectorAll("tr[data-dr-acct]").forEach(function (tr) {
        tr.style.display = !q || tr.getAttribute("data-dr-search").indexOf(q) >= 0 ? "" : "none";
      });
    });
    count();
    root.querySelector("[data-dr-cancel]").addEventListener("click", function () { ov.close(); });
    root.querySelector("[data-dr-ok]").addEventListener("click", function () {
      // Keep the list's order: earlier picks first, new ones after.
      state.userIds = state.userIds.filter(function (id) { return selected.indexOf(id) >= 0; })
        .concat(selected.filter(function (id) { return state.userIds.indexOf(id) < 0; }));
      ov.close();
      approversChanged();
    });
  }

  // ─── Wiring ──────────────────────────────────────────────────────────────────

  /** Wire the drawn tab. `onValidity(ok)` is told whenever Save may or may not go ahead. */
  function wire(onValidity) {
    if (!state) return;
    state.onValidity = onValidity || null;
    drawApproverHead();
    drawAuto();
    drawChips();
    drawSummary();
    drawSelfHint();
    var panel = document.getElementById("tab-browser-registration");
    if (!panel) return;
    // The builder's listeners go on the stable Auto-Registration container,
    // once: its rows are redrawn inside it from state.filterTree.
    var autoPanel = document.getElementById("dr-auto-panel");
    if (autoPanel && ensureBuilder()) state.builder.wire(autoPanel, "#dr-net-root");
    panel.addEventListener("change", function (e) {
      var t = e.target;
      var st = state.settings;
      if (t.id === "dr-enabled") { st.enabled = t.checked; return; }
      if (t.id === "dr-self") { st.selfRegistration = t.checked; drawApproverHead(); return; }
      if (t.id === "dr-auto") { st.autoRegister.enabled = t.checked; drawAuto(); return; }
      if (t.name === "dr-scope") {
        collectFilter();
        st.autoRegister.scope = t.value;
        state.typedProblem = null;
        drawAuto();
        return;
      }
      if (t.id === "dr-net-all") {
        collectFilter();
        state.filterAll = t.checked;
        state.netPreview = null;
        drawAuto();
        return;
      }
      if (t.name === "dr-selfapp") { st.selfApproval = t.value; drawSelfHint(); return; }
      var num = t.getAttribute && t.getAttribute("data-dr-num");
      if (num) { var v = parseInt(t.value, 10); if (!isNaN(v)) st[num] = v; return; }
      if (t.id === "dr-admins") { state.admins = t.checked; schedulePreview(); }
    });
    panel.addEventListener("input", function (e) {
      if (e.target.id === "dr-ic-q" && state.typedProblem) {
        state.typedProblem = null;
        var errEl = document.getElementById("dr-ic-err");
        if (errEl) errEl.hidden = true;
      }
      var num = e.target.getAttribute && e.target.getAttribute("data-dr-num");
      if (num) { var v = parseInt(e.target.value, 10); if (!isNaN(v)) state.settings[num] = v; }
    });
    panel.addEventListener("keydown", function (e) {
      if (e.target.id !== "dr-ic-q") return;
      if (e.key === "Enter") { e.preventDefault(); addTyped(); }
      else if (e.key === "Escape") { e.target.value = ""; }
    });
    panel.addEventListener("click", function (e) {
      var t = e.target;
      if (t.id === "dr-ic-add") { addTyped(); return; }
      if (t.id === "dr-choose-roles") { openRoleChooser(); return; }
      if (t.id === "dr-choose-tags") { openTagChooser(); return; }
      if (t.id === "dr-choose-people") { openPeopleChooser(); return; }
      if (t.id === "dr-reset-approvers") {
        state.admins = true; state.roleIds = []; state.tags = []; state.userIds = [];
        var adm = document.getElementById("dr-admins");
        if (adm) adm.checked = true;
        approversChanged();
        return;
      }
      var rm = t.closest && t.closest("[data-dr-ic-remove]");
      if (rm) {
        var c = rm.getAttribute("data-dr-ic-remove");
        state.settings.autoRegister.cidrs = state.settings.autoRegister.cidrs.filter(function (x) { return x !== c; });
        drawAuto();
        return;
      }
      var role = t.getAttribute && t.getAttribute("data-dr-remove-role");
      if (role != null) { state.roleIds = state.roleIds.filter(function (x) { return x !== role; }); approversChanged(); return; }
      var tag = t.getAttribute && t.getAttribute("data-dr-remove-tag");
      if (tag != null) { state.tags = state.tags.filter(function (x) { return x !== tag; }); approversChanged(); return; }
      var user = t.getAttribute && t.getAttribute("data-dr-remove-user");
      if (user != null) { state.userIds = state.userIds.filter(function (x) { return x !== user; }); approversChanged(); }
    });
  }

  function gateDirty() { if (state) collectFilter(); return !!state && gateSnapshot(gateSettings()) !== state.gateOriginal; }
  function approversDirty() { return !!state && approverSnapshot(approverConfig()) !== state.apprOriginal; }
  function isDirty() { return gateDirty() || approversDirty(); }

  // ─── Save dialogs ────────────────────────────────────────────────────────────

  /** "Can't turn the gate on yet", with which check failed. */
  function explainRefused(checks) {
    return new Promise(function (resolve) {
      var c = checks || {};
      function row(ok, text, detail) {
        var icon = ok
          ? '<svg class="tr-ok" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" role="img" aria-label="Met"><path d="M5 12l5 5 9-10"></path></svg>'
          : '<svg class="tr-no" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" role="img" aria-label="Not met"><path d="M6 6l12 12M18 6L6 18"></path></svg>';
        return '<li>' + icon + '<span>' + escapeHtml(text) + (detail ? ' <span class="hint">' + escapeHtml(detail) + '</span>' : "") + '</span></li>';
      }
      var ov = buildOverlay(1300, "Can't turn the gate on yet",
        '<p style="margin:0;font-size:.9rem;color:var(--color-text-secondary)">Turning it on now could lock everyone out. Both of these must be true first:</p>' +
        '<ul class="tr-list">' +
          row(!!c.thisBrowserRegistered, "This browser is registered to you.", c.thisBrowserRegistered ? "" : "Your Browsers list doesn't show this browser as registered.") +
          row((c.approversWithBrowser || 0) > 0, "At least one approver has a registered browser.", (c.approversWithBrowser || 0) + " of " + (c.approvers || 0) + " do.") +
        '</ul>' +
        '<p class="hint" style="margin:0">While the gate is off, a browser is registered when it signs in, so these checks normally pass; they catch a revoked browser or approvers who never signed in. Locked out anyway? On the server, <code>npm run device:enroll-code -- &lt;username&gt;</code> prints a code.</p>',
        '<button type="button" class="btn btn-primary" data-dr-ok>OK</button>',
        function () { resolve(); });
      ov.overlay.querySelector("[data-dr-ok]").addEventListener("click", function () { ov.close(); });
    });
  }

  /**
   * Save what changed: the gate's settings, then the approver list.
   * Resolves true when it wrote, false when nothing had changed, "cancelled"
   * when turning the gate on was refused. Other errors throw.
   */
  async function save() {
    if (!state) return false;
    var wrote = false;
    if (gateDirty()) {
      var body = { settings: gateSettings() };
      var nf = body.settings.autoRegister.networkFilter;
      if (body.settings.autoRegister.enabled && nf && state.builder) {
        var problem = state.builder.validate(nf);
        if (problem) throw new Error("Which networks? " + problem);
      }
      try {
        await api.devices.saveSettings(body);
      } catch (err) {
        var code = err && err.data && err.data.code;
        if (code === "gate_enable_refused") {
          await explainRefused(err.data.checks);
          return "cancelled";
        } else {
          throw err;
        }
      }
      state.gateOriginal = gateSnapshot(body.settings);
      wrote = true;
    }
    if (approversDirty()) {
      var res = await api.devices.saveApprovers(approverConfig());
      state.apprOriginal = approverSnapshot(res.config || approverConfig());
      if (res.summary) state.summary = res.summary;
      wrote = true;
    }
    return wrote;
  }

  return {
    canSee: canSee, tabHtml: tabHtml, wire: wire, isDirty: isDirty, blocked: blocked, save: save,
    // Pure helpers, for tests.
    _inCidr: function (ip, cidr) { return inCidr(ip4(ip), cidr); },
    _inEntry: function (ip, entry) { return inEntry(ip4(ip), entry); },
    _entryProblem: entryProblem,
  };
})();
