/**
 * public/js/firmware-split-booking.js — "Upgrade now" / "Schedule upgrade"
 * from the Repository device list (Server Settings → Repository → a model's
 * device count): the selection is split into one group upgrade per
 * controlling FortiGate (business rule 122(i)).
 *
 * One read (POST /assets/firmware-groups/split-preview: a plan per gate, the
 * devices no gate can be named for, the recipient picker's defaults and the
 * rule 217 policy), one dialog, one write (POST …/split: each gate books or is
 * refused on its own), then a result dialog with a row per FortiGate.
 *
 * The recipient picker and the time helpers (_fwWhenText, _fwLocalInputValue,
 * _fwBrowserZone) live in the asset bundle, so open() loads it first
 * (PolarisPanels.ensure("asset")); a group's detail view lives in
 * assets-firmware-group.js, loaded the same way on first use.
 */
(function () {
  "use strict";

  var TYPE_WORD = { firewall: "FortiGate", switch: "FortiSwitch", access_point: "FortiAP" };
  var ALREADY = "already notified (Assets › Settings)";

  function esc(s) { return typeof escapeHtml === "function" ? escapeHtml(s == null ? "" : String(s)) : String(s == null ? "" : s); }
  function plural(n, one, many) { return n + " " + (n === 1 ? one : (many || one + "s")); }
  // From the asset bundle, which open() loads first: the display timezone's formatter.
  function whenText(iso) { return _fwWhenText(iso); }
  function localValue(d) {
    if (typeof _fwLocalInputValue === "function") return _fwLocalInputValue(d);
    var p = function (n) { return String(n).padStart(2, "0"); };
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
  }
  function nextHour() { var d = new Date(Date.now() + 60 * 60000); d.setMinutes(0, 0, 0); return d; }

  /**
   * Each gate's place in the dialog. `book`: a group can be booked (it may
   * still need the operator to agree to cancel single-device bookings);
   * `out`: left out, with why and what to open. Pure.
   */
  function classifyGate(g) {
    var p = g.plan;
    if (!p) return { kind: "out", why: g.error || "This FortiGate's devices cannot be planned." };
    if (p.existingGroup) {
      return {
        kind: "out",
        why: "A group upgrade is already " + (p.existingGroup.status === "running" ? "running" : "scheduled for " + whenText(p.existingGroup.scheduledFor)) +
          " on this FortiGate. It is left out of this booking.",
        groupId: p.existingGroup.id,
      };
    }
    if (p.otherGroups && p.otherGroups.length) {
      return { kind: "out", why: p.otherGroups.map(function (o) { return o.name; }).join(", ") + (p.otherGroups.length === 1 ? " is" : " are") + " already in another group upgrade. It is left out of this booking." };
    }
    if (!p.included.length) {
      return { kind: "out", why: "Nothing to upgrade: " + (p.dropped.length === 1 ? "the selected device is" : "every selected device is") + " already current, has no Repository image, or cannot be upgraded." };
    }
    return { kind: "book" };
  }

  function orderTableHTML(p) {
    var depths = [];
    p.included.forEach(function (m) { if (depths.indexOf(m.depth) < 0) depths.push(m.depth); });
    depths.sort(function (a, b) { return b - a; });
    var nw = ' style="white-space:nowrap"';
    var rows = p.included.map(function (m) {
      return '<tr><td' + nw + '>' + (depths.indexOf(m.depth) + 1) + '</td><td' + nw + '>' + esc(m.name) + '</td>' +
        '<td' + nw + '>' + esc(m.model || TYPE_WORD[m.assetType] || m.assetType) + '</td>' +
        '<td' + nw + '>' + esc(m.fromVersion || "unknown") + ' → <strong>' + esc(m.toVersion) + '</strong></td>' +
        '<td style="color:var(--color-warning)">' + (m.warnings || []).map(esc).join("<br>") + '</td></tr>';
    }).join("");
    var dropped = p.dropped.length
      ? p.dropped.map(function (m) {
          return '<tr><td></td><td' + nw + '>' + esc(m.name) + '</td><td' + nw + '>' + esc(m.model || TYPE_WORD[m.assetType] || m.assetType) + '</td>' +
            '<td' + nw + '>' + esc(m.fromVersion || "unknown") + '</td><td class="hint" style="margin:0">Dropped — ' + esc(m.reason) + '</td></tr>';
        }).join("")
      : "";
    return '<div class="table-wrapper" style="margin-top:0.5rem;max-height:260px;overflow:auto"><table style="font-size:0.82rem;width:100%">' +
      '<thead><tr><th>Stage</th><th>Device</th><th>Type</th><th>Firmware</th><th>Notes</th></tr></thead><tbody>' + rows + dropped + '</tbody></table></div>';
  }

  function gateMeta(g, extra) {
    var bits = [];
    if (g.gate.integrationName) bits.push(esc(g.gate.integrationName));
    return bits.concat(extra).map(function (b) { return " · " + b; }).join("");
  }

  function leftOutCardHTML(g, c) {
    var open = c.groupId
      ? '<button type="button" class="btn btn-sm btn-secondary" data-fws-open-group="' + esc(c.groupId) + '">Open it</button>'
      : "";
    return '<div class="fws-card fws-card-warn" data-fws-gate="' + esc(g.gate.assetId) + '">' +
      '<div><strong>' + esc(g.gate.name) + '</strong> <span style="color:var(--color-text-secondary)">' + gateMeta(g, [plural(g.assetIds.length, "selected device")]) + '</span>' +
        '<div class="hint" style="margin:0.15rem 0 0">' + esc(c.why) + '</div></div>' + open +
    '</div>';
  }

  function bookableHTML(g, first) {
    var p = g.plan;
    var extra = [plural(p.included.length, "to upgrade", "to upgrade")];
    if (p.dropped.length) extra.push(p.dropped.length + " dropped");
    var html = '<details class="fws-card" data-fws-gate="' + esc(g.gate.assetId) + '"' + (first ? " open" : "") + '>' +
      '<summary style="cursor:pointer"><strong>' + esc(g.gate.name) + '</strong> <span style="color:var(--color-text-secondary)">' + gateMeta(g, extra) + '</span></summary>' +
      orderTableHTML(p) + '</details>';
    if (p.individualBookings.length) {
      var n = p.individualBookings.length;
      html += '<div class="fws-warn" style="margin:0" data-fws-individual="' + esc(g.gate.assetId) + '">' +
        '<strong>' + (n === 1 ? esc(p.individualBookings[0].name) + " has its own upgrade scheduled" : n + " devices have their own upgrades scheduled") + '</strong> (' +
        p.individualBookings.map(function (b) { return (n === 1 ? "" : esc(b.name) + ": ") + esc(b.toVersion) + ", " + esc(whenText(b.scheduledFor)); }).join("; ") + '). ' +
        'Booking cancels ' + (n === 1 ? "it" : "them") + ' and the ' + esc(g.gate.name) + ' group upgrades ' + (n === 1 ? "it" : "them") + ' instead.' +
        '<label style="display:flex;gap:0.5rem;align-items:center;margin-top:0.4rem;font-weight:normal;cursor:pointer">' +
          '<input type="checkbox" data-fws-cancel="' + esc(g.gate.assetId) + '"> Cancel ' + (n === 1 ? "that upgrade and include the device" : "those upgrades and include the devices") + '</label>' +
      '</div>';
    }
    return html;
  }

  function unplacedHTML(list, why) {
    return list.map(function (u) {
      return '<div class="fws-card fws-card-warn">' +
        '<div>' + esc(u.name) + ' <span class="hint">— ' + esc(why(u)) + '</span></div>' +
        '<button type="button" class="btn btn-sm btn-secondary" data-fws-open-asset="' + esc(u.assetId) + '">Open</button>' +
      '</div>';
    }).join("");
  }

  /** Who the rule 217 policy always adds, as read-only pills per field. Pure. */
  function policyPills(notify) {
    var RP = window.PolarisRecipientPicker;
    var pol = notify && notify.policy;
    if (!RP || !pol || !pol.required || !pol.recipients) return null;
    var catalog = notify.catalog || {};
    var maxLevel = catalog.regionLevels && typeof catalog.regionLevels.maxLevel === "number" ? catalog.regionLevels.maxLevel : 1;
    var out = {};
    var any = false;
    ["to", "cc", "bcc"].forEach(function (f) {
      var pills = pol.recipients[f] ? RP.recipientsToPills(pol.recipients[f], notify.users || [], catalog.roles, maxLevel) : [];
      out[f] = pills;
      if (pills.length) any = true;
    });
    return any ? out : null;
  }

  /**
   * The picker's exclusion rule: a pill the policy already carries — the same
   * kind and value, or a typed address that is a policy user's own. Pure.
   */
  function policyExcluder(notify, pills) {
    var keys = {};
    var emails = {};
    var byId = {};
    ((notify && notify.users) || []).forEach(function (u) { byId[u.id] = u; });
    ["to", "cc", "bcc"].forEach(function (f) {
      ((pills && pills[f]) || []).forEach(function (p) {
        keys[p.kind + ":" + String(p.value).toLowerCase()] = true;
        if (p.kind === "address") emails[String(p.value).toLowerCase()] = true;
        if (p.kind === "user" && byId[p.value] && byId[p.value].email) emails[String(byId[p.value].email).toLowerCase()] = true;
      });
    });
    return function (p) {
      if (!p || !p.value) return null;
      var v = String(p.value).toLowerCase();
      if (keys[p.kind + ":" + v]) return ALREADY;
      if (p.kind === "address" && emails[v]) return ALREADY;
      if (p.kind === "user" && byId[p.value] && byId[p.value].email && emails[String(byId[p.value].email).toLowerCase()]) return ALREADY;
      return null;
    };
  }

  function alwaysNotifiedHTML(pills) {
    if (!pills) return "";
    var rows = [["To", pills.to], ["Cc", pills.cc], ["Bcc", pills.bcc]].filter(function (r) { return r[1].length; }).map(function (r) {
      return '<div class="fws-policy-row"><span class="fws-policy-label">' + r[0] + '</span><div class="fws-policy-pills">' +
        r[1].map(function (p) {
          var q = p.kind === "user" || p.kind === "role" || p.kind === "region" || p.kind === "tag" ? '<span style="opacity:.6;font-size:.85em">' + esc(p.kind) + '</span> ' : "";
          return '<span class="tag-chip" title="Set in Assets › Settings">' + q + esc(p.label || p.value) + '</span>';
        }).join("") + '</div></div>';
    }).join("");
    return '<div class="fws-policy" data-fws-policy>' +
      '<div class="fws-policy-head"><strong style="font-size:0.85rem">Always notified</strong>' +
        '<span class="hint" style="margin:0">Required by Assets › Settings · cannot be changed here</span></div>' + rows +
    '</div>';
  }

  /** The dialog body for a preview — pure apart from reading the picker module. */
  function bodyHTML(preview, when, editor, pills) {
    var gates = preview.gates || [];
    var book = [], out = [];
    gates.forEach(function (g) {
      var c = classifyGate(g);
      if (c.kind === "book") book.push(g); else out.push({ g: g, c: c });
    });
    var parts = [];
    var zone = typeof _fwBrowserZone === "function" ? _fwBrowserZone() : "";
    parts.push('<div class="form-group"><label>When</label>' +
      '<div style="display:flex;gap:1.5rem;align-items:center;flex-wrap:wrap">' +
        '<label class="fws-radio"><input type="radio" name="fws-when" value="now"' + (when === "now" ? " checked" : "") + '> Now</label>' +
        '<label class="fws-radio"><input type="radio" name="fws-when" value="at"' + (when === "now" ? "" : " checked") + '> At</label>' +
        '<input type="datetime-local" id="fws-at" aria-label="Run at" style="width:220px" min="' + esc(localValue(new Date(Date.now() + 2 * 60000))) + '" value="' + esc(localValue(nextHour())) + '"' + (when === "now" ? " disabled" : "") + '>' +
      '</div>' +
      '<p class="hint" style="margin:0.25rem 0 0">Now starts each group within a minute. A time is yours' + (zone ? " (" + esc(zone) + ")" : "") +
        '; a group Polaris only gets to more than 15 minutes late is not started.</p></div>');

    parts.push('<h4 style="margin:1rem 0 0.4rem">FortiGates (' + gates.length + ')</h4>');
    if (!gates.length) parts.push('<p class="hint" style="margin:0">None of the selected devices sits under a FortiGate Polaris can name.</p>');
    parts.push('<div class="fws-gates">' +
      book.map(function (g, i) { return bookableHTML(g, i === 0); }).join("") +
      out.map(function (o) { return leftOutCardHTML(o.g, o.c); }).join("") +
    '</div>');

    var unresolved = preview.unresolved || [];
    var unsupported = preview.unsupported || [];
    if (unresolved.length) {
      parts.push('<h4 style="margin:1rem 0 0.4rem">Not under a FortiGate Polaris can name (' + unresolved.length + ')</h4>' +
        '<div class="fws-gates">' + unplacedHTML(unresolved, function (u) { return u.reason + ". Upgrade it from its own Firmware card."; }) + '</div>');
    }
    if (unsupported.length) {
      parts.push('<h4 style="margin:1rem 0 0.4rem">Not a FortiGate, FortiSwitch or FortiAP (' + unsupported.length + ')</h4>' +
        '<div class="fws-gates">' + unplacedHTML(unsupported, function () { return "a group upgrade covers Fortinet devices only. Upgrade it from its own Firmware card."; }) + '</div>');
    }

    if (book.length) {
      var max = preview.maxConcurrency || 10;
      parts.push('<div class="fws-settings">' +
        '<div class="form-group" style="max-width:240px"><label for="fws-conc">At once, per FortiGate</label>' +
          '<input type="number" id="fws-conc" min="1" max="' + max + '" step="1" value="1">' +
          '<p class="hint" style="margin:0.25rem 0 0">Devices on separate branches only.</p></div>' +
        '<div class="form-group" style="margin-bottom:0.6rem"><label>Email notifications</label>' +
          '<p class="hint" style="margin:0 0 0.5rem">Each FortiGate\'s recipients get one summary when its group finishes.</p>' +
          alwaysNotifiedHTML(pills) +
          (pills ? '<div style="font-size:0.85rem;font-weight:600;margin:0 0 0.35rem">Also notify</div>' : "") +
          editor.html() +
          (pills ? '<p class="hint" style="margin:0.35rem 0 0">Someone already in Always notified is not added again, here or through a role or region that includes them.</p>' : "") +
        '</div>' +
        '<div class="fws-warn" style="font-size:0.82rem;margin:0.25rem 0 0.6rem">Each device reboots during its upgrade, and everything behind it goes down with it. ' +
          'Polaris checks that each image is newer and fits the platform, not that the jump is on Fortinet\'s supported upgrade path.</div>' +
        '<label style="display:flex;gap:0.5rem;align-items:center;font-size:0.85rem;cursor:pointer"><input type="checkbox" id="fws-ack"> I have checked the devices, versions and order above</label>' +
      '</div>');
    }
    return parts.join("");
  }

  /** The gates a submit would book now: bookable, and agreed where single bookings are superseded. */
  function chosenGates(preview, root) {
    return (preview.gates || []).filter(function (g) {
      if (classifyGate(g).kind !== "book") return false;
      if (!g.plan.individualBookings.length) return true;
      var cb = root.querySelector('[data-fws-cancel="' + g.gate.assetId + '"]');
      return !!(cb && cb.checked);
    });
  }

  function submitLabel(n, now) {
    return (now ? "Start " : "Schedule ") + (n === 1 ? "1 group upgrade" : n + " group upgrades");
  }

  function openGroupDetail(id) {
    var load = typeof _loadPanelScript === "function" ? _loadPanelScript("/js/assets-firmware-group.js") : Promise.resolve();
    load.then(function () {
      if (window.PolarisFirmwareGroup) window.PolarisFirmwareGroup.openDetail(id);
    }).catch(function (err) { showToast((err && err.message) || "Could not open the group", "error"); });
  }

  function openAsset(id) {
    if (window.PolarisPanels && typeof window.PolarisPanels.openAsset === "function") window.PolarisPanels.openAsset(id);
  }

  function wireOpeners(root) {
    root.addEventListener("click", function (e) {
      var g = e.target.closest && e.target.closest("[data-fws-open-group]");
      if (g) { openGroupDetail(g.getAttribute("data-fws-open-group")); return; }
      var a = e.target.closest && e.target.closest("[data-fws-open-asset]");
      if (a) openAsset(a.getAttribute("data-fws-open-asset"));
    });
  }

  async function open(ids, opts) {
    var when = opts && opts.when === "at" ? "at" : "now";
    var footer = '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
      '<button class="btn btn-primary" id="fws-submit" disabled>' + esc(submitLabel(0, when === "now")) + '</button>';
    openModal("Upgrade firmware", '<p class="hint">Planning…</p>', footer, { large: true });
    var preview;
    try {
      if (window.PolarisPanels && typeof window.PolarisPanels.ensure === "function") await window.PolarisPanels.ensure("asset");
      preview = await api.assets.firmwareGroupSplitPreview(ids);
    } catch (err) {
      var b = document.querySelector("#modal-overlay .modal-body");
      if (b) b.innerHTML = '<div class="fws-warn">' + esc((err && err.message) || "Could not plan the upgrade") + '</div>';
      return;
    }
    var root = document.querySelector("#modal-overlay .modal-body");
    if (!root) return;
    var pills = policyPills(preview.notify);
    var editor = window.PolarisRecipientPicker.notifyEditor({
      defaults: preview.notify,
      prefix: "fws",
      withBook: !!window.PolarisAddressBook,
      exclude: pills ? policyExcluder(preview.notify, pills) : null,
    });
    root.innerHTML = bodyHTML(preview, when, editor, pills);
    var deviceCount = (preview.gates || []).reduce(function (n, g) { return n + g.assetIds.length; }, 0) +
      (preview.unresolved || []).length + (preview.unsupported || []).length;
    var title = document.getElementById("modal-title");
    if (title) title.textContent = "Upgrade firmware — " + plural(deviceCount, "device") + " on " + plural((preview.gates || []).length, "FortiGate");
    wireOpeners(root);

    var submit = document.getElementById("fws-submit");
    var ack = document.getElementById("fws-ack");
    var at = document.getElementById("fws-at");
    var conc = document.getElementById("fws-conc");
    if (!ack) { if (submit) submit.style.display = "none"; return; }
    function isNow() { var r = root.querySelector('input[name="fws-when"]:checked'); return !r || r.value === "now"; }
    function sync() {
      at.disabled = isNow();
      var n = chosenGates(preview, root).length;
      var c = Number(conc.value);
      submit.textContent = submitLabel(n, isNow());
      submit.disabled = n === 0 || !ack.checked || (!isNow() && !at.value) ||
        !(c >= 1 && c <= (preview.maxConcurrency || 10) && Math.floor(c) === c) ||
        !(editor.ready(root) || !!pills);
    }
    editor.wire(root, sync);
    root.addEventListener("change", sync);
    root.addEventListener("input", sync);
    sync();

    submit.addEventListener("click", async function () {
      var gates = chosenGates(preview, root);
      if (!gates.length) return;
      submit.disabled = true;
      var spec = editor.read(root);
      var hasOwn = Object.keys(spec.to || {}).length > 0;
      var body = {
        assetIds: gates.reduce(function (all, g) { return all.concat(g.assetIds); }, []),
        startNow: isNow(),
        concurrency: Number(conc.value),
        cancelIndividualGateIds: gates.filter(function (g) { return g.plan.individualBookings.length; }).map(function (g) { return g.gate.assetId; }),
      };
      if (!isNow()) body.scheduledFor = new Date(at.value).toISOString();
      // Nobody of its own: the install's always-notify list stands in (rule 217).
      if (hasOwn) body.notify = spec; else body.notifyEmails = [];
      try {
        var res = await api.assets.createFirmwareGroupSplit(body);
        showResult(res, preview, ids, body.startNow);
      } catch (err) {
        showToast((err && err.message) || "Could not book the group upgrades", "error");
        sync();
      }
    });
  }

  // ─── Result ──────────────────────────────────────────────────────────────

  /** One row per FortiGate: booked, refused, or left out before the booking. Pure. */
  function resultRows(res, preview, startNow) {
    var rows = [];
    var booked = {};
    (res.outcomes || []).forEach(function (o) {
      booked[o.gate.assetId] = true;
      if (o.group) {
        var n = (o.includedAssetIds || []).length;
        rows.push({ gate: o.gate.name, badge: startNow ? ["Started", "badge-active"] : ["Scheduled", "badge-active"], note: startNow ? "" : whenText(o.group.scheduledFor), devices: plural(n, "to upgrade", "to upgrade"), action: { label: "Open", group: o.group.id } });
      } else {
        rows.push({ gate: o.gate.name, badge: ["Refused", "badge-conflict"], note: o.error ? o.error.message : "", devices: plural(o.assetIds.length, "selected device"), action: { label: "Try again", retry: o.assetIds } });
      }
    });
    (preview.gates || []).forEach(function (g) {
      if (booked[g.gate.assetId]) return;
      var c = classifyGate(g);
      var why = c.kind === "out" ? c.why : "Not booked — its single-device upgrades were kept.";
      rows.push({ gate: g.gate.name, badge: ["Left out", "badge-disabled"], note: why, devices: plural(g.assetIds.length, "selected device"), action: c.groupId ? { label: "Open it", group: c.groupId } : null });
    });
    return rows;
  }

  function resultTitle(rows, startNow) {
    var counts = {};
    rows.forEach(function (r) { counts[r.badge[0]] = (counts[r.badge[0]] || 0) + 1; });
    var parts = [];
    var ok = startNow ? "Started" : "Scheduled";
    if (counts[ok]) parts.push(counts[ok] + " " + ok.toLowerCase());
    if (counts.Refused) parts.push(counts.Refused + " refused");
    if (counts["Left out"]) parts.push(counts["Left out"] + " left out");
    return "Group upgrades — " + (parts.join(", ") || "nothing booked");
  }

  function resultBodyHTML(rows) {
    return '<p style="margin:0 0 0.75rem">Each FortiGate was booked on its own, so one refusal leaves the others in place.</p>' +
      '<div class="table-wrapper"><table style="width:100%"><thead><tr><th>FortiGate</th><th>Outcome</th><th>Devices</th><th></th></tr></thead><tbody>' +
      rows.map(function (r, i) {
        return '<tr><td>' + esc(r.gate) + '</td><td><span class="badge ' + r.badge[1] + '">' + esc(r.badge[0]) + '</span>' +
          (r.note ? '<div class="hint" style="margin:0.2rem 0 0">' + esc(r.note) + '</div>' : "") + '</td>' +
          '<td>' + esc(r.devices) + '</td>' +
          '<td class="actions">' + (r.action ? '<button type="button" class="btn btn-sm btn-secondary" data-fws-result="' + i + '">' + esc(r.action.label) + '</button>' : "") + '</td></tr>';
      }).join("") + '</tbody></table></div>' +
      '<p class="hint" style="margin:0.75rem 0 0">Every booking and refusal is also on the Events page, and the groups are on Events → Calendar.</p>';
  }

  function showResult(res, preview, ids, startNow) {
    var rows = resultRows(res, preview, startNow);
    openModal(resultTitle(rows, startNow), resultBodyHTML(rows), '<button class="btn btn-primary" onclick="closeModal()">Done</button>', { wide: true });
    var root = document.querySelector("#modal-overlay .modal-body");
    if (!root) return;
    root.addEventListener("click", function (e) {
      var b = e.target.closest && e.target.closest("[data-fws-result]");
      if (!b) return;
      var r = rows[Number(b.getAttribute("data-fws-result"))];
      if (!r || !r.action) return;
      if (r.action.group) openGroupDetail(r.action.group);
      else if (r.action.retry) open(r.action.retry, { when: startNow ? "now" : "at" });
    });
    var ok = rows.filter(function (r) { return r.badge[0] === "Started" || r.badge[0] === "Scheduled"; }).length;
    if (ok) showToast(plural(ok, "group upgrade") + " " + (startNow ? "started" : "scheduled"));
  }

  window.PolarisFirmwareSplit = {
    open: open,
    // Pure pieces, for the DOM tests.
    _classifyGate: classifyGate,
    _bodyHTML: bodyHTML,
    _policyPills: policyPills,
    _policyExcluder: policyExcluder,
    _chosenGates: chosenGates,
    _resultRows: resultRows,
    _resultTitle: resultTitle,
  };
})();
