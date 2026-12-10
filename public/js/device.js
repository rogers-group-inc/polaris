// public/js/device.js — the registered-device screen (/device.html, business
// rule 212(b)).
//
// A signed-in browser that is not an approved device of its account lands
// here, from the protected-page gate in src/app.ts or from api.js on a
// 403 device_not_registered. It reads GET /auth/device (allowlisted past the
// gate) and shows one state:
//   unregistered — name the device and request approval, or redeem a code;
//                  an approver the Self-approval setting covers (rule 212(e))
//                  can approve it on the spot;
//   pending      — the request's name, time and thumbprint, a Check again
//                  button, and a quiet re-check every 15 s while visible;
//   server       — the server does not see HTTPS, so no device cookie can
//                  exist: a note for the administrator (TRUST_PROXY).
// No gate, already active → home; not signed in → the login page.
//
// Everything it learns arrives as JSON and goes onto the page through
// textContent, never innerHTML. On load it drops the browser's cached data
// (PolarisDeviceGate.clearLocalData, api.js): a protected page reaches here
// by a redirect, which no script on that page saw.

(function () {
  "use strict";

  var params = new URLSearchParams(window.location.search);
  // Closed set: where to go once the device is approved. The phone app sends
  // ?app=mobile; anything else is the desktop home.
  var HOME = params.get("app") === "mobile" ? "/mobile.html" : "/";
  var RECHECK_MS = 15000;
  var recheckTimer = null;
  var UNREG_MSG = document.getElementById("dg-unreg-msg").innerHTML; // before any paint

  function $(id) { return document.getElementById(id); }

  function show(stateId, withCode) {
    ["dg-loading", "dg-unregistered", "dg-sent", "dg-pending", "dg-server"].forEach(function (id) {
      $(id).hidden = id !== stateId;
    });
    $("dg-code").hidden = !withCode;
    $("dg-foot").hidden = stateId === "dg-loading";
  }

  function setError(id, text) { $(id).textContent = text || ""; }

  function whenText(v) {
    if (!v) return "—";
    return timeAgo(v); // api.js, loaded first
  }

  function paint(status) {
    if (!status || !status.gate) { window.location.replace(HOME); return; }
    if (!status.signedIn) { window.location.replace("/login.html"); return; }
    if (status.state === "active") { window.location.replace(HOME); return; }
    window.PolarisDeviceGate.clearLocalData();
    Array.prototype.forEach.call(document.querySelectorAll(".dg-username"), function (el) {
      el.textContent = status.username || "";
    });
    if (status.https === false) { show("dg-server", false); return; }
    if (status.state === "pending") {
      var r = status.request || {};
      $("dg-pending-name").textContent = r.displayName || "—";
      $("dg-pending-when").textContent = whenText(r.requestedAt);
      $("dg-pending-thumb").textContent = r.thumbprint || "—";
      $("dg-pending-selfapp").hidden = status.selfApprove !== true || status.atLimit === true;
      show("dg-pending", true);
      scheduleRecheck();
      return;
    }
    paintUnregistered(status);
  }

  /**
   * Not registered (rule 212(d)): at the person's browser limit only a
   * request is offered (an approver de-registers one of theirs to approve
   * it); otherwise Self-Registration's "Email me a code" when it is on and
   * the account has an address, a request, and an enrollment code.
   */
  function paintUnregistered(status) {
    var atLimit = status.atLimit === true;
    var selfApprove = !atLimit && status.selfApprove === true;
    var self = !atLimit && !selfApprove && status.selfRegistration === true && status.hasEmail === true;
    $("dg-unreg-title").textContent = atLimit ? "Too many registered browsers" : "Register this browser";
    $("dg-unreg-msg").innerHTML = UNREG_MSG; // static markup from the page, never server text
    Array.prototype.forEach.call(document.querySelectorAll(".dg-username"), function (el) { el.textContent = status.username || ""; });
    if (atLimit) {
      $("dg-unreg-msg").textContent = status.selfApprove === true
        ? "You already have " + (status.maxActive || "the most") + " registered browsers, " + (status.username || "") +
          ". De-register one you no longer use first (from another of your browsers), then approve this one."
        : "You already have " + (status.maxActive || "the most") + " registered browsers, " +
          (status.username || "") + ". Ask an approver to register this one in place of one you no longer use.";
    }
    $("dg-selfapp").hidden = !selfApprove;
    $("dg-self").hidden = !self;
    $("dg-request-btn").textContent = atLimit ? "Ask an approver" : self ? "Ask an administrator to approve it" : "Request registration";
    $("dg-request-btn").className = "btn " + (self || selfApprove ? "btn-secondary" : "btn-primary");
    $("dg-no-email").hidden = !(status.selfRegistration === true && status.hasEmail === false && !atLimit);
    show("dg-unregistered", !atLimit);
    prefillName(status.suggestedName);
  }

  /**
   * Pre-fill the Browser name box with the server's User-Agent guess
   * ("Safari on iPhone"), once, and never over what the person typed. On an
   * Android phone the User-Agent hides the model; where the browser offers
   * client hints, the model replaces "Android phone" ("Chrome on Pixel 8").
   */
  var nameFilled = false;
  function prefillName(suggested) {
    var box = $("dg-name");
    if (nameFilled || !box || box.value || !suggested || suggested === "Unknown browser") return;
    nameFilled = true;
    box.value = suggested;
    var uad = navigator.userAgentData;
    if (!/ on Android (phone|tablet)$/.test(suggested) || !uad || typeof uad.getHighEntropyValues !== "function") return;
    uad.getHighEntropyValues(["model"]).then(function (v) {
      var model = v && typeof v.model === "string" ? v.model.trim().slice(0, 40) : "";
      if (model && box.value === suggested) box.value = suggested.replace(/Android (phone|tablet)$/, model);
    }).catch(function () { /* the guess stands */ });
  }

  function minutesUntil(iso) {
    var ms = Date.parse(iso) - Date.now();
    return isNaN(ms) ? null : Math.max(1, Math.round(ms / 60000));
  }

  /** Self-Registration: email a code, then show the "Check your email" state. */
  function emailCode(errorId, btn) {
    setError(errorId, "");
    btn.disabled = true;
    return api.auth.emailDeviceCode().then(function (r) {
      var mins = minutesUntil(r.expiresAt);
      $("dg-sent-msg").textContent = "We sent a code to " + (r.maskedEmail || "your email address") +
        ". It works once" + (mins ? " and expires in " + mins + " minutes." : ".");
      $("dg-sent-input").value = "";
      setError("dg-sent-error", "");
      show("dg-sent", false);
      $("dg-sent-input").focus();
    }, function (err) {
      setError(errorId, (err && err.status === 429)
        ? "Too many codes sent. Wait a while and try again."
        : (err && err.message) || "Could not send the code.");
    }).then(function () { btn.disabled = false; });
  }

  $("dg-email-btn").addEventListener("click", function () { emailCode("dg-email-error", this); });
  $("dg-resend").addEventListener("click", function () { emailCode("dg-sent-error", this); });
  $("dg-back").addEventListener("click", function () { load(); });

  $("dg-sent-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var btn = $("dg-sent-btn");
    var code = ($("dg-sent-input").value || "").trim();
    setError("dg-sent-error", "");
    if (!code) { setError("dg-sent-error", "Type the code from the email."); return; }
    btn.disabled = true;
    api.auth.enrollDevice(code)
      .then(function () { window.location.replace(HOME); }, function (err) {
        setError("dg-sent-error", (err && err.status === 429)
          ? "Too many attempts. Wait a few minutes and try again."
          : "That code did not work. Check it, or send a new one.");
        btn.disabled = false;
      });
  });

  function load() {
    return api.auth.deviceStatus().then(paint, function (err) {
      show("dg-unregistered", true);
      setError("dg-request-error", "Could not reach Polaris: " + ((err && err.message) || err));
    });
  }

  function scheduleRecheck() {
    clearTimeout(recheckTimer);
    recheckTimer = setTimeout(function () {
      if (document.hidden) { scheduleRecheck(); return; }
      load();
    }, RECHECK_MS);
  }

  $("dg-request-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var btn = $("dg-request-btn");
    var label = ($("dg-name").value || "").trim();
    setError("dg-request-error", "");
    if (!label) { setError("dg-request-error", "Give this browser a name, such as Work laptop."); $("dg-name").focus(); return; }
    btn.disabled = true;
    api.auth.requestDevice(label)
      .then(load, function (err) { setError("dg-request-error", (err && err.message) || "Could not send the request."); })
      .then(function () { btn.disabled = false; });
  });

  /** Rule 212(e): approve this browser yourself; the server checks again. */
  function selfApprove(btn, errorId, needName) {
    var label = ($("dg-name").value || "").trim();
    setError(errorId, "");
    if (needName && !label) { setError(errorId, "Give this browser a name, such as Work laptop."); $("dg-name").focus(); return; }
    btn.disabled = true;
    api.auth.selfApproveDevice(label)
      .then(function () { window.location.replace(HOME); }, function (err) {
        setError(errorId, (err && err.message) || "Could not approve this browser.");
        btn.disabled = false;
      });
  }
  $("dg-selfapp-btn").addEventListener("click", function () { selfApprove(this, "dg-selfapp-error", true); });
  $("dg-pending-selfapp-btn").addEventListener("click", function () { selfApprove(this, "dg-pending-selfapp-error", false); });

  $("dg-code-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var btn = $("dg-code-btn");
    var code = ($("dg-code-input").value || "").trim();
    setError("dg-code-error", "");
    if (!code) { setError("dg-code-error", "Type the code your administrator gave you."); return; }
    btn.disabled = true;
    api.auth.enrollDevice(code)
      .then(function () { window.location.replace(HOME); }, function (err) {
        // The server's one message for every failure: it never says whether
        // the code was wrong, spent, expired or someone else's.
        setError("dg-code-error", (err && err.status === 429)
          ? "Too many attempts. Wait a few minutes and try again."
          : "That code did not work. Check it, or ask for a new one.");
        btn.disabled = false;
      });
  });

  $("dg-check-btn").addEventListener("click", function () { load(); });

  $("dg-signout").addEventListener("click", function () {
    // Raw fetch, as the account menu's Logout: request() would send a 401 to
    // /login.html before the logout finished.
    fetch("/api/v1/auth/logout", { method: "POST", headers: _csrfHeaders() })
      .catch(function () { /* log out locally regardless */ })
      .then(function () { window.location.href = "/signed-out.html"; });
  });

  // Branding — the mark the login and signed-out pages paint (rule 27).
  (async function () {
    var h2 = document.querySelector(".login-card h2");
    var subEl = document.querySelector(".login-card .subtitle");
    var logo = document.querySelector(".login-logo");
    function paintBrand(b) {
      var r = PolarisBrandLogo.applyTo(logo, b, "login");
      h2.textContent = (b && b.appName) || "Polaris";
      h2.style.display = r.showName ? "" : "none";
      subEl.textContent = (b && b.subtitle) || "";
      subEl.style.display = r.showSubtitle ? "" : "none";
    }
    var b = await PolarisAuthFlow.fetchBranding();
    paintBrand(b);
    if (b) {
      document.title = ((b.appName || "").trim() || "Polaris") + " — Register this browser";
      if (b.customLogo && b.logoUrl) PolarisBrandLogo.setFavicon(b.logoUrl);
    }
    PolarisBrandLogo.onThemeChange(function () { paintBrand(b); });
    h2.style.visibility = "";
    subEl.style.visibility = "";
    logo.style.visibility = "";
  })();

  load();
})();
