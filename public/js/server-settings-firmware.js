/**
 * public/js/server-settings-firmware.js — Server Settings → Repository
 * (business rule 87): the firmware repository for switches, access points and FortiGates.
 *
 * Exposes `window.PolarisFirmwareTab = { load, render, … }`, which
 * server-settings.js calls when the tab is opened (the server-settings-ha.js
 * precedent — a tab with its own state machine in its own module).
 *
 * What the tab shows: a three-level accordion, manufacturer › device type
 * (switch / access point) › model, built server-side from the assets that
 * exist plus every model node that holds images. Under a model: two images
 * PER PLATFORM (primary and backup — a new upload becomes its platform's
 * primary, the displaced primary becomes backup, that platform's old backup is
 * removed; business rule 87), the upload control,
 * and the device-admin login bound at that node. A login may be bound at any
 * of the three levels; every node shows the EFFECTIVE login and where it is
 * inherited from — `effectiveBinding.scope` comes from the server, the
 * client never recomputes precedence. A model node with images and no assets
 * is ORPHANED: flagged amber, opened by default, and given the one
 * node-level delete verb.
 *
 * Mechanic: the Manufacturer Profiles accordion (renderProfileRow + one
 * delegated click listener), nested three deep — not the interface-tree table
 * mechanic, because a model node's body is composite (a table, an upload row,
 * an editor) and there is no sort or filter. Collapse state persists per
 * browser under localStorage, the way the interface tree's does.
 *
 * Gates (permAtLeast on the `firmware` key): read = see everything here;
 * write = upload / delete / make-primary / purge / bind. Flashing a device is
 * the asset slide-over's verb, gated at assets:write — not this page's, and
 * not this key's.
 */
