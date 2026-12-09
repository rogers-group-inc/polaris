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
 *     ranges (RFC 1918) or Custom — networks from IP management, or typed;
 *   - the approver list, headed "Notify" while Self-Registration is on.
 * A value set in the server's .env wins: it is drawn disabled with a lock and
 * the variable's name.
 *
 * Saving: the gate's settings go first. A change that WEAKENS the gate comes
 * back 409 confirm_weaken with the list of changes; the tab asks, then saves
 * again confirmed (every approver is emailed). Turning the gate on can come
 * back 409 gate_enable_refused with why; the tab explains and saves nothing.
 * save() resolves to "cancelled" in both cases, so the modal stays open.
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
  function looksLikeRange(q) {
    return /^[0-9a-f:.]+(\/\d{1,3})?$/i.test(q) && (q.indexOf(".") >= 0 || q.indexOf(":") >= 0);
  }
  function coversEverything(q) { return /\/0+$/.test(q); }

  // ─── State ───────────────────────────────────────────────────────────────────

  function gateSettings() {
    var s = state.settings;
    return {
      enabled: s.enabled, lifetimeDays: s.lifetimeDays, graceSeconds: s.graceSeconds, pendingMax: s.pendingMax,
      enrollCodeMinutes: s.enrollCodeMinutes, maxActive: s.maxActive, selfRegistration: s.selfRegistration,
      autoRegister: { enabled: s.autoRegister.enabled, scope: s.autoRegister.scope, cidrs: s.autoRegister.scope === "custom" ? s.autoRegister.cidrs.slice() : [] },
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
      },
      locked: locked,
      limits: data.limits || {},
      yourIp: data.yourIp || "",
      networks: data.networks || [],
      prefill: (data.rfc1918Prefill || []).map(function (n) { return n.cidr; }),
      admins: approvers.config.admins !== false,
      roleIds: (approvers.config.roleIds || []).slice(),
      tags: (approvers.config.tags || []).slice(),
      userIds: (approvers.config.userIds || []).slice(),
      roles: approvers.roles || [],
      accounts: approvers.accounts || [],
      summary: approvers.summary || { approvers: 0, withoutEmail: 0 },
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
    var roleRows = state.roles.filter(function (r) { return !r.adminEquivalent; }).map(function (r) {
      var on = state.roleIds.indexOf(r.id) >= 0;
      return '<label class="dr-row"><input type="checkbox" data-dr-role="' + escapeHtml(r.id) + '"' + (on ? " checked" : "") +
        ' aria-label="' + escapeHtml(r.name) + '"> ' + escapeHtml(r.name) + ' <span class="dr-meta">' + plural(r.members, "person", "people") + '</span></label>';
    }).join("");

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
      (roleRows ? '<div class="dr-grid">' + roleRows + '</div>' : "") +
      '<div class="dr-chips" id="dr-chips" style="margin-top:.4rem"></div>' +
      '<div style="display:flex;gap:.5rem">' +
        '<button class="btn btn-sm btn-secondary" type="button" id="dr-choose-tags">Choose tags</button>' +
        '<button class="btn btn-sm btn-secondary" type="button" id="dr-choose-people">Choose people</button>' +
        '<button class="btn btn-sm btn-secondary" type="button" id="dr-reset-approvers" style="margin-left:auto">Reset to default</button>' +
      '</div>' +
      '<p class="dr-sum" id="dr-summary" aria-live="polite"></p>';
  }

  // ─── Approvers / Notify ──────────────────────────────────────────────────────

  function drawApproverHead() {
    var el = document.getElementById("dr-appr-head");
    if (!el) return;
    el.innerHTML = state.settings.selfRegistration
      ? '<p class="dr-sec">Notify</p><p class="hint" style="margin:0 0 .4rem">Emailed every time someone registers a browser, so one nobody expected can be revoked. They can still approve requests and issue enrollment codes. Default: Administrators.</p>'
      : '<p class="dr-sec">Approvers</p><p class="hint" style="margin:0 0 .4rem">Approve and reject requests and issue enrollment codes. Emailed about every request and about changes made here. Default: Administrators.</p>';
  }

  function chipHtml(kind, value, label) {
    return '<span class="badge dr-chip">' + escapeHtml(label) +
      ' <button type="button" data-dr-remove-' + kind + '="' + escapeHtml(value) + '" aria-label="Remove ' + escapeHtml(label) + '">&times;</button></span>';
  }

  function drawChips() {
    var box = document.getElementById("dr-chips");
    if (!box) return;
    var chips = state.tags.map(function (t) { return chipHtml("tag", t, "Tag: " + t); })
      .concat(state.userIds.map(function (id) {
        var a = state.accounts.find(function (x) { return x.id === id; });
        return chipHtml("user", id, a ? accountLabel(a) : id);
      }));
    box.innerHTML = chips.join("");
  }

  function blocked() {
    return !!state && state.summary.approvers - state.summary.withoutEmail < 1;
  }

  function drawSummary() {
    var el = document.getElementById("dr-summary");
    if (!el) return;
    var s = state.summary;
    var ok = !blocked();
    el.classList.toggle("dr-err", !ok);
    el.setAttribute("role", ok ? "status" : "alert");
    if (!ok) {
      el.textContent = "Nobody on this list has an email address, so nobody would hear about a browser. Choose at least one person with an email address before you save.";
    } else {
      el.textContent = plural(s.approvers, "person", "people") + "." +
        (s.withoutEmail ? " " + s.withoutEmail + (s.withoutEmail === 1 ? " has" : " have") + " no email address, so they won't be emailed." : "");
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

  function networkByCidr(c) {
    for (var i = 0; i < state.networks.length; i++) if (state.networks[i].cidr === c) return state.networks[i];
    return null;
  }

  function drawAuto() {
    var el = document.getElementById("dr-auto-panel");
    if (!el) return;
    var a = state.settings.autoRegister;
    if (!a.enabled) { el.innerHTML = ""; return; }
    var dis = isLocked("autoRegister") ? " disabled" : "";
    var custom = a.scope === "custom";
    var html = '<fieldset><legend>Which addresses count as internal</legend>' +
      '<label class="dr-row"><input type="radio" name="dr-scope" value="rfc1918"' + (custom ? "" : " checked") + dis + '> Private ranges (RFC 1918) <span class="dr-meta">' + RFC1918.join(", ") + '</span></label>' +
      '<label class="dr-row"><input type="radio" name="dr-scope" value="custom"' + (custom ? " checked" : "") + dis + '> Custom <span class="dr-meta">choose networks from IP management, or type ranges</span></label>' +
      '</fieldset>';
    if (custom) {
      html += '<p class="hint" style="margin:.35rem 0 .4rem">' + (state.prefill.length
        ? "Started with the " + plural(state.prefill.length, "private network", "private networks") + " already in IP management (a network inside another listed one is left out). Remove what shouldn't auto-register browsers."
        : "No private networks are in IP management yet. Type a range to add one.") + '</p>';
      if (a.cidrs.length > MAX_RANGES) {
        html += '<p class="hint dr-err" role="alert">' + a.cidrs.length + " ranges are listed; at most " + MAX_RANGES + " can be saved. Remove some, or choose a wider range that covers them.</p>";
      }
      html += '<div id="dr-ic-list">' + a.cidrs.map(function (c) {
        var n = networkByCidr(c);
        return '<div class="ic-net"><span class="mono">' + escapeHtml(c) + '</span><span class="ic-name">' + escapeHtml(n ? n.name : "") + '</span>' +
          '<span class="ic-src">' + (n ? "IP management" : "typed") + '</span>' +
          (dis ? "" : '<button class="ic-x" type="button" data-dr-ic-remove="' + escapeHtml(c) + '" aria-label="Remove ' + escapeHtml(c) + '">&times;</button>') + '</div>';
      }).join("") + '</div>';
      if (!dis) {
        html += '<div class="ic-combo">' +
          '<label for="dr-ic-q" class="hint" style="display:block;margin-bottom:.2rem">Add a network: type a range (10.70.0.0/16) or a network\'s name</label>' +
          '<input id="dr-ic-q" type="text" placeholder="10.70.0.0/16 or Plant" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="dr-ic-suggest">' +
          '<div class="aw-suggest" id="dr-ic-suggest" role="listbox"></div></div>';
      }
    }
    var ranges = custom ? a.cidrs : RFC1918;
    var me = ip4(state.yourIp);
    var inside = me != null && ranges.some(function (r) { return inCidr(me, r); });
    if (state.yourIp) {
      html += '<p class="hint" style="margin:.3rem 0 0">Polaris sees your address as ' + escapeHtml(state.yourIp) +
        (me != null ? (inside ? " (inside these ranges)." : " (outside these ranges).") : ".") + '</p>';
    }
    el.innerHTML = html;
  }

  /** The typeahead's choices for `q`: known networks, then the typed range. */
  function suggestions(q) {
    var chosen = state.settings.autoRegister.cidrs;
    var ql = q.trim().toLowerCase();
    if (!ql) return { items: [], typed: null, empty: null };
    var items = state.networks.filter(function (n) {
      return chosen.indexOf(n.cidr) < 0 && (n.cidr.toLowerCase().indexOf(ql) >= 0 || (n.name || "").toLowerCase().indexOf(ql) >= 0);
    }).slice(0, 8);
    var typed = null, empty = null;
    var raw = q.trim();
    if (looksLikeRange(raw) && !networkByCidr(raw) && chosen.indexOf(raw) < 0) {
      if (coversEverything(raw)) empty = "That range covers every address, which would register every browser on the internet.";
      else typed = raw;
    }
    if (!items.length && !typed && !empty) empty = "No network in IP management matches. Type a range like 10.70.0.0/16.";
    return { items: items, typed: typed, empty: empty };
  }

  function drawSuggest() {
    var input = document.getElementById("dr-ic-q");
    var box = document.getElementById("dr-ic-suggest");
    if (!input || !box) return;
    var s = suggestions(input.value);
    var open = input.value.trim().length > 0;
    box.classList.toggle("open", open);
    input.setAttribute("aria-expanded", open ? "true" : "false");
    box.innerHTML = s.items.map(function (n) {
      return '<div class="aw-suggest-item" role="option" data-dr-ic-add="' + escapeHtml(n.cidr) + '"><span class="mono">' + escapeHtml(n.cidr) + '</span> · ' + escapeHtml(n.name || "") + '</div>';
    }).join("") +
      (s.typed ? '<div class="aw-suggest-item" role="option" data-dr-ic-add="' + escapeHtml(s.typed) + '">Add ' + escapeHtml(s.typed) + ' as typed</div>' : "") +
      (s.empty ? '<div class="aw-suggest-empty">' + escapeHtml(s.empty) + '</div>' : "");
  }

  function addRange(c) {
    var a = state.settings.autoRegister;
    if (!c || a.cidrs.indexOf(c) >= 0 || coversEverything(c) || a.cidrs.length >= MAX_RANGES) return;
    a.cidrs.push(c);
    drawAuto();
    var input = document.getElementById("dr-ic-q");
    if (input) input.focus();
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

    var ov = buildOverlay(1300, "Choose tags",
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
    var panel = document.getElementById("tab-browser-registration");
    if (!panel) return;
    panel.addEventListener("change", function (e) {
      var t = e.target;
      var st = state.settings;
      if (t.id === "dr-enabled") { st.enabled = t.checked; return; }
      if (t.id === "dr-self") { st.selfRegistration = t.checked; drawApproverHead(); return; }
      if (t.id === "dr-auto") { st.autoRegister.enabled = t.checked; drawAuto(); return; }
      if (t.name === "dr-scope") {
        st.autoRegister.scope = t.value;
        // Custom starts from the private networks IP management already knows.
        if (t.value === "custom" && st.autoRegister.cidrs.length === 0) st.autoRegister.cidrs = state.prefill.slice();
        drawAuto();
        return;
      }
      var num = t.getAttribute && t.getAttribute("data-dr-num");
      if (num) { var v = parseInt(t.value, 10); if (!isNaN(v)) st[num] = v; return; }
      if (t.id === "dr-admins") { state.admins = t.checked; schedulePreview(); return; }
      var roleId = t.getAttribute && t.getAttribute("data-dr-role");
      if (roleId) {
        var i = state.roleIds.indexOf(roleId);
        if (t.checked && i < 0) state.roleIds.push(roleId);
        if (!t.checked && i >= 0) state.roleIds.splice(i, 1);
        schedulePreview();
      }
    });
    panel.addEventListener("input", function (e) {
      if (e.target.id === "dr-ic-q") drawSuggest();
      var num = e.target.getAttribute && e.target.getAttribute("data-dr-num");
      if (num) { var v = parseInt(e.target.value, 10); if (!isNaN(v)) state.settings[num] = v; }
    });
    panel.addEventListener("keydown", function (e) {
      if (e.target.id !== "dr-ic-q") return;
      if (e.key === "Enter") {
        e.preventDefault();
        var s = suggestions(e.target.value);
        var pick = s.typed || (s.items[0] && s.items[0].cidr);
        if (pick) addRange(pick);
      } else if (e.key === "Escape") {
        e.target.value = "";
        drawSuggest();
      }
    });
    // mousedown, not click: the input's blur must not close the list first.
    panel.addEventListener("mousedown", function (e) {
      var item = e.target.closest && e.target.closest("[data-dr-ic-add]");
      if (!item) return;
      e.preventDefault();
      addRange(item.getAttribute("data-dr-ic-add"));
    });
    panel.addEventListener("click", function (e) {
      var t = e.target;
      if (t.id === "dr-choose-tags") { openTagChooser(); return; }
      if (t.id === "dr-choose-people") { openPeopleChooser(); return; }
      if (t.id === "dr-reset-approvers") {
        state.admins = true; state.roleIds = []; state.tags = []; state.userIds = [];
        panel.querySelectorAll("[data-dr-role]").forEach(function (cb) { cb.checked = false; });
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
      var tag = t.getAttribute && t.getAttribute("data-dr-remove-tag");
      if (tag != null) { state.tags = state.tags.filter(function (x) { return x !== tag; }); approversChanged(); return; }
      var user = t.getAttribute && t.getAttribute("data-dr-remove-user");
      if (user != null) { state.userIds = state.userIds.filter(function (x) { return x !== user; }); approversChanged(); }
    });
  }

  function gateDirty() { return !!state && gateSnapshot(gateSettings()) !== state.gateOriginal; }
  function approversDirty() { return !!state && approverSnapshot(approverConfig()) !== state.apprOriginal; }
  function isDirty() { return gateDirty() || approversDirty(); }

  // ─── Save dialogs ────────────────────────────────────────────────────────────

  /** "Weaken browser registration?" Resolves true to go ahead. */
  function confirmWeaken(changes) {
    return new Promise(function (resolve) {
      var done = false;
      function finish(v) { if (done) return; done = true; ov.close(); resolve(v); }
      var n = state.summary.approvers;
      var ov = buildOverlay(1300, "Weaken browser registration?",
        '<p style="margin:0;font-size:.9rem;color:var(--color-text-secondary)">These changes make it easier to use Polaris from a browser nobody approved:</p>' +
        '<ul class="cw-list">' + changes.map(function (c) {
          return '<li>' + escapeHtml(c.label) + ': ' + escapeHtml(c.from) + ' → ' + escapeHtml(c.to) + '</li>';
        }).join("") + '</ul>' +
        '<p class="hint" style="margin:0">' + (n === 1 ? "The approver is" : "All " + n + " approvers are") +
        ' emailed that you made them, and a warning is written to Events.</p>',
        '<button type="button" class="btn btn-secondary" data-dr-cancel>Cancel</button>' +
        '<button type="button" class="btn btn-danger" data-dr-ok>Save changes</button>',
        function () { if (!done) { done = true; resolve(false); } });
      ov.overlay.querySelector("[data-dr-cancel]").addEventListener("click", function () { finish(false); });
      ov.overlay.querySelector("[data-dr-ok]").addEventListener("click", function () { finish(true); });
    });
  }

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
   * Save what changed: the gate's settings (asking first when they weaken
   * it), then the approver list. Resolves true when it wrote, false when
   * nothing had changed, "cancelled" when the person backed out or turning
   * the gate on was refused. Other errors throw.
   */
  async function save() {
    if (!state) return false;
    var wrote = false;
    if (gateDirty()) {
      var body = { settings: gateSettings() };
      try {
        await api.devices.saveSettings(body);
      } catch (err) {
        var code = err && err.data && err.data.code;
        if (code === "confirm_weaken") {
          if (!(await confirmWeaken(err.data.changes || []))) return "cancelled";
          await api.devices.saveSettings({ settings: body.settings, confirmed: true });
        } else if (code === "gate_enable_refused") {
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
  };
})();
