/* public/js/device-approve.js — the page a device-waiting email's "Review
 * request" button opens (business rule 212(c)).
 *
 * The URL names the DEVICE and nothing else (`/device-approve.html?id=<id>`):
 * no token, no credential. The reader signs in the normal way, on a registered
 * browser of their own (the gate applies here like everywhere else), and the
 * API decides whether they are an approver. Like the alert-ack page:
 *
 *  1. THE PAGE NEVER DECIDES WHO MAY APPROVE. GET /devices/:id answers 403
 *     for anyone off the approver list; the page says so and stops.
 *  2. LOADING IS A GET AND APPROVING IS A POST. Mail gateways fetch every link
 *     before a human sees it; those fetches carry no session, and even with
 *     one this page acts only when someone presses a button.
 *  3. THE THUMBPRINT IS THE CHECK. The approver asks the person to read the
 *     thumbprint off the waiting browser's screen; a mismatch means the
 *     request is not theirs.
 */

(function () {
  "use strict";

  var titleEl = document.getElementById("da-title");
  var leadEl = document.getElementById("da-lead");
  var bodyEl = document.getElementById("da-body");
  var cardEl = document.getElementById("da-card");
  var brandEl = document.getElementById("da-brand");

  var appName = "Polaris";
  var device = null;
  var me = null;
  var replacedName = null; // the browser an at-limit approval de-registered

  var PROVIDER_LABELS = {
    local: "Local account",
    ldap: "LDAP",
    azure: "Azure SAML",
    saml: "Azure SAML",
    oidc: "OIDC",
    "entra-proxy": "Entra App Proxy",
  };

  // A session that expires while the page is open: come back here after
  // signing in (the same cookie the server's own bounce writes).
  window.__polarisOn401 = function () {
    var secure = location.protocol === "https:";
    document.cookie = "polaris_next=" + encodeURIComponent(location.pathname + location.search)
      + "; Max-Age=600; Path=/; SameSite=" + (secure ? "None; Secure" : "Lax");
    window.location.href = "/login.html";
  };

  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function qs(name) {
    try { return new URL(window.location.href).searchParams.get(name); } catch (_) { return null; }
  }

  function fmtTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    // The display zone when the page has it (the alert-ack page's formatter).
    try {
      return d.toLocaleString(undefined, Object.assign({
        year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
      }, typeof timeZoneOpts === "function" ? timeZoneOpts() : {}));
    } catch (_) {
      return d.toISOString();
    }
  }

  function relative(iso) {
    var ms = new Date(iso).getTime() - Date.now();
    if (isNaN(ms)) return "";
    var min = Math.round(Math.abs(ms) / 60000);
    var text = min < 1 ? "under a minute" : min === 1 ? "1 minute" : min < 90 ? min + " minutes" : Math.round(min / 60) + " hours";
    return ms >= 0 ? "in " + text : text + " ago";
  }

  function owner() {
    return device.userDisplayName ? device.username + " (" + device.userDisplayName + ")" : device.username;
  }

  /** "code:<issuer>" is a code redemption; the page names the issuer. */
  function approver(by) {
    if (!by) return "";
    return by.indexOf("code:") === 0 ? by.slice(5) : by;
  }

  function accent(cssVar) { cardEl.style.setProperty("--da-accent", cssVar); }

  function factsHtml() {
    var rows = [
      ["User", owner()],
      ["Browser name", device.displayName],
      ["Browser", device.browser],
      ["Requested", fmtTime(device.requestedAt) + " · " + relative(device.requestedAt)],
    ];
    if (device.lastIp) rows.push(["From address", device.lastIp]);
    if (device.authProvider) rows.push(["Signed in with", PROVIDER_LABELS[device.authProvider] || device.authProvider]);
    if (device.status === "pending" && !device.expired) rows.push(["Expires", relative(device.expiresAt)]);
    return '<table class="ack-facts">' + rows.map(function (r) {
      return "<tr><th>" + esc(r[0]) + "</th><td>" + esc(r[1]) + "</td></tr>";
    }).join("") + "</table>";
  }

  function homeFoot() {
    return '<p class="da-foot">' + (me && me.username ? "Signed in as " + esc(me.username) + " · " : "")
      + '<a href="/">' + esc(appName) + " home</a></p>";
  }

  function devicesButton() {
    return '<a class="btn btn-secondary" href="/users.html?devices=' + encodeURIComponent(device.userId) + '">Open '
      + esc(device.username) + "'s browsers</a>";
  }

  function render(state) {
    titleEl.textContent = state.title;
    leadEl.textContent = state.lead || "";
    leadEl.style.display = state.lead ? "" : "none";
    bodyEl.innerHTML = (state.html || "") + homeFoot();
    if (typeof state.wire === "function") state.wire();
  }

  /* ─── States ────────────────────────────────────────────────────────────── */

  /**
   * At the owner's limit (rule 212(d)) approving de-registers one of their
   * browsers: a radio list, the least recently used first and preselected.
   */
  function limitHtml() {
    var list = device.ownerBrowsers || [];
    return '<fieldset class="al-pick-set"><legend class="da-hint" style="text-align:left;margin:0 0 .4rem">'
      + esc(device.username) + " already has " + list.length + " registered browsers, the most allowed. Choose one to de-register:</legend>"
      + list.map(function (b, i) {
        return '<label class="al-pick"><input type="radio" name="da-replace" value="' + esc(b.id) + '"' + (i === 0 ? " checked" : "") + ">"
          + "<span><strong>" + esc(b.displayName) + "</strong>"
          + (b.browser && b.browser !== b.displayName ? ' <span class="hint">' + esc(b.browser) + "</span>" : "") + "</span>"
          + '<span class="al-when">Last used ' + esc(fmtTime(b.lastSeenAt)) + "</span></label>";
      }).join("")
      + "</fieldset>";
  }

  function chosenReplacement() {
    var r = bodyEl.querySelector('input[name="da-replace"]:checked');
    // Before the list is drawn: the preselected one, the least recently used.
    if (!r) return (device.ownerBrowsers || [])[0] || null;
    var b = (device.ownerBrowsers || []).find(function (x) { return x.id === r.value; });
    return b || null;
  }

  function approveLabel() {
    var b = device.atLimit ? chosenReplacement() : null;
    return b ? "De-register " + b.displayName + " and approve" : "Approve";
  }

  function showWaiting(errorText) {
    accent("var(--color-warning)");
    render({
      title: "Approve a browser?",
      lead: device.username + " asked to register a new browser. It sees nothing in " + appName + " until it is approved.",
      html: factsHtml()
        + '<div class="da-thumb" aria-label="Thumbprint">' + esc(device.thumbprint) + "</div>"
        + '<p class="da-hint">Ask ' + esc(device.username) + " to read you the thumbprint on their screen. It must match.</p>"
        + (device.atLimit ? limitHtml() : "")
        + (errorText ? '<p class="ack-error" role="alert">' + esc(errorText) + "</p>" : "")
        + '<div class="da-actions">'
        + '<button type="button" class="btn btn-secondary" id="da-reject">Reject</button>'
        + '<button type="button" class="btn btn-primary" id="da-approve">' + esc(approveLabel()) + "</button>"
        + "</div>",
      wire: function () {
        document.getElementById("da-approve").addEventListener("click", function (e) { act("approve", e.currentTarget); });
        document.getElementById("da-reject").addEventListener("click", function (e) { act("reject", e.currentTarget); });
        bodyEl.addEventListener("change", function (e) {
          if (e.target && e.target.name === "da-replace") {
            var btn = document.getElementById("da-approve");
            if (btn) btn.textContent = approveLabel();
          }
        });
      },
    });
  }

  function showApproved(justNow) {
    accent("var(--color-success)");
    var by = approver(device.approvedBy);
    var viaCode = (device.approvedBy || "").indexOf("code:") === 0;
    render({
      title: justNow ? "Browser approved" : (viaCode ? "Already registered" : "Already approved"),
      lead: justNow
        ? device.displayName + " can now use " + appName + " as " + device.username + "."
          + (replacedName ? " " + replacedName + " was de-registered." : "")
          + " They, and the other approvers, get an email saying you approved it."
        : (viaCode
            ? device.displayName + " was registered for " + device.username + " with an enrollment code" + (by ? " issued by " + by : "") + (device.approvedAt ? " at " + fmtTime(device.approvedAt) : "") + ". Nothing more to do."
            : (by || "Someone") + " approved " + device.displayName + " for " + device.username + (device.approvedAt ? " at " + fmtTime(device.approvedAt) : "") + ". Nothing more to do."),
      html: factsHtml() + '<div class="da-actions">' + devicesButton() + "</div>",
    });
  }

  function showEnded(justNow) {
    accent("var(--color-border)");
    var rejected = device.revokeKind === "rejected";
    render({
      title: justNow ? "Request rejected" : (rejected ? "Already rejected" : "This browser was de-registered"),
      lead: justNow
        ? device.displayName + " stays blocked and its sign-in has ended. " + device.username + " can ask again from that browser."
        : (device.revokedBy ? device.revokedBy + (rejected ? " rejected" : " revoked") + " it. " : "")
          + "It can no longer be approved; " + device.username + " can ask again from that browser.",
      html: factsHtml() + '<div class="da-actions">' + devicesButton() + "</div>",
    });
  }

  function showExpired(errorText) {
    accent("var(--color-border)");
    render({
      title: "Request expired",
      lead: "This request ran out before anyone approved it. " + device.username
        + " must ask again from the browser, or you can give them a one-time enrollment code.",
      html: factsHtml()
        + (errorText ? '<p class="ack-error" role="alert">' + esc(errorText) + "</p>" : "")
        + '<div class="da-actions"><button type="button" class="btn btn-secondary" id="da-code">Issue enrollment code</button></div>',
      wire: function () {
        document.getElementById("da-code").addEventListener("click", function (e) { issueCode(e.currentTarget); });
      },
    });
  }

  function showCode(issued) {
    accent("var(--color-accent)");
    render({
      title: "Enrollment code",
      lead: "Give this code to " + device.username + " in person or by phone. They enter it on the browser's screen under “I have an enrollment code”. It works once"
        + (issued.expiresAt ? ", until " + fmtTime(issued.expiresAt) : "") + ", and only for their account.",
      html: '<div class="da-code">' + esc(issued.code) + "</div>"
        + '<p class="da-hint" style="margin-top:.5rem">It is shown only here, now. Polaris keeps only a hash of it.</p>',
    });
  }

  function showNotApprover() {
    accent("var(--color-border)");
    render({
      title: "You're not an approver",
      lead: "Only the approvers set in Users › Settings › Browser Registration can approve browsers. Ask one of them to approve this request.",
    });
  }

  function showMissing() {
    render({ title: "This request is not here any more", lead: "The link may be wrong, or the browser was removed." });
  }

  function showBroken(msg) {
    render({
      title: "Something went wrong",
      lead: msg || (appName + " could not load this request just now. Try again in a moment."),
      html: '<div class="da-actions"><button type="button" class="btn btn-secondary" id="da-retry">Try again</button></div>',
      wire: function () { document.getElementById("da-retry").addEventListener("click", load); },
    });
  }

  /* ─── Actions (POST only) ───────────────────────────────────────────────── */

  async function act(kind, button) {
    var buttons = bodyEl.querySelectorAll(".da-actions .btn");
    buttons.forEach(function (b) { b.disabled = true; });
    var replace = kind === "approve" && device.atLimit ? chosenReplacement() : null;
    replacedName = replace ? replace.displayName : null;
    button.textContent = kind === "approve" ? "Approving…" : "Rejecting…";
    try {
      if (kind === "approve") await api.devices.approve(device.id, replace ? replace.id : null);
      else await api.devices.reject(device.id);
    } catch (err) {
      // Someone else acted first, or the request ran out: show what is true now.
      try { device = (await api.devices.get(device.id)).device; } catch (_) { /* keep the copy */ }
      if (device.status !== "pending" || device.expired) { route(false); return; }
      showWaiting((err && err.message) || "That did not work just now.");
      return;
    }
    try { device = (await api.devices.get(device.id)).device; } catch (_) { /* the action landed */ }
    if (kind === "approve") showApproved(true);
    else showEnded(true);
  }

  async function issueCode(button) {
    button.disabled = true;
    button.textContent = "Issuing…";
    try {
      showCode(await api.devices.issueEnrollmentCode(device.userId));
    } catch (err) {
      showExpired((err && err.message) || "Could not issue a code just now.");
    }
  }

  /* ─── Load ──────────────────────────────────────────────────────────────── */

  function route(justNow) {
    document.title = appName + " — " + (device.status === "pending" && !device.expired ? "Approve a browser" : "Browser request");
    if (device.status === "active") { showApproved(justNow); return; }
    if (device.status === "revoked") { showEnded(justNow); return; }
    if (device.expired) { showExpired(); return; }
    showWaiting();
  }

  async function load() {
    var id = qs("id");
    if (!id) { showMissing(); return; }
    render({ title: "Loading request…", lead: "" });
    api.auth.me().then(function (m) { me = m; var f = bodyEl.querySelector(".da-foot"); if (f) f.outerHTML = homeFoot(); }).catch(function () {});
    try {
      device = (await api.devices.get(id)).device;
    } catch (err) {
      if (err && err.status === 403) { showNotApprover(); return; }
      if (err && err.status === 404) { showMissing(); return; }
      showBroken(err && err.message);
      return;
    }
    route(false);
  }

  /* Branding through the unauthenticated endpoint the login page uses. */
  (async function () {
    var b = null;
    try {
      var res = await fetch("/api/v1/server-settings/branding");
      if (res.ok) b = await res.json();
    } catch (_) { b = null; }
    if (b && (b.appName || "").trim()) appName = b.appName.trim();
    if (window.PolarisBrandLogo) {
      var img = document.createElement("img");
      PolarisBrandLogo.applyTo(img, b, "login");
      brandEl.appendChild(img);
      brandEl.style.display = "";
      PolarisBrandLogo.onThemeChange(function () { PolarisBrandLogo.applyTo(img, b, "login"); });
    }
    load();
  })();
})();