(function () {
  "use strict";

  var COLLAPSE_KEY = "polaris-firmware-collapse";
  var _loaded = false;
  var _tree = null;
  var _runs = null;
  var _expanded = null;      // { "<nodeKey>": true|false } — an explicit choice; absent = the default
  var _bindingEdit = {};     // nodeKey → true while its inline editor is open
  var _credentials = null;   // the form-mode http credentials, fetched when an editor opens
  var _newCredentialFor = null; // nodeKey whose "Add a device admin login" opened the credential modal
  // nodeKey → { frac, loaded, total, samples } while an upload is in flight
  // (frac: 0..1, or null when the browser cannot measure it; samples: the
  // recent { t, loaded } ticks the rate is read from). Kept here, not in the
  // DOM: opening another node, or another upload finishing, redraws the whole
  // tab, and each upload's bar must be redrawn from this rather than lost with
  // the old elements.
  var _uploading = {};
  // nodeKey → { kind: "error" | "warn", text }: how that node's last upload
  // ended, for the same reason — with several uploads running, the one that
  // finishes first redraws the tab, and a failure shown only in the old DOM
  // vanished before the operator could read it. Cleared when a file is chosen
  // or the next upload starts.
  var _uploadNotice = {};
  // The window the upload rate is averaged over: long enough that one stalled
  // tick does not swing it, short enough to follow a link that changes speed.
  var RATE_WINDOW_MS = 5000;

  // ─── helpers ───────────────────────────────────────────────────────────────

  function esc(s) { return typeof escapeHtml === "function" ? escapeHtml(s == null ? "" : String(s)) : String(s == null ? "" : s); }
  function can(level) { return typeof permAtLeast === "function" && permAtLeast("firmware", level); }
  function toast(msg, kind) { if (typeof showToast === "function") showToast(msg, kind || "info"); }
  function ago(iso) { return typeof timeAgo === "function" ? timeAgo(iso) : String(iso); }
  // Absolute time in the operator's display timezone (api.js formatDateTime);
  // the fallback is for the tests that load this module without api.js.
  function when(iso) { return typeof formatDateTime === "function" ? formatDateTime(iso) : new Date(iso).toLocaleString(); }
  function bytes(n) {
    if (typeof formatBytes === "function") return formatBytes(n);
    if (!(n >= 0)) return "—";
    if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
    return n + " B";
  }
  function typeWord(t, plural) {
    if (t === "access_point") return plural ? "access points" : "access point";
    if (t === "switch") return plural ? "switches" : "switch";
    if (t === "firewall") return plural ? "firewalls" : "firewall";
    return t;
  }

  /** The value the binding picker uses for "the discovering integration's API token". */
  var INTEGRATION_TOKEN = "__integration-token__";

  /** A binding set AT this node — a credential, or the integration's token (which has no credential id). */
  function hasOwnBinding(node) {
    return !!(node && node.binding && (node.binding.credentialId || node.binding.source === "integration-token"));
  }

  /** The collapse key of a node — and the value of its data-fw-key. */
  function nodeKey(mfr, type, model) {
    return [mfr, type, model].filter(function (x) { return x !== undefined && x !== null; }).map(encodeURIComponent).join("/");
  }

  function readExpanded() {
    if (_expanded) return _expanded;
    _expanded = {};
    try {
      var raw = window.localStorage && window.localStorage.getItem(COLLAPSE_KEY);
      if (raw) _expanded = JSON.parse(raw) || {};
    } catch (_e) { _expanded = {}; }
    return _expanded;
  }
  function writeExpanded() {
    try { if (window.localStorage) window.localStorage.setItem(COLLAPSE_KEY, JSON.stringify(_expanded || {})); } catch (_e) { /* per-viewer convenience only */ }
  }
  /** Manufacturer and type nodes open by default; a model closed — unless it is orphaned, which must be seen. */
  function isOpen(key, depth, orphaned) {
    var ex = readExpanded();
    if (Object.prototype.hasOwnProperty.call(ex, key)) return !!ex[key];
    return depth < 2 || !!orphaned;
  }

  // ─── pure renderers (exported for the DOM tests) ───────────────────────────

  function scopeLabel(scope, ctx) {
    if (scope === "manufacturer") return ctx.mfrName;
    if (scope === "assetType") return ctx.mfrName + " › " + ctx.typeLabel;
    return "this model";
  }

  /** What login applies at this node, and whether it is its own or inherited. */
  function bindingPillHTML(node, ctx) {
    var own = hasOwnBinding(node);
    var eff = node.effectiveBinding;
    if (own && eff) {
      return '<span class="fw-pill fw-binding-pill is-own" title="Bound at this level">Login: ' + esc(eff.credentialName) + '</span>';
    }
    if (eff) {
      return '<span class="fw-pill fw-binding-pill is-inherited" title="Inherited from ' + esc(scopeLabel(eff.scope, ctx)) + '">Login: ' +
        esc(eff.credentialName) + ' · inherited from ' + esc(scopeLabel(eff.scope, ctx)) + '</span>';
    }
    var stale = node.binding && node.binding.stale;
    return '<span class="fw-pill fw-binding-pill is-none" title="' +
      (stale ? "The credential bound here was deleted; bind another or the next level up" : "Bind a device admin login here or at a level above — an operator upgrading one of these devices needs one") +
      '">No device login</span>';
  }

  /**
   * The manufacturer node's login pill. A login bound HERE reads like any
   * other node's. Otherwise the manufacturer has no login of its own to report,
   * and what matters is whether every device type below it is covered — by a
   * type binding, or by each of its models carrying one. It names the types
   * that are not, and says nothing at all when every type is: a warning that
   * fires on a fully covered manufacturer is one an operator learns to ignore.
   */
  function manufacturerLoginPillHTML(m, ctx) {
    if (hasOwnBinding(m) && m.effectiveBinding) return bindingPillHTML(m, ctx);
    var missing = typesWithoutLogin(m);
    if (missing.length === 0) return "";
    var names = missing.map(function (t) { return t.label || t.assetType; });
    var stale = m.binding && m.binding.stale;
    return '<span class="fw-pill fw-binding-pill is-none" title="' +
      esc((stale ? "The credential bound at " + m.name + " was deleted. " : "") +
        "Bind a device admin login on each of these device types, on their models, or once here at " + m.name +
        " — an operator upgrading one of these devices needs one.") +
      '">No device login for ' + esc(names.join(", ")) + '</span>';
  }

  /** Device types under a manufacturer with at least one model no login reaches. */
  function typesWithoutLogin(m) {
    return (m.assetTypes || []).filter(function (t) {
      if (t.effectiveBinding) return false;
      var models = t.models || [];
      if (models.length === 0) return true;
      return models.some(function (mdl) { return !mdl.effectiveBinding; });
    });
  }

  /** "12 assets" — a button that opens the device list when the viewer may see assets. */
  function assetCountHTML(n, scopeLabel) {
    var text = n + " asset" + (n === 1 ? "" : "s");
    var mayList = n > 0 && typeof permAtLeast === "function" && permAtLeast("assets", "read");
    if (!mayList) return text;
    return '<button type="button" class="fw-asset-count" title="List the devices in ' + esc(scopeLabel) + '">' + text + '</button>';
  }

  /**
   * Only http credentials in "form" mode are device logins. On a FortiGate
   * node (`withTokens`) a REST API credential — a FortiOS API token — signs in
   * too, listed in its own group.
   */
  function credentialOptionsHTML(list, currentId, withTokens) {
    function opt(c) {
      return '<option value="' + esc(c.id) + '"' + (c.id === currentId ? " selected" : "") + '>' + esc(c.name) + '</option>';
    }
    var logins = (list || []).filter(function (c) {
      var cfg = c.config || {};
      var mode = typeof httpAuthModeOf === "function" ? httpAuthModeOf(cfg) : cfg.authMode;
      return c.type === "http" && mode === "form";
    }).map(opt).join("");
    if (!withTokens) return logins;
    var tokens = (list || []).filter(function (c) { return c.type === "restapi"; }).map(opt).join("");
    return (logins ? '<optgroup label="Device admin logins">' + logins + '</optgroup>' : "") +
      (tokens ? '<optgroup label="REST API tokens">' + tokens + '</optgroup>' : "");
  }

  function bindingEditorHTML(node, ctx) {
    var effName = node.effectiveBinding && !hasOwnBinding(node)
      ? node.effectiveBinding.credentialName
      : null;
    // A FortiGate signs in with a login OR a FortiOS API token: a REST API
    // credential, or the token of the integration that discovered the gate.
    var firewall = !!(ctx && ctx.assetType === "firewall");
    var current = node.binding && node.binding.source === "integration-token" ? INTEGRATION_TOKEN
      : node.binding && node.binding.credentialId ? node.binding.credentialId : "";
    var opts = credentialOptionsHTML(_credentials, current, firewall);
    var inherit = effName ? "Inherit — " + effName : "Inherit — none";
    var integ = firewall
      ? '<option value="' + INTEGRATION_TOKEN + '"' + (current === INTEGRATION_TOKEN ? " selected" : "") + '>Integration API token — of the FortiGate / FortiManager integration that discovered the gate</option>'
      : "";
    return '<div class="fw-binding-editor">' +
      '<label style="font-size:0.8rem">' + (firewall ? "Sign in with" : "Device login") + '</label>' +
      '<select class="fw-binding-select">' +
        '<option value=""' + (current ? "" : " selected") + '>' + esc(inherit) + '</option>' +
        integ +
        opts +
      '</select>' +
      '<button type="button" class="btn btn-sm btn-primary fw-binding-save">Save</button>' +
      '<button type="button" class="btn btn-sm btn-secondary fw-binding-cancel">Cancel</button>' +
      '<button type="button" class="btn btn-sm btn-link fw-binding-new">Add a device admin login</button>' +
      (opts ? "" : '<span class="fw-node-meta">No device admin logins yet — add one (HTTP credential, “Device admin login (form)”).</span>') +
    '</div>';
  }

  function imageRowHTML(img) {
    var role = img.role === "backup"
      ? '<span class="fw-pill fw-role-pill is-backup">Backup</span>'
      : '<span class="fw-pill fw-role-pill is-primary">Primary</span>';
    var warn = (img.warnings && img.warnings.length)
      ? ' <span class="fw-pill fw-warn-pill" title="' + esc(img.warnings.join(" ")) + '">Check</span>'
      : "";
    var missing = img.fileMissing ? ' <span class="fw-pill fw-warn-pill" title="The image bytes are gone from disk (data/firmware). Upload it again.">File missing</span>' : "";
    var verbs = "";
    if (can("write") && img.role === "backup") verbs += '<button type="button" class="btn btn-sm btn-secondary fw-image-promote" data-id="' + esc(img.id) + '" data-label="' + esc(img.versionLabel) + '">Make primary</button> ';
    // Download is a read-rung verb: everyone who sees the row may take a copy.
    // A plain link, never fetch-to-blob — an image is up to 300 MiB.
    if (!img.fileMissing) verbs += '<a class="btn btn-sm btn-secondary fw-image-download" href="' + esc(api.serverSettings.downloadFirmwareImageUrl(img.id)) + '" download="' + esc(img.filename) + '">Download</a> ';
    if (can("write")) {
      verbs += '<button type="button" class="btn btn-sm btn-danger fw-image-del" data-id="' + esc(img.id) + '" data-role="' + esc(img.role) + '" data-label="' + esc(img.versionLabel) + '">Delete</button>';
    }
    return '<tr data-image-id="' + esc(img.id) + '">' +
      '<td>' + role + '</td>' +
      '<td><strong>' + esc(img.versionLabel) + '</strong>' + warn + missing + '</td>' +
      '<td>' + (img.platform ? esc(img.platform) : '<span class="fw-node-meta">unknown</span>') + '</td>' +
      '<td class="fw-file" title="' + esc(img.filename) + '">' + esc(img.filename) + '</td>' +
      '<td>' + esc(bytes(img.sizeBytes)) + '</td>' +
      '<td title="' + esc(img.uploadedAt ? when(img.uploadedAt) : "") + '">' + esc(img.uploadedBy || "—") + ' · ' + esc(img.uploadedAt ? ago(img.uploadedAt) : "") + '</td>' +
      '<td style="text-align:right;white-space:nowrap">' + verbs + '</td>' +
    '</tr>';
  }

  /** Higher version first; an unparsed version sorts last; ties by upload time, newest first. */
  function byVersionDesc(a, b) {
    var va = a.version, vb = b.version;
    if (va && vb) {
      var parts = ["major", "minor", "patch", "build"];
      for (var i = 0; i < parts.length; i++) {
        var x = va[parts[i]], y = vb[parts[i]];
        if (x == null || y == null) continue;
        if (x !== y) return y - x;
      }
    } else if (va || vb) {
      return va ? -1 : 1;
    }
    return String(b.uploadedAt || "").localeCompare(String(a.uploadedAt || ""));
  }

  function imagesTableHTML(mdl) {
    if (!mdl.images || mdl.images.length === 0) {
      return '<p class="empty-state" style="padding:0.75rem">No images uploaded for this model.</p>';
    }
    // Newest version on top, regardless of role. The server hands the rows
    // primary-first; drawn that way, Make primary only traded the two
    // version strings while every pill and verb stayed put, and an operator
    // could not see the swap. With a stable order the Primary pill and the
    // button move between rows instead.
    // Grouped by platform (business rule 87: each platform under a model keeps
    // its own pair), then newest version first within a platform.
    var images = mdl.images.slice().sort(function (a, b) {
      var pa = a.platform || "￿", pb = b.platform || "￿";
      return pa === pb ? byVersionDesc(a, b) : pa.localeCompare(pb);
    });
    return '<table class="data-table fw-images"><thead><tr>' +
      '<th style="width:6rem">Role</th><th>Version</th><th style="width:7rem">Platform</th><th>File</th><th style="width:6rem">Size</th><th>Uploaded</th><th></th>' +
    '</tr></thead><tbody>' + images.map(imageRowHTML).join("") + '</tbody></table>' +
    '<p class="fw-node-meta" style="margin:6px 0 0">Each platform keeps two images. Uploading a new one makes it its platform\'s primary and moves that platform\'s current primary to backup; that platform\'s old backup is removed. Other platforms in this model are not touched.</p>';
  }

  /** "FGT61F 7.6.7, FG6H1E 7.6.6": the backups an upload could remove, by platform. */
  function backupsByPlatform(mdl) {
    return (mdl.images || []).filter(function (i) { return i.role === "backup"; }).map(function (i) {
      return (i.platform || "unknown platform") + " " + i.versionLabel;
    });
  }

  /** Bytes per second over the last RATE_WINDOW_MS, or 0 until there is a span to measure. */
  function uploadRate(up) {
    var s = up && up.samples;
    if (!s || s.length < 2) return 0;
    var first = s[0], last = s[s.length - 1];
    var ms = last.t - first.t;
    if (ms < 500) return 0;
    return Math.max(0, (last.loaded - first.loaded) * 1000 / ms);
  }

  function durationLabel(sec) {
    sec = Math.max(1, Math.ceil(sec));
    if (sec < 60) return sec + " s";
    var m = Math.floor(sec / 60);
    if (m < 60) return m + " min " + (sec % 60) + " s";
    return Math.floor(m / 60) + " h " + (m % 60) + " min";
  }

  /** "142.0 MB / 300.0 MB · 8.4 MB/s · ~19 s left", or the server-side phase once every byte is sent. */
  function rateText(up) {
    if (!up || !(up.total > 0)) return "";
    if (up.loaded >= up.total) return "Sent " + bytes(up.total) + " · checking the image…";
    var parts = [bytes(up.loaded) + " / " + bytes(up.total)];
    var rate = uploadRate(up);
    if (rate > 0) {
      parts.push(bytes(rate) + "/s");
      parts.push("~" + durationLabel((up.total - up.loaded) / rate) + " left");
    }
    return parts.join(" · ");
  }

  function progressHTML(up) {
    var indeterminate = up && up.frac === null;
    var width = up && typeof up.frac === "number" ? Math.round(up.frac * 100) : 0;
    return '<span class="fw-progress' + (indeterminate ? " is-indeterminate" : "") + '">' +
      '<span class="fw-progress-fill"' + (indeterminate ? "" : ' style="width:' + width + '%"') + '></span></span>' +
      '<span class="fw-upload-rate" style="margin-left:8px;font-variant-numeric:tabular-nums"></span>';
  }

  // The rate line is set as text after the markup lands, never spliced into
  // it: its figures derive from the picked File (CodeQL #148).
  function fillUploadRates() {
    document.querySelectorAll(".fw-node[data-fw-key]").forEach(function (n) {
      var up = _uploading[n.getAttribute("data-fw-key")];
      var el = up && n.querySelector(".fw-upload-status .fw-upload-rate");
      if (el) el.textContent = rateText(up);
    });
  }

  function noticeClass(notice) {
    return "fw-upload-status" + (notice ? (notice.kind === "error" ? " is-error" : " is-warn") : "");
  }

  /** The upload-status element of the node with this key, as the page holds it NOW. */
  function liveUploadStatus(key) {
    var found = null;
    // Compared as a value rather than spliced into a selector: nodeKey()
    // URI-encodes its parts so a splice would be safe, but only by that
    // distant invariant.
    document.querySelectorAll(".fw-node[data-fw-key]").forEach(function (n) {
      if (!found && n.getAttribute("data-fw-key") === key) found = n.querySelector(".fw-upload-status");
    });
    return found;
  }

  function uploadRowHTML(mdl, key) {
    if (!can("write")) return "";
    var backups = backupsByPlatform(mdl);
    var up = _uploading[key];
    var busy = !!up;
    var notice = busy ? null : _uploadNotice[key];
    return '<div class="fw-upload-row">' +
      '<input type="file" class="fw-upload-file" accept=".out" ' + (busy ? "disabled" : "") + '>' +
      '<button type="button" class="btn btn-sm btn-primary fw-upload-btn" ' + (busy ? "disabled" : "") +
        (backups.length ? ' title="An image for a platform that already has a backup removes that backup (' + esc(backups.join(", ")) + ')"' : "") + '>Upload image</button>' +
      '<span class="' + noticeClass(notice) + '"' + (busy || notice ? "" : ' style="display:none"') + '>' +
        (busy ? progressHTML(up) : notice ? esc(notice.text) : "") + '</span>' +
    '</div>';
  }

  function nodeHTML(o) {
    var open = isOpen(o.key, o.depth, o.orphaned);
    return '<div class="fw-node' + (o.orphaned ? " is-orphaned" : "") + '" data-fw-key="' + esc(o.key) + '" data-fw-depth="' + o.depth + '"' + (o.attrs || "") + '>' +
      '<div class="fw-node-header">' +
        '<span class="fw-node-caret">' + (open ? "▼" : "▶") + '</span>' +
        '<span class="fw-node-title">' + o.title + '</span>' +
        (o.metaHTML ? '<span class="fw-node-meta">' + o.metaHTML + '</span>' : "") +
        (o.pillsHTML || "") +
        '<span class="fw-node-spacer"></span>' +
        (o.verbsHTML || "") +
      '</div>' +
      '<div class="fw-node-body"' + (open ? "" : ' style="display:none"') + '>' + (open ? o.bodyHTML : "") + '</div>' +
    '</div>';
  }

  function bindVerbHTML(node) {
    if (!can("write")) return "";
    var own = hasOwnBinding(node);
    return '<button type="button" class="btn btn-sm btn-secondary fw-binding-edit">' + (own ? "Change login" : "Set login") + '</button>';
  }

  function modelNodeHTML(m, t, mdl) {
    var key = nodeKey(m.name, t.assetType, mdl.model);
    var ctx = { mfrName: m.name, typeLabel: t.label, assetType: t.assetType };
    var editing = !!_bindingEdit[key];
    var orphanPill = mdl.orphaned
      ? '<span class="fw-pill fw-orphan-pill" title="Images for this model are still on disk, but no asset carries the model any more. Delete them if the hardware is gone.">No assets carry this model any more</span>'
      : "";
    var purge = (mdl.orphaned && can("write"))
      ? '<button type="button" class="btn btn-sm btn-danger fw-model-purge" title="Delete every image under this model">Delete firmware for this model</button> '
      : "";
    var body =
      (editing ? bindingEditorHTML(mdl, ctx) : "") +
      imagesTableHTML(mdl) +
      uploadRowHTML(mdl, key);
    return nodeHTML({
      key: key, depth: 2, orphaned: mdl.orphaned,
      attrs: ' data-fw-mfr="' + esc(m.name) + '" data-fw-type="' + esc(t.assetType) + '" data-fw-model="' + esc(mdl.model) + '"',
      title: esc(mdl.model || "(no model)"),
      metaHTML: assetCountHTML(mdl.assetCount, m.name + " › " + t.label + " › " + (mdl.model || "(no model)")) + " · " + (mdl.images || []).length + " image" + ((mdl.images || []).length === 1 ? "" : "s"),
      pillsHTML: orphanPill + bindingPillHTML(mdl, ctx),
      verbsHTML: purge + bindVerbHTML(mdl),
      bodyHTML: body,
    });
  }

  function typeNodeHTML(m, t) {
    var key = nodeKey(m.name, t.assetType);
    var ctx = { mfrName: m.name, typeLabel: t.label, assetType: t.assetType };
    var editing = !!_bindingEdit[key];
    var enginePill = t.engine
      ? ""
      : '<span class="fw-pill fw-engine-pill" title="Images can be stored, but Polaris has no engine to apply them to this manufacturer’s ' + esc(typeWord(t.assetType, true)) + '">No upgrade engine</span>';
    var body = (editing ? bindingEditorHTML(t, ctx) : "") + t.models.map(function (mdl) { return modelNodeHTML(m, t, mdl); }).join("");
    return nodeHTML({
      key: key, depth: 1,
      attrs: ' data-fw-mfr="' + esc(m.name) + '" data-fw-type="' + esc(t.assetType) + '"',
      title: esc(t.label),
      metaHTML: t.models.length + " model" + (t.models.length === 1 ? "" : "s") + " · " + assetCountHTML(t.assetCount, m.name + " › " + t.label),
      pillsHTML: enginePill + bindingPillHTML(t, ctx),
      verbsHTML: bindVerbHTML(t),
      bodyHTML: body,
    });
  }

  function manufacturerNodeHTML(m) {
    var key = nodeKey(m.name);
    var ctx = { mfrName: m.name, typeLabel: "" };
    var editing = !!_bindingEdit[key];
    var body = (editing ? bindingEditorHTML(m, ctx) : "") + m.assetTypes.map(function (t) { return typeNodeHTML(m, t); }).join("");
    return nodeHTML({
      key: key, depth: 0,
      attrs: ' data-fw-mfr="' + esc(m.name) + '"',
      title: esc(m.name),
      metaHTML: assetCountHTML(m.assetCount, m.name),
      pillsHTML: manufacturerLoginPillHTML(m, ctx),
      verbsHTML: bindVerbHTML(m),
      bodyHTML: body,
    });
  }

  function cardHTML() {
    var tree = _tree || { manufacturers: [] };
    var html = '<div class="settings-card">' +
      '<h4>Firmware Repository</h4>' +
      '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin-bottom:0.75rem">' +
        'Firmware images for the switches, access points and firewalls in the inventory, filed by manufacturer, device type and model. ' +
        'Bind a device admin login at a manufacturer, a device type or a model — the most specific one wins — and a device ' +
        'whose firmware is older than its model’s primary image offers an upgrade on its asset details.' +
      '</p>';
    if (tree.manufacturers.length === 0) {
      html += '<p class="empty-state">No switches, access points or firewalls in the inventory yet — the tree is built from assets’ manufacturer, device type and model.</p>';
    } else {
      html += '<div id="fw-tree" style="margin-top:0.75rem">' + tree.manufacturers.map(manufacturerNodeHTML).join("") + '</div>';
    }
    html += '</div>';
    return html;
  }

  function runsCardHTML() {
    var runs = _runs || [];
    var rows = runs.map(function (r) {
      var who = r.asset ? (r.asset.hostname || r.asset.ipAddress || r.assetId) : r.assetId;
      var status = r.status;
      var color = status === "succeeded" ? "var(--color-success)" : status === "failed" ? "var(--color-danger)" : status === "unverified" ? "var(--color-warning)" : "var(--color-text-secondary)";
      // Standard row gestures (app.js): click selects, the name or a double
      // click views the log, right click is the menu — View log, Open asset.
      return '<tr data-row-menu-row data-run-id="' + esc(r.id) + '">' +
        '<td><button type="button" class="row-menu-trigger fw-run-open" data-id="' + esc(r.id) + '" aria-haspopup="menu" aria-expanded="false" title="View log">' + esc(who) + '</button></td>' +
        '<td>' + esc(r.fromVersion || "?") + ' → ' + esc(r.toVersion) + '</td>' +
        '<td><span style="color:' + color + '">' + esc(status) + (r.stage && (status === "running" || status === "queued") ? " · " + esc(r.stage) : "") + '</span>' + recheckNoteHTML(r) + '</td>' +
        '<td title="' + esc(r.startedAt ? when(r.startedAt) : "") + '">' + esc(r.startedBy) + ' · ' + esc(r.startedAt ? ago(r.startedAt) : "") + '</td>' +
        '<td style="color:var(--color-text-secondary);font-size:0.8rem">' + esc(r.error || "") + '</td>' +
      '</tr>';
    }).join("");
    return '<div class="settings-card">' +
      '<h4>Recent Upgrades</h4>' +
      (runs.length === 0
        ? '<p class="empty-state">No firmware upgrades have run yet.</p>'
        : '<table class="data-table"><thead><tr><th>Device</th><th>Version</th><th>Status</th><th>Started</th><th>Error</th></tr></thead><tbody>' + rows + '</tbody></table>') +
    '</div>';
  }

  function render() {
    var container = document.getElementById("tab-firmware");
    if (!container) return;
    container.innerHTML = cardHTML() + runsCardHTML();
    fillUploadRates();
    wire();
  }

  // ─── data ──────────────────────────────────────────────────────────────────

  async function reload() {
    var results = await Promise.all([
      api.serverSettings.getFirmwareTree(),
      api.serverSettings.listFirmwareRuns({ limit: 25 }).catch(function () { return { runs: [] }; }),
    ]);
    _tree = results[0];
    _runs = (results[1] && results[1].runs) || [];
    render();
  }

  async function load() {
    if (_loaded) return;
    _loaded = true;
    var container = document.getElementById("tab-firmware");
    if (container) container.innerHTML = '<div class="settings-card"><p class="empty-state">Loading…</p></div>';
    try {
      await reload();
    } catch (err) {
      _loaded = false;
      if (container) container.innerHTML = '<div class="settings-card"><p class="empty-state" style="color:var(--color-danger)">' + esc(err && err.message ? err.message : "Could not load the repository") + '</p></div>';
    }
  }

  // ─── wiring ────────────────────────────────────────────────────────────────

  function nodeOf(el) {
    var n = el.closest(".fw-node");
    if (!n) return null;
    return {
      el: n,
      key: n.getAttribute("data-fw-key"),
      manufacturer: n.getAttribute("data-fw-mfr"),
      assetType: n.getAttribute("data-fw-type"),
      model: n.getAttribute("data-fw-model"),
    };
  }

  // A run's device name opens its asset slide-in, as the device list's rows do.
  function openRunAsset(id) {
    if (!id) return;
    if (window.PolarisPanels && typeof window.PolarisPanels.openAsset === "function") { window.PolarisPanels.openAsset(id); return; }
    window.location.href = "/assets.html#view=asset:" + encodeURIComponent(id);
  }

  /**
   * A Recent Upgrades row's menu: View log (primary — the name's click and a
   * double click run it), Open asset for a role that can see assets, and Add
   * notes for one that can edit them. Nothing else: the device's own verbs
   * (upgrade, reboot, delete) live on the asset, not on a run.
   */
  function runRowMenuItems(r, mayOpen, mayNote) {
    var items = [{ label: "View log", primary: true, onSelect: function () { viewRun(r.id); } }];
    if (r.assetId && mayOpen) items.push({ label: "Open asset", onSelect: function () { openRunAsset(r.assetId); } });
    if (r.assetId && mayNote) items.push({ label: "Add notes", onSelect: function () { addRunNote(r); } });
    return items;
  }

  /**
   * Add notes: an addendum about this run, appended server-side to the
   * asset's own Notes (General tab, edit modal) under a header naming the run.
   */
  async function addRunNote(r) {
    var who = r.asset ? (r.asset.hostname || r.asset.ipAddress || r.assetId) : r.assetId;
    var text = await showPrompt(
      "Appended to " + who + "’s Notes (asset details → General), under a line naming this upgrade (" +
        (r.fromVersion || "?") + " → " + r.toVersion + ", " + r.status + "), you and the time.",
      { title: "Add notes", label: "Note", multiline: true, okLabel: "Add", required: true, requiredMessage: "Type a note first.", maxLength: 4000 });
    if (text === null) return;
    try {
      await api.assets.addFirmwareRunNote(r.assetId, r.id, text);
      toast("Note added to " + who + "’s Notes");
    } catch (err) {
      toast("Could not add the note: " + (err && err.message ? err.message : err), "error");
    }
  }

  /** Business rule 221: a failed / unverified run still re-checked daily says so. */
  function recheckNoteHTML(r) {
    if ((r.status !== "failed" && r.status !== "unverified") || r.recheckEndedAt) return "";
    var title = r.recheckLastAt ? "Last re-checked " + when(r.recheckLastAt) : "First re-check 24 h after it ended";
    return ' <span class="fw-node-meta" title="' + esc(title) + '">· re-checked daily</span>';
  }

  function wire() {
    var container = document.getElementById("tab-firmware");
    if (!container || container.__fwWired) return;
    container.__fwWired = true;
    container.addEventListener("click", function (e) {
      var target = e.target;
      if (!(target instanceof Element)) return;
      var btn;
      if ((btn = target.closest(".fw-run-open"))) {
        var runId = btn.getAttribute("data-id");
        var run = (_runs || []).filter(function (x) { return x.id === runId; })[0];
        if (!run) return;
        var mayOpen = typeof permAtLeast === "function" && permAtLeast("assets", "read");
        return showRowMenu(btn, runRowMenuItems(run, mayOpen, canUpgrade()), { label: "Upgrade run actions" });
      }
      var node = nodeOf(target);
      if (!node) return;
      // Before the header toggle: the count sits in the header, and a click on
      // it opens the device list without folding the node.
      if ((btn = target.closest(".fw-asset-count"))) { e.stopPropagation(); return openAssetList(node); }
      if ((btn = target.closest(".fw-binding-edit"))) { e.stopPropagation(); return openBindingEditor(node); }
      if ((btn = target.closest(".fw-binding-save"))) { e.stopPropagation(); return saveBinding(node); }
      if ((btn = target.closest(".fw-binding-cancel"))) { e.stopPropagation(); delete _bindingEdit[node.key]; return render(); }
      if ((btn = target.closest(".fw-binding-new"))) { e.stopPropagation(); return newCredential(node); }
      if ((btn = target.closest(".fw-image-promote"))) { e.stopPropagation(); return promoteImage(btn.getAttribute("data-id"), btn.getAttribute("data-label")); }
      if ((btn = target.closest(".fw-image-del"))) { e.stopPropagation(); return deleteImage(btn.getAttribute("data-id"), btn.getAttribute("data-label"), btn.getAttribute("data-role"), node); }
      if ((btn = target.closest(".fw-model-purge"))) { e.stopPropagation(); return purgeModel(node); }
      if ((btn = target.closest(".fw-upload-btn"))) { e.stopPropagation(); return uploadImage(node); }
      if (target.closest(".fw-upload-row") || target.closest(".fw-binding-editor") || target.closest("table")) return;
      if (target.closest(".fw-node-header")) return toggle(node);
    });
    container.addEventListener("change", function (e) {
      var input = e.target;
      if (!(input instanceof Element) || !input.classList.contains("fw-upload-file")) return;
      var row = input.closest(".fw-upload-row");
      var status = row && row.querySelector(".fw-upload-status");
      var f = input.files && input.files[0];
      var owner = nodeOf(input);
      if (owner) delete _uploadNotice[owner.key];
      if (status) {
        status.style.display = f ? "" : "none";
        status.className = "fw-upload-status";
        status.textContent = f ? f.name + " · " + bytes(f.size) : "";
      }
    });
  }

  function toggle(node) {
    var ex = readExpanded();
    var depth = Number(node.el.getAttribute("data-fw-depth"));
    var orphaned = node.el.classList.contains("is-orphaned");
    ex[node.key] = !isOpen(node.key, depth, orphaned);
    writeExpanded();
    render();
  }

  async function fetchCredentials() {
    try {
      var list = await api.credentials.list();
      _credentials = Array.isArray(list) ? list : (list && list.credentials) || [];
    } catch (err) {
      _credentials = [];
      toast("Could not list credentials: " + (err && err.message ? err.message : err), "error");
    }
  }

  async function openBindingEditor(node) {
    await fetchCredentials();
    _bindingEdit[node.key] = true;
    render();
  }

  /**
   * A credential saved from the credential modal — including one opened by
   * "Add a device admin login" — refreshes every open editor's select, and a
   * login created from an editor is picked there, ready to Save.
   */
  async function onCredentialsChanged(e) {
    var detail = (e && e.detail) || {};
    var forKey = _newCredentialFor;
    _newCredentialFor = null;
    if (Object.keys(_bindingEdit).length === 0) return;
    await fetchCredentials();
    render();
    if (!detail.created || !detail.id || !forKey || !_bindingEdit[forKey]) return;
    var container = document.getElementById("tab-firmware");
    var el = container && Array.prototype.find.call(container.querySelectorAll(".fw-node"), function (n) {
      return n.getAttribute("data-fw-key") === forKey;
    });
    // The node's own editor only — a nested node's editor sits inside its body.
    var sel = el && el.querySelector(":scope > .fw-node-body > .fw-binding-editor .fw-binding-select");
    if (sel && Array.prototype.some.call(sel.options, function (o) { return o.value === detail.id; })) {
      sel.value = detail.id;
    }
  }
  window.addEventListener("polaris:credentials-changed", onCredentialsChanged);

  async function saveBinding(node) {
    var sel = node.el.querySelector(".fw-binding-select");
    var picked = sel && sel.value ? sel.value : null;
    var credentialId = picked && picked !== INTEGRATION_TOKEN ? picked : null;
    var body = { manufacturer: node.manufacturer, credentialId: credentialId };
    if (picked === INTEGRATION_TOKEN) body.source = "integration-token";
    if (node.assetType) body.assetType = node.assetType;
    if (node.model !== null && node.model !== undefined) body.model = node.model;
    try {
      await api.serverSettings.setFirmwareBinding(body);
      toast(picked === INTEGRATION_TOKEN ? "The integration's API token is bound" : credentialId ? "Login bound" : "Binding removed — this level now inherits", "success");
      delete _bindingEdit[node.key];
      await reload();
    } catch (err) {
      toast(err && err.message ? err.message : "Save failed", "error");
    }
  }

  function newCredential(node) {
    if (typeof openCredentialModal === "function") {
      _newCredentialFor = node ? node.key : null;
      openCredentialModal(null, { name: "", type: "http", config: { authMode: "form" } });
    } else {
      toast("Add the login under Server Settings → Credentials (HTTP, “Device admin login (form)”)", "info");
    }
  }

  async function uploadImage(node) {
    var input = node.el.querySelector(".fw-upload-file");
    var file = input && input.files && input.files[0];
    if (!file) { toast("Choose a .out file first", "error"); return; }
    // Only the backup of the uploaded image's OWN platform is removed (rule 87).
    // The platform is read from the image header on the server, so name every
    // platform that has a backup rather than guess which one this file is.
    var backups = Array.prototype.map.call(node.el.querySelectorAll('.fw-images tr[data-image-id] .fw-role-pill.is-backup'), function (pill) {
      var tr = pill.closest("tr");
      var ver = tr.querySelector("td:nth-child(2) strong");
      var plat = tr.querySelector("td:nth-child(3)");
      return (plat ? plat.textContent.trim() : "unknown platform") + " " + (ver ? ver.textContent : "");
    });
    if (backups.length) {
      var ok = typeof showConfirm === "function"
        ? await showConfirm(backups.length === 1
          ? "If this image is for " + backups[0].split(" ")[0] + ", its backup (" + backups[0] + ") is removed: each platform keeps two images. Continue?"
          : "An image for a platform that already has a backup removes that backup (" + backups.join(", ") + "): each platform keeps two images. Continue?")
        : true;
      if (!ok) return;
    }
    delete _uploadNotice[node.key];
    var up = _uploading[node.key] = { frac: 0, loaded: 0, total: file.size, samples: [] };
    var btn = node.el.querySelector(".fw-upload-btn");
    if (btn) btn.disabled = true;
    if (input) input.disabled = true;
    var status = liveUploadStatus(node.key);
    if (status) { status.style.display = ""; status.className = "fw-upload-status"; status.innerHTML = progressHTML(up); fillUploadRates(); }
    try {
      var res = await api.serverSettings.uploadFirmwareImage(file, { manufacturer: node.manufacturer, assetType: node.assetType, model: node.model }, function (frac, loaded, total) {
        up.frac = frac;
        if (typeof loaded === "number") {
          var t = Date.now();
          up.loaded = loaded;
          if (total > 0) up.total = total;
          up.samples.push({ t: t, loaded: loaded });
          while (up.samples.length > 2 && t - up.samples[0].t > RATE_WINDOW_MS) up.samples.shift();
        }
        // Looked up on every tick: a redraw since the last one (another node
        // opened, another upload finished) replaced the elements.
        var live = liveUploadStatus(node.key);
        var fill = live && live.querySelector(".fw-progress-fill");
        if (!fill) return;
        if (frac === null) fill.parentElement.classList.add("is-indeterminate");
        else fill.style.width = Math.round(frac * 100) + "%";
        var rateEl = live.querySelector(".fw-upload-rate");
        if (rateEl) rateEl.textContent = rateText(up);
      });
      var msg = "Uploaded " + res.image.versionLabel + " — now primary";
      if (res.demoted) msg += "; " + res.demoted.versionLabel + " is the backup";
      if (res.rotatedOut) msg += "; removed " + res.rotatedOut.versionLabel;
      toast(msg, "success");
      delete _uploading[node.key];
      // Drawn by the reload below, and by every redraw after it.
      if (res.warnings && res.warnings.length) _uploadNotice[node.key] = { kind: "warn", text: res.warnings.join(" ") };
      await reload();
    } catch (err) {
      delete _uploading[node.key];
      // The node may have been redrawn mid-upload: act on what the page holds now.
      var liveNode = liveUploadStatus(node.key);
      var row = liveNode && liveNode.closest(".fw-upload-row");
      if (row) row.querySelectorAll(".fw-upload-btn, .fw-upload-file").forEach(function (el) { el.disabled = false; });
      status = liveNode;
      var msg = err && err.message ? err.message : "Upload failed";
      // The proxy's 413, on an image the app itself would take: nginx in front
      // still carries the pre-FortiGate 100m ceiling.
      if (/rejected the request body as too large/.test(msg) && file.size > 104857600) {
        msg += " nginx in front of Polaris still has the old 100 MB limit for firmware uploads — re-apply Server Settings → Web Server, or raise client_max_body_size to 300m in its firmware location.";
      }
      // Kept in state as well as drawn now: the next redraw (another upload
      // finishing) draws it again instead of wiping it.
      _uploadNotice[node.key] = { kind: "error", text: "Upload of " + file.name + " failed: " + msg };
      if (status) { status.style.display = ""; status.className = noticeClass(_uploadNotice[node.key]); status.textContent = _uploadNotice[node.key].text; }
      toast(msg, "error");
    }
  }

  async function promoteImage(id, label) {
    try {
      await api.serverSettings.promoteFirmwareImage(id);
      await reload();
      // Rows are drawn primary-first, so a swap moves only the two version
      // strings — every pill and verb stays put and the redraw is easy to
      // miss. Flag the promoted row and say who became the backup.
      var row = document.querySelector('tr[data-image-id="' + id + '"]');
      var demoted = null;
      if (row) {
        row.classList.add("fw-row-flash");
        var backupVerb = row.parentNode ? row.parentNode.querySelector(".fw-image-promote") : null;
        demoted = backupVerb ? backupVerb.getAttribute("data-label") : null;
      }
      toast(label + " is now the primary image" + (demoted ? "; " + demoted + " is the backup" : ""), "success");
    } catch (err) { toast(err && err.message ? err.message : "Failed", "error"); }
  }

  async function deleteImage(id, label, role, node) {
    var text = 'Delete image "' + label + '"?' +
      (role === "primary" ? " The backup image, if any, becomes the primary." : "") +
      " Assets on " + (node.model || "this model") + " will no longer be offered this version.";
    var ok = typeof showConfirm === "function" ? await showConfirm(text) : window.confirm(text);
    if (!ok) return;
    try {
      await api.serverSettings.deleteFirmwareImage(id);
      toast("Image deleted", "success");
      await reload();
    } catch (err) { toast(err && err.message ? err.message : "Delete failed", "error"); }
  }

  async function purgeModel(node) {
    var versions = Array.prototype.map.call(node.el.querySelectorAll(".fw-images td:nth-child(2) strong"), function (el) { return el.textContent; });
    var text = "Delete all firmware for " + node.manufacturer + " › " + typeWord(node.assetType) + " › " + node.model +
      (versions.length ? " (" + versions.join(", ") + ")" : "") + "? No asset carries this model any more.";
    var ok = typeof showConfirm === "function" ? await showConfirm(text) : window.confirm(text);
    if (!ok) return;
    try {
      var res = await api.serverSettings.purgeFirmwareModel({ manufacturer: node.manufacturer, assetType: node.assetType, model: node.model });
      toast("Deleted " + res.deleted + " image" + (res.deleted === 1 ? "" : "s"), "success");
      await reload();
    } catch (err) { toast(err && err.message ? err.message : "Delete failed", "error"); }
  }

  async function viewRun(id) {
    try {
      var res = await api.serverSettings.getFirmwareRun(id);
      var run = res.run;
      var lines = (run.log || []).map(function (l) { return "[" + l.t + "] " + (l.level || "info").toUpperCase() + " " + l.msg; }).join("\n");
      var who = run.asset ? (run.asset.hostname || run.asset.ipAddress || run.assetId) : run.assetId;
      if (typeof openModal === "function") {
        openModal("Firmware upgrade — " + who + " → " + run.toVersion,
          '<p style="margin-bottom:0.5rem"><strong>' + esc(run.status) + '</strong>' + (run.error ? ' — ' + esc(run.error) : "") + '</p>' +
          '<pre style="max-height:60vh;overflow:auto;font-size:0.76rem;white-space:pre-wrap">' + esc(lines || "(no log lines)") + '</pre>',
          '<button class="btn btn-secondary" onclick="closeModal()">Close</button>');
      }
    } catch (err) { toast(err && err.message ? err.message : "Could not load the run", "error"); }
  }

  // ─── device-list slide-in ──────────────────────────────────────────────────
  // The devices behind a node's asset count. Modelled on the credential-usage
  // slide-in (server-settings.js → openCredUsagePanel): a `.slideover-overlay`
  // appended to <body> once, raised on open, Escape to the topmost only.
  //
  // A standard list table (polaris-ui-canon → tables): per-column sort and
  // filter with Clear Filters, a page-size select and a pager pinned under the
  // table, which scrolls inside the panel. Rows select like every list table
  // (click, Shift / Ctrl, drag, Ctrl+A; the hidden cb-col boxes carry the
  // state); the name opens the device (PolarisPanels.openAsset, stacked over
  // this panel), and the row menu adds Upgrade now / Schedule upgrade — over
  // the selection on a right click inside it. Those book one group upgrade per
  // controlling FortiGate (business rule 122(i), firmware-split-booking.js).

  var _listReturnFocus = null;
  var _listRows = null;        // the last GET /firmware/assets response
  var _listSF = null;          // TableSF over #fw-assets-body
  var _listPage = 1;
  var _listSelected = new Set();
  var LIST_PAGE_SIZES = [15, 25, 50, 100];
  var LIST_PAGE_SIZE_KEY = "polaris.fwassets.pageSize";

  var FW_STANDING = {
    current: { label: "Current", cls: "is-own", title: "Runs the platform's primary image" },
    older: { label: "Behind primary", cls: "is-none", title: "Runs an older version than the platform's primary image" },
    newer: { label: "Ahead of primary", cls: "is-inherited", title: "Runs a newer version than the image selected as primary" },
  };

  function standingPillHTML(v) {
    var s = v && FW_STANDING[v];
    if (!s) return '<span class="fw-node-meta" title="No primary image for this platform, or no readable serial or version">—</span>';
    return '<span class="fw-pill fw-binding-pill ' + s.cls + '" title="' + esc(s.title) + '">' + esc(s.label) + '</span>';
  }

  function listPageSize() {
    var n = 25;
    try { n = parseInt(localStorage.getItem(LIST_PAGE_SIZE_KEY), 10) || 25; } catch (_) { /* storage off */ }
    return LIST_PAGE_SIZES.indexOf(n) === -1 ? 25 : n;
  }

  function assetNameOf(a) { return a.hostname || a.ipAddress || a.id; }

  /** One device row — pure, so the DOM test renders it. */
  function assetListRowHTML(a, selected) {
    var name = assetNameOf(a);
    return '<tr data-row-menu-row data-asset-id="' + esc(a.id) + '"' + (selected ? ' class="selected"' : "") + '>' +
      '<td class="cb-col"><input type="checkbox" class="fw-asset-sel" data-id="' + esc(a.id) + '"' + (selected ? " checked" : "") + ' aria-label="Select ' + esc(name) + '"></td>' +
      '<td><button type="button" class="row-menu-trigger fw-asset-open" data-id="' + esc(a.id) + '" aria-haspopup="menu" aria-expanded="false" title="Open asset details">' + esc(name) + '</button>' +
        (a.monitored ? "" : ' <span class="fw-node-meta">not monitored</span>') + '</td>' +
      '<td class="mono">' + esc(a.ipAddress || "") + '</td>' +
      '<td class="mono">' + esc(a.serialNumber || "") + '</td>' +
      '<td style="white-space:nowrap">' + (a.osVersion ? esc(a.osVersion) : '<span class="fw-node-meta">no version</span>') + ' ' + standingPillHTML(a.firmwareVsPrimary) + '</td>' +
      '<td>' + (a.gateName ? esc(a.gateName) : '<span class="fw-node-meta" title="No controlling FortiGate on record">—</span>') + '</td>' +
    '</tr>';
  }

  /** The rows the table shows, with the sort / filter keys TableSF reads. */
  function listRowsFor(res) {
    return ((res && res.assets) || []).map(function (a) {
      return Object.assign({}, a, { _name: assetNameOf(a), _version: a.osVersion || "" });
    });
  }

  var LIST_COLS = 6;
  function listMessageRow(text, danger) {
    return '<tr><td colspan="' + LIST_COLS + '" class="empty-state"' + (danger ? ' style="color:var(--color-danger)"' : "") + '>' + esc(text) + '</td></tr>';
  }

  /** Draw the current page of the filtered, sorted rows. */
  function renderAssetList() {
    var body = document.getElementById("fw-assets-body");
    if (!body || !_listRows) return;
    var all = listRowsFor(_listRows);
    var rows = _listSF ? _listSF.apply(all) : all;
    var size = listPageSize();
    var pages = Math.max(1, Math.ceil(rows.length / size));
    if (_listPage > pages) _listPage = pages;
    var shown = rows.slice((_listPage - 1) * size, _listPage * size);
    body.innerHTML = all.length === 0 ? listMessageRow("No devices here.")
      : shown.length === 0 ? listMessageRow("No device matches the column filters.")
      : shown.map(function (a) { return assetListRowHTML(a, _listSelected.has(a.id)); }).join("");
    if (typeof renderPageControls === "function") {
      renderPageControls("fw-assets-pager", rows.length, size, _listPage, function (p) { _listPage = p; renderAssetList(); }, null, { itemLabel: "devices" });
    }
  }

  function openAssetRow(id) {
    if (window.PolarisPanels && typeof window.PolarisPanels.openAsset === "function") { window.PolarisPanels.openAsset(id); return; }
    window.location.href = "/assets.html#view=asset:" + encodeURIComponent(id);
  }

  function canUpgrade() { return typeof permAtLeast === "function" && permAtLeast("assets", "write"); }

  function openSplitBooking(ids, when) {
    if (window.PolarisFirmwareSplit && typeof window.PolarisFirmwareSplit.open === "function") {
      window.PolarisFirmwareSplit.open(ids, { when: when });
    }
  }

  /**
   * One row's menu. `selected` (ids, on a right click only) makes it the
   * selection's menu when this row is one of several selected: a heading, Open
   * this row, then the upgrade verbs over all of them. Pure apart from the
   * handlers it returns.
   */
  function assetRowMenuItems(a, selected, canWrite) {
    var id = a.id;
    var sel = (selected || []).filter(function (x) { return x; });
    var multi = sel.length > 1 && sel.indexOf(id) !== -1;
    var targets = multi ? sel : [id];
    var items = multi
      ? [{ heading: sel.length + " selected" }, { label: "Open " + assetNameOf(a), onSelect: function () { openAssetRow(id); } }]
      : [{ label: "Open", primary: true, onSelect: function () { openAssetRow(id); } }];
    if (canWrite) {
      items.push({ separator: true });
      items.push({ label: "Upgrade now", onSelect: function () { openSplitBooking(targets, "now"); } });
      items.push({ label: "Schedule upgrade", onSelect: function () { openSplitBooking(targets, "at"); } });
    }
    return items;
  }

  function pageSizeSelectHTML() {
    var size = listPageSize();
    return '<select class="page-size-select" id="fw-assets-size" aria-label="Rows per page" style="width:auto">' +
      LIST_PAGE_SIZES.map(function (n) { return '<option value="' + n + '"' + (n === size ? " selected" : "") + '>' + n + ' / page</option>'; }).join("") +
    '</select>';
  }

  function ensureAssetListDOM() {
    if (document.getElementById("fw-assets-overlay")) return;
    // Skeleton + backdrop / close / Escape / resize wiring: buildSlideover (app.js).
    buildSlideover({
      id: "fw-assets-panel",
      prefix: "fw-assets",
      dialog: true,
      title: "Devices",
      closeTitle: null,
      closeLabel: "Close",
      bodyId: null,
      bodyHTML:
        '<div class="fw-assets-wrap">' +
          '<div class="fw-assets-bar" id="fw-assets-bar">' + pageSizeSelectHTML() + '</div>' +
          '<div class="table-wrapper table-wrapper-sticky fw-assets-scroll">' +
            '<table id="fw-assets-table"><thead><tr>' +
              '<th class="cb-col"></th>' +
              '<th data-sf-key="_name" data-sf-type="natural">Device</th>' +
              '<th data-sf-key="ipAddress" data-sf-type="ip">IP address</th>' +
              '<th data-sf-key="serialNumber">Serial</th>' +
              '<th data-sf-key="_version" data-sf-type="natural" data-sf-options="">Firmware</th>' +
              '<th data-sf-key="gateName" data-sf-filter="pick">FortiGate</th>' +
            '</tr></thead><tbody id="fw-assets-body"></tbody></table>' +
          '</div>' +
          '<div id="fw-assets-pager" class="fw-assets-pager"></div>' +
        '</div>',
      close: closeAssetList,
      resizeKey: "polaris.panel.width.firmwareassets",
    });

    var body = document.getElementById("fw-assets-body");
    if (typeof TableSF === "function") {
      _listSF = new TableSF("fw-assets-body", function () { _listPage = 1; renderAssetList(); });
      _listSF.addClearButton(document.getElementById("fw-assets-bar"));
      var bar = document.getElementById("fw-assets-bar");
      var clear = bar.querySelector(".sf-clear-btn");
      if (clear) bar.insertBefore(clear, bar.firstChild);
    }
    document.getElementById("fw-assets-size").addEventListener("change", function (e) {
      try { localStorage.setItem(LIST_PAGE_SIZE_KEY, String(parseInt(e.target.value, 10) || 25)); } catch (_) { /* storage off */ }
      _listPage = 1;
      renderAssetList();
    });

    // The hidden boxes carry the selection; the set outlives a page change.
    body.addEventListener("change", function (e) {
      var cb = e.target;
      if (!cb || !cb.classList || !cb.classList.contains("fw-asset-sel")) return;
      var id = cb.getAttribute("data-id");
      if (cb.checked) _listSelected.add(id); else _listSelected.delete(id);
    });
    // A plain click or drag replaces the selection, off-page picks included.
    body.addEventListener("polaris:rowselect-clear", function () { _listSelected.clear(); });

    body.addEventListener("click", function (e) {
      var btn = e.target.closest ? e.target.closest(".fw-asset-open") : null;
      if (!btn) return;
      var id = btn.getAttribute("data-id");
      var a = ((_listRows && _listRows.assets) || []).filter(function (x) { return x.id === id; })[0];
      if (!a) return;
      // The selection's verbs only on a RIGHT click (the replayed click
      // rowMenuGesture reports); a left click is about this row alone.
      var gesture = typeof rowMenuGesture === "function" ? rowMenuGesture() : null;
      var selected = gesture ? Array.from(_listSelected) : [];
      showRowMenu(btn, assetRowMenuItems(a, selected, canUpgrade()), { label: "Device actions" });
    });
  }

  function closeAssetList() {
    var overlay = document.getElementById("fw-assets-overlay");
    if (overlay) overlay.classList.remove("open");
    if (_listReturnFocus && typeof _listReturnFocus.focus === "function") { try { _listReturnFocus.focus(); } catch (_) { /* gone */ } }
    _listReturnFocus = null;
  }

  function typeLabelOf(mfrName, assetType) {
    var m = ((_tree && _tree.manufacturers) || []).filter(function (x) { return x.name === mfrName; })[0];
    var t = m && (m.assetTypes || []).filter(function (x) { return x.assetType === assetType; })[0];
    return (t && t.label) || typeWord(assetType, false);
  }

  /** The column filters' value lists, from the loaded rows. */
  function fillListFilterOptions(res) {
    if (!_listSF) return;
    var versions = [], gates = [];
    ((res && res.assets) || []).forEach(function (a) {
      var v = a.osVersion || "";
      if (versions.indexOf(v) === -1) versions.push(v);
      if (a.gateName && gates.indexOf(a.gateName) === -1) gates.push(a.gateName);
    });
    versions.sort();
    gates.sort();
    _listSF.setColumnOptions("_version", versions.map(function (v) { return { value: v, label: v || "no version" }; }));
    _listSF.setColumnSuggestions("gateName", gates);
  }

  async function openAssetList(node) {
    ensureAssetListDOM();
    _listReturnFocus = document.activeElement;
    var title = node.manufacturer;
    var params = { manufacturer: node.manufacturer };
    if (node.assetType) {
      params.assetType = node.assetType;
      title += " › " + typeLabelOf(node.manufacturer, node.assetType);
    }
    if (node.model !== null && node.model !== undefined) {
      // nodeOf reads data-fw-model, which is "" on the "(no model)" node.
      if (node.model === "") { params.noModel = "1"; title += " › (no model)"; }
      else { params.model = node.model; title += " › " + node.model; }
    }
    document.getElementById("fw-assets-title").textContent = title;
    document.getElementById("fw-assets-meta").textContent = "";
    var body = document.getElementById("fw-assets-body");
    body.innerHTML = listMessageRow("Loading…");
    document.getElementById("fw-assets-pager").innerHTML = "";
    _listRows = null;
    _listPage = 1;
    _listSelected.clear();
    if (_listSF) _listSF.clearFilters();

    var overlay = document.getElementById("fw-assets-overlay");
    if (typeof raiseSlideover === "function") raiseSlideover(overlay);
    requestAnimationFrame(function () {
      overlay.classList.add("open");
      var panel = document.getElementById("fw-assets-panel");
      if (panel) panel.focus();
    });

    try {
      var res = await api.serverSettings.listFirmwareNodeAssets(params);
      _listRows = res;
      var behind = (res.assets || []).filter(function (a) { return a.firmwareVsPrimary === "older"; }).length;
      var shown = (res.assets || []).length;
      document.getElementById("fw-assets-meta").textContent =
        res.total + " device" + (res.total === 1 ? "" : "s") + (behind ? " · " + behind + " behind the primary image" : "") +
        (res.total > shown ? " · the first " + shown + " by hostname are listed" : "");
      fillListFilterOptions(res);
      renderAssetList();
    } catch (err) {
      body.innerHTML = listMessageRow(err && err.message ? err.message : "Could not load the devices", true);
    }
  }

  window.PolarisFirmwareTab = {
    load: load,
    render: render,
    reload: reload,
    // Pure pieces, for the DOM tests.
    cardHTML: cardHTML,
    runsCardHTML: runsCardHTML,
    bindingPillHTML: bindingPillHTML,
    manufacturerLoginPillHTML: manufacturerLoginPillHTML,
    assetListRowHTML: assetListRowHTML,
    assetRowMenuItems: assetRowMenuItems,
    runRowMenuItems: runRowMenuItems,
    renderAssetList: renderAssetList,
    openAssetList: openAssetList,
    credentialOptionsHTML: credentialOptionsHTML,
    bindingEditorHTML: bindingEditorHTML,
    imagesTableHTML: imagesTableHTML,
    nodeKey: nodeKey,
    isOpen: isOpen,
    _setState: function (s) {
      if (s.tree !== undefined) _tree = s.tree;
      if (s.runs !== undefined) _runs = s.runs;
      if (s.credentials !== undefined) _credentials = s.credentials;
      if (s.expanded !== undefined) _expanded = s.expanded;
      if (s.bindingEdit !== undefined) _bindingEdit = s.bindingEdit;
    },
  };
})();
