/**
 * public/js/users-device-registration.js — the Device Registration tab of the
 * Users page's Settings modal (business rule 212(c)).
 *
 * Who approves registered devices: administrators (optional), roles, user tags
 * and named accounts. Everyone the list resolves to may approve, reject and
 * revoke devices and issue enrollment codes, and is emailed when a device is
 * waiting and when it is approved. The gate itself is switched in the server's
 * env (POLARIS_DEVICE_GATE), never here, so the tab only reports it.
 *
 * Save is held (and the server refuses) while nobody on the list has an email
 * address: a waiting device must reach someone. The summary under the list is
 * the server's own count (POST /devices/approvers/preview), so tags resolved
 * through groups are counted the way the emails will be sent.
 *
 * The two choosers open as stacked overlays (buildOverlay) because openModal
 * would overwrite the Settings modal's body.
 */
var PolarisDeviceRegistrationSettings = (function () {
  var state = null;

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  function accountLabel(a) {
    return a.displayName ? a.username + " (" + a.displayName + ")" : a.username;
  }

  function current() {
    return {
      admins: state.admins,
      roleIds: state.roleIds.slice(),
      tags: state.tags.slice(),
      userIds: state.userIds.slice(),
    };
  }

  function snapshot(cfg) {
    return JSON.stringify({
      admins: cfg.admins,
      roleIds: cfg.roleIds.slice().sort(),
      tags: cfg.tags.slice().sort(),
      userIds: cfg.userIds.slice().sort(),
    });
  }

  /** The tab's HTML. `data` is GET /devices/approvers, or null when it failed. */
  function tabHtml(data, canWrite) {
    if (!data) {
      state = null;
      return '<p class="hint">Could not load the device approvers.</p>';
    }
    state = {
      gate: data.gate === true,
      admins: data.config.admins !== false,
      roleIds: (data.config.roleIds || []).slice(),
      tags: (data.config.tags || []).slice(),
      userIds: (data.config.userIds || []).slice(),
      roles: data.roles || [],
      accounts: data.accounts || [],
      summary: data.summary || { approvers: 0, withoutEmail: 0 },
      canWrite: canWrite === true,
      original: "",
      onValidity: null,
      previewTimer: null,
      previewSeq: 0,
    };
    state.original = snapshot(current());

    var dis = state.canWrite ? "" : " disabled";
    var adminMembers = state.roles.filter(function (r) { return r.adminEquivalent; })
      .reduce(function (n, r) { return n + r.members; }, 0);

    var roleRows = state.roles.filter(function (r) { return !r.adminEquivalent; }).map(function (r) {
      var on = state.roleIds.indexOf(r.id) >= 0;
      return '<label class="dr-row"><input type="checkbox" data-dr-role="' + escapeHtml(r.id) + '"' + (on ? " checked" : "") + dis +
        ' aria-label="' + escapeHtml(r.name) + '"> ' + escapeHtml(r.name) +
        ' <span class="dr-meta">' + plural(r.members, "person", "people") + '</span></label>';
    }).join("");

    return '' +
      '<div class="dr-status">' +
        '<span class="badge ' + (state.gate ? "badge-active" : "badge-deprecated") + '">' + (state.gate ? "On" : "Off") + '</span> ' +
        (state.gate
          ? "The registered-device gate is on."
          : "The registered-device gate is off, so nobody is asked to register a device yet.") +
        " It is switched on and off in the server's .env file (POLARIS_DEVICE_GATE), not here." +
      '</div>' +
      '<p class="dr-sec">Approvers</p>' +
      '<p class="hint" style="margin:0 0 .4rem">These people can approve and reject device requests and issue enrollment codes. ' +
        'Each of them is emailed when a device is waiting, and again when it is approved.</p>' +
      '<label class="dr-row"><input type="checkbox" id="dr-admins"' + (state.admins ? " checked" : "") + dis + ' aria-label="Administrators"> Administrators' +
        ' <span class="dr-meta">' + plural(adminMembers, "person", "people") + '</span></label>' +
      (roleRows ? '<p class="dr-sec">Roles</p><div class="dr-grid">' + roleRows + '</div>' : "") +
      '<p class="dr-sec">Tags</p>' +
      '<div class="dr-chips" id="dr-tag-chips"></div>' +
      (state.canWrite ? '<button class="btn btn-sm btn-secondary" type="button" id="dr-choose-tags">Choose tags</button>' : "") +
      '<p class="hint" style="margin:.4rem 0 0">Anyone whose account carries one of these tags.</p>' +
      '<p class="dr-sec">Specific people</p>' +
      '<div class="dr-chips" id="dr-user-chips"></div>' +
      (state.canWrite ? '<button class="btn btn-sm btn-secondary" type="button" id="dr-choose-people">Choose people</button>' : "") +
      '<p class="dr-sum" id="dr-summary" aria-live="polite"></p>';
  }

  function chipHtml(kind, value, label) {
    return '<span class="badge dr-chip">' + escapeHtml(label) +
      (state.canWrite ? ' <button type="button" data-dr-remove-' + kind + '="' + escapeHtml(value) + '" aria-label="Remove ' + escapeHtml(label) + '">&times;</button>' : "") +
      '</span>';
  }

  function drawChips() {
    var tagBox = document.getElementById("dr-tag-chips");
    var userBox = document.getElementById("dr-user-chips");
    if (tagBox) {
      tagBox.innerHTML = state.tags.length
        ? state.tags.map(function (t) { return chipHtml("tag", t, t); }).join("")
        : '<span class="hint">No tags</span>';
    }
    if (userBox) {
      userBox.innerHTML = state.userIds.length
        ? state.userIds.map(function (id) {
            var a = state.accounts.find(function (x) { return x.id === id; });
            return chipHtml("user", id, a ? accountLabel(a) : id);
          }).join("")
        : '<span class="hint">Nobody named</span>';
    }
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
      el.textContent = "Nobody would be emailed when a device is waiting. Choose at least one approver with an email address before you save.";
    } else {
      el.textContent = plural(s.approvers, "approver", "approvers") + "." +
        (s.withoutEmail
          ? " " + s.withoutEmail + (s.withoutEmail === 1 ? " has" : " have") +
            " no email address, so they can approve but won't be emailed."
          : "");
    }
    if (state.onValidity) state.onValidity(ok);
  }

  function schedulePreview() {
    if (state.previewTimer) clearTimeout(state.previewTimer);
    state.previewTimer = setTimeout(async function () {
      var seq = ++state.previewSeq;
      try {
        var s = await api.devices.previewApprovers(current());
        if (seq !== state.previewSeq) return;
        state.summary = s;
        drawSummary();
      } catch (_) {
        // Leave the last summary; Save still meets the server's own check.
      }
    }, 200);
  }

  function changed() {
    drawChips();
    schedulePreview();
  }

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
      '<p class="hint" style="margin:0 0 .75rem">Everyone whose account carries a chosen tag can approve devices. Click a tag to select it.</p>' +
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
      changed();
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
      '<p class="hint" style="margin:0 0 .6rem">Only accounts on this Polaris install. Contacts, directory people and lists aren\'t offered: an approver must be able to sign in.</p>' +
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
      changed();
    });
  }

  /** Wire the drawn tab. `onValidity(ok)` is told whenever Save may or may not go ahead. */
  function wire(onValidity) {
    if (!state) return;
    state.onValidity = onValidity || null;
    drawChips();
    drawSummary();
    var panel = document.getElementById("tab-device-registration");
    if (!panel || !state.canWrite) return;
    panel.addEventListener("change", function (e) {
      var t = e.target;
      if (t.id === "dr-admins") { state.admins = t.checked; schedulePreview(); return; }
      var roleId = t.getAttribute && t.getAttribute("data-dr-role");
      if (roleId) {
        var i = state.roleIds.indexOf(roleId);
        if (t.checked && i < 0) state.roleIds.push(roleId);
        if (!t.checked && i >= 0) state.roleIds.splice(i, 1);
        schedulePreview();
      }
    });
    panel.addEventListener("click", function (e) {
      var t = e.target;
      if (t.id === "dr-choose-tags") { openTagChooser(); return; }
      if (t.id === "dr-choose-people") { openPeopleChooser(); return; }
      var tag = t.getAttribute && t.getAttribute("data-dr-remove-tag");
      if (tag != null) { state.tags = state.tags.filter(function (x) { return x !== tag; }); changed(); return; }
      var user = t.getAttribute && t.getAttribute("data-dr-remove-user");
      if (user != null) { state.userIds = state.userIds.filter(function (x) { return x !== user; }); changed(); }
    });
  }

  function isDirty() {
    return !!state && state.canWrite && snapshot(current()) !== state.original;
  }

  /** Saves only when changed. Resolves to true when it wrote. */
  async function save() {
    if (!isDirty()) return false;
    var res = await api.devices.saveApprovers(current());
    state.original = snapshot(res.config || current());
    if (res.summary) state.summary = res.summary;
    return true;
  }

  return { tabHtml: tabHtml, wire: wire, isDirty: isDirty, blocked: blocked, save: save };
})();

