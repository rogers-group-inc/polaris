// public/js/device.js — the registered-device screen (/device.html, business
// rule 212(b)).
//
// A signed-in browser that is not an approved device of its account lands
// here, from the protected-page gate in src/app.ts or from api.js on a
// 403 device_not_registered. It reads GET /auth/device (allowlisted past the
// gate) and shows one state:
//   unregistered — name the device and request approval, or redeem a code;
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

  function $(id) { return document.getElementById(id); }

  function show(stateId, withCode) {
    ["dg-loading", "dg-unregistered", "dg-pending", "dg-server"].forEach(function (id) {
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
      show("dg-pending", true);
      scheduleRecheck();
      return;
    }
    show("dg-unregistered", true);
  }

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
    if (!label) { setError("dg-request-error", "Give this device a name, such as Work laptop."); $("dg-name").focus(); return; }
    btn.disabled = true;
    api.auth.requestDevice(label)
      .then(load, function (err) { setError("dg-request-error", (err && err.message) || "Could not send the request."); })
      .then(function () { btn.disabled = false; });
  });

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
      document.title = ((b.appName || "").trim() || "Polaris") + " — Register this device";
      if (b.customLogo && b.logoUrl) PolarisBrandLogo.setFavicon(b.logoUrl);
    }
    PolarisBrandLogo.onThemeChange(function () { paintBrand(b); });
    h2.style.visibility = "";
    subEl.style.visibility = "";
    logo.style.visibility = "";
  })();

  load();
})();
