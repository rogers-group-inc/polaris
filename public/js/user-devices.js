/**
 * public/js/user-devices.js — the browsers and apps a user has signed in from
 * (business rule 212). Global: PolarisDevices.
 *
 * Two surfaces, one table:
 *   - openForUser(user, opts): the Users page's per-user Devices slide-over
 *     (admin view, /users/:id/devices; acts need users:write).
 *   - openMine(): the account menu's "My devices" dialog (/auth/devices, any
 *     signed-in user, every auth provider — devices are Polaris's own).
 *
 * Two verbs, decided 2026-12-07: Sign out (end the device's sessions, keep the
 * device) and Remove device (also forget it, so its next sign-in counts as new
 * and runs any new-device automation). The device the caller is on is never a
 * target — the server refuses it, and the menu says why.
 *
 * Hovering a device's name shows its thumbprint (the first eight hex digits of
 * its token hash, `a3f9-1c22` -- what tells two "Chrome on Windows" rows apart)
 * in a hover card the pointer can move into; the thumbprint and the Last
 * address cell copy on click (the shared .copy-cell look). The Asset column
 * (the asset the last address belongs to, when it sits in a managed network)
 * is drawn only when the response says the caller may read assets
 * (`assets: true`); its name opens the asset slide-over (PolarisPanels).
 *
 * Rows use the standard gestures (`tr[data-row-menu-row]` + a
 * `.row-menu-trigger` name; app-modals.js wires right click and double click).
 * Depends on api.js (api, escapeHtml, formatDateTime, timeAgo) and app.js /
 * app-modals.js / app-panels.js (showRowMenu, showToast, buildOverlay,
 * buildSlideover). Nothing runs until a surface is opened.
 */

