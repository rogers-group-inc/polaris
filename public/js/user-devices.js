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
    // Rule 212(d): de-registered after going unused longer than the lifetime.
    if (d.lapsedAt) {
      return '<span class="badge badge-expired" title="' + esc("Not used for too long; de-registered " + (typeof formatDateTime === "function" ? formatDateTime(d.lapsedAt) : d.lapsedAt) + ". It has to register again.") + '">Expired</span>';
    }
    // Rule 212(b): a device waiting for approval, or a request that waited
    // too long (it can no longer be approved; the person asks again).
    if (d.status === "pending") {
      return d.expired
        ? '<span class="badge badge-expired" title="Not approved in time; the browser has to request again">Request expired</span>'
        : '<span class="badge badge-reserved" title="Waiting for an administrator to approve it">Pending</span>';
    }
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
    return '<div class="mac-tooltip-header">Browser</div>' +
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
        esc(opts.emptyText || "No browsers yet. A browser is recorded the first time it signs in.") +
        "</td></tr></tbody></table></div>";
    }
    var rows = devices.map(function (d) {
      var current = d.isCurrent ? ' <span class="badge badge-readonly">This browser</span>' : "";
      // No title on the name: the hover card carries the thumbprint and, for
      // a renamed device, the label it was detected as.
      return '<tr data-row-menu-row data-device-id="' + esc(d.id) + '"' + (d.lapsedAt ? ' class="pd-lapsed"' : "") + ">" +
        '<td><button type="button" class="row-menu-trigger device-menu" data-device-id="' + esc(d.id) + '"' +
          ' aria-haspopup="menu" aria-expanded="false">' + esc(d.displayName) + "</button>" + current + "</td>" +
        "<td>" + statusBadge(d) + "</td>" +
        (opts.showThumbprint ? "<td>" + (d.thumbprint ? copyCellHTML(d.thumbprint) : "—") + "</td>" : "") +
        "<td>" + when(d.lastSeenAt) + "</td>" +
        "<td>" + (d.lastIp ? copyCellHTML(d.lastIp) : "—") + "</td>" +
        (opts.showAsset ? assetCell(d) : "") +
        (opts.showFirstSeen ? "<td>" + day(d.firstSeenAt) + "</td>" : "") +
        "</tr>";
    }).join("");
    return '<div class="table-wrapper"><table>' +
      "<thead><tr><th>Browser</th>" +
      '<th style="width:130px">Status</th>' +
      (opts.showThumbprint ? '<th style="width:110px">Thumbprint</th>' : "") +
      '<th style="width:120px">Last seen</th>' +
      '<th style="width:130px">Last address</th>' +
      (opts.showAsset ? '<th style="width:160px">Asset</th>' : "") +
      (opts.showFirstSeen ? '<th style="width:110px">First seen</th>' : "") +
      "</tr></thead><tbody>" + rows + "</tbody></table></div>";
  }

  /** Rename in a stacked dialog (z 1300) so the surface underneath keeps its DOM. */
  function promptRename(device, source, onDone) {
    var dlg = buildOverlay(1300, "Rename browser",
      '<div class="form-group"><label for="pd-rename-input">Name</label>' +
        '<input type="text" id="pd-rename-input" maxlength="80" value="' + esc(device.name || "") + '" placeholder="' + esc(device.label) + '">' +
        '<div class="hint">Leave it blank to go back to "' + esc(device.label) + '".</div></div>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-primary" data-pd="save">Save</button>');
    var input = dlg.dialog.querySelector("#pd-rename-input");
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    function save() {
      var name = (input.value || "").trim();
      source.rename(device, name || null)
        .then(function () { dlg.close(); toast("Browser renamed", "success"); onDone(); })
        .catch(function (err) { toast("Could not rename: " + (err && err.message || err), "error"); });
    }
    dlg.dialog.querySelector('[data-pd="save"]').addEventListener("click", save);
    input.addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); save(); } });
  }

  /** The Remove confirmation (design canvas board 3). */
  function confirmRemove(device, whoseText, source, onDone) {
    var dlg = buildOverlay(1300, "Remove browser",
      "<p style=\"margin:0 0 0.75rem\">Remove <strong>" + esc(device.displayName) + "</strong> from " + esc(whoseText) + " browsers?</p>" +
      '<ul style="margin:0 0 0.75rem;padding-left:1.1rem;line-height:1.6">' +
        "<li>Its sessions end now, so it has to sign in again.</li>" +
        "<li>Polaris forgets it, so its next sign-in counts as a new browser and runs any new-device automation.</li>" +
      "</ul>" +
      '<p class="hint" style="margin:0">To end its sessions but keep it as a known browser, use Sign out instead.</p>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-danger" data-pd="ok">Remove browser</button>');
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

  /**
   * Approve, in a stacked confirmation that repeats the thumbprint (rule
   * 212(b)): the person who asked reads theirs from the device screen, and
   * this is where the two are matched — a stray click must not admit a device.
   */
  function confirmApprove(device, ctx) {
    // Rule 212(d): at the owner's limit, approving de-registers one of their
    // browsers. GET /devices/:id says so and lists them, least recently used
    // first; that one is preselected.
    api.devices.get(device.id).then(function (res) { return (res && res.device) || {}; }, function () { return {}; })
      .then(function (detail) { openApprove(device, ctx, detail.atLimit ? (detail.ownerBrowsers || []) : []); });
  }

  function openApprove(device, ctx, others) {
    var pick = others.length
      ? '<p style="margin:0 0 0.4rem">' + esc(ctx.whoText) + " already has " + others.length + " registered browsers, the most allowed. Choose one to de-register:</p>" +
        others.map(function (b, i) {
          return '<label class="al-pick"><input type="radio" name="pd-replace" value="' + esc(b.id) + '"' + (i === 0 ? " checked" : "") + ">" +
            "<span><strong>" + esc(b.displayName) + "</strong></span>" +
            '<span class="al-when">Last used ' + esc(typeof timeAgo === "function" ? timeAgo(b.lastSeenAt) : b.lastSeenAt) + "</span></label>";
        }).join("") + '<div style="height:.75rem"></div>'
      : "";
    function chosen() {
      var r = dlg.dialog.querySelector('input[name="pd-replace"]:checked');
      return r ? others.find(function (b) { return b.id === r.value; }) || null : null;
    }
    function okLabel() { var b = chosen(); return b ? "De-register " + b.displayName + " and approve" : "Approve"; }
    var dlg = buildOverlay(1300, "Approve " + device.displayName + "?",
      "<p style=\"margin:0 0 0.75rem\">Approve <strong>" + esc(device.displayName) + "</strong> for " + esc(ctx.whoText) + "?</p>" +
      '<p style="margin:0 0 0.75rem">Thumbprint ' + copyCellHTML(device.thumbprint || "") + "</p>" +
      pick +
      '<p class="hint" style="margin:0">Check it matches the thumbprint on their screen. Once approved, the browser can see everything this account can.</p>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-primary" data-pd="ok">Approve</button>');
    var okBtn = dlg.dialog.querySelector('[data-pd="ok"]');
    okBtn.textContent = okLabel();
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    dlg.dialog.addEventListener("click", function (e) {
      var cell = e.target.closest(".copy-cell");
      if (cell) copyCell(cell);
    });
    dlg.dialog.addEventListener("change", function (e) {
      if (e.target && e.target.name === "pd-replace") okBtn.textContent = okLabel();
    });
    okBtn.addEventListener("click", function () {
      var b = chosen();
      api.devices.approve(device.id, b ? b.id : null)
        .then(function () {
          dlg.close();
          toast("Approved " + device.displayName + (b ? "; de-registered " + b.displayName : ""), "success");
          ctx.reload();
        })
        .catch(function (err) { toast("Could not approve: " + (err && err.message || err), "error"); });
    });
  }

  function confirmReject(device, ctx) {
    showConfirm("Reject " + device.displayName + " for " + ctx.whoText + "? It stays unable to see anything; the person can ask again.").then(function (ok) {
      if (!ok) return;
      api.devices.reject(device.id)
        .then(function () { toast("Rejected " + device.displayName, "success"); ctx.reload(); })
        .catch(function (err) { toast("Could not reject: " + (err && err.message || err), "error"); });
    });
  }

  /** A pending request's menu (rule 212(b)). Approve is the primary verb. */
  function pendingMenuItems(device, ctx) {
    var items = [];
    if (!ctx.canApprove) {
      items.push({ label: "Approve", disabled: true, title: "Needs Devices Read-Write" });
    } else if (device.expired) {
      items.push({ label: "Approve", disabled: true, title: "This request has expired. Ask them to request again, or issue an enrollment code." });
    } else {
      items.push({ label: "Approve", primary: true, onSelect: function () { confirmApprove(device, ctx); } });
    }
    if (device.thumbprint) items.push(copyThumbprintItem(device));
    items.push({ separator: true });
    items.push(ctx.canApprove
      ? { label: "Reject", danger: true, onSelect: function () { confirmReject(device, ctx); } }
      : { label: "Reject", danger: true, disabled: true, title: "Needs Devices Read-Write" });
    return items;
  }

  function menuItems(device, ctx) {
    // The admin slide-over approves; My devices treats its own pending
    // browsers like any other (Rename / Remove withdraws the request).
    if (device.status === "pending" && ctx.admin) return pendingMenuItems(device, ctx);
    // An expired browser (rule 212(d)) has no sessions and can't be renamed
    // back to life: it can only be taken off the list.
    if (device.lapsedAt) {
      var lapsed = [];
      if (device.thumbprint) lapsed.push(copyThumbprintItem(device));
      lapsed.push({ separator: true });
      lapsed.push(ctx.canWrite
        ? { label: "Remove browser", danger: true, onSelect: function () {
            ctx.source.remove(device)
              .then(function () { toast("Removed " + device.displayName, "success"); ctx.reload(); })
              .catch(function (err) { toast("Could not remove: " + (err && err.message || err), "error"); });
          } }
        : { label: "Remove browser", danger: true, disabled: true, title: "Needs Users Read-Write" });
      return lapsed;
    }
    var currentTitle = "This is the browser you are using. Sign out from the account menu instead.";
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
        title: device.signedIn ? "End this browser's sessions; it stays a known browser" : "Not signed in",
        onSelect: function () {
          ctx.source.signOut(device)
            .then(function (r) { toast("Signed out " + device.displayName + (ctx.whoText ? " (" + ctx.whoText + ")" : "") + (r && r.sessionsEnded ? "" : ": it had no live session"), "success"); ctx.reload(); })
            .catch(function (err) { toast("Could not sign out: " + (err && err.message || err), "error"); });
        },
      });
    }
    items.push({ separator: true });
    items.push(device.isCurrent
      ? { label: "Remove browser", danger: true, disabled: true, title: currentTitle }
      : { label: "Remove browser", danger: true, onSelect: function () { confirmRemove(device, ctx.whoseText, ctx.source, ctx.reload); } });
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

  /** Waiting requests first (rule 212(b)); otherwise the server's order (last seen). */
  function sortPendingFirst(devices) {
    function rank(d) { return d.lapsedAt ? 3 : d.status === "pending" ? (d.expired ? 1 : 0) : 2; }
    return devices
      .map(function (d, i) { return { d: d, i: i }; })
      .sort(function (a, b) { return rank(a.d) - rank(b.d) || a.i - b.i; })
      .map(function (x) { return x.d; });
  }

  /**
   * Issue a one-time enrollment code for this account (rule 212(b)): confirm,
   * then show the code ONCE. Closing the dialog is the only way out and it is
   * never shown again — the server keeps only its hash.
   */
  function openIssueCode(user, ctx) {
    var dlg = buildOverlay(1300, "Issue enrollment code for " + user.username,
      "<p style=\"margin:0 0 0.5rem\">The code lets <strong>" + esc(user.username) + "</strong> register one browser without waiting for approval. It does not sign anyone in: they sign in with their own credentials as usual, then enter the code on that browser. It works once.</p>" +
      '<p class="hint" style="margin:0">Use it when someone cannot wait for approval, or to let yourself back in.</p>',
      '<button class="btn btn-secondary" data-pd="cancel">Cancel</button><button class="btn btn-primary" data-pd="ok">Issue code</button>');
    dlg.dialog.querySelector('[data-pd="cancel"]').addEventListener("click", dlg.close);
    var okBtn = dlg.dialog.querySelector('[data-pd="ok"]');
    okBtn.addEventListener("click", function () {
      okBtn.disabled = true;
      api.devices.issueEnrollmentCode(user.id).then(function (res) {
        dlg.close();
        showIssuedCode(user, res);
        ctx.reload();
      }).catch(function (err) {
        okBtn.disabled = false;
        toast("Could not issue a code: " + (err && err.message || err), "error");
      });
    });
  }

  function showIssuedCode(user, res) {
    var until = res && res.expiresAt
      ? formatDateTime(res.expiresAt)
      : "";
    var dlg = buildOverlay(1300, "Enrollment code for " + user.username,
      '<div class="device-enroll-code mono" id="pd-issued-code">' + esc(res && res.code) + "</div>" +
      '<p class="hint" style="margin:0 0 0.5rem">Works once' + (until ? ", until <strong>" + esc(until) + "</strong>" : "") +
        ". Give it to " + esc(user.username) + " over a channel you trust; they type it on the browser's registration screen.</p>" +
      '<p class="hint" style="margin:0">Polaris keeps only a hash of it. Lost it? Issue another.</p>',
      '<button class="btn btn-secondary" data-pd="copy">Copy code</button><button class="btn btn-primary" data-pd="done">Done</button>');
    dlg.dialog.querySelector('[data-pd="done"]').addEventListener("click", dlg.close);
    dlg.dialog.querySelector('[data-pd="copy"]').addEventListener("click", function () {
      copyTextToClipboard(res.code).then(function (ok) {
        toast(ok ? "Code copied" : "Could not copy to the clipboard", ok ? "success" : "error");
      });
    });
  }

  // ─── Users page: per-user Devices slide-over ──────────────────────────────

  var _panel = null;

  function ensurePanel() {
    if (_panel) return _panel;
    _panel = buildSlideover({
      id: "user-devices-panel",
      prefix: "user-devices",
      title: "Browsers",
      headerActions:
        // Re-reads the list in place: a request that arrived, an approval or
        // sign-out made elsewhere (another approver, the approval page).
        '<button type="button" class="btn btn-glyph btn-glyph-refresh btn-sm btn-secondary" id="user-devices-refresh" title="Reload this account\'s browsers">Refresh</button>' +
        '<button type="button" class="btn btn-sm btn-secondary" id="user-devices-issue-code" style="display:none">Issue enrollment code</button>' +
        '<button type="button" class="btn btn-sm btn-secondary" id="user-devices-signout-all">Sign out everywhere</button>',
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
    var codeBtn = document.getElementById("user-devices-issue-code");
    title.textContent = "Browsers · " + user.username;
    allBtn.style.display = canWrite ? "" : "none";
    codeBtn.style.display = "none";
    content.innerHTML = '<p class="empty-state">Loading…</p>';

    var ctx = {
      source: source,
      canWrite: canWrite,
      admin: true,
      canApprove: !!opts.canApprove,
      whoText: user.username,
      whoseText: isSelf ? "your" : user.username + "'s",
      devices: [],
      reload: function () { load(); if (typeof opts.onChange === "function") opts.onChange(); },
    };

    function load() {
      return source.list().then(function (res) {
        var devices = sortPendingFirst((res && res.devices) || []);
        var gate = !!(res && res.gate);
        ctx.devices = devices;
        var signedIn = devices.filter(function (d) { return d.signedIn; }).length;
        var pending = devices.filter(function (d) { return d.status === "pending" && !d.expired; }).length;
        meta.innerHTML =
          (user.authProviderLabel ? "<span>" + esc(user.authProviderLabel) + "</span>" : "") +
          "<span>" + devices.length + " browser" + (devices.length === 1 ? "" : "s") + "</span>" +
          (pending ? '<span class="badge badge-reserved">' + pending + " pending</span>" : "") +
          (signedIn ? '<span class="badge badge-active">' + signedIn + " signed in</span>" : "");
        // Rule 212(b): codes only while registered devices are required.
        codeBtn.style.display = gate && ctx.canApprove ? "" : "none";
        hideTip();
        content.innerHTML = tableHTML(devices, { showFirstSeen: !gate, showThumbprint: gate, showAsset: !!(res && res.assets) });
        wireMenus(content, ctx);
      }).catch(function (err) {
        content.innerHTML = '<p class="empty-state">Could not load browsers: ' + esc(err && err.message || err) + "</p>";
      });
    }

    codeBtn.onclick = function () { openIssueCode(user, ctx); };

    // The list repaints in place (a failed read shows its own message), and
    // the Users page re-reads its pending dots.
    var refreshBtn = document.getElementById("user-devices-refresh");
    refreshBtn.disabled = false;
    refreshBtn.textContent = "Refresh";
    refreshBtn.onclick = function () {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "Refreshing…";
      if (typeof opts.onChange === "function") opts.onChange();
      load().then(function () {
        refreshBtn.disabled = false;
        refreshBtn.textContent = "Refresh";
      });
    };

    allBtn.onclick = function () {
      var msg = isSelf
        ? "Sign out every other browser on your account? This window stays signed in."
        : "Sign " + user.username + " out everywhere? Every session on every browser ends; the browsers stay known.";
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
    var dlg = buildOverlay(1000, "My browsers",
      '<p class="hint" style="margin:0 0 0.75rem">Browsers and apps you have signed in from. Sign out one you no longer use or have lost. Click a browser\'s name, or right-click its row, for more.</p>' +
      '<div id="my-devices-content"><p class="empty-state">Loading…</p></div>',
      '<button class="btn btn-secondary" data-pd="others" style="margin-right:auto">Sign out all other browsers</button>' +
      '<button class="btn btn-secondary" data-pd="close">Close</button>');
    var content = dlg.dialog.querySelector("#my-devices-content");
    dlg.dialog.querySelector('[data-pd="close"]').addEventListener("click", dlg.close);
    var ctx = { source: source, canWrite: true, whoText: "", whoseText: "your", devices: [], reload: load };
    function load() {
      source.list().then(function (res) {
        ctx.devices = sortPendingFirst((res && res.devices) || []);
        hideTip();
        content.innerHTML = tableHTML(ctx.devices, { showFirstSeen: false, showAsset: !!(res && res.assets) });
        wireMenus(content, ctx);
      }).catch(function (err) {
        content.innerHTML = '<p class="empty-state">Could not load your browsers: ' + esc(err && err.message || err) + "</p>";
      });
    }
    dlg.dialog.querySelector('[data-pd="others"]').addEventListener("click", function () {
      showConfirm("Sign out every other browser on your account? This one stays signed in.").then(function (ok) {
        if (!ok) return;
        source.signOutAll()
          .then(function (r) { toast("Signed out " + ((r && r.sessionsEnded) || 0) + " session(s) on other browsers", "success"); load(); })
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
    _sortPendingFirst: sortPendingFirst,
    _tipHTML: tipHTML,
  };
})();
