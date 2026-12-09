// public/js/mobile/more-tab.js — More tab + its sub-pages.
//
// The More tab is two things: a menu of the rest of the app (Device Map /
// Blocks / Events / Profile), and a host for those
// sub-pages (the Device Map is a top-level route, not a sub-page; Alerts
// left for its own tab — alerts-tab.js). The router emits `#more/<sub>` and we dispatch on
// route.parts[0] inside this module so the rest of app.js doesn't have
// to know about More's sub-routes.
//
// Sub-pages are deliberately read-only — networks live on desktop for
// editing. Reservation creation comes via Phase 8 (Reserve sheet).

(function () {
  // ─── Sub-pages registry ────────────────────────────────────────────────
  var SUB_PAGES = {};

  function registerSub(key, spec) { SUB_PAGES[key] = spec; }

  // ─── Helpers ───────────────────────────────────────────────────────────
  // The theme strip's <img>, three times over: the art URL carries the running
  // version (?v=, from the cached branding payload) so the server can answer it
  // immutable and a reopened app paints it from cache, and the intrinsic size
  // (3456 x 132 — the phone's full-size WebP, 88 KB; the strip is drawn 72 px
  // tall here) lets the strip be measured and seated before it has decoded.
  // MIRRORS _brandArtUrl / THEME_BAND_ART_W/H in public/js/app.js.
  function stripImg() {
    var src = "/img/brand/time-strip.webp";
    try {
      var b = JSON.parse(localStorage.getItem("polaris-branding") || "null");
      if (b && b.version) src += "?v=" + encodeURIComponent(String(b.version));
    } catch (e) { /* storage blocked — unversioned */ }
    return '<img src="' + src + '" width="3456" height="132" decoding="sync" alt="" draggable="false">';
  }

  // The Appearance section (business rule 216). On the time-of-day (Erdtree)
  // set it is the strip: one flat engraving of the 24-hour clock that travels
  // LEFT under a fixed marker. The art is repeated THREE times on purpose —
  // the track is anchored one strip width left of the marker, so copies one
  // and three cover the window on either side at every position a leg can
  // reach, and travelling off the end of one copy lands on identical pixels
  // in the next (which is what lets the JS subtract a strip width unseen).
  // On Default or Custom it names the theme instead; the Themes dialog is the
  // desktop's (account menu → Themes) and the phone paints what it saved.
  function appearanceHtml() {
    var banner = typeof themeBannerLabel === "function" ? themeBannerLabel(readThemePref()) : null;
    if (banner) {
      return ''
        + '<div class="list-item two-line">'
        + '  <div class="content"><div class="headline">' + escapeHtml(banner) + '</div>'
        + '  <div class="supporting">Change it on the desktop: account menu, Themes</div></div>'
        + '</div>';
    }
    var themeName = (window.PolarisTheme && PolarisTheme.currentLabel) ? PolarisTheme.currentLabel() : "Nightfall";
    return ''
      + '<div class="theme-strip-row">'
      + '  <button class="theme-strip" id="theme-strip" type="button" aria-label="Time of day: ' + escapeHtml(themeName) + '. Tap to move through the day.">'
      + '    <span class="theme-strip-track">'
      + '      ' + stripImg() + stripImg() + stripImg()
      + '    </span>'
      + '    <span class="theme-strip-marker"></span>'
      + '  </button>'
      + '  <div class="theme-strip-caption">'
      // `.name` is what the CSS styles; `.theme-strip-name` is what
      // PolarisTheme.set repaints. It needs BOTH — the setter queries by class
      // so every strip on the page updates, and an id would match only one.
      + '    <span class="name theme-strip-name">' + escapeHtml(themeName) + '</span>'
      + '    <span class="hint">Tap to move through the day</span>'
      + '  </div>'
      + '</div>';
  }

  // /auth/me can change the set after the More tab is drawn (the theme was
  // changed on the desktop): redraw just this section.
  document.addEventListener("themesetchange", function () {
    var host = document.getElementById("more-appearance");
    if (!host) return;
    host.innerHTML = appearanceHtml();
    if (window.PolarisTheme && PolarisTheme.seatStrips) PolarisTheme.seatStrips();
  });

  function backTopbar(title) {
    return ''
      + '<div class="m3-topbar">'
      + '  <div class="leading">'
      + '    <button class="icon-btn" data-back aria-label="Back"><svg viewBox="0 0 24 24"><use href="#i-back"/></svg></button>'
      + '  </div>'
      + '  <div class="title">' + escapeHtml(title) + '</div>'
      + '  <div class="trailing"></div>'
      + '</div>';
  }
  // Call this FIRST in a sub-page's render(), before the `return api…` that
  // kicks off its fetch — a call placed after that return is unreachable, which
  // is exactly how every sub-page's back chevron came to be inert. app.js
  // renders the topbar before calling render(), so the button is already in the
  // DOM at this point, and wiring it up front means back works while the list
  // is still loading and on the error path too.
  function wireBack() {
    var btn = document.querySelector("[data-back]");
    if (!btn) return;
    btn.addEventListener("click", function () { PolarisRouter.go("more"); });
  }
  // escapeHtml is the canonical global from api.js (loaded first on every page).
  // api.js timeAgo with the mobile guard for empty/unparseable timestamps.
  function loadingHtml() {
    return '<div class="loading-screen" style="padding:48px 0;"><div class="spinner"></div></div>';
  }
  function errorState(msg) {
    return ''
      + '<div class="empty-state" style="padding-top:48px;">'
      + '  <div class="icon" style="background:var(--md-error-container);color:var(--md-on-error-container);"><svg viewBox="0 0 24 24"><use href="#i-warn"/></svg></div>'
      + '  <div class="ttl">Couldn’t load</div>'
      + '  <div class="desc">' + escapeHtml(msg) + '</div>'
      + '</div>';
  }

  // ─── Blocks sub-page ───────────────────────────────────────────────────
  registerSub("blocks", {
    renderTopbar: function () { return backTopbar("Blocks"); },
    render: function (body) {
      wireBack();
      body.innerHTML = loadingHtml();
      return api.blocks.list().then(function (blocks) {
        if (!Array.isArray(blocks) || blocks.length === 0) {
          body.innerHTML = '<div class="empty-state" style="padding-top:48px;"><div class="icon"><svg viewBox="0 0 24 24"><use href="#i-block"/></svg></div><div class="ttl">No blocks</div><div class="desc">No IP blocks have been created yet.</div></div>';
          return;
        }
        var html = "";
        blocks.forEach(function (b, i) {
          html += ''
            + '<button class="list-item two-line" data-id="' + escapeHtml(b.id) + '">'
            + '  <span class="leading"><svg viewBox="0 0 24 24"><use href="#i-block"/></svg></span>'
            + '  <div class="content">'
            + '    <div class="headline">' + escapeHtml(b.name || "(unnamed)") + '</div>'
            + '    <div class="supporting"><span class="mono">' + escapeHtml(b.cidr || "") + '</span>' + (b.description ? ' · ' + escapeHtml(b.description) : '') + '</div>'
            + '  </div>'
            + '  <div class="trailing"><svg viewBox="0 0 24 24"><use href="#i-chev-right"/></svg></div>'
            + '</button>'
            + (i < blocks.length - 1 ? '<div class="list-divider"></div>' : '');
        });
        body.innerHTML = html;
        body.querySelectorAll(".list-item").forEach(function (row) {
          row.addEventListener("click", function () { PolarisRouter.go("block/" + row.dataset.id); });
        });
      }).catch(function (err) { body.innerHTML = errorState(err && err.message ? err.message : "error"); });
    },
  });

  // (The Networks sub-page that lived here is now the Networks tab —
  // networks-tab.js. app.js sends an old #more/subnets link there.)

  // ─── Events sub-page ───────────────────────────────────────────────────
  registerSub("events", {
    renderTopbar: function () { return backTopbar("Events"); },
    render: function (body) {
      wireBack();
      body.innerHTML = loadingHtml();
      return api.events.list({ limit: 100 }).then(function (resp) {
        var events = (resp && resp.events) || [];
        if (events.length === 0) {
          body.innerHTML = '<div class="empty-state" style="padding-top:48px;"><div class="icon"><svg viewBox="0 0 24 24"><use href="#i-event"/></svg></div><div class="ttl">No events</div><div class="desc">No events recorded in the retention window.</div></div>';
          return;
        }
        var html = "";
        events.forEach(function (e, i) {
          var leadCls = e.level === "error" ? "error" : (e.level === "warning" ? "warning" : "");
          var iconHref = e.level === "error" ? "#i-down-arrow" : (e.level === "warning" ? "#i-warn" : "#i-info");
          html += ''
            + '<button class="list-item three-line" data-rt="' + escapeHtml(e.resourceType || "") + '" data-rid="' + escapeHtml(e.resourceId || "") + '">'
            + '  <span class="leading ' + leadCls + '"><svg viewBox="0 0 24 24"><use href="' + iconHref + '"/></svg></span>'
            + '  <div class="content">'
            + '    <div class="headline">' + escapeHtml(prettyAction(e.action)) + (e.resourceName ? " · " + escapeHtml(e.resourceName) : "") + '</div>'
            + '    <div class="supporting" style="white-space:normal;">' + escapeHtml(e.message || "") + '</div>'
            + '    <div class="supporting mono" style="font-size:12px;color:var(--md-on-surface-variant);margin-top:4px;">' + escapeHtml(timeAgo(e.timestamp)) + (e.actor ? " · " + escapeHtml(e.actor) : "") + '</div>'
            + '  </div>'
            + '</button>'
            + (i < events.length - 1 ? '<div class="list-divider"></div>' : '');
        });
        body.innerHTML = html;
        body.querySelectorAll(".list-item").forEach(function (row) {
          row.addEventListener("click", function () {
            var rt = row.dataset.rt, rid = row.dataset.rid;
            if (!rid) return;
            if (rt === "asset") {
              if (window.PolarisAssetDetail && PolarisAssetDetail.open) PolarisAssetDetail.open(rid);
              else PolarisRouter.go("asset/" + rid);
            }
            else if (rt === "subnet") PolarisRouter.go("subnet/" + rid);
            else if (rt === "block")  PolarisRouter.go("block/" + rid);
            else PolarisTabs.showSnackbar("No mobile view for this event.");
          });
        });
      }).catch(function (err) { body.innerHTML = errorState(err && err.message ? err.message : "error"); });
    },
  });
  function prettyAction(action) {
    if (!action) return "Event";
    var s = action.replace(/\./g, " ").replace(/_/g, " ");
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  // ─── Add to Home Screen sub-page ───────────────────────────────────────
  registerSub("install", {
    renderTopbar: function () { return backTopbar("Add to Home Screen"); },
    render: function (body) {
      wireBack();
      var ios = window.PolarisInstall && PolarisInstall.isIos();
      var firefox = window.PolarisInstall && PolarisInstall.isFirefox();
      var steps;
      if (ios) {
        steps = ['Tap the <b>Share</b> button at the bottom of Safari.',
                 'Scroll down and tap <b>Add to Home Screen</b>.',
                 'Tap <b>Add</b>.',
                 'Open Polaris from your home screen — then come back to <b>More → Push notifications</b> to turn alerts on.'];
      } else if (firefox) {
        // Firefox can install, it just never implemented beforeinstallprompt,
        // so there's no button we can offer — only its own menu.
        steps = ['Open the Firefox menu (⋮).',
                 'Tap <b>Add to Home screen</b> (older builds) or <b>Install</b>.',
                 'Confirm.',
                 'Open Polaris from your home screen.'];
      } else {
        steps = ['Open your browser menu (⋮).',
                 'Tap <b>Install app</b> or <b>Add to Home screen</b>.',
                 'Confirm.',
                 'Open Polaris from your home screen.'];
      }

      var html = ''
        + '<div style="padding:24px 20px 8px;">'
        + '  <div class="ty-title-m" style="margin-bottom:8px;">Install Polaris</div>'
        + '  <div class="ty-body-m" style="color:var(--md-on-surface-variant);">Runs full screen, launches from your home screen, and can send you alert notifications.</div>'
        + '</div>';

      if (ios) {
        // Not a nicety on iOS: Apple grants Web Push only to an installed
        // home-screen web app, so this page IS the enrollment prerequisite.
        html += ''
          + '<div style="margin:8px 20px 4px;padding:12px 14px;border-radius:12px;background:var(--md-secondary-container);color:var(--md-on-secondary-container);" class="ty-body-m">'
          + '  On iPhone and iPad, notifications only work once Polaris is installed to the home screen. This is an Apple restriction.'
          + '</div>';
      }

      html += '<ol style="margin:12px 20px 24px;padding-left:20px;line-height:1.9;" class="ty-body-m">';
      steps.forEach(function (s) { html += '<li>' + s + '</li>'; });
      html += '</ol>';

      body.innerHTML = html;
    },
  });

  // The account's tag scope under its role: the EFFECTIVE set /auth/me
  // resolves (role ∪ user ∪ SSO group), regions first, then free-form tags —
  // the same two dimensions the desktop Users page pills. Nothing at all when
  // the account has none (unrestricted), rather than an empty "Tags:" line.
  function accountTagsHtml(user) {
    var regions = Array.isArray(user.regions) ? user.regions : [];
    var tags = Array.isArray(user.tags) ? user.tags : [];
    if (!regions.length && !tags.length) return "";
    var pill = function (cls, title) {
      return function (t) {
        return '<span class="account-tag' + cls + '" title="' + title + '">' + escapeHtml(t) + '</span>';
      };
    };
    return '<div class="account-tags">'
      + regions.map(pill(" region", "Region")).join("")
      + tags.map(pill("", "Tag")).join("")
      + '</div>';
  }

  // ─── Menu (root More) ──────────────────────────────────────────────────
  function renderMenu(body, ctx) {
    var user = ctx.user || {};
    var displayName = user.displayName || user.username || "user";
    var role = user.role || "?";

    var standalone = !!(window.PolarisInstall && PolarisInstall.isStandalone());

    body.innerHTML = ''
      + '<div class="section-head">Network</div>'
      + menuRow({ route: "map" }, "i-map", "Device Map", "Sites and topology")
      + '<div class="list-divider"></div>'
      + menuRow("blocks", "i-block",   "Blocks",       "")

      + '<div class="section-head">Operations</div>'
      + menuRow("events", "i-event", "Events", "Audit log · last 7 days")

      // Hidden until wireNotifPrefRow() resolves the account's preference: the
      // row names a current setting, and naming the wrong one is worse than
      // showing nothing for a moment.
      + '<div class="section-head" id="push-section-head" style="display:none;">Notifications</div>'
      + '<button class="list-item two-line" id="push-toggle-row" style="display:none;">'
      + '  <span class="leading"><svg viewBox="0 0 24 24"><use href="#i-bell"/></svg></span>'
      + '  <div class="content">'
      + '    <div class="headline">Notification preference</div>'
      + '    <div class="supporting" id="push-status-label">Checking…</div>'
      + '  </div>'
      + '  <div class="trailing"><svg viewBox="0 0 24 24"><use href="#i-chev-right"/></svg></div>'
      + '</button>'

      + '<div class="section-head" id="install-section-head" style="display:none;">App</div>'
      + '<button class="list-item two-line" id="install-row" style="display:none;">'
      + '  <span class="leading"><svg viewBox="0 0 24 24"><use href="#i-desktop"/></svg></span>'
      + '  <div class="content">'
      + '    <div class="headline">Add to Home Screen</div>'
      + '    <div class="supporting" id="install-sub">Install Polaris on this phone</div>'
      + '  </div>'
      + '  <div class="trailing"><svg viewBox="0 0 24 24"><use href="#i-chev-right"/></svg></div>'
      + '</button>'

      + '<div class="section-head">Appearance</div>'
      // The strip, or the theme's name on Default / Custom — appearanceHtml.
      + '<div id="more-appearance">' + appearanceHtml() + '</div>'

      + '<div class="section-head">Account</div>'
      + '<div class="list-item two-line">'
      + '  <span class="leading tertiary"><svg viewBox="0 0 24 24"><use href="#i-person"/></svg></span>'
      + '  <div class="content"><div class="headline">' + escapeHtml(displayName) + '</div><div class="supporting">' + escapeHtml(role) + '</div>'
      + accountTagsHtml(user)
      + '</div>'
      + '</div>'
      + '<div class="list-divider"></div>'
      // In an installed app, manifest scope "/" means this link would open the
      // full desktop layout INSIDE the standalone window — no address bar, no
      // back button, no way out. Hand it to the real browser instead.
      + '<a class="list-item two-line" href="/index.html?desktop=1"'
      + (standalone ? ' target="_blank" rel="noopener"' : '') + '>'
      + '  <span class="leading"><svg viewBox="0 0 24 24"><use href="#i-desktop"/></svg></span>'
      + '  <div class="content"><div class="headline">Desktop view</div><div class="supporting">Open the full app</div></div>'
      + '  <div class="trailing"><svg viewBox="0 0 24 24"><use href="#i-chev-right"/></svg></div>'
      + '</a>'
      + '<div class="list-divider"></div>'
      // Business rule 212: the desktop account menu's My devices, as a sheet.
      + '<button class="list-item two-line" id="my-devices-row">'
      + '  <span class="leading"><svg viewBox="0 0 24 24"><use href="#i-shield"/></svg></span>'
      + '  <div class="content"><div class="headline">My browsers</div><div class="supporting">Where you are signed in</div></div>'
      + '  <div class="trailing"><svg viewBox="0 0 24 24"><use href="#i-chev-right"/></svg></div>'
      + '</button>'
      + '<div class="list-divider"></div>'
      + '<button class="list-item" id="sign-out-btn">'
      + '  <span class="leading error"><svg viewBox="0 0 24 24"><use href="#i-logout"/></svg></span>'
      + '  <div class="content"><div class="headline" style="color:var(--md-error);">Sign out</div></div>'
      + '</button>'
      + '<div style="text-align:center;padding:32px 0 24px;color:var(--md-on-surface-variant);font-size:11px;letter-spacing:.5px;" id="version-line">Polaris</div>';

    body.querySelectorAll("[data-sub]").forEach(function (row) {
      row.addEventListener("click", function () {
        PolarisRouter.go("more/" + row.dataset.sub);
      });
    });
    // A row that opens a top-level route rather than a More sub-page.
    body.querySelectorAll("[data-route]").forEach(function (row) {
      row.addEventListener("click", function () {
        PolarisRouter.go(row.dataset.route);
      });
    });

    // The tap is handled by the delegated listener in mobile/app.js — wiring
    // one here as well would advance two themes per tap. All this tab owes the
    // strip is a seat: the More tab is built on demand, so the track enters the
    // DOM long after boot and has no position until something measures it.
    if (window.PolarisTheme && PolarisTheme.seatStrips) PolarisTheme.seatStrips();

    wireNotifPrefRow();
    wireInstallRow();
    var devicesRow = document.getElementById("my-devices-row");
    if (devicesRow) devicesRow.addEventListener("click", openMyDevicesSheet);

    document.getElementById("sign-out-btn").addEventListener("click", function () {
      // _csrfHeaders is the api.js canonical (carries the stale-Secure-cookie
      // detection this inline copy bypassed — 2026-08 audit).
      //
      // Mark the sign-out first: with "Skip login page" on, the login screen
      // redirects to SSO, and a silent (prompt=none) provider would sign the
      // operator straight back in. The marker buys one render of the local
      // form, matching the desktop, whose logout lands on the form-less
      // /signed-out.html.
      PolarisAuth.markSignedOut();
      // Raw fetch on purpose (CQ-F026): api.js's request() sends a 401 to the
      // desktop /login.html; an expired session must still log out and reboot here.
      fetch("/api/v1/auth/logout", { method: "POST", headers: _csrfHeaders() })
        .finally(function () { window.PolarisMobile.boot(); });
    });

    // Raw fetch on purpose (CQ-F026): the version line is decoration and must
    // fail silently — through api.js a 401 would redirect the whole app.
    fetch("/api/v1/auth/me").then(function (r) { return r.ok ? r.json() : null; }).then(function (data) {
      if (!data || !data.version) return;
      var v = data.version;
      var tag = (typeof v === "string") ? v : (v.tag || (v.major + "." + v.minor + "." + v.patch));
      var el = document.getElementById("version-line");
      if (el) el.textContent = "Polaris " + tag;
    }).catch(function () {});
  }

  // ─── Push notifications row ────────────────────────────────────────────
  // Notification preference row.
  //
  // There is no push on/off switch here any more — enrollment is not a
  // decision, it is the consequence of one. The operator says how they want to
  // be alerted (Email / Push / both), the answer is stored on the ACCOUNT, and
  // this phone reconciles its own subscription to it. Which is what makes the
  // choice mean the same thing on every device they sign in on.
  //
  // The resolved push status is held in a closure so the sheet's buttons can
  // branch SYNCHRONOUSLY — awaiting status() inside the handler burns the
  // tap's transient user activation and Safari then refuses the permission
  // prompt (see the ordering comment in push.js).
  var PREF_LABELS = { email: "Email", push: "Push", any: "Email and push" };
  var PREF_ORDER = ["email", "push", "any"];

  function wireNotifPrefRow() {
    var head = document.getElementById("push-section-head");
    var row = document.getElementById("push-toggle-row");
    var label = document.getElementById("push-status-label");
    if (!head || !row || !label) return;

    var supported = !!(window.polarisPush && polarisPush.isSupported());
    var iosNeedsInstall = supported && window.PolarisInstall &&
      PolarisInstall.isIos() && !PolarisInstall.isStandalone();
    var state = null;
    var pref = null;
    var busy = false;

    function paint() {
      if (!pref) return;
      head.style.display = "";
      row.style.display = "";
      var line = PREF_LABELS[pref] || pref;
      // The second half of the line is about THIS phone, not the account: the
      // preference can be perfectly saved and still reach nothing here.
      if (pref !== "email") {
        if (iosNeedsInstall) line += " · Add to Home Screen to receive push here";
        else if (!supported) line += " · this browser can't receive push";
        else if (state && state.enabledOnServer === false) line += " · push isn't set up on this server";
        else if (state && state.permission === "denied") line += " · blocked in your browser settings";
        else if (state && !state.subscribed) line += " · tap to allow push on this phone";
      }
      label.textContent = line;
    }

    row.addEventListener("click", function () {
      if (busy || !pref) return;
      openPrefSheet();
    });

    function openPrefSheet() {
      var scrim = document.createElement("div");
      scrim.className = "scrim";
      var sheet = document.createElement("div");
      sheet.className = "sheet";
      // Only the SERVER having no Web Push channel makes the push options
      // pointless. An unsupported or blocked BROWSER does not: the preference
      // belongs to the account, and the operator's laptop may receive what
      // this phone can't.
      var pushOffered = !state || state.enabledOnServer !== false;
      sheet.innerHTML = ''
        + '<div class="sheet-handle"></div>'
        + '<h3 class="sheet-title" style="margin:0 0 4px;">Notify me by</h3>'
        + '<p style="margin:0 0 12px;color:var(--md-on-surface-variant);font-size:14px;">'
        + 'This applies to every device you sign in on. Choosing push enrolls them automatically.</p>'
        + PREF_ORDER.map(function (v) {
            var blocked = v !== "email" && !pushOffered;
            return '<button class="list-item" data-pref="' + v + '"'
              + (blocked ? ' disabled style="opacity:.5;"' : '') + '>'
              + '  <span class="leading">' + (v === pref ? '<svg viewBox="0 0 24 24"><use href="#i-check"/></svg>' : '') + '</span>'
              + '  <div class="content"><div class="headline">' + PREF_LABELS[v] + '</div>'
              + (blocked ? '<div class="supporting">Web Push isn\'t configured on this server</div>' : '')
              + '</div>'
              + '</button>';
          }).join('')
        + '<div style="display:flex;gap:12px;justify-content:flex-end;margin-top:16px;">'
        + '  <button id="pref-cancel" style="padding:10px 16px;border-radius:20px;border:1px solid var(--md-outline);background:transparent;color:inherit;font:inherit;">Cancel</button>'
        + '</div>';
      document.body.appendChild(scrim);
      document.body.appendChild(sheet);
      function close() { scrim.remove(); sheet.remove(); }
      scrim.addEventListener("click", close);
      sheet.querySelector("#pref-cancel").addEventListener("click", close);
      Array.prototype.forEach.call(sheet.querySelectorAll("[data-pref]"), function (b) {
        b.addEventListener("click", function () {
          var next = b.getAttribute("data-pref");
          close();
          // Straight into choose() with the tap still counting as activation.
          choose(next);
        });
      });
    }

    function choose(next) {
      if (busy || next === pref) return;
      // iOS grants Web Push ONLY to an installed home-screen app. On iOS 16.4+
      // "PushManager" in window is true even in plain Safari, so isSupported()
      // passes and a naive flow would prompt and always throw. Send them to the
      // install page instead of saving a preference this phone can't honour.
      if (next !== "email" && iosNeedsInstall) {
        PolarisRouter.go("more/install");
        return;
      }
      busy = true;
      var wantPush = next !== "email";
      var needPrompt = wantPush && supported && state && state.permission !== "granted";
      // No await before enable() — see the note above.
      var enroll = needPrompt
        ? polarisPush.enable({ surface: "mobile" }).then(
            function () { return null; },
            function (err) { return (err && err.message) || "This browser refused push notifications."; })
        : Promise.resolve(null);

      enroll.then(function (enrollErr) {
        return api.push.setPreference(next).then(function () {
          pref = next;
          // Reconcile what the attempt left behind — in particular, choosing
          // Email must un-enroll this phone.
          return (supported ? polarisPush.syncToPreference(next, "mobile") : Promise.resolve(""))
            .then(function () {
              PolarisTabs.showSnackbar(enrollErr
                ? "Saved: " + PREF_LABELS[next] + ". " + enrollErr
                : "Notifications: " + PREF_LABELS[next]);
            });
        });
      }).catch(function (err) {
        PolarisTabs.showSnackbar((err && err.message) || "Couldn't save your notification preference");
      }).then(function () {
        busy = false;
        if (!supported) { paint(); return; }
        return polarisPush.status()
          .then(function (st) { state = st; paint(); })
          .catch(function () { paint(); });
      });
    }

    // Boot: read the account's choice, bring this phone into line with it
    // (silently — syncToPreference never prompts), then paint.
    //
    // Wrapped, not just .catch()ed: this runs INSIDE the More tab's render, so
    // a synchronous throw here (an api build without the endpoint, say) would
    // take the whole tab down with it — sign-out, theme and the nav rows
    // included. A notification preference is never worth that.
    Promise.resolve()
      .then(function () { return api.push.preference(); })
      .then(function (r) {
        pref = (r && r.preference) || "email";
        return supported ? polarisPush.syncToPreference(pref, "mobile") : null;
      })
      .catch(function () { pref = pref || "email"; })
      .then(function () {
        if (!supported) { paint(); return; }
        return polarisPush.status()
          .then(function (st) { state = st; paint(); })
          .catch(function () { paint(); });
      });
  }

  // ─── Add-to-Home-Screen row ────────────────────────────────────────────
  function wireInstallRow() {
    var head = document.getElementById("install-section-head");
    var row = document.getElementById("install-row");
    var sub = document.getElementById("install-sub");
    if (!head || !row || !sub || !window.PolarisInstall) return;

    function paint() {
      // Already installed — nothing to offer.
      if (PolarisInstall.isStandalone()) { head.style.display = "none"; row.style.display = "none"; return; }

      // Otherwise ALWAYS offer it. `canPrompt()` only tells us whether we can
      // trigger the install ourselves; a browser without beforeinstallprompt
      // (Firefox for Android, Safari) can still install from its own menu, so
      // hiding the row there left those users with no affordance at all.
      head.style.display = ""; row.style.display = "";
      sub.textContent = PolarisInstall.isIos()
        ? "Required for notifications on iPhone"
        : (PolarisInstall.canPrompt() ? "Install Polaris on this phone" : "How to install on this browser");
    }

    row.addEventListener("click", function () {
      // Native prompt when the browser gives us one; step-by-step instructions
      // for every browser that doesn't.
      if (!PolarisInstall.isIos() && PolarisInstall.canPrompt()) {
        PolarisInstall.prompt().then(function (outcome) {
          if (outcome === "accepted") PolarisTabs.showSnackbar("Polaris added to your home screen");
          paint();
        });
        return;
      }
      PolarisRouter.go("more/install");
    });

    // beforeinstallprompt can land AFTER this tab has painted.
    PolarisInstall.onChange(function () {
      if (document.getElementById("install-row") === row) paint();
    });
    paint();
  }

  // `sub` is a More sub-page key (#more/<sub>), or `{ route: "<name>" }` for a
  // row that opens a top-level route that has no navbar slot (the Device Map).
  /**
   * My devices (business rule 212) — the phone's copy of the desktop dialog in
   * public/js/user-devices.js, over the same /auth/devices routes. Sign out a
   * signed-in device, Remove a signed-out one (the desktop's row menu offers
   * both on every row; a phone row has room for one verb, so it shows the one
   * that applies). The device in hand is never a target.
   */
  function openMyDevicesSheet() {
    var scrim = document.createElement("div");
    scrim.className = "scrim";
    var sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", "My browsers");
    sheet.innerHTML = ''
      + '<div class="sheet-handle"></div>'
      + '<h3 class="sheet-title" style="margin:0 0 4px;">My browsers</h3>'
      + '<div id="my-devices-list"><div class="empty-state">Loading…</div></div>'
      + '<div style="padding:16px 0 0;"><button class="btn btn-outlined btn-block" id="my-devices-others">Sign out all other browsers</button></div>';
    document.body.appendChild(scrim);
    document.body.appendChild(sheet);
    function close() { scrim.remove(); sheet.remove(); }
    scrim.addEventListener("click", close);
    var list = sheet.querySelector("#my-devices-list");
    var devices = [];

    function supportingLine(d) {
      var parts = [];
      if (d.isCurrent) parts.push("This browser");
      // Rule 212(b): another of this account's browsers waiting for approval.
      // Rule 212(d): de-registered after going unused too long; listed, greyed.
      if (d.lapsedAt) parts.push("Expired");
      else if (d.status === "pending") parts.push(d.expired ? "Request expired" : "Waiting for approval");
      else parts.push(d.signedIn ? "Signed in" : "Signed out");
      // No hover on a phone: the asset the address belongs to and the
      // thumbprint (what an admin matches against the desktop Devices list)
      // ride on the second line.
      if (d.lastIp) parts.push(d.asset ? d.lastIp + " (" + d.asset.name + ")" : d.lastIp);
      if (d.thumbprint) parts.push(d.thumbprint);
      if (d.lastSeenAt && typeof timeAgo === "function") parts.push(timeAgo(d.lastSeenAt));
      return parts.join(" · ");
    }

    function render() {
      if (!devices.length) { list.innerHTML = '<div class="empty-state">No browsers yet.</div>'; return; }
      list.innerHTML = devices.map(function (d, i) {
        var action = d.isCurrent
          ? '<span class="status-pill up">Signed in</span>'
          : (d.signedIn
            ? '<button class="btn btn-tonal" data-act="signout" data-i="' + i + '">Sign out</button>'
            : '<button class="btn btn-text" data-act="remove" data-i="' + i + '">Remove</button>');
        return (i ? '<div class="list-divider"></div>' : '')
          + '<div class="list-item two-line"' + (d.lapsedAt ? ' style="opacity:.55"' : '') + '>'
          + '  <div class="content"><div class="headline">' + escapeHtml(d.displayName) + '</div>'
          + '  <div class="supporting">' + escapeHtml(supportingLine(d)) + '</div></div>'
          + '  <div class="trailing">' + action + '</div>'
          + '</div>';
      }).join("");
    }

    function load() {
      api.auth.devices().then(function (res) {
        devices = (res && res.devices) || [];
        render();
      }).catch(function (err) {
        list.innerHTML = '<div class="empty-state">' + escapeHtml((err && err.message) || "Could not load your browsers") + '</div>';
      });
    }

    list.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-act]");
      if (!btn) return;
      var d = devices[Number(btn.getAttribute("data-i"))];
      if (!d) return;
      btn.disabled = true;
      var act = btn.getAttribute("data-act");
      var call = act === "signout" ? api.auth.signOutDevice(d.id) : api.auth.removeDevice(d.id);
      call.then(function () {
        PolarisTabs.showSnackbar((act === "signout" ? "Signed out " : "Removed ") + d.displayName);
        load();
      }).catch(function (err) {
        btn.disabled = false;
        PolarisTabs.showSnackbar((err && err.message) || "That did not work", { error: true });
      });
    });

    sheet.querySelector("#my-devices-others").addEventListener("click", function () {
      var btn = this;
      btn.disabled = true;
      api.auth.signOutOtherDevices().then(function (r) {
        PolarisTabs.showSnackbar("Signed out " + ((r && r.sessionsEnded) || 0) + " session(s) on other browsers");
        btn.disabled = false;
        load();
      }).catch(function (err) {
        btn.disabled = false;
        PolarisTabs.showSnackbar((err && err.message) || "That did not work", { error: true });
      });
    });

    load();
  }

  function menuRow(sub, iconId, title, supporting) {
    var supLine = supporting ? '<div class="supporting">' + escapeHtml(supporting) + '</div>' : '';
    var target = (sub && typeof sub === "object")
      ? 'data-route="' + escapeHtml(sub.route) + '"'
      : 'data-sub="' + sub + '"';
    return ''
      + '<button class="list-item ' + (supporting ? "two-line" : "") + '" ' + target + '>'
      + '  <span class="leading"><svg viewBox="0 0 24 24"><use href="#' + iconId + '"/></svg></span>'
      + '  <div class="content"><div class="headline">' + escapeHtml(title) + '</div>' + supLine + '</div>'
      + '  <div class="trailing"><svg viewBox="0 0 24 24"><use href="#i-chev-right"/></svg></div>'
      + '</button>';
  }

  // ─── Tab spec ──────────────────────────────────────────────────────────
  var More = {
    title: "More",
    icon: "#i-more",
    renderTopbar: function (ctx) {
      var sub = ctx.route && ctx.route.parts && ctx.route.parts[0];
      var subSpec = sub && SUB_PAGES[sub];
      if (subSpec) return subSpec.renderTopbar(ctx);
      return ''
        + '<div class="m3-topbar">'
        + '  <div class="leading"></div>'
        + '  <div class="title">More</div>'
        + '  <div class="trailing"></div>'
        + '</div>';
    },
    render: function (body, ctx) {
      var sub = ctx.route && ctx.route.parts && ctx.route.parts[0];
      var subSpec = sub && SUB_PAGES[sub];
      if (subSpec) return subSpec.render(body, ctx);
      return renderMenu(body, ctx);
    },
    // PTR only meaningful on the list sub-pages (blocks / events). The root menu is static and has nothing to refresh.
    enablesPullToRefresh: function (ctx) {
      var sub = ctx && ctx.route && ctx.route.parts && ctx.route.parts[0];
      return !!(sub && SUB_PAGES[sub]);
    },
    onPullToRefresh: function (ctx) {
      var sub = ctx && ctx.route && ctx.route.parts && ctx.route.parts[0];
      var subSpec = sub && SUB_PAGES[sub];
      if (!subSpec) return null;
      var body = document.getElementById("app-body");
      if (!body) return null;
      return subSpec.render(body, ctx);
    },
  };

  window.PolarisMoreTab = { spec: More };
})();