(function () {
  "use strict";

  function toast(msg, kind) { if (typeof showToast === "function") showToast(msg, kind); }
  function esc(s) { return escapeHtml(s == null ? "" : String(s)); }
  function when(v) {
    if (!v) return "—";
    var ago = typeof timeAgo === "function" ? timeAgo(v) : "";
    var full = typeof formatDateTime === "function" ? formatDateTime(v) : String(v);
    return '<span title="' + esc(full) + '">' + esc(ago || full) + "</span>";
  }
  function day(v) {
    if (!v) return "—";
    return typeof formatDate === "function" ? esc(formatDate(v)) : esc(String(v).slice(0, 10));
  }

  /** The source a surface reads and acts through. */
  function adminSource(user) {
    return {
      list: function () { return api.users.devices(user.id); },
      signOut: function (d) { return api.users.signOutDevice(user.id, d.id); },
      remove: function (d) { return api.users.removeDevice(user.id, d.id); },
      rename: function (d, name) { return api.users.renameDevice(user.id, d.id, name); },
      signOutAll: function () { return api.users.signOutAllDevices(user.id); },
    };
  }
  function selfSource() {
    return {
      list: function () { return api.auth.devices(); },
      signOut: function (d) { return api.auth.signOutDevice(d.id); },
      remove: function (d) { return api.auth.removeDevice(d.id); },
      rename: function (d, name) { return api.auth.renameDevice(d.id, name); },
      signOutAll: function () { return api.auth.signOutOtherDevices(); },
    };
  }

  function statusBadge(d) {
    return d.signedIn
      ? '<span class="badge badge-active" title="' + esc(d.sessionCount + " live session" + (d.sessionCount === 1 ? "" : "s")) + '">Signed in</span>'
      : '<span class="badge badge-released">Signed out</span>';
  }

  function copyCellHTML(value) {
    return '<span class="mono copy-cell" title="Click to copy" data-copy="' + esc(value) + '">' + esc(value) + "</span>";
  }

  /** Copy a .copy-cell's value: flash it and say so (the events-page affordance). */
  function copyCell(el) {
    var text = el.getAttribute("data-copy");
    if (!text) return;
    copyTextToClipboard(text).then(function (ok) {
      if (!ok) { toast("Could not copy to the clipboard", "error"); return; }
      el.classList.add("copy-cell-flash");
      setTimeout(function () { el.classList.remove("copy-cell-flash"); }, 600);
      toast("Copied " + text, "success");
    });
  }

  function assetCell(d) {
    if (!d.asset) return "<td>—</td>";
    return '<td><button type="button" class="dep-tree-link device-asset" data-asset-id="' + esc(d.asset.id) + '"' +
      ' title="Open this asset">' + esc(d.asset.name) + "</button></td>";
  }

  // --- The name's hover card ------------------------------------------------
  // One card on <body> (a slide-over's transform would otherwise re-anchor a
  // position:fixed child), styled as the Assets page's MAC hover card. It shows
  // after a short delay, stays while the pointer is on the name or the card,
  // and goes 100 ms after it leaves both, so the thumbprint can be clicked.

  var _tip = null, _tipShowTimer = null, _tipHideTimer = null;
  var TIP_SHOW_DELAY = 300;

  function tipHTML(d) {
    return '<div class="mac-tooltip-header">Device</div>' +
      '<div class="mac-tooltip-row"><span>Thumbprint</span>' + copyCellHTML(d.thumbprint || "") + "</div>" +
      (d.name ? '<div class="mac-tooltip-row"><span>Detected as</span><span>' + esc(d.label) + "</span></div>" : "");
  }

  function ensureTip() {
    if (_tip) return _tip;
    _tip = document.createElement("div");
    _tip.className = "mac-tooltip";
    _tip.setAttribute("role", "tooltip");
    _tip.style.minWidth = "0";
    _tip.addEventListener("mouseenter", function () { clearTimeout(_tipHideTimer); });
    _tip.addEventListener("mouseleave", scheduleHideTip);
    _tip.addEventListener("click", function (e) {
      var cell = e.target.closest(".copy-cell");
      if (!cell) return;
      // assets.js copies clicks in any body-level .mac-tooltip; one copy here.
      e.stopPropagation();
      copyCell(cell);
    });
    document.body.appendChild(_tip);
    return _tip;
  }

  function showTip(trigger, d) {
    if (!d.thumbprint || !trigger.isConnected) return;
    clearTimeout(_tipHideTimer);
    var tip = ensureTip();
    tip.innerHTML = tipHTML(d);
    tip.style.visibility = "hidden";
    tip.classList.add("mac-tooltip-visible");
    var r = trigger.getBoundingClientRect();
    var h = tip.offsetHeight, w = tip.offsetWidth;
    var above = r.top - h - 8;
    tip.style.top = (above < 8 ? r.bottom + 8 : above) + "px";
    tip.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + "px";
    tip.style.visibility = "";
  }

  function scheduleHideTip() {
    clearTimeout(_tipShowTimer);
    clearTimeout(_tipHideTimer);
    _tipHideTimer = setTimeout(hideTip, 100);
  }

  function hideTip() {
    clearTimeout(_tipShowTimer);
    clearTimeout(_tipHideTimer);
    if (_tip) _tip.classList.remove("mac-tooltip-visible");
  }

  /** The table. `ctxKey` names the container so the delegated menu finds its rows. */
  function tableHTML(devices, opts) {
    if (!devices.length) {
      return '<div class="table-wrapper"><table><tbody><tr><td class="empty-state">' +
        esc(opts.emptyText || "No devices yet. A device is recorded the first time it signs in.") +
        "</td></tr></tbody></table></div>";
    }
    var rows = devices.map(function (d) {
      var current = d.isCurrent ? ' <span class="badge badge-readonly">This device</span>' : "";
      // No title on the name: the hover card carries the thumbprint and, for
      // a renamed device, the label it was detected as.
      return '<tr data-row-menu-row data-device-id="' + esc(d.id) + '">' +
        '<td><button type="button" class="row-menu-trigger device-menu" data-device-id="' + esc(d.id) + '"' +
          ' aria-haspopup="menu" aria-expanded="false">' + esc(d.displayName) + "</button>" + current + "</td>" +
        "<td>" + statusBadge(d) + "</td>" +
        "<td>" + when(d.lastSeenAt) + "</td>" +
        "<td>" + (d.lastIp ? copyCellHTML(d.lastIp) : "—") + "</td>" +
        (opts.showAsset ? assetCell(d) : "") +
        (opts.showFirstSeen ? "<td>" + day(d.firstSeenAt) + "</td>" : "") +
        "</tr>";
    }).join("");
    return '<div class="table-wrapper"><table>' +
      "<thead><tr><th>Device</th>" +
      '<th style="width:110px">Status</th>' +
      '<th style="width:120px">Last seen</th>' +
      '<th style="width:130px">Last address</th>' +
      (opts.showAsset ? '<th style="width:160px">Asset</th>' : "") +
      (opts.showFirstSeen ? '<th style="width:110px">First seen</th>' : "") +
      "</tr></thead><tbody>" + rows + "</tbody></table></div>";
  }

  /** Rename in a stacked dialog (z 1300) so the surface underneath keeps its DOM. */
  function promptRename(device, source, onDone) {
    var dlg = buildOverlay(1300, "Rename device",
      '<div class="form-group"><label for="pd-rename-input">Name</label>' +
        '<input type="text" id="pd-rename-input" maxlength="80" value="' + esc(device.name || "") + '" placeholder="' + esc(device.label) + '">' +
        '<div class="hint">Leave it blank to go back to "' + esc(device.label) + '".</div></div>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-primary" data-pd="save">Save</button>');
    var input = dlg.dialog.querySelector("#pd-rename-input");
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    function save() {
      var name = (input.value || "").trim();
      source.rename(device, name || null)
        .then(function () { dlg.close(); toast("Device renamed", "success"); onDone(); })
        .catch(function (err) { toast("Could not rename: " + (err && err.message || err), "error"); });
    }
    dlg.dialog.querySelector('[data-pd="save"]').addEventListener("click", save);
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); save(); } });
  }

  /** The Remove confirmation (design canvas board 3). */
  function confirmRemove(device, whoseText, source, onDone) {
    var dlg = buildOverlay(1300, "Remove device",
      "<p style=\"margin:0 0 0.75rem\">Remove <strong>" + esc(device.displayName) + "</strong> from " + esc(whoseText) + " devices?</p>" +
      '<ul style="margin:0 0 0.75rem;padding-left:1.1rem;line-height:1.6">' +
        "<li>Its sessions end now, so it has to sign in again.</li>" +
        "<li>Polaris forgets it, so its next sign-in counts as a new device and runs any new-device automation.</li>" +
      "</ul>" +
      '<p class="hint" style="margin:0">To end its sessions but keep it as a known device, use Sign out instead.</p>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-danger" data-pd="ok">Remove device</button>');
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    dlg.dialog.querySelector('[data-pd="ok"]').addEventListener("click", function () {
      source.remove(device)
        .then(function () { dlg.close(); toast("Removed " + device.displayName, "success"); onDone(); })
        .catch(function (err) { toast("Could not remove: " + (err && err.message || err), "error"); });
    });
  }

  /** The keyboard and touch route to the thumbprint the hover card shows. */
  function copyThumbprintItem(device) {
    return { label: "Copy thumbprint", onSelect: function () {
      copyTextToClipboard(device.thumbprint).then(function (ok) {
        toast(ok ? "Copied " + device.thumbprint : "Could not copy to the clipboard", ok ? "success" : "error");
      });
    } };
  }

  function menuItems(device, ctx) {
    var currentTitle = "This is the device you are using. Sign out from the account menu instead.";
    if (!ctx.canWrite) {
      var ro = [{ label: "Rename", disabled: true, title: "Needs Users Read-Write" }];
      if (device.thumbprint) ro.unshift(copyThumbprintItem(device));
      return ro;
    }
    var items = [
      { label: "Rename", onSelect: function () { promptRename(device, ctx.source, ctx.reload); } },
    ];
    if (device.thumbprint) items.unshift(copyThumbprintItem(device));
    if (device.isCurrent) {
      items.push({ label: "Sign out", disabled: true, title: currentTitle });
    } else {
      items.push({
        label: "Sign out",
        disabled: !device.signedIn,
        title: device.signedIn ? "End this device's sessions; it stays a known device" : "Not signed in",
        onSelect: function () {
          ctx.source.signOut(device)
            .then(function (r) { toast("Signed out " + device.displayName + (ctx.whoText ? " (" + ctx.whoText + ")" : "") + (r && r.sessionsEnded ? "" : ": it had no live session"), "success"); ctx.reload(); })
            .catch(function (err) { toast("Could not sign out: " + (err && err.message || err), "error"); });
        },
      });
    }
    items.push({ separator: true });
    items.push(device.isCurrent
      ? { label: "Remove device", danger: true, disabled: true, title: currentTitle }
      : { label: "Remove device", danger: true, onSelect: function () { confirmRemove(device, ctx.whoseText, ctx.source, ctx.reload); } });
    return items;
  }

  /** One delegated listener per container, bound once (canon: never per paint). */
  function wireMenus(container, ctx) {
    if (container.__pdWired) { container.__pdCtx = ctx; return; }
    container.__pdWired = true;
    container.__pdCtx = ctx;
    function deviceFor(trigger) {
      var id = trigger.getAttribute("data-device-id");
      return (container.__pdCtx.devices || []).find(function (x) { return x.id === id; }) || null;
    }
    container.addEventListener("click", function (e) {
      var cell = e.target.closest(".copy-cell");
      if (cell) { copyCell(cell); return; }
      var assetBtn = e.target.closest(".device-asset");
      if (assetBtn) {
        hideTip();
        if (typeof PolarisPanels !== "undefined") PolarisPanels.openAsset(assetBtn.getAttribute("data-asset-id"));
        return;
      }
      var trigger = e.target.closest(".device-menu");
      if (!trigger) return;
      var d = deviceFor(trigger);
      if (!d) return;
      hideTip();
      showRowMenu(trigger, menuItems(d, container.__pdCtx), { label: "Actions for " + d.displayName });
    });
    // mouseenter / mouseleave do not bubble: rebuild them from mouseover /
    // mouseout on the one container (never a listener per row per paint).
    container.addEventListener("mouseover", function (e) {
      var trigger = e.target.closest(".device-menu");
      if (!trigger || (e.relatedTarget && trigger.contains(e.relatedTarget))) return;
      var d = deviceFor(trigger);
      if (!d) return;
      clearTimeout(_tipShowTimer);
      clearTimeout(_tipHideTimer);
      _tipShowTimer = setTimeout(function () { showTip(trigger, d); }, TIP_SHOW_DELAY);
    });
    container.addEventListener("mouseout", function (e) {
      var trigger = e.target.closest(".device-menu");
      if (!trigger || (e.relatedTarget && trigger.contains(e.relatedTarget))) return;
      scheduleHideTip();
    });
  }

  // ─── Users page: per-user Devices slide-over ──────────────────────────────

  var _panel = null;

  function ensurePanel() {
    if (_panel) return _panel;
    _panel = buildSlideover({
      id: "user-devices-panel",
      prefix: "user-devices",
      title: "Devices",
      headerActions: '<button type="button" class="btn btn-sm btn-secondary" id="user-devices-signout-all">Sign out everywhere</button>',
      bodyHTML: '<div id="user-devices-content" style="padding:1rem 1.25rem 1rem 2.5rem"></div>',
      footer: '<button type="button" class="btn btn-secondary" id="user-devices-done">Close</button>',
      resizeKey: "polaris.panel.width.user-devices",
    });
    document.getElementById("user-devices-done").addEventListener("click", function () { _panel.close(); });
    return _panel;
  }

  function openForUser(user, opts) {
    opts = opts || {};
    var panel = ensurePanel();
    var source = adminSource(user);
    var canWrite = opts.canWrite !== false;
    var isSelf = !!opts.isSelf;
    var content = document.getElementById("user-devices-content");
    var title = document.getElementById("user-devices-title");
    var meta = document.getElementById("user-devices-meta");
    var allBtn = document.getElementById("user-devices-signout-all");
    title.textContent = "Devices · " + user.username;
    allBtn.style.display = canWrite ? "" : "none";
    content.innerHTML = '<p class="empty-state">Loading…</p>';

    var ctx = {
      source: source,
      canWrite: canWrite,
      whoText: user.username,
      whoseText: isSelf ? "your" : user.username + "'s",
      devices: [],
      reload: function () { load(); if (typeof opts.onChange === "function") opts.onChange(); },
    };

    function load() {
      source.list().then(function (res) {
        var devices = (res && res.devices) || [];
        ctx.devices = devices;
        var signedIn = devices.filter(function (d) { return d.signedIn; }).length;
        meta.innerHTML =
          (user.authProviderLabel ? "<span>" + esc(user.authProviderLabel) + "</span>" : "") +
          "<span>" + devices.length + " device" + (devices.length === 1 ? "" : "s") + "</span>" +
          (signedIn ? '<span class="badge badge-active">' + signedIn + " signed in</span>" : "");
        hideTip();
        content.innerHTML = tableHTML(devices, { showFirstSeen: true, showAsset: !!(res && res.assets) });
        wireMenus(content, ctx);
      }).catch(function (err) {
        content.innerHTML = '<p class="empty-state">Could not load devices: ' + esc(err && err.message || err) + "</p>";
      });
    }

    allBtn.onclick = function () {
      var msg = isSelf
        ? "Sign out every other device on your account? This window stays signed in."
        : "Sign " + user.username + " out everywhere? Every session on every device ends; the devices stay known.";
      showConfirm(msg).then(function (ok) {
        if (!ok) return;
        source.signOutAll()
          .then(function (r) { toast("Signed out " + ((r && r.sessionsEnded) || 0) + " session(s)", "success"); ctx.reload(); })
          .catch(function (err) { toast("Could not sign out: " + (err && err.message || err), "error"); });
      });
    };

    load();
    panel.open();
  }

  // ─── Account menu: My devices ─────────────────────────────────────────────

  function openMine() {
    var source = selfSource();
    var dlg = buildOverlay(1000, "My devices",
      '<p class="hint" style="margin:0 0 0.75rem">Browsers and apps you have signed in from. Sign out one you no longer use or have lost. Click a device\'s name, or right-click its row, for more.</p>' +
      '<div id="my-devices-content"><p class="empty-state">Loading…</p></div>',
      '<button class="btn btn-secondary" data-pd="others" style="margin-right:auto">Sign out all other devices</button>' +
      '<button class="btn btn-secondary" data-pd="close">Close</button>');
    var content = dlg.dialog.querySelector("#my-devices-content");
    dlg.dialog.querySelector('[data-pd="close"]').addEventListener("click", dlg.close);
    var ctx = { source: source, canWrite: true, whoText: "", whoseText: "your", devices: [], reload: load };
    function load() {
      source.list().then(function (res) {
        ctx.devices = (res && res.devices) || [];
        hideTip();
        content.innerHTML = tableHTML(ctx.devices, { showFirstSeen: false, showAsset: !!(res && res.assets) });
        wireMenus(content, ctx);
      }).catch(function (err) {
        content.innerHTML = '<p class="empty-state">Could not load your devices: ' + esc(err && err.message || err) + "</p>";
      });
    }
    dlg.dialog.querySelector('[data-pd="others"]').addEventListener("click", function () {
      showConfirm("Sign out every other device on your account? This one stays signed in.").then(function (ok) {
        if (!ok) return;
        source.signOutAll()
          .then(function (r) { toast("Signed out " + ((r && r.sessionsEnded) || 0) + " session(s) on other devices", "success"); load(); })
          .catch(function (err) { toast("Could not sign out: " + (err && err.message || err), "error"); });
      });
    });
    load();
  }

  window.PolarisDevices = {
    openForUser: openForUser,
    openMine: openMine,
    // Exposed for tests.
    _tableHTML: tableHTML,
    _menuItems: menuItems,
    _tipHTML: tipHTML,
  };
})();
