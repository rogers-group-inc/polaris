/**
 * public/js/api.js — Thin fetch wrapper for /api/v1
 */

// The Dash wallboard page (dash.html) sets window.__polarisApiBase (via
// dash-mode.js, loaded before this file) so every request routes to its own
// IP-gated listener at /dash/api/v1 instead of the authenticated API.
const API_BASE = (typeof window !== "undefined" && window.__polarisApiBase) || "/api/v1";

// The server writes custom device icons into a topology as an absolute
// `iconUrl: "/api/v1/device-icons/<id>/image"`. On the wallboard that path
// asks the signed-in API, which has no session for it, so the icons drew
// blank: re-root every iconUrl under this page's API base. A no-op off /dash.
function _rebaseIconUrls(node) {
  if (API_BASE === "/api/v1" || !node || typeof node !== "object") return node;
  if (Array.isArray(node)) { node.forEach(_rebaseIconUrls); return node; }
  Object.keys(node).forEach(function (k) {
    var v = node[k];
    if (k === "iconUrl" && typeof v === "string" && v.indexOf("/api/v1/") === 0) node[k] = API_BASE + v.slice("/api/v1".length);
    else if (v && typeof v === "object") _rebaseIconUrls(v);
  });
  return node;
}

// ─── Shared HTML escaper ────────────────────────────────────────────────────
//
// Canonical escapeHtml for the whole front-end. api.js loads first on every
// page (index/assets/blocks/subnets/events/integrations/ipam/map/users/
// server-settings + mobile.html), so this global is available to app.js,
// map.js, and every mobile module — each of which previously carried its own
// near-identical copy (with two different apostrophe encodings). Escapes the
// full set & < > " ' so it's safe in both text and attribute contexts.
// setup.html does NOT load api.js (wizard runs standalone), so setup.js keeps
// its own self-contained copy.
function escapeHtml(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
if (typeof window !== "undefined") window.escapeHtml = escapeHtml;

/**
 * A value as a JavaScript argument inside a DOUBLE-quoted inline handler
 * attribute: `onclick="fn(' + jsArg(name) + ')"`.
 *
 * `escapeHtml` is the wrong tool for a value that sits inside a JS string literal
 * in a handler. It turns `'` into `&#39;`, which the HTML parser decodes back to
 * `'` BEFORE the handler is compiled, so `x');alert(1);('` closes the string and
 * runs script (scan findings F167, F176, F177, F197, F235, F238; business rule
 * 109). jsArg encodes the value as a complete JSON string literal — quotes,
 * backslashes, newlines and U+2028 / U+2029 escaped — and only then escapes it for
 * HTML, so the attribute value survives the parser and the literal survives the
 * compiler. It supplies its OWN surrounding quotes, so never wrap it in quotes of
 * your own.
 */
function jsArg(v) {
  var lit = JSON.stringify(String(v == null ? "" : v))
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return escapeHtml(lit);
}
if (typeof window !== "undefined") window.jsArg = jsArg;

// Shared YYYY-MM-DD formatter for the mobile SPA (asset sheet "Acquired",
// reservations "Expires" + edit-form value). Local-time — a date the operator
// set should render as the day they meant regardless of the browser TZ; a
// date-only value parses to local midnight and round-trips unchanged. Empty /
// unparseable → "". The desktop `formatDate` in app.js is a different,
// locale-pretty format ("Jul 4, 2026") and stays separate.
function mobileFormatDate(iso) {
  if (!iso) return "";
  var d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  var pad = function (n) { return n < 10 ? "0" + n : "" + n; };
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}
if (typeof window !== "undefined") window.mobileFormatDate = mobileFormatDate;

// ─── Shared display + delivery helpers ──────────────────────────────────────
// Canonical copies (2026-08 audit): every page loads api.js FIRST — including
// dash.html (which boots dash-boot.js instead of app.js) and mobile.html — so
// these live here rather than app.js. The dash-boot forks and the per-page
// copies (agent-build, assets, server-settings, both mobile tabs) are gone.

// ─── Display timezone ───────────────────────────────────────────────────────
// The account's chosen IANA zone, or "auto" (the default) meaning "let the
// browser use its own" — which is what every formatter here did before the
// preference existed, so an untouched account renders identically.
//
// Cached in localStorage and read SYNCHRONOUSLY at load, because api.js is the
// first script on every page and the first table can paint before /auth/me
// comes back. Without the cache a returning operator would see one frame of
// browser-zone times and then a jump. app.js calls setDisplayTimeZone() from
// the /auth/me response, which corrects the cache for the next load if the
// account's choice changed on another device.
//
// Per-browser storage of a per-ACCOUNT setting is deliberate and safe in one
// direction only: it is a render hint that the server's answer always
// overwrites, never the source of truth. The server re-renders its own emails
// from User.timezone and never consults this.
var POLARIS_TZ_KEY = "polaris-timezone";
var _displayTimeZone = "auto";
try {
  _displayTimeZone = localStorage.getItem(POLARIS_TZ_KEY) || "auto";
} catch (_) {
  // Private mode / blocked site data — "auto" is the correct fallback.
}

/** The stored preference verbatim: "auto" or an IANA zone name. */
function displayTimeZone() { return _displayTimeZone; }
if (typeof window !== "undefined") window.displayTimeZone = displayTimeZone;

/**
 * Adopt the account's zone (from /auth/me) and remember it for the next boot.
 * Idempotent; a falsy value resets to "auto" rather than leaving a stale zone
 * on a browser someone else has since signed into.
 */
function setDisplayTimeZone(tz) {
  _displayTimeZone = tz || "auto";
  try { localStorage.setItem(POLARIS_TZ_KEY, _displayTimeZone); } catch (_) {}
}
if (typeof window !== "undefined") window.setDisplayTimeZone = setDisplayTimeZone;

/**
 * The `timeZone` option to spread into a toLocale* call — EMPTY on "auto", so
 * the platform keeps using the browser's own zone rather than us resolving one
 * for it. Spreading nothing is not the same as passing the browser's zone
 * explicitly: it is what the call did before, byte for byte.
 *
 * Every absolute-time formatter in the app should spread this. A formatter
 * that doesn't renders in the browser's zone regardless of the preference,
 * which is only correct while the two agree.
 *
 * A zone this browser's ICU cannot apply (the server validated it against
 * Node's) also answers EMPTY — tried once per zone and remembered — so the
 * many sites that spread this straight into a toLocale* call never throw a
 * RangeError mid-render; they fall back to the browser's zone instead.
 */
var _tzUsable = {};
function timeZoneOpts() {
  var tz = _displayTimeZone;
  if (!tz || tz === "auto") return {};
  if (!(tz in _tzUsable)) {
    try { new Intl.DateTimeFormat(undefined, { timeZone: tz }); _tzUsable[tz] = true; }
    catch (_) { _tzUsable[tz] = false; }
  }
  return _tzUsable[tz] ? { timeZone: tz } : {};
}
if (typeof window !== "undefined") window.timeZoneOpts = timeZoneOpts;

// Compact relative time ("5s ago" / "5m ago" / "3h ago" / "2d ago").
// Empty or unparseable input renders as "" (it used to read "NaNd ago"); the
// three mobile formatTimeAgo wrappers that added this guard are gone.
function timeAgo(dateStr) {
  if (!dateStr) return "";
  var t = new Date(dateStr).getTime();
  if (isNaN(t)) return "";
  var diff = Math.floor((Date.now() - t) / 1000);
  if (diff < 0) return "just now";
  if (diff < 60) return diff + "s ago";
  if (diff < 3600) return Math.floor(diff / 60) + "m ago";
  if (diff < 86400) return Math.floor(diff / 3600) + "h ago";
  return Math.floor(diff / 86400) + "d ago";
}
if (typeof window !== "undefined") window.timeAgo = timeAgo;

// Absolute datetime formatters — BROWSER locale (operator decision 2026-08:
// no hardcoded en-US; the same event should render the same way everywhere,
// in the viewer's own conventions). formatDateTime carries the year + seconds
// (detail panes, exports); formatShortDateTime drops the year (dense tables
// of recent rows). Accepts Date | ISO string | epoch ms; "" on falsy/invalid.
function formatDateTime(value) {
  if (!value) return "";
  var d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return "";
  var tz = timeZoneOpts();
  try {
    return d.toLocaleDateString(undefined, Object.assign({ month: "short", day: "numeric", year: "numeric" }, tz)) +
      " " + d.toLocaleTimeString(undefined, Object.assign({ hour: "2-digit", minute: "2-digit", second: "2-digit" }, tz));
  } catch (_) {
    // A stored zone this browser's ICU can't apply — render in the browser's
    // own rather than showing nothing.
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) +
      " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
}
if (typeof window !== "undefined") window.formatDateTime = formatDateTime;

function formatShortDateTime(value) {
  if (!value) return "";
  var d = value instanceof Date ? value : new Date(value);
  if (isNaN(d.getTime())) return "";
  var tz = timeZoneOpts();
  try {
    return d.toLocaleDateString(undefined, Object.assign({ month: "short", day: "numeric" }, tz)) +
      " " + d.toLocaleTimeString(undefined, Object.assign({ hour: "2-digit", minute: "2-digit", second: "2-digit" }, tz));
  } catch (_) {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" }) +
      " " + d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }
}
if (typeof window !== "undefined") window.formatShortDateTime = formatShortDateTime;

// Base-1024 byte formatter, decimal-KB labels (the convention the majority of
// the previous four divergent copies used). One decimal above bytes.
function formatBytes(n) {
  if (n == null || isNaN(n)) return "";
  if (n < 1024) return n + " B";
  var units = ["KB", "MB", "GB", "TB", "PB"];
  var v = n;
  for (var i = 0; i < units.length; i++) {
    v = v / 1024;
    if (v < 1024 || i === units.length - 1) return v.toFixed(1) + " " + units[i];
  }
}
if (typeof window !== "undefined") window.formatBytes = formatBytes;

function getToastContainer() {
  var c = document.getElementById("toast-container");
  if (!c) {
    c = document.createElement("div");
    c.id = "toast-container";
    c.className = "toast-container";
    document.body.appendChild(c);
  }
  return c;
}

function showToast(message, type) {
  type = type || "success";
  var container = getToastContainer();
  var el = document.createElement("div");
  el.className = "toast toast-" + type;

  var text = document.createElement("span");
  text.textContent = message;

  var btn = document.createElement("button");
  btn.className = "toast-copy-btn";
  btn.title = "Copy";
  btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  btn.addEventListener("click", function () {
    navigator.clipboard.writeText(message).then(function () {
      btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';
      setTimeout(function () {
        btn.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
      }, 1500);
    });
  });

  el.appendChild(text);
  el.appendChild(btn);
  container.appendChild(el);
  setTimeout(function () {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.3s";
    setTimeout(function () { el.remove(); }, 300);
  }, 3500);
}
if (typeof window !== "undefined") {
  window.getToastContainer = getToastContainer;
  window.showToast = showToast;
}

function downloadCsv(headers, rows, filename) {
  var csvContent = _csvRow(headers) + "\n" +
    rows.map(function (r) { return _csvRow(r); }).join("\n");
  var blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

/** Download an object as a pretty-printed .json file. Same Blob + a.download
 *  shape as downloadCsv above; two spaces because the file is meant to be read
 *  and hand-edited (an automation export, a config dump). */
function downloadJson(obj, filename) {
  var blob = new Blob([JSON.stringify(obj, null, 2) + "\n"], { type: "application/json;charset=utf-8;" });
  var url = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// A spreadsheet reads a cell starting with = + - @ (or a tab / CR) as a FORMULA,
// and the cells in these exports include device-reported text: DHCP client names,
// VM names, SNMP sysName / sysLocation, and the unauthenticated username in a
// failed-login Event (scan findings F241, F258; business rule 109). Such a cell is
// prefixed with a single quote so it is read as text. A plain number such as
// -12.5 is left alone — a number cannot be a formula, and prefixing it would turn
// a numeric column into text.
var _CSV_FORMULA_START = /^[=+\-@\t\r]/;
var _CSV_PLAIN_NUMBER = /^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/;

function _csvCellText(c) {
  var s = String(c == null ? "" : c);
  if (_CSV_FORMULA_START.test(s) && !_CSV_PLAIN_NUMBER.test(s)) s = "'" + s;
  return s;
}

function _csvRow(cells) {
  return cells.map(function (c) {
    var s = _csvCellText(c);
    if (s.indexOf(",") !== -1 || s.indexOf('"') !== -1 || s.indexOf("\n") !== -1 || s.indexOf("\r") !== -1) {
      return '"' + s.replace(/"/g, '""') + '"';
    }
    return s;
  }).join(",");
}
if (typeof window !== "undefined") {
  window.downloadCsv = downloadCsv;
  window.downloadJson = downloadJson;
  window._csvRow = _csvRow;
}

// ─── Active Query Tracker ───────────────────────────────────────────────────

var activeQueries = [];
var _onQueriesChanged = null;

function _registerQuery(label, controller) {
  var entry = { id: Date.now() + Math.random(), label: label, controller: controller };
  activeQueries.push(entry);
  if (_onQueriesChanged) _onQueriesChanged();
  return entry.id;
}

function _unregisterQuery(id) {
  activeQueries = activeQueries.filter(function (q) { return q.id !== id; });
  if (_onQueriesChanged) _onQueriesChanged();
}

function abortAllQueries() {
  activeQueries.forEach(function (q) { q.controller.abort(); });
  activeQueries = [];
  if (_onQueriesChanged) _onQueriesChanged();
}

// Read a cookie by name. Used to pull the CSRF token the server sets
// via the synchronizer-token middleware.
function _readCookie(name) {
  var m = document.cookie.match(new RegExp("(?:^|; )" + name.replace(/[.$?*|{}()[\]\\\/+^]/g, "\\$&") + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}

// Build a headers object prefilled with the CSRF token. Use for direct
// fetch() calls that bypass the shared `request()` helper (file uploads,
// blob downloads, etc).
function _csrfHeaders(extra) {
  var headers = extra ? Object.assign({}, extra) : {};
  var csrf = _readCookie("polaris_csrf");
  if (csrf) headers["X-CSRF-Token"] = csrf;
  return headers;
}

// A multipart upload that REPORTS PROGRESS. `fetch` cannot: it has no upload
// progress event, and every other upload on the page (MIB, logo, restore) is
// small enough to live with a static "Uploading…" span. A firmware image is
// up to 300 MiB (a FortiGate) over whatever link the operator is on, so the Repository tab
// drives one XMLHttpRequest and draws a bar from `upload.onprogress`.
// Everything else matches `request`: CSRF header, the 401 redirect, JSON
// bodies resolved or rejected on `error`, and a proxy's HTML error page
// turned into a sentence by `_proxyErrorMessage` (a 413 here is the sign an
// nginx-fronted install is missing the firmware location block, or still has
// its pre-FortiGate 100m ceiling — re-apply Server Settings → Web Server).
function _uploadWithProgress(path, formData, onProgress) {
  return new Promise(function (resolve, reject) {
    var xhr = new XMLHttpRequest();
    xhr.open("POST", API_BASE + path);
    var headers = _csrfHeaders();
    Object.keys(headers).forEach(function (k) { xhr.setRequestHeader(k, headers[k]); });
    if (xhr.upload && typeof onProgress === "function") {
      xhr.upload.onprogress = function (e) {
        // The fraction draws the bar; the byte counts let the caller show a
        // rate and a time left (total is null when the browser cannot know it).
        onProgress(e.lengthComputable ? e.loaded / e.total : null, e.loaded, e.lengthComputable ? e.total : null);
      };
    }
    xhr.onload = function () {
      if (xhr.status === 401) { window.location.href = "/login.html"; return; }
      var text = xhr.responseText || "";
      var data = null;
      if (text) { try { data = JSON.parse(text); } catch (_e) { data = null; } }
      if (_isDeviceRefusal(xhr.status, data)) _polarisDeviceLock();
      if (data === null && text) {
        var perr = new Error(xhr.status >= 200 && xhr.status < 300
          ? "Server returned a non-JSON response (" + xhr.status + ")"
          : _proxyErrorMessage(xhr.status, text));
        perr.status = xhr.status;
        reject(perr);
        return;
      }
      if (xhr.status < 200 || xhr.status >= 300) {
        var err = new Error((data && data.error) || ("Upload failed (" + xhr.status + ")"));
        err.status = xhr.status;
        err.data = data;
        reject(err);
        return;
      }
      resolve(data);
    };
    xhr.onerror = function () { reject(new Error("Network error during upload")); };
    xhr.send(formData);
  });
}

// ─── Registered-device gate (business rule 212(b)) ──────────────────────────
// With POLARIS_DEVICE_GATE=on the server answers every data request from a
// browser that is not an approved device of the signed-in account with ONE
// refusal: 403 {code:"device_not_registered"}. On it, the page drops what it
// holds — Cache Storage, sessionStorage, and every localStorage key but the
// appearance ones (theme, branding, the two map themes) — and goes to the
// device screen. The check sits on window.fetch so every caller is covered,
// `request()`, the raw blob / upload fetches and the assistant's stream
// alike; the XHR upload checks it itself. The device screen calls
// clearLocalData() on load too: a protected PAGE is refused by a redirect,
// which no script sees.
var _DEVICE_GATE_KEEP_KEYS = { "polaris-theme": 1, "polaris-branding": 1, "polaris-devicemap-theme": 1, "polaris-sitemap-theme": 1 };
var _deviceLockStarted = false;

function _isDeviceRefusal(status, data) {
  return status === 403 && !!data && data.code === "device_not_registered";
}

function _clearDeviceLocalData() {
  var jobs = [];
  try { sessionStorage.clear(); } catch (_e) { /* storage blocked */ }
  try {
    for (var i = localStorage.length - 1; i >= 0; i--) {
      var key = localStorage.key(i);
      if (key && !_DEVICE_GATE_KEEP_KEYS[key]) localStorage.removeItem(key);
    }
  } catch (_e) { /* storage blocked */ }
  try {
    if (typeof caches !== "undefined" && caches && typeof caches.keys === "function") {
      jobs.push(caches.keys().then(function (names) {
        return Promise.all(names.map(function (n) { return caches.delete(n); }));
      }));
    }
  } catch (_e) { /* no Cache Storage (plain HTTP) */ }
  return Promise.all(jobs).then(function () {}, function () {});
}

function _polarisDeviceLock() {
  if (_deviceLockStarted) return;
  if (typeof location !== "undefined" && location.pathname === "/device.html") return;
  _deviceLockStarted = true;
  // The phone app comes back to itself once the device is approved.
  var target = location.pathname.indexOf("/mobile") === 0 ? "/device.html?app=mobile" : "/device.html";
  _clearDeviceLocalData().then(function () { window.location.replace(target); });
}

if (typeof window !== "undefined") {
  window.PolarisDeviceGate = {
    lock: _polarisDeviceLock,
    clearLocalData: _clearDeviceLocalData,
    isRefusal: _isDeviceRefusal,
  };
  if (typeof window.fetch === "function" && !window.__polarisDeviceFetchWrapped) {
    window.__polarisDeviceFetchWrapped = true;
    var _fetchBeforeDeviceGate = window.fetch.bind(window);
    window.fetch = function (input, init) {
      return _fetchBeforeDeviceGate(input, init).then(function (res) {
        if (res && res.status === 403 && typeof res.clone === "function") {
          res.clone().json().then(function (data) {
            if (_isDeviceRefusal(403, data)) _polarisDeviceLock();
          }, function () { /* not JSON: not the gate */ });
        }
        return res;
      });
    };
  }
}

// One-shot guard so the stale-Secure-cookie alert only fires once per page
// load — otherwise a page that fires off several mutations on init would
// stack alerts on top of each other.
var _staleCookieAlertShown = false;

async function request(method, path, body, signal) {
  const opts = {
    method,
    headers: { "Content-Type": "application/json" },
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  if (signal) opts.signal = signal;

  // Attach CSRF token on state-changing methods. GETs are exempt.
  var upper = method.toUpperCase();
  if (upper !== "GET" && upper !== "HEAD" && upper !== "OPTIONS") {
    var csrf = _readCookie("polaris_csrf");
    if (csrf) {
      opts.headers["X-CSRF-Token"] = csrf;
    } else if (window.location.protocol === "http:" && !_staleCookieAlertShown) {
      // No CSRF cookie readable AND we're on HTTP — almost certainly a
      // stale Secure-flagged cookie from a prior HTTPS install of Polaris
      // on this origin. The browser holds it but won't send it over HTTP
      // and won't let the server overwrite it. Tell the user what to do
      // before letting the server return its 403.
      _staleCookieAlertShown = true;
      window.alert(
        "Polaris can't read its CSRF cookie. Your browser likely has a stale cookie from a previous HTTPS install on this address.\n\n" +
        "Click the padlock/info icon in the address bar → Clear cookies and site data → reload this page.",
      );
    }
  }

  const res = await fetch(API_BASE + path, opts);

  if (res.status === 204) return null;
  if (res.status === 401) {
    if (typeof window.__polarisOn401 === "function") return window.__polarisOn401();
    window.location.href = "/login.html"; return;
  }

  return _readResponseBody(res);
}

// Turn a proxy-generated error page into a sentence that names the failure.
//
// Every error the Express app itself produces is JSON (errorHandler.ts), so an
// HTML body means the response never came from Polaris — nginx or the load
// balancer in front of it answered instead, and those emit
// `<html><head><title>502 Bad Gateway</title>…`. Their <title> is the single
// most useful string in the page, so lift it verbatim and add the operator-
// facing "so what" for the statuses that actually reach this path.
function _proxyErrorMessage(status, text) {
  var m = /<title>([^<]{1,120})<\/title>/i.exec(text || "");
  var detail = m ? m[1].trim() : "HTTP " + status;
  var hint = "";
  if (status === 413) {
    hint = " — the reverse proxy rejected the request body as too large.";
  } else if (status === 502 || status === 503) {
    hint = " — Polaris isn't answering behind the reverse proxy (restarting?).";
  } else if (status === 504) {
    hint = " — the request timed out at the reverse proxy.";
  } else if (status === 400 || status === 414 || status === 431) {
    hint = " — the reverse proxy rejected the request line or headers.";
  }
  return detail + hint;
}

// Read a response body as JSON, but never blind-parse it.
//
// `request` used to call `res.json()` before checking `res.ok`, so any non-JSON
// error response surfaced as `Unexpected token '<', "<html> <h"... is not valid
// JSON` — a toast that hides both the status code and the reason. Since only a
// proxy can produce a non-JSON response here, that string was the one piece of
// evidence an operator got, and it named nothing. Parse defensively instead and
// keep `status` on the thrown error so callers can branch on it.
async function _readResponseBody(res, fallbackMsg) {
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (_e) { data = null; }
  }

  if (data === null && text) {
    const err = new Error(res.ok
      ? `Server returned a non-JSON response (${res.status})`
      : _proxyErrorMessage(res.status, text));
    err.status = res.status;
    err.bodyText = text;
    throw err;
  }

  if (!res.ok) {
    const err = new Error(data?.error || fallbackMsg || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// An AbortSignal that fires after `ms`, so a slow/large request (e.g. a
// dashboard feed asking for the 1000-row cap) rejects instead of hanging the
// widget forever. Prefers AbortSignal.timeout; falls back to a manual
// controller; returns undefined where neither exists (request just won't time
// out).
function timeoutSignal(ms) {
  try { if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) return AbortSignal.timeout(ms); } catch (_e) {}
  if (typeof AbortController !== "undefined") {
    var c = new AbortController();
    setTimeout(function () { c.abort(); }, ms);
    return c.signal;
  }
  return undefined;
}

// Wall-clock ceiling for the dashboard feed fetches (noc-summary / summary).
var DASHBOARD_FETCH_TIMEOUT_MS = 20000;

function trackedRequest(label, method, path, body) {
  var controller = new AbortController();
  var qid = _registerQuery(label, controller);
  return request(method, path, body, controller.signal)
    .finally(function () { _unregisterQuery(qid); });
}

/** Range / from-to query for a path-check history call (both subjects). */
function _pathRangeQs(opts, qs) {
  if (typeof opts === "string") opts = { range: opts };
  opts = opts || {};
  if (opts.from && opts.to) {
    qs.push("from=" + encodeURIComponent(opts.from));
    qs.push("to="   + encodeURIComponent(opts.to));
  } else if (opts.range) {
    qs.push("range=" + encodeURIComponent(opts.range));
  }
  return qs.join("&");
}

/**
 * A reboot or firmware booking / start succeeded: tell the page, so a surface
 * drawing bookings it did not make (the Events page's Calendar tab) re-reads.
 * Fired from here rather than from each dialog so a new caller cannot forget.
 */
function _bookingWrite(promise) {
  return promise.then(function (res) {
    try { window.dispatchEvent(new CustomEvent("polaris:bookings-changed")); } catch (e) { /* no listener is fine */ }
    return res;
  });
}

const api = {
  blocks: {
    list:   (params) => request("GET", "/blocks" + toQuery(params)),
    get:    (id)     => request("GET", `/blocks/${id}`),
    create: (body)   => request("POST", "/blocks", body),
    update: (id, b)  => request("PUT", `/blocks/${id}`, b),
    delete: (id)     => request("DELETE", `/blocks/${id}`),
  },
  subnets: {
    list:          (params) => request("GET", "/subnets" + toQuery(params)),
    get:           (id)     => request("GET", `/subnets/${id}`),
    ips:           (id, params) => request("GET", `/subnets/${id}/ips` + toQuery(params)),
    create:        (body)   => request("POST", "/subnets", body),
    nextAvailable: (body)   => request("POST", "/subnets/next-available", body),
    bulkAllocate:  (body)   => request("POST", "/subnets/bulk-allocate", body),
    bulkAllocatePreview: (body) => request("POST", "/subnets/bulk-allocate/preview", body),
    // IP management's Import: a CSV / .xlsx of networks, each optionally with
    // rows of IP assignments. dryRun = the plan only (nothing created); without
    // it the server re-plans the same file and creates every `create` row.
    importFile:    (file, dryRun) => {
      const formData = new FormData();
      formData.append("file", file);
      return fetch(API_BASE + "/subnets/import" + (dryRun ? "?dryRun=true" : ""), {
        method: "POST",
        headers: _csrfHeaders(),
        body: formData,
      }).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        return _readResponseBody(res, dryRun ? "Import preview failed" : "Import failed");
      });
    },
    refresh:       (id)     => request("POST", `/subnets/${id}/refresh`),
    update:        (id, b)  => request("PUT", `/subnets/${id}`, b),
    // `force` overrides the active-reservation 409 — admin-equivalent only.
    delete:        (id, force) => request("DELETE", `/subnets/${id}${force ? "?force=true" : ""}`),
    // The block a new network with this CIDR lands in (the most specific
    // containing block) — { block: { id, name, cidr } | null }.
    resolveBlock:  (cidr)   => request("GET", "/subnets/resolve-block" + toQuery({ cidr })),
    // Re-parent a network onto another block. moveTargets lists the blocks
    // whose range can hold it, each flagged with the sibling that would overlap.
    moveTargets:   (id)     => request("GET", `/subnets/${id}/move-targets`),
    move:          (id, blockId) => request("POST", `/subnets/${id}/move`, { blockId }),
    // Retire a network into the archive, freeing its CIDR (business rule 41).
    // Preserves everything it moves, unlike delete.
    archive:       (id)     => request("POST", `/subnets/${id}/archive`),
    archivedList:  (params) => request("GET", "/subnets/archived" + toQuery(params)),
    archivedGet:   (id)     => request("GET", `/subnets/archived/${id}`),
    archivedDelete: (id)    => request("DELETE", `/subnets/archived/${id}`),
    // Address space declared out of scope for the networks list (business rule
    // 42). No `cidr` on update — it is the exclusion's identity; changing which
    // space is excluded is a delete plus an add.
    exclusions: {
      list:   ()      => request("GET",    "/subnets/exclusions"),
      create: (body)  => request("POST",   "/subnets/exclusions", body),
      update: (id, b) => request("PUT",    `/subnets/exclusions/${id}`, b),
      delete: (id)    => request("DELETE", `/subnets/exclusions/${id}`),
    },
  },
  allocationTemplates: {
    list:   ()        => request("GET",    "/allocation-templates"),
    create: (body)    => request("POST",   "/allocation-templates", body),
    update: (id, b)   => request("PUT",    `/allocation-templates/${id}`, b),
    delete: (id)      => request("DELETE", `/allocation-templates/${id}`),
  },
  credentials: {
    list:   ()        => request("GET",    "/credentials"),
    get:    (id)      => request("GET",    `/credentials/${id}`),
    create: (body)    => request("POST",   "/credentials", body),
    update: (id, b)   => request("PUT",    `/credentials/${id}`, b),
    delete: (id)      => request("DELETE", `/credentials/${id}`),
    test:   (body)    => request("POST",   "/credentials/test", body),
    usageCounts: ()   => request("GET",    "/credentials/usage"),
    usage:  (id)      => request("GET",    `/credentials/${id}/usage`),
  },
  apiTokens: {
    list:   ()        => request("GET",    "/api-tokens"),
    create: (body)    => request("POST",   "/api-tokens", body),
    revoke: (id)      => request("POST",   `/api-tokens/${id}/revoke`),
    updateTrustedHosts: (id, trustedHosts) => request("PUT", `/api-tokens/${id}/trusted-hosts`, { trustedHosts }),
    delete: (id)      => request("DELETE", `/api-tokens/${id}`),
  },
  // Operator-uploaded device icons used by the Device Map's topology
  // graph. Admin-only writes; image-serve is auth-only and cacheable.
  deviceIcons: {
    list:   ()        => request("GET",    "/device-icons"),
    upload: (scope, manufacturer, typeOrModel, file) => {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("scope", scope);
      formData.append("manufacturer", manufacturer);
      formData.append("typeOrModel", typeOrModel);
      return fetch(API_BASE + "/device-icons", {
        method: "POST",
        headers: _csrfHeaders(),
        body: formData,
      }).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        return _readResponseBody(res, "Icon upload failed");
      });
    },
    // Re-key (manufacturer / type or model / scope); the image is kept.
    update: (id, body) => request("PUT",    `/device-icons/${id}`, body),
    delete: (id)      => request("DELETE", `/device-icons/${id}`),
  },
  reservations: {
    list:          (params) => request("GET", "/reservations" + toQuery(params)),
    get:           (id)     => request("GET", `/reservations/${id}`),
    create:        (body)   => request("POST", "/reservations", body),
    nextAvailable: (body)   => request("POST", "/reservations/next-available", body),
    // Which addresses WOULD be allocated (Auto-Allocate modal, multiple mode).
    // Read-only — the rows are created one at a time through create() above.
    nextAvailablePreview: (body) => request("POST", "/reservations/next-available/preview", body),
    update:        (id, b)  => request("PUT", `/reservations/${id}`, b),
    release:       (id)     => request("DELETE", `/reservations/${id}`),
    // Stale-reservation alerts. Settings are admin-only writes; reads are
    // open so the Events-page badge count works for every authenticated user.
    getStaleSettings:    ()      => request("GET", "/reservations/stale-settings"),
    updateStaleSettings: (body)  => request("PUT", "/reservations/stale-settings", body),
    listAlerts:          (show)  => request("GET", "/reservations/alerts" + (show ? "?show=" + encodeURIComponent(show) : "")),
    alertsCount:         ()      => request("GET", "/reservations/alerts/count"),
    snoozeAlert:         (id)    => request("POST", `/reservations/${id}/snooze`),
    ignoreAlert:         (id)    => request("POST", `/reservations/${id}/stale-ignore`),
    unignoreAlert:       (id)    => request("DELETE", `/reservations/${id}/stale-ignore`),
    // Queued-push view + retry. listPushQueue is read-everyone; retryPush is
    // ownership-gated server-side (user-or-above for own rows, fullwrite for all).
    listPushQueue:       ()      => request("GET", "/reservations/push-queue"),
    pushQueueCount:      ()      => request("GET", "/reservations/push-queue/count"),
    retryPush:           (id)    => request("POST", `/reservations/${id}/retry-push`),
  },
  utilization: {
    global:  ()   => request("GET", "/utilization"),
    block:   (id) => request("GET", `/utilization/blocks/${id}`),
    subnet:  (id) => request("GET", `/utilization/subnets/${id}`),
  },
  dashboard: {
    // Optional `sections` array narrows the response to the named sections
    // (blocks | recent | assetTypes | monitorAlerts) so a widget fetches only
    // what it renders. Optional `sourceTypes` array narrows the
    // recentReservations slice. Omitted = the back-compat full payload
    // (manual-only recents).
    summary: (opts) => {
      var parts = [];
      if (opts && Array.isArray(opts.sections) && opts.sections.length) {
        parts.push("sections=" + encodeURIComponent(opts.sections.join(",")));
      }
      if (opts && Array.isArray(opts.sourceTypes) && opts.sourceTypes.length) {
        parts.push("recentSourceTypes=" + encodeURIComponent(opts.sourceTypes.join(",")));
      }
      // recentLimit: numeric row cap for recentReservations (max 1000).
      if (opts && opts.recentLimit != null) parts.push("recentLimit=" + encodeURIComponent(opts.recentLimit));
      return request("GET", "/dashboard/summary" + (parts.length ? "?" + parts.join("&") : ""), undefined, timeoutSignal(DASHBOARD_FETCH_TIMEOUT_MS));
    },
    // Feed endpoint for the NOC widgets (status tiles, down assets, top
    // CPU/mem, slowest response, packet loss, stale polls, recent reboots,
    // active alerts, sites with issues). qs carries the per-widget filter +
    // feeds= subset (built by widgets/index.js getNocSummary).
    nocSummary: (qs) => request("GET", "/dashboard/noc-summary" + (qs ? "?" + qs : ""), undefined, timeoutSignal(DASHBOARD_FETCH_TIMEOUT_MS)),
    // Available asset types + created region names + FortiGate device names
    // for widget filter pickers. Mounted on the dash listener too (dashServer
    // API allowlist).
    filterOptions: () => request("GET", "/dashboard/filter-options"),
  },
  me: {
    dashboard: {
      get: () => request("GET", "/me/dashboard"),
      put: (layout) => request("PUT", "/me/dashboard", layout),
    },
  },
  users: {
    list:          ()       => request("GET", "/users"),
    create:        (body)   => request("POST", "/users", body),
    resetPassword: (id, b)  => request("PUT", `/users/${id}/password`, b),
    updateRole:    (id, b)  => request("PUT", `/users/${id}/role`, b),
    updateRegions: (id, b)  => request("PUT", `/users/${id}/regions`, b),
    delete:        (id)     => request("DELETE", `/users/${id}`),
    resetTotp:     (id)     => request("DELETE", `/users/${id}/totp`),
    passkeys:      (id)     => request("GET", `/users/${id}/passkeys`),
    revokePasskeys:(id)     => request("DELETE", `/users/${id}/passkeys`),
    // Business rule 212 — the account's devices (user-devices.js).
    devices:           (id)        => request("GET", `/users/${id}/devices`),
    signOutDevice:     (id, devId) => request("POST", `/users/${id}/devices/${encodeURIComponent(devId)}/sign-out`, {}),
    removeDevice:      (id, devId) => request("DELETE", `/users/${id}/devices/${encodeURIComponent(devId)}`),
    renameDevice:      (id, devId, name) => request("PATCH", `/users/${id}/devices/${encodeURIComponent(devId)}`, { name: name }),
    signOutAllDevices: (id)        => request("POST", `/users/${id}/devices/sign-out-all`, {}),
    // Business rule 140 — Disable account / Enable account.
    disablePreview:(id)     => request("GET", `/users/${id}/disable-preview`),
    disable:       (id)     => request("POST", `/users/${id}/disable`, {}),
    enable:        (id)     => request("POST", `/users/${id}/enable`, {}),
    roleReviewNotifications: ()   => request("GET", "/users/role-review-notifications"),
    dismissRoleReview:       (id) => request("DELETE", `/users/${id}/role-review`),
  },
  roles: {
    list:      ()        => request("GET", "/roles"),
    get:       (id)      => request("GET", `/roles/${id}`),
    create:    (body)    => request("POST", "/roles", body),
    update:    (id, b)   => request("PUT",  `/roles/${id}`, b),
    delete:    (id)      => request("DELETE", `/roles/${id}`),
    markReviewed: (id)   => request("POST", `/roles/${id}/grant-review`),
    functions: ()        => request("GET", "/roles/functions"),
  },
  groupMappings: {
    list:   (provider) => request("GET", provider ? `/group-mappings?provider=${encodeURIComponent(provider)}` : "/group-mappings"),
    get:    (id)       => request("GET", `/group-mappings/${id}`),
    create: (body)     => request("POST", "/group-mappings", body),
    update: (id, b)    => request("PUT", `/group-mappings/${id}`, b),
    delete: (id)       => request("DELETE", `/group-mappings/${id}`),
  },
  totp: {
    status:     ()     => request("GET",    "/auth/totp/status"),
    enroll:     ()     => request("POST",   "/auth/totp/enroll"),
    confirm:    (body) => request("POST",   "/auth/totp/confirm", body),
    disable:    (body) => request("DELETE", "/auth/totp", body),
  },
  assetTypes: {
    list:      (params) => request("GET", "/asset-types" + toQuery(params)),
    create:    (body)   => request("POST",   "/asset-types", body),
    update:    (id, b)  => request("PUT",    `/asset-types/${id}`, b),
    delete:    (id)     => request("DELETE", `/asset-types/${id}`),
    // The matching vocabulary + the discovery paths rules cannot reach.
    matchSchema:  ()      => request("GET",  "/asset-types/match-schema"),
    // Dry-run. `draft` (optional) previews an unsaved edit.
    matchPreview: (draft) => request("POST", "/asset-types/match-preview", draft ? { draft } : {}),
    matchApply:   ()      => request("POST", "/asset-types/match-apply", {}),
  },
  // Saved table filters (list-page presets). `scope` names the table the
  // preset belongs to ("assets"); the server gates each scope on the function
  // key that already owns its page.
  // Per-user list-page tabs (the /me/dashboard sibling — private, never shared).
  tableTabs: {
    get:  (scope)         => request("GET", "/me/table-tabs" + toQuery({ scope })),
    save: (scope, layout) => request("PUT", "/me/table-tabs" + toQuery({ scope }), layout),
  },
  // Per-user display timezone (the /me/dashboard sibling — private, no gate
  // beyond being signed in). `detected` is NOT a preference: it reports where
  // this browser is, so an account that never opens the picker still gets its
  // alert EMAIL on its own wall clock instead of the server's.
  timezone: {
    get:      ()   => request("GET",  "/me/timezone"),
    set:      (tz) => request("PUT",  "/me/timezone", { timezone: tz }),
    detected: (tz) => request("POST", "/me/timezone/detected", { timezone: tz }),
  },
  // The account's theme (business rule 216): the Themes dialog and the
  // band's time-of-day steps. null hands the account back to the server default.
  theme: {
    get: ()      => request("GET", "/me/theme"),
    set: (theme) => request("PUT", "/me/theme", { theme: theme }),
  },
  // The map regions this account hid with the Device Map Regions panel's eyes
  // — on the User, so the desktop map and the phone's Map tab agree.
  hiddenMapRegions: {
    get: ()    => request("GET", "/me/hidden-map-regions"),
    set: (ids) => request("PUT", "/me/hidden-map-regions", { regionIds: ids }),
  },
  // list → { filters, folders }. Folders, ownership and Make private to me
  // are business rule 140 (public/js/saved-tree.js draws the tree).
  savedFilters: {
    list:   (scope)   => request("GET",    "/saved-filters" + toQuery({ scope })),
    create: (body)    => request("POST",   "/saved-filters", body),
    update: (id, b)   => request("PUT",    `/saved-filters/${id}`, b),
    delete: (id)      => request("DELETE", `/saved-filters/${id}`),
    move:   (id, folderId) => request("PATCH", `/saved-filters/${id}/folder`, { folderId }),
    setOwner: (id, owner) => request("POST", `/saved-filters/${id}/owner`, { owner }),
    takePrivate: (id) => request("POST",   `/saved-filters/${id}/make-private`, {}),
    ownerOptions: (scope) => request("GET", "/saved-filters/owner-options" + toQuery({ scope })),
    folders: {
      create:   (body)       => request("POST",   "/saved-filters/folders", body),
      update:   (id, b)      => request("PUT",    `/saved-filters/folders/${id}`, b),
      move:     (id, parentId) => request("PATCH", `/saved-filters/folders/${id}/parent`, { parentId }),
      delete:   (id)         => request("DELETE", `/saved-filters/folders/${id}`),
      setOwner: (id, owner, includeContents) => request("POST", `/saved-filters/folders/${id}/owner`, { owner, includeContents: !!includeContents }),
      takePrivate: (id, includeContents) => request("POST", `/saved-filters/folders/${id}/make-private`, { includeContents: !!includeContents }),
    },
  },
  // Saved dashboards (Dashboard page → Dashboards ▾). The two reads are the
  // only ones the Dash wallboard mounts — it is session-less, so they answer
  // with PUBLIC rows only, and it is GET-only, so the writes don't exist there.
  savedDashboards: {
    list:   ()        => request("GET",    "/saved-dashboards"),
    get:    (id)      => request("GET",    `/saved-dashboards/${id}`),
    create: (body)    => request("POST",   "/saved-dashboards", body),
    update: (id, b)   => request("PUT",    `/saved-dashboards/${id}`, b),
    delete: (id)      => request("DELETE", `/saved-dashboards/${id}`),
    move:   (id, folderId) => request("PATCH", `/saved-dashboards/${id}/folder`, { folderId }),
    setOwner: (id, owner) => request("POST", `/saved-dashboards/${id}/owner`, { owner }),
    takePrivate: (id) => request("POST",   `/saved-dashboards/${id}/make-private`, {}),
    ownerOptions: ()  => request("GET",    "/saved-dashboards/owner-options"),
    folders: {
      create:   (body)       => request("POST",   "/saved-dashboards/folders", body),
      update:   (id, b)      => request("PUT",    `/saved-dashboards/folders/${id}`, b),
      move:     (id, parentId) => request("PATCH", `/saved-dashboards/folders/${id}/parent`, { parentId }),
      delete:   (id)         => request("DELETE", `/saved-dashboards/folders/${id}`),
      setOwner: (id, owner, includeContents) => request("POST", `/saved-dashboards/folders/${id}/owner`, { owner, includeContents: !!includeContents }),
      takePrivate: (id, includeContents) => request("POST", `/saved-dashboards/folders/${id}/make-private`, { includeContents: !!includeContents }),
    },
  },
  assets: {
    list:      (params) => request("GET", "/assets" + toQuery(params)),
    get:       (id)     => request("GET", `/assets/${id}`),
    // Assets carrying exactly this tag (assets:read) — the tag registry's slide-in.
    byTag:     (tag)    => request("GET", "/assets/by-tag" + toQuery({ tag: tag })),
    // Sidebar alert: last agent build shipped unsigned Windows binaries (assets:write).
    agentSigningAlert: () => request("GET", "/assets/agent-signing-alert"),
    create:    (body)   => request("POST", "/assets", body),
    update:    (id, b)  => request("PUT", `/assets/${id}`, b),
    // Recent Upgrades → Add notes: an addendum appended to the asset's Notes.
    addFirmwareRunNote: (id, runId, text) => request("POST", `/assets/${encodeURIComponent(id)}/firmware-upgrade/runs/${encodeURIComponent(runId)}/note`, { text: text }),
    // Pre-save duplicate-address check (business rule 40(i)): who else is on
    // this IP and whether saving would raise a conflict. `excludeAssetId` is
    // the asset being edited; `assetType` / `macAddress` feed the simulation.
    ipCheck:   (params) => request("GET", "/assets/ip-check" + toQuery(params)),
    delete:    (id)     => request("DELETE", `/assets/${id}`),
    bulkDelete:(ids)    => request("DELETE", "/assets", { ids }),
    import:    (rows, dryRun) => request("POST", "/assets/import", { rows, dryRun }),
    importPdf: (assets, dryRun) => request("POST", "/assets/import-pdf", { assets, dryRun }),
    alerts:    (id)     => request("GET", `/assets/${id}/alerts`),
    // Address-book entries responsible for this device (needs contacts:read).
    contacts:  (id)     => request("GET", `/assets/${id}/contacts`),
    tags:      ()       => request("GET", "/assets/tags"),
    dnsLookup: (id)     => request("POST", `/assets/${id}/dns-lookup`),
    forwardLookup: (id) => request("POST", `/assets/${id}/forward-lookup`),
    ouiLookup: (id)     => request("POST", `/assets/${id}/oui-lookup`),
    ouiLookupAll: ()    => trackedRequest("OUI Lookup", "POST", "/assets/oui-lookup"),
    removeMac: (id, mac) => request("DELETE", `/assets/${id}/macs/${encodeURIComponent(mac)}`),
    // Business rule 102 — pin / release the (MAC, IP) pair the asset is monitored on.
    pinPrimaryAddress: (id, mac, ip) => request("PUT", `/assets/${id}/primary-address`, { mac, ip }),
    unpinPrimaryAddress: (id) => request("DELETE", `/assets/${id}/primary-address`),
    // Business rule 128 — the primary IPv6 has its own pin.
    pinPrimaryIpv6: (id, ip) => request("PUT", `/assets/${id}/primary-ipv6`, { ip }),
    unpinPrimaryIpv6: (id) => request("DELETE", `/assets/${id}/primary-ipv6`),
    // Business rule 103 — score a candidate address (and optionally ping it) before applying it.
    addressCheck: (id, ip, probe) => request("POST", `/assets/${id}/address-check`, { ip, probe: !!probe }),
    getIpHistory:         (id)  => request("GET",  `/assets/${id}/ip-history`),
    getHistorySettings:   ()    => request("GET",  "/assets/ip-history-settings"),
    updateHistorySettings:(body) => request("PUT",  "/assets/ip-history-settings", body),
    // Business rule 217 — every reboot / firmware upgrade emails someone, and who always hears.
    getOperationNotifyPolicy:    ()     => request("GET", "/assets/operation-notify-policy"),
    updateOperationNotifyPolicy: (body) => request("PUT", "/assets/operation-notify-policy", body),
    // Location-column priority: which discovery source's learned location wins.
    getSourcePriority:    ()    => request("GET",  "/assets/source-priority"),
    bulkMonitor:          (body) => request("POST", "/assets/bulk-monitor", body),
    // Bulk-bar Tags: mode is "add" | "remove" | "replace".
    bulkTags:             (ids, mode, tags) => request("POST", "/assets/bulk-tags", { ids, mode, tags }),
    // Mass Pinning section (Assets → Settings): device-filter vocabulary, matched
    // inventory (mode:"count"|"full"), and the bulk pin/unpin apply.
    // Add Asset form's IP cross-reference: the containing network, the lease /
    // reservation on the address, the gate that has it, and any asset already
    // carrying it. Read-only (assets-ipcontext.js).
    ipContext:            (ip)  => request("GET",  "/assets/ip-context?ip=" + encodeURIComponent(ip)),
    pinFilterSchema:      ()    => request("GET",  "/assets/pin-filter-schema"),
    pinInventory:         (body) => request("POST", "/assets/pin-inventory", body),
    applyMassPins:        (body) => request("POST", "/assets/mass-pins", body),
    monitorHistory:       (id, opts) => {
      // Accepts a range string ("24h") or { range } / { from, to } object.
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = [];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/monitor-history` + (qs.length ? "?" + qs.join("&") : ""));
    },
    maintenanceWindows:   (id, opts) => {
      // Same range/from-to semantics as monitorHistory.
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = [];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/maintenance-windows` + (qs.length ? "?" + qs.join("&") : ""));
    },
    maintenanceInfo:      (id)  => request("GET", `/assets/${id}/maintenance-info`),
    probeNow:             (id)  => request("POST", `/assets/${id}/probe-now`),
    // probe-now narrowed to the system-info collector — the Poll button on
    // the Wireless / MAC Table / ARP Table tabs, whose content is a snapshot of
    // what the device last answered. Writes no monitor state.
    refreshSystemInfo:    (id)  => request("POST", `/assets/${id}/refresh-system-info`),
    rediscover:           (id)  => request("POST", `/assets/${id}/rediscover`),
    resetMonitorOverride: (id)  => request("POST", `/assets/${id}/monitor-override/reset`),
    effectiveMonitorSettings: (id) => request("GET", `/assets/${id}/effective-monitor-settings`),
    snmpWalk:             (id, body, signal) => request("POST", `/assets/${id}/snmp-walk`, body, signal),
    // Rule 113(e): the TLS endpoints this asset's discovering integration dials, with their pins.
    tlsPins:              (id) => request("GET", `/assets/${id}/tls-pins`),
    // Business rule 123: SSH host keys / TLS certificates pinned on the
    // asset's addresses, and the archive its agent holds while decommissioned.
    hostPins:             (id) => request("GET", `/assets/${id}/host-pins`),
    decommissionPreview:  (ids) => request("POST", "/assets/decommission-preview", { ids: ids }),
    quarantineAvailability: ()  => request("GET", "/assets/quarantine-availability"),
    quarantine:           (id, reason) => request("POST", `/assets/${id}/quarantine`, reason !== undefined ? { reason } : {}),
    unquarantine:         (id)  => request("DELETE", `/assets/${id}/quarantine`),
    verifyQuarantine:     (id)  => request("POST", `/assets/${id}/quarantine/verify`),
    // Business rule 165: a FortiGate that still holds the block after a release.
    retryStrandedQuarantine:   (id, device) => request("POST", `/assets/${id}/quarantine/stranded/retry`, device ? { fortigateDevice: device } : {}),
    dismissStrandedQuarantine: (id, device) => request("DELETE", `/assets/${id}/quarantine/stranded` + (device ? "?device=" + encodeURIComponent(device) : "")),
    getSightings:         (id)  => request("GET", `/assets/${id}/sightings`),
    getSources:           (id)  => request("GET", `/assets/${id}/sources`),
    splitSource:          (id, sourceId) => request("POST", `/assets/${id}/sources/${sourceId}/split`),
    splitMacs:            (id, macs) => request("POST", `/assets/${id}/macs/split`, { macs }),
    merge:                (id, body) => request("POST", `/assets/${id}/merge`, body),
    pollingHistory:       (id)  => request("GET", `/assets/${id}/polling-history`),
    getDependencies:      (id)  => request("GET", `/assets/${id}/dependencies`),
    setDependencyOverride:    (id, parentAssetIds) => request("PUT",    `/assets/${id}/dependencies/override`, { parentAssetIds }),
    clearDependencyOverride:  (id) => request("DELETE", `/assets/${id}/dependencies/override`),
    startDependencyTest:      (id, durationMinutes) => request("POST",   `/assets/${id}/dependency-test`, { durationMinutes }),
    clearDependencyTest:      (id) => request("DELETE", `/assets/${id}/dependency-test`),
    connectionPath:       (id)  => request("GET", `/assets/${id}/connection-path`),
    bulkQuarantine:       (ids, reason) => request("POST", "/assets/bulk-quarantine", reason !== undefined ? { ids, reason } : { ids }),
    bulkUnquarantine:     (ids) => request("POST", "/assets/bulk-quarantine/release", { ids }),
    getSightingSettings:  ()    => request("GET", "/assets/sighting-settings"),
    updateSightingSettings: (body) => request("PUT", "/assets/sighting-settings", body),
    // System tab — telemetry, system-info snapshot, per-interface counters, per-mountpoint storage.
    systemInfo:           (id)  => request("GET", `/assets/${id}/system-info`),
    // MAC Table tab (switches). The tab called a nonexistent `api.request` and
    // so threw on every open — `request` is module-scope here, never a member
    // of `api`.
    macTable:             (id)  => request("GET", `/assets/${id}/mac-table`),
    // Fibre Channel tab (business rule 159): a switch's ports + logins and a
    // server's HBA ports per switch, from one read.
    fibreChannel:         (id)  => request("GET", `/assets/${id}/fibre-channel`),
    childCounts:          (id)  => request("GET", `/assets/${id}/child-counts`),
    childWireless:        (id)  => request("GET", `/assets/${id}/child-wireless`),
    childMacTable:        (id)  => request("GET", `/assets/${id}/child-mac-table`),
    arpTable:             (id, range) => request("GET", `/assets/${id}/arp-table${range ? `?range=${encodeURIComponent(range)}` : ""}`),
    processes:            (id)  => request("GET", `/assets/${id}/processes`),
    processHistory:       (id, name, opts) => {
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = ["name=" + encodeURIComponent(name)];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/process-history?` + qs.join("&"));
    },
    processLogs:          (id, name, opts) => {
      opts = opts || {};
      var qs = ["name=" + encodeURIComponent(name)];
      if (opts.since) qs.push("since=" + encodeURIComponent(opts.since));
      if (opts.limit) qs.push("limit=" + encodeURIComponent(opts.limit));
      if (opts.flagged) qs.push("flagged=1");
      return request("GET", `/assets/${id}/process-logs?` + qs.join("&"));
    },
    processConnections:   (id, name) => request("GET", `/assets/${id}/process-connections` + (name ? "?name=" + encodeURIComponent(name) : "")),
    setProcessConfig:     (id, name, body) => request("PUT", `/assets/${id}/processes/${encodeURIComponent(name)}/config`, body),
    services:             (id)  => request("GET", `/assets/${id}/services`),
    software:             (id)  => request("GET", `/assets/${id}/software`),
    inventoryPresence:    (id)  => request("GET", `/assets/${id}/inventory-presence`),
    serviceLogs:          (id, unit, opts) => {
      opts = opts || {};
      var qs = ["unit=" + encodeURIComponent(unit)];
      if (opts.since) qs.push("since=" + encodeURIComponent(opts.since));
      if (opts.limit) qs.push("limit=" + encodeURIComponent(opts.limit));
      if (opts.flagged) qs.push("flagged=1");
      return request("GET", `/assets/${id}/service-logs?` + qs.join("&"));
    },
    serviceLogsCollect:   (id, unit) => request("POST", `/assets/${id}/service-logs/collect`, { unit: unit }),
    serviceConnections:   (id, unit) => request("GET", `/assets/${id}/process-connections?unit=` + encodeURIComponent(unit)),
    customWidgets:        (id)  => request("GET", `/assets/${id}/custom-widgets`),
    // A "table with history" widget's rows (business rule 202), and one row's page.
    entityTable:          (id, widgetId) =>
      request("GET", `/assets/${id}/entity-tables/${encodeURIComponent(widgetId)}`),
    // `custom` = { from, to } (ISO) replaces the preset range with a dragged window.
    entityTableRow:       (id, widgetId, rowKey, range, custom) =>
      request("GET", `/assets/${id}/entity-tables/${encodeURIComponent(widgetId)}/row?rowKey=` + encodeURIComponent(rowKey) +
        (custom && custom.from && custom.to
          ? "&from=" + encodeURIComponent(custom.from) + "&to=" + encodeURIComponent(custom.to)
          : "&range=" + encodeURIComponent(range || "12h"))),
    // The Manufacturer card's switch (business rule 130).
    setCustomWidgetEnabled: (id, widgetId, enabled) =>
      request("PUT", `/assets/${id}/custom-widgets/${encodeURIComponent(widgetId)}/enabled`, { enabled: !!enabled }),
    telemetryHistory:     (id, opts) => {
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = [];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/telemetry-history` + (qs.length ? "?" + qs.join("&") : ""));
    },
    // The 30-day memory trend behind the Memory chart's forecast overlay —
    // same fit as the memDaysUntilFull automation metric.
    memoryForecast:       (id) => request("GET", `/assets/${id}/memory-forecast`),
    interfaceHistory:     (id, ifName, opts) => {
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = ["ifName=" + encodeURIComponent(ifName)];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/interface-history?` + qs.join("&"));
    },
    setInterfaceComment:  (id, ifName, description) =>
      request("PUT", `/assets/${id}/interfaces/${encodeURIComponent(ifName)}/comment`, { description: description }),
    // The HAND-APPLIED tags on one interface (business rule 133); the response
    // lists every tag on the port, filter-applied ones flagged `auto`.
    setInterfaceTags:     (id, ifName, tags) =>
      request("PUT", `/assets/${id}/interfaces/${encodeURIComponent(ifName)}/tags`, { tags: tags }),
    storageHistory:      (id, mountPath, opts) => {
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = ["mountPath=" + encodeURIComponent(mountPath)];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/storage-history?` + qs.join("&"));
    },
    // Severity thresholds (incl. severity bands) that would fire on this asset's
    // charted metric — feeds the chart's severity shading.
    metricThresholds:     (id, opts) => {
      opts = opts || {};
      var qs = ["metric=" + encodeURIComponent(opts.metric || "")];
      if (opts.sensorName)  qs.push("sensorName="  + encodeURIComponent(opts.sensorName));
      if (opts.sensorClass) qs.push("sensorClass=" + encodeURIComponent(opts.sensorClass));
      if (opts.checkId)     qs.push("checkId="     + encodeURIComponent(opts.checkId));
      if (opts.ifName)      qs.push("ifName="      + encodeURIComponent(opts.ifName));
      if (opts.alias)       qs.push("alias="       + encodeURIComponent(opts.alias));
      if (opts.radioBand)   qs.push("radioBand="   + encodeURIComponent(opts.radioBand));
      return request("GET", `/assets/${id}/metric-thresholds?` + qs.join("&"));
    },
    // Agent-run path checks this host runs (+ latest result each).
    pathChecks:      (id) => request("GET", `/assets/${id}/path-checks`),
    pathCheckHistory:     (id, checkId, opts) =>
      request("GET", `/assets/${id}/path-check-history?` + _pathRangeQs(opts, ["checkId=" + encodeURIComponent(checkId)])),
    pathCheckTraceroutes: (id, checkId, limit) =>
      request("GET", `/assets/${id}/path-check-traceroutes?checkId=` + encodeURIComponent(checkId) + "&limit=" + (limit || 10)),
    hardwareHistory:      (id, opts) => {
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = [];
      if (opts.sensorName) qs.push("sensorName=" + encodeURIComponent(opts.sensorName));
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/hardware-history` + (qs.length ? "?" + qs.join("&") : ""));
    },
    ipsecHistory:         (id, tunnelName, opts) => {
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = ["tunnelName=" + encodeURIComponent(tunnelName)];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/ipsec-history?` + qs.join("&"));
    },
    // One FortiAP radio's channel utilization + client count over a range.
    // `opts` is a range string, { range } or { from, to } — like ipsecHistory.
    apRadioHistory:       (id, radioIndex, opts) => {
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = ["radioIndex=" + encodeURIComponent(radioIndex)];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/ap-radio-history?` + qs.join("&"));
    },
    // SD-WAN (FortiOS, gated by Integration.config.pullSdwan).
    sdwanMembers:         (id) => request("GET", `/assets/${id}/sdwan-members`),
    perfSlaLinks:         (id) => request("GET", `/assets/${id}/perf-sla-links`),
    perfSlaHistory:       (id, healthCheck, link, opts) => {
      if (typeof opts === "string") opts = { range: opts };
      opts = opts || {};
      var qs = ["healthCheck=" + encodeURIComponent(healthCheck), "link=" + encodeURIComponent(link)];
      if (opts.from && opts.to) {
        qs.push("from=" + encodeURIComponent(opts.from));
        qs.push("to="   + encodeURIComponent(opts.to));
      } else if (opts.range) {
        qs.push("range=" + encodeURIComponent(opts.range));
      }
      return request("GET", `/assets/${id}/perf-sla-history?` + qs.join("&"));
    },
    sdwanRules:           (id) => request("GET", `/assets/${id}/sdwan-rules`),
    mclagPeers:           (id) => request("GET", `/assets/${id}/mclag-peers`),
    ipsec:                (id) => request("GET", `/assets/${id}/ipsec`),
    // The gate's own VIPs and virtual servers (business rule 215) — the
    // Translations tab. Networks ride along only for a subnets:read caller.
    translations:         (id) => request("GET", `/assets/${id}/translations`),
    // The upstream switch / AP / firewall the General tab names, resolved to
    // asset rows so those values can carry verbs.
    upstream:             (id) => request("GET", `/assets/${id}/upstream`),
    // Firewall VIPs / virtual servers publishing this device — the external
    // address and the gate it lives on. Needs reservations:read on top of
    // assets:read (the facts are stamped on IPAM reservations).
    vips:                 (id) => request("GET", `/assets/${id}/vips`),
    virtualization:       (id) => request("GET", `/assets/${id}/virtualization`),
    // Unraid / TrueNAS VM + container control (business rule 94).
    workload:             (id)       => request("GET",  `/assets/${id}/workload`),
    workloadAction:       (id, verb, body) => request("POST", `/assets/${id}/workload/${encodeURIComponent(verb)}`, body || {}),
    workloadCheckUpdates: (id)       => request("POST", `/assets/${id}/workload/check-updates`, {}),
    // Firmware upgrade (business rule 87): what the Repository can offer this
    // device (plus its pending booking, `schedule`), the start (assets:write;
    // `imageId` is the image the operator approved by name), and the asset's
    // run history.
    firmwareUpgrade:      (id)       => request("GET",  `/assets/${id}/firmware-upgrade`),
    startFirmwareUpgrade: (id, body) => _bookingWrite(request("POST", `/assets/${id}/firmware-upgrade`, body)),
    firmwareUpgradeRuns:  (id)       => request("GET",  `/assets/${id}/firmware-upgrade/runs`),
    firmwareUpgradeRun:   (id, runId) => request("GET", `/assets/${id}/firmware-upgrade/runs/${encodeURIComponent(runId)}`),
    // Business rule 138: stop a live flash (assets:write) — answers once the
    // run has ended — and every live flash across the fleet (assets:read), the
    // nav bar's operations panel.
    abortFirmwareRun:     (id, runId, reason) => request("POST", `/assets/${id}/firmware-upgrade/runs/${encodeURIComponent(runId)}/abort`, reason ? { reason } : {}),
    activeFirmwareRuns:   ()         => request("GET",  "/assets/firmware-runs/active"),
    // Scheduled upgrades (business rule 93): book (`{ imageId, scheduledFor
    // ISO, notifyEmails }`), change, cancel; `defaults` is the booker's own
    // email for the modal to pre-fill.
    firmwareSchedules:        (id)            => request("GET",    `/assets/${id}/firmware-upgrade/schedules`),
    firmwareScheduleDefaults: (id)            => request("GET",    `/assets/${id}/firmware-upgrade/schedules/defaults`),
    scheduleFirmwareUpgrade:  (id, body)      => _bookingWrite(request("POST",   `/assets/${id}/firmware-upgrade/schedules`, body)),
    updateFirmwareSchedule:   (id, sid, body) => _bookingWrite(request("PATCH",  `/assets/${id}/firmware-upgrade/schedules/${encodeURIComponent(sid)}`, body)),
    cancelFirmwareSchedule:   (id, sid)       => _bookingWrite(request("DELETE", `/assets/${id}/firmware-upgrade/schedules/${encodeURIComponent(sid)}`)),
    // Group upgrades (business rule 122): which FortiGate each selected device
    // sits under (the bulk bar's red Upgrade button), the booking dialog's
    // plan, book (`{ assetIds, scheduledFor ISO, concurrency, notifyEmails,
    // cancelIndividual }`), read one, list, cancel / stop.
    firmwareGroupSources: (assetIds)  => request("POST", "/assets/firmware-groups/sources", { assetIds }),
    firmwareGroupPreview: (assetIds)  => request("POST", "/assets/firmware-groups/preview", { assetIds }),
    createFirmwareGroup:  (body)      => _bookingWrite(request("POST", "/assets/firmware-groups", body)),
    // The Repository device list's split booking: one group per FortiGate (rule 122(i)).
    firmwareGroupSplitPreview: (assetIds) => request("POST", "/assets/firmware-groups/split-preview", { assetIds }),
    createFirmwareGroupSplit:  (body)     => _bookingWrite(request("POST", "/assets/firmware-groups/split", body)),
    firmwareGroups:       (params)    => request("GET", "/assets/firmware-groups" + toQuery(params)),
    firmwareGroup:        (groupId)   => request("GET", `/assets/firmware-groups/${encodeURIComponent(groupId)}`),
    cancelFirmwareGroup:  (groupId)   => _bookingWrite(request("DELETE", `/assets/firmware-groups/${encodeURIComponent(groupId)}`)),
    // Reboots (business rule 115): what may reboot this asset and how (plus
    // its pending booking, `schedule`), reboot now (assets:write), the run
    // history, bookings, and an agent host's opt-in (assets:fullwrite).
    reboot:                 (id)            => request("GET",    `/assets/${id}/reboot`),
    startReboot:            (id, body)      => _bookingWrite(request("POST",   `/assets/${id}/reboot`, body || {})),
    rebootRuns:             (id)            => request("GET",    `/assets/${id}/reboot/runs`),
    rebootRun:              (id, runId)     => request("GET",    `/assets/${id}/reboot/runs/${encodeURIComponent(runId)}`),
    rebootScheduleDefaults: (id)            => request("GET",    `/assets/${id}/reboot/schedules/defaults`),
    scheduleReboot:         (id, body)      => _bookingWrite(request("POST",   `/assets/${id}/reboot/schedules`, body)),
    updateRebootSchedule:   (id, sid, body) => _bookingWrite(request("PATCH",  `/assets/${id}/reboot/schedules/${encodeURIComponent(sid)}`, body)),
    cancelRebootSchedule:   (id, sid)       => _bookingWrite(request("DELETE", `/assets/${id}/reboot/schedules/${encodeURIComponent(sid)}`)),
    setAgentReboot:         (id, enabled)   => request("PUT",    `/assets/${id}/reboot/agent`, { enabled: !!enabled }),
    // PoE reset on one managed-FortiSwitch port (business rule 225): whether
    // it is offered (assets:read), and the send (assets:write + write scope).
    poeResetAvailability:   (id)            => request("GET",    `/assets/${id}/poe-reset`),
    poeReset:               (id, port)      => request("POST",   `/assets/${id}/poe-reset`, { port: port }),
    // Polaris Agent — operator-facing endpoints (see the polaris-agent skill "Polaris
    // Agent API surface"). GET answers 204 when no agent is installed, which
    // request() resolves to null (since 2026-11-06 — it was a 404 that put a
    // red line in the console on every agent-less asset panel). The 404
    // branch below stays for a server that has not been updated yet.
    agent:                (id) => request("GET", `/assets/${id}/agent`).catch((err) => {
      var msg = (err && err.message) ? err.message : "";
      if (/no agent installed/i.test(msg)) return null;
      throw err;
    }),
    installAgent:         (id, body) => request("POST",   `/assets/${id}/agent/install`, body),
    bulkInstallAgents:    (body)     => request("POST",   "/assets/bulk-agent-install", body),
    agentInstallScripts:  ()         => request("GET",    "/assets/agent-install-scripts"),
    retryInstallAgent:    (id)       => request("POST",   `/assets/${id}/agent/retry`),
    reinstallAgent:       (id, body) => request("POST",   `/assets/${id}/agent/reinstall`, body || {}),
    upgradeAgent:         (id, body) => request("POST",   `/assets/${id}/agent/upgrade`, body || {}),
    // Business rule 163: which of these assets have a Polaris Agent — asked
    // before a delete is confirmed.
    agentHosts:           (ids)      => request("POST",   "/assets/agent-hosts", { ids }),
    deleteAgent:          (id, opts) => {
      var qs = (opts && opts.force) ? "?force=true" : "";
      return request("DELETE", `/assets/${id}/agent${qs}`);
    },
  },
  integrations: {
    list:   ()       => request("GET", "/integrations"),
    get:    (id)     => request("GET", `/integrations/${id}`),
    create: (body)   => request("POST", "/integrations", body),
    update: (id, b)  => request("PUT", `/integrations/${id}`, b),
    // Business rule 160: `decommission` also retires the assets no other source
    // reports; deletePreview is the confirm dialog's numbers.
    delete: (id, opts) => request("DELETE", `/integrations/${id}` + (opts && opts.decommission ? "?decommission=true" : "")),
    deletePreview: (id) => request("GET", `/integrations/${id}/delete-preview`),
    test:   (id, name) => trackedRequest("Testing " + (name || "integration"), "POST", `/integrations/${id}/test`),
    testFortigateSample:    (id)   => trackedRequest("Testing random FortiGate", "POST", `/integrations/${id}/test/fortigate-sample`),
    testFortigateSampleNew: (body) => trackedRequest("Testing random FortiGate", "POST", "/integrations/test/fortigate-sample", body),
    register:(id, b) => request("POST", `/integrations/${id}/register`, b),
    discover:(id, name) => trackedRequest("Discovering " + (name || "DHCP"), "POST", `/integrations/${id}/discover`),
    testNew:(body)   => trackedRequest("Testing connection", "POST", "/integrations/test", body),
    query:         (id, body) => request("POST", `/integrations/${id}/query`, body),
    fortigates:    (id) => request("GET", `/integrations/${id}/fortigates`),
    discoveries:   ()    => request("GET", "/integrations/discoveries"),
    healthSummary: ()    => request("GET", "/integrations/health-summary"),
    fmgActivity:   (id)  => request("GET", `/integrations/${id}/fmg-activity`),
    abortDiscover: (id)  => request("DELETE", `/integrations/${id}/discover`),
    interfaceAggregate:        (id, klass) => request("GET", `/integrations/${id}/interface-aggregate?class=${encodeURIComponent(klass)}`),
    interfaceAggregatePreview: (id, body)  => request("POST", `/integrations/${id}/interface-aggregate/preview`, body),
    interfaceAggregateApply:   (id, klass) => trackedRequest("Applying auto-monitor interfaces", "POST", `/integrations/${id}/interface-aggregate/apply`, { class: klass }),
    storageAggregate:          (id, klass) => request("GET", `/integrations/${id}/storage-aggregate?class=${encodeURIComponent(klass)}`),
    storageAggregatePreview:   (id, body)  => request("POST", `/integrations/${id}/storage-aggregate/preview`, body),
    storageAggregateApply:     (id, klass) => trackedRequest("Applying auto-monitor storage", "POST", `/integrations/${id}/storage-aggregate/apply`, { class: klass }),
    autoMonitorAssetsPreflight: (id, proposed) => request("POST", `/integrations/${id}/auto-monitor-assets/preflight`, { proposed: proposed }),
    llmRegenerateToken: (id) => request("POST", `/integrations/${id}/llm/regenerate-token`),
    // ArcGIS layers Polaris reads (business rule 188): body = { id?, config, … }.
    arcgisSearch:        (body)     => trackedRequest("Searching ArcGIS", "POST", "/integrations/arcgis/search", body),
    arcgisServiceLayers: (body)     => trackedRequest("Reading the service", "POST", "/integrations/arcgis/service-layers", body),
    arcgisReadLayer:     (body)     => trackedRequest("Reading the layer", "POST", "/integrations/arcgis/read-layer", body),
    arcgisLayerTypes:    (body)     => trackedRequest("Reading the types", "POST", "/integrations/arcgis/layer-types", body),
    llmProbeTools:      (body) => trackedRequest("Checking tool calling", "POST", "/integrations/llm/probe-tools", body),
    // Generic API Preview tab: the first page, mapped (nothing is written).
    genericApiPreview:  (body) => trackedRequest("Reading the first page", "POST", "/integrations/generic-api/preview", body),
    llmCheckTools:      (id)   => trackedRequest("Checking tool calling", "POST", `/integrations/${id}/llm/check-tools`),
  },
  // The floating AI assistant (public/js/assistant.js, business rule 95). The
  // streamed ask (POST /conversations/:id/messages) is NOT here: request()
  // reads a whole JSON body, so assistant.js drives that one with fetch +
  // _csrfHeaders and reads the event stream itself.
  assistant: {
    status:            ()          => request("GET", "/assistant/status"),
    listConversations: ()          => request("GET", "/assistant/conversations"),
    createConversation:(title)     => request("POST", "/assistant/conversations", title ? { title: title } : {}),
    getConversation:   (id)        => request("GET", `/assistant/conversations/${id}`),
    renameConversation:(id, title) => request("PATCH", `/assistant/conversations/${id}`, { title: title }),
    deleteConversation:(id)        => request("DELETE", `/assistant/conversations/${id}`),
    clearConversation: (id)        => request("DELETE", `/assistant/conversations/${id}/messages`),
    stopTurn:          (id)        => request("POST", `/assistant/conversations/${id}/stop`),
    updateSettings:    (body)      => request("PUT", "/assistant/settings", body),
    setPreferences:    (body)      => request("PUT", "/assistant/preferences", body),
    listMemory:        ()          => request("GET", "/assistant/memory"),
    addMemory:         (text)      => request("POST", "/assistant/memory", { text: text }),
    deleteMemory:      (id)        => request("DELETE", `/assistant/memory/${id}`),
    clearMemory:       ()          => request("DELETE", "/assistant/memory"),
  },
  monitorSettings: {
    // Manual tier — settings for orphan/non-integration-discovered assets.
    getManual:           ()     => request("GET",  "/monitor-settings/manual"),
    setManual:           (body) => request("PUT",  "/monitor-settings/manual", body),
    // Integration tier — settings stored in Integration.config.monitorSettings.
    getIntegration:      (id)   => request("GET",  `/monitor-settings/integration/${id}`),
    setIntegration:      (id, body) => request("PUT", `/monitor-settings/integration/${id}`, body),
    // Class overrides — (assetType + integration) tuple. integrationId may be
    // null (URL sentinel "null") to scope to the manual tier.
    listClassOverrides:  (params) => {
      var qs = [];
      if (params && Object.prototype.hasOwnProperty.call(params, "integrationId")) {
        qs.push("integrationId=" + encodeURIComponent(params.integrationId === null ? "null" : params.integrationId));
      }
      if (params && params.assetType) qs.push("assetType=" + encodeURIComponent(params.assetType));
      return request("GET", "/monitor-settings/class-overrides" + (qs.length ? "?" + qs.join("&") : ""));
    },
    createClassOverride: (body) => request("POST",   "/monitor-settings/class-overrides", body),
    updateClassOverride: (id, body) => request("PUT", `/monitor-settings/class-overrides/${id}`, body),
    deleteClassOverride: (id)   => request("DELETE", `/monitor-settings/class-overrides/${id}`),
    // Reverse lookup: assets with per-asset overrides under (integrationId, assetType).
    assetOverrides:      (params) => {
      var qs = [];
      if (params && Object.prototype.hasOwnProperty.call(params, "integrationId")) {
        qs.push("integrationId=" + encodeURIComponent(params.integrationId === null ? "null" : params.integrationId));
      }
      if (params && params.assetType) qs.push("assetType=" + encodeURIComponent(params.assetType));
      return request("GET", "/monitor-settings/asset-overrides" + (qs.length ? "?" + qs.join("&") : ""));
    },
  },
  logFlagRules: {
    list:   ()        => request("GET", "/log-flag-rules"),
    create: (body)    => request("POST", "/log-flag-rules", body),
    update: (id, body) => request("PUT", `/log-flag-rules/${id}`, body),
    remove: (id)      => request("DELETE", `/log-flag-rules/${id}`),
  },
  conflicts: {
    list:   (params) => request("GET", "/conflicts" + toQuery(params)),
    count:  ()       => request("GET", "/conflicts/count"),
    setScope: (scope) => request("PUT", "/conflicts/scope", { scope: scope }),
    // Re-run the conflict sweeps now (the Alerts panel's Refresh) → { closed, raised, failed, checkedAt }
    recheck: ()      => request("POST", "/conflicts/recheck"),
    accept: (id)     => request("POST", `/conflicts/${id}/accept`),
    reject: (id)     => request("POST", `/conflicts/${id}/reject`),
    merge:  (id, body) => request("POST", `/conflicts/${id}/merge`, body),
    // duplicate-IP conflicts only — body { assetId, ipAddress }
    reassignIp: (id, body) => request("POST", `/conflicts/${id}/reassign-ip`, body),
    clearIp: (id, body) => request("POST", `/conflicts/${id}/clear-ip`, body),
    // duplicate-reservation conflicts only (business rule 139)
    keepReservation: (id, body) => request("POST", `/conflicts/${id}/keep-reservation`, body),
    releaseReservation: (id, body) => request("POST", `/conflicts/${id}/release-reservation`, body),
    // subnet chassis-replacement conflicts only (business rule 41)
    chassisDiff: (id) => request("GET", `/conflicts/${id}/chassis-diff`),
    migrateReservations: (id, body) => request("POST", `/conflicts/${id}/migrate-reservations`, body),
    // one whole FortiGate swap (rule 41(a)) — body { oldSerial, newSerial, mergeOldAsset? }
    adoptChassisSwap: (body) => request("POST", "/conflicts/chassis-swap/adopt", body),
    rejectChassisSwap: (body) => request("POST", "/conflicts/chassis-swap/reject", body),
  },
  events: {
    list: (params) => request("GET", "/events" + toQuery(params)),
    resourceTypes: () => request("GET", "/events/resource-types"),
    getArchiveSettings: () => request("GET", "/events/archive-settings"),
    updateArchiveSettings: (body) => request("PUT", "/events/archive-settings", body),
    forgetArchiveHostKey: () => request("POST", "/events/archive-forget-host-key"),
    testArchiveConnection: (body) => trackedRequest("Testing archive connection", "POST", "/events/archive-test", body),
    getSyslogSettings: () => request("GET", "/events/syslog-settings"),
    updateSyslogSettings: (body) => request("PUT", "/events/syslog-settings", body),
    testSyslogConnection: (body) => trackedRequest("Testing syslog connection", "POST", "/events/syslog-test", body),
    getRetentionSettings: () => request("GET", "/events/retention-settings"),
    updateRetentionSettings: (body) => request("PUT", "/events/retention-settings", body),
    getAssetDecommissionSettings: () => request("GET", "/events/asset-decommission-settings"),
    updateAssetDecommissionSettings: (body) => request("PUT", "/events/asset-decommission-settings", body),
  },
  alerts: {
    list:        (params) => request("GET", "/alerts" + toQuery(params)),
    // One alert, for the acknowledge page an emailed / pushed Acknowledge
    // button lands on. 404 when the caller's region scope excludes it.
    get:         (id)     => request("GET", `/alerts/${encodeURIComponent(id)}`),
    // `source` is audit provenance only (the closed set the route accepts:
    // "ack_page" | "web_push_action"); omitted means the in-app surfaces.
    acknowledge: (ids, note, source) => request("POST", "/alerts/acknowledge", { ids, note, ...(source ? { source } : {}) }),
    clear:       (ids)    => request("POST", "/alerts/clear", { ids }),
  },
  push: {
    key:         ()       => request("GET", "/push-subscriptions/key"),
    subscribe:   (sub)    => request("POST", "/push-subscriptions", sub),
    unsubscribe: (endpoint) => request("DELETE", "/push-subscriptions", { endpoint }),
    // How THIS account wants to be alerted: "email" | "push" | "any". Stored
    // server-side rather than per browser, so a sign-in on a new device knows
    // to enroll (or un-enroll) itself without being told again.
    preference:     ()     => request("GET", "/me/notification-preference"),
    setPreference:  (preference) => request("PUT", "/me/notification-preference", { preference }),
  },
  // The Events page's Calendar tab (operationsCalendarService): maintenance
  // windows, reboots and firmware upgrades over a LOCAL day range; every time
  // comes back as a server-local wall-clock string, never an instant.
  calendar: {
    get: (from, to, opts) => request("GET", `/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` + (opts && opts.mine ? "&mine=1" : "")),
  },
  maintenanceSchedules: {
    // target: "assets" | "pathChecks" narrows the list to one kind (business
    // rule 135); omitted = every schedule.
    list:    (target) => request("GET", "/maintenance-schedules" + (target ? `?target=${encodeURIComponent(target)}` : "")),
    // One path check's maintenance picture, and "End maintenance" on it.
    pathCheckInfo:    (checkId) => request("GET", `/maintenance-schedules/path-checks/${encodeURIComponent(checkId)}`),
    releasePathCheck: (checkId) => request("POST", `/maintenance-schedules/path-checks/${encodeURIComponent(checkId)}/release`),
    // Calendar tab. from/to are LOCAL day strings ("YYYY-MM-DD") and the
    // occurrences come back as server-local wall-clock strings — never parse
    // them as instants (see listOccurrences).
    occurrences: (from, to) =>
      request("GET", `/maintenance-schedules/occurrences?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`),
    // The server's wall clock + zone. Every maintenance window is picked in
    // SERVER-local time, so the browser must prefill/validate/label from this
    // rather than from its own clock — see serverClockInfo.
    serverTime: () => request("GET", "/maintenance-schedules/server-time"),
    // The device-filter builder's vocabulary (DEVICE_FILTER minus status) +
    // value-picker options, at maintenanceManagement:read.
    filterSchema: () => request("GET", "/maintenance-schedules/filter-schema"),
    preview: (body)  => request("POST", "/maintenance-schedules/preview", body),
    create:  (body)  => request("POST", "/maintenance-schedules", body),
    update:  (id, b) => request("PUT", `/maintenance-schedules/${id}`, b),
    delete:  (id)    => request("DELETE", `/maintenance-schedules/${id}`),
    // Drop one device from a schedule's explicit target list (asset edit modal
    // → Maintenance). Deletes the schedule when that device was its last
    // target; refuses when the device is matched by the schedule's filter.
    removeAsset: (id, assetId) =>
      request("DELETE", `/maintenance-schedules/${id}/assets/${encodeURIComponent(assetId)}`),
  },
  automations: {
    list:    ()        => request("GET", "/automations"),
    schema:  ()        => request("GET", "/automations/schema"),
    recipientUsers: () => request("GET", "/automations/recipient-users"),
    scopeOptions: ()   => request("GET", "/automations/scope-options"),
    // {metric, dimension, scope} → the values the draft's own devices report
    // (sensor classes, interfaces, mounts …) for the builder's dimension picker.
    dimensionValues: (body) => request("POST", "/automations/dimension-values", body),
    // {metric, scope} → how often those devices take that reading
    // ({stream, mode, min, max, timeoutMs, assetCount}). The wizard counts its
    // hold + window fields in polls and converts through this.
    pollCadence: (body) => request("POST", "/automations/poll-cadence", body),
    preview: (body)    => request("POST", "/automations/preview", body),
    // {rule, assetId?} → the In-app Alert example for one of the draft's devices
    // ({candidates, asset, message, values}) — the actions step's example line.
    messageExample: (body) => request("POST", "/automations/message-example", body),
    // Fires ONE action of a draft for real (creates a test-flagged alert and
    // dispatches immediately) — the wizard's Summary-step test buttons.
    testDelivery: (body) => request("POST", "/automations/test-delivery", body),
    create:  (body)    => request("POST", "/automations", body),
    update:  (id, b)   => request("PUT", `/automations/${id}`, b),
    delete:  (id)      => request("DELETE", `/automations/${id}`),
    // How many devices deleting/disabling this automation would leave with NO
    // down detection at all — the delete/disable confirmation reads it.
    removalImpact: (id) => request("GET", `/automations/${id}/removal-impact`),
    // The global capacity alert hold (business rule 105): how long a capacity
    // severity change must hold before it is written as a capacity.* Event.
    // GET also returns the recorded severity and any change being waited out.
    capacityAlertHold: () => request("GET", "/automations/capacity-alert-hold"),
    setCapacityAlertHold: (minutes) => request("PUT", "/automations/capacity-alert-hold", { minutes: minutes }),
  },
  // Alert groups (business rule 75) — a named set of automations whose alerts
  // about one device fold into one alert, with the group owning delivery.
  // Mounted ABOVE /automations server-side, like scripts, so the literal path
  // is never captured as a rule id.
  alertGroups: {
    list:     ()      => request("GET", "/automations/groups"),
    get:      (id)    => request("GET", `/automations/groups/${id}`),
    /** Every automation, each marked selectable or carrying the reason it
     *  cannot join — the member picker shows the refusals rather than hiding
     *  the rows. */
    joinable: (groupId, foldBy) => {
      const q = new URLSearchParams();
      if (groupId) q.set("groupId", groupId);
      if (foldBy) q.set("foldBy", foldBy);
      const qs = q.toString();
      return request("GET", "/automations/groups/joinable" + (qs ? `?${qs}` : ""));
    },
    create:   (body)  => request("POST", "/automations/groups", body),
    update:   (id, b) => request("PUT", `/automations/groups/${id}`, b),
    delete:   (id)    => request("DELETE", `/automations/groups/${id}`),
    /** A copy with every setting and no automations (one group each). */
    clone:    (id, name) => request("POST", `/automations/groups/${id}/clone`, { name }),
    /** What deleting it would change — live alerts, members, and which members
     *  would go SILENT because the group was doing the telling. */
    removalImpact: (id) => request("GET", `/automations/groups/${id}/removal-impact`),
  },
  // Global quiet times (business rule 92) — Automations → Settings. Mounted
  // ABOVE /automations server-side like groups and scripts.
  quietTimes: {
    list:      ()      => request("GET", "/automations/quiet-times"),
    get:       (id)    => request("GET", `/automations/quiet-times/${id}`),
    /** Recent summary runs across every source — the Settings tab's list. */
    summaries: (limit) => request("GET", "/automations/quiet-times/summaries" + (limit ? `?limit=${encodeURIComponent(limit)}` : "")),
    /** One summary in full: covered alerts, what was listed, every recipient. */
    summary:   (id)    => request("GET", `/automations/quiet-times/summaries/${id}`),
    /** The email one recipient of a summary got — their own filtered copy. */
    summaryEmail: (id, address) => request("GET", `/automations/quiet-times/summaries/${id}/email?address=${encodeURIComponent(address)}`),
    /** Send a failed summary again to every recipient not yet reached. */
    resendSummary: (id) => request("POST", `/automations/quiet-times/summaries/${id}/resend`, {}),
    create:    (body)  => request("POST", "/automations/quiet-times", body),
    update:    (id, b) => request("PUT", `/automations/quiet-times/${id}`, b),
    delete:    (id)    => request("DELETE", `/automations/quiet-times/${id}`),
  },
  automationScripts: {
    list:    ()      => request("GET", "/automations/scripts"),
    get:     (id)    => request("GET", `/automations/scripts/${id}`),
    create:  (body)  => request("POST", "/automations/scripts", body),
    update:  (id, b) => request("PUT", `/automations/scripts/${id}`, b),
    delete:  (id)    => request("DELETE", `/automations/scripts/${id}`),
    testRun: (id, b) => request("POST", `/automations/scripts/${id}/test-run`, b || {}),
    runs:    (params)=> request("GET", "/automations/scripts/runs" + toQuery(params)),
    run:     (id)    => request("GET", `/automations/scripts/runs/${id}`),
  },
  // Agent-run path checks (Path Monitor page (/path-monitor.html)). Gated by the
  // pathChecks function key.
  pathChecks: {
    list:           ()      => request("GET", "/path-checks"),
    get:            (id)    => request("GET", `/path-checks/${id}`),
    create:         (body)  => request("POST", "/path-checks", body),
    update:         (id, b) => request("PUT", `/path-checks/${id}`, b),
    delete:         (id)    => request("DELETE", `/path-checks/${id}`),
    setEnabled:     (id, enabled) => request("POST", `/path-checks/${id}/enabled`, { enabled: !!enabled }),
    filterSchema:   ()      => request("GET", "/path-checks/filter-schema"),
    previewSources: (body)  => request("POST", "/path-checks/preview-sources", body || {}),
    // Run a DRAFT once from the Polaris server (the wizard's Test button).
    test:           (body)  => request("POST", "/path-checks/test", body || {}),
    results:        (id)    => request("GET", `/path-checks/${id}/results`),
    // The Polaris server's own source — the /assets/:id/path-check-* trio's
    // twin, in the same shapes, so the Paths renderer draws either.
    server:         (id)    => request("GET", `/path-checks/${id}/server`),
    serverHistory:  (id, opts) => request("GET", `/path-checks/${id}/server/history?` + _pathRangeQs(opts, [])),
    serverTraceroutes: (id, limit) => request("GET", `/path-checks/${id}/server/traceroutes?limit=` + (limit || 10)),
  },
  contacts: {
    // Paginated + server-side searched. `params` = { q, limit, offset }; the
    // response carries { contacts, total, limit, offset }. Callers must read
    // `total` rather than `contacts.length` to know how many matched.
    list:    (params) => request("GET", "/contacts" + toQuery(params || {})),
    get:     (id)    => request("GET", `/contacts/${id}`),
    // Unified recipient typeahead: Polaris users ∪ address-book contacts.
    // `directory` additionally queries the opted-in AD/Entra integrations
    // (live lookup, nothing persisted).
    search:  (q, directory) => request("GET", "/contacts/search" + toQuery({ q, directory: directory ? 1 : undefined })),
    preview: (body)  => request("POST", "/contacts/preview", body),
    // Vocabulary + value suggestions for the device-filter condition tree. Its
    // own route because /automations/schema + /scope-options are gated
    // automationManagement:read, which browsing the address book must not need.
    filterSchema: () => request("GET", "/contacts/filter-schema"),
    create:  (body)  => request("POST", "/contacts", body),
    update:  (id, b) => request("PUT", `/contacts/${id}`, b),
    // Take ownership of a directory-synced row: it stops being updated or
    // removed by the sync, and survives the person leaving the directory.
    adopt:   (id)    => request("POST", `/contacts/${id}/adopt`),
    delete:  (id)    => request("DELETE", `/contacts/${id}`),
  },
  // Network Discovery — saved active scans of operator-supplied IP ranges
  // ("+ Add Asset(s)" → Discovery on the Assets page). Every path is behind a
  // networkScan read-level floor; `adopt` additionally needs assets write, so a
  // caller may legitimately reach `run` and 403 on `adopt`.
  networkScans: {
    list:           ()          => request("GET",    "/network-scans"),
    get:            (id)        => request("GET",    `/network-scans/${id}`),
    create:         (body)      => request("POST",   "/network-scans", body),
    update:         (id, body)  => request("PUT",    `/network-scans/${id}`, body),
    delete:         (id)        => request("DELETE", `/network-scans/${id}`),
    // 202 + the run row; the wizard then polls `run` until it goes terminal.
    run:            (id)        => request("POST",   `/network-scans/${id}/run`, {}),
    cancelRun:      (runId)     => request("POST",   `/network-scans/runs/${runId}/cancel`, {}),
    getRun:         (runId)     => request("GET",    `/network-scans/runs/${runId}`),
    adopt:          (runId, b)  => request("POST",   `/network-scans/runs/${runId}/adopt`, b),
    // Pure IP math server-side (plus a known-address count) — no packets, so
    // it is safe to call on every keystroke behind the usual debounce.
    previewTargets: (body)      => request("POST",   "/network-scans/preview-targets", body),
  },
  deliveryChannels: {
    list:        ()       => request("GET",    "/delivery-channels"),
    get:         (id)     => request("GET",    `/delivery-channels/${id}`),
    create:      (body)   => request("POST",   "/delivery-channels", body),
    update:      (id, b)  => request("PUT",    `/delivery-channels/${id}`, b),
    delete:      (id)     => request("DELETE", `/delivery-channels/${id}`),
    test:        (id, b)  => request("POST",   `/delivery-channels/${id}/test`, b || {}),
    generateVapid:(id)    => request("POST",   `/delivery-channels/${id}/generate-vapid`),
    // Web Push is a single on/off capability, not a destination to configure.
    getWebPush:  ()       => request("GET",    "/delivery-channels/web-push"),
    setWebPush:  (enabled) => request("PUT",   "/delivery-channels/web-push", { enabled }),
    // Sends to the CALLER's own enrolled devices only.
    testWebPush: ()       => request("POST",  "/delivery-channels/web-push/test"),
  },
  serverSettings: {
    // Polaris Agent — Build button + inventory on Maintenance tab.
    agentInventory:    ()        => request("GET",    "/server-settings/agents/inventory"),
    agentBuildStart:   ()        => request("POST",   "/server-settings/agents/build"),
    // Firmware repository — the Repository tab (business rule 87). The tree
    // is one read; images are filed under a model node; a binding names the
    // device-admin login at a manufacturer, device-type or model scope.
    getFirmwareTree:      ()     => request("GET",    "/server-settings/firmware/tree"),
    listFirmwareNodeAssets: (params) => request("GET", "/server-settings/firmware/assets" + toQuery(params)),
    uploadFirmwareImage:  (file, fields, onProgress) => {
      const formData = new FormData();
      // Text fields BEFORE the file so multer has the scoping fields when it
      // opens the stream.
      formData.append("manufacturer", fields.manufacturer);
      formData.append("assetType", fields.assetType);
      formData.append("model", fields.model);
      if (fields.notes) formData.append("notes", fields.notes);
      formData.append("file", file);
      return _uploadWithProgress("/server-settings/firmware/images", formData, onProgress);
    },
    deleteFirmwareImage:  (id)   => request("DELETE", `/server-settings/firmware/images/${encodeURIComponent(id)}`),
    // An <a href download> target, not a fetch: the browser streams it to disk.
    downloadFirmwareImageUrl: (id) => API_BASE + "/server-settings/firmware/images/" + encodeURIComponent(id) + "/download",
    promoteFirmwareImage: (id)   => request("POST",  `/server-settings/firmware/images/${encodeURIComponent(id)}/make-primary`),
    purgeFirmwareModel:   (body) => request("POST",   "/server-settings/firmware/models/purge", body),
    setFirmwareBinding:   (body) => request("PUT",    "/server-settings/firmware/bindings", body),
    listFirmwareRuns:     (params) => request("GET",  "/server-settings/firmware/runs" + toQuery(params)),
    getFirmwareRun:       (id)   => request("GET",    `/server-settings/firmware/runs/${encodeURIComponent(id)}`),
    agentBuildCurrent: ()        => request("GET",    "/server-settings/agents/build/current"),
    agentBuildStatus:  (id)      => request("GET",    `/server-settings/agents/build/${id}`),
    agentBuildCancel:  (id)      => request("DELETE", `/server-settings/agents/build/${id}`),
    agentPrune:        ()        => request("POST",   "/server-settings/agents/prune"),
    agentAutoBuildSettingGet:   () => request("GET",    "/server-settings/agents/auto-build-setting"),
    agentAutoBuildSettingSet:   (b)=> request("PUT",    "/server-settings/agents/auto-build-setting", { enabled: !!b }),
    agentAutoUpgradeSettingGet: () => request("GET",    "/server-settings/agents/auto-upgrade-setting"),
    agentAutoUpgradeSettingSet: (b)=> request("PUT",    "/server-settings/agents/auto-upgrade-setting", { enabled: !!b }),
    agentInstalledSummary:      () => request("GET",    "/server-settings/agents/installed-summary"),
    agentInstalledList:         () => request("GET",    "/server-settings/agents/installed"),
    agentUpgradeAll:            () => request("POST",   "/server-settings/agents/upgrade-all"),
    agentServerUrlGet:        () => request("GET",    "/server-settings/agents/server-url"),
    agentServerUrlSet:        (url) => request("PUT", "/server-settings/agents/server-url", { url }),
    agentCertPinsSummary:     () => request("GET",    "/server-settings/agents/cert-pins/summary"),
    agentCertPinBulkAdd:      (pin) => request("POST", "/server-settings/agents/cert-pins/bulk-add", { pin }),
    agentCertPinBulkRemove:   (pin) => request("POST", "/server-settings/agents/cert-pins/bulk-remove", { pin }),
    // Windows SSH deployment card (Integrations → Polaris Agent). Routes live
    // under /server-settings/agents/* like the agent-build card's, even though
    // the UI renders on the Integrations page.
    agentWindowsSshGet:       () => request("GET",  "/server-settings/agents/windows-ssh"),
    agentWindowsSshSave:      (cfg) => request("PUT", "/server-settings/agents/windows-ssh", cfg),
    agentWindowsSshGenerate:  () => request("POST", "/server-settings/agents/windows-ssh/generate"),
    agentWindowsSshScript:    (kind, platform) =>
      request("GET", "/server-settings/agents/windows-ssh/script?kind=" + encodeURIComponent(kind || "remediation") +
        "&platform=" + encodeURIComponent(platform || "windows")),
    // Script publishing. The publish call is tracked (it reaches a customer
    // tenant over the network and can take a few seconds) so it shows in the
    // cancellable-query tray like the other slow outbound operations.
    scriptPublishTargets:     () => request("GET", "/server-settings/agents/script-publish/targets"),
    scriptPublishIntune:      (integrationId) =>
      trackedRequest("Publishing to Intune", "POST", "/server-settings/agents/script-publish/intune", { integrationId }),
    // Arc: listing is read-only; arcRun EXECUTES the script on the named
    // machines, which is why it takes an explicit id list and never a filter.
    arcMachines:              (integrationId) =>
      trackedRequest("Listing Arc machines", "GET",
        "/server-settings/agents/script-publish/arc/machines?integrationId=" + encodeURIComponent(integrationId)),
    // installAgent: install the Polaris Agent on each machine once its script
    // succeeds (needs agentDeploy as well).
    arcRun:                   (integrationId, armIds, installAgent) =>
      trackedRequest("Running on Arc machines", "POST", "/server-settings/agents/script-publish/arc",
        { integrationId, armIds, installAgent: installAgent === true }),
    arcRunResult:             (integrationId, armId) =>
      request("GET", "/server-settings/agents/script-publish/arc/result?integrationId=" +
        encodeURIComponent(integrationId) + "&armId=" + encodeURIComponent(armId)),
    // Pinned SSH host keys (trust-on-first-use). Deleting one re-opens
    // first-use trust for that host — the recovery path after a rebuild.
    sshHostKeysList:          () => request("GET",    "/server-settings/agents/ssh-host-keys"),
    archivedHostPinsList:     () => request("GET",    "/server-settings/agents/archived-host-pins"),
    tlsCertPinsList:          () => request("GET",    "/server-settings/agents/tls-cert-pins"),
    tlsCertPinDelete:         (id) => request("DELETE", "/server-settings/agents/tls-cert-pins/" + encodeURIComponent(id)),
    // Rule 113(f): trust exactly the changed certificate the operator compared.
    tlsCertPinTrust:          (id, fingerprint) => request("POST", "/server-settings/agents/tls-cert-pins/" + encodeURIComponent(id) + "/trust", { fingerprint: fingerprint }),
    sshHostKeyDelete:         (id) => request("DELETE", "/server-settings/agents/ssh-host-keys/" + encodeURIComponent(id)),
    // Agent code signing (internal-CA PKCS#12) — masked secret config + dry-run test.
    agentSigningGet:          ()    => request("GET",  "/server-settings/agents/signing"),
    agentSigningSet:          (cfg) => request("PUT",  "/server-settings/agents/signing", cfg),
    agentSigningTest:         ()    => trackedRequest("Testing code signing", "POST", "/server-settings/agents/signing/test"),
    // The .pfx and its password travel together: installKeystore validates
    // before promoting, so a wrong password fails the upload instead of
    // replacing a working keystore with one that breaks the next build.
    agentSigningUploadKeystore: (file, password) =>
      uploadFileFields("/server-settings/agents/signing/keystore", file, { password: password }),
    agentSigningDeleteKeystore: () => request("DELETE", "/server-settings/agents/signing/keystore"),
    getTimezone:    ()     => request("GET", "/server-settings/timezone"),
    updateTimezone: (body) => request("PUT", "/server-settings/timezone", body),
    listCerts:   ()       => request("GET", "/server-settings/certificates"),
    uploadCert:  (category, file) => uploadFile("/server-settings/certificates", category, file),
    deleteCert:  (id)     => request("DELETE", `/server-settings/certificates/${id}`),
    getHttps:    ()       => request("GET", "/server-settings/https"),
    // Dash wallboard (unauthenticated read-only /dash surface) toggle + IP scope.
    dashGet:              ()      => request("GET",  "/server-settings/dash"),
    dashPut:              (body)  => request("PUT",  "/server-settings/dash", body),
    // IPv6 switch (rule 128): set at install from the host, then { enabled } toggles it.
    ipv6Get:              ()      => request("GET",  "/server-settings/ipv6"),
    ipv6Put:              (body)  => request("PUT",  "/server-settings/ipv6", body),
    // Whether every reboot must say why (business rule 115(d)).
    // The theme an account that never chose one paints with (business rule 216).
    defaultThemeGet:      ()      => request("GET",  "/server-settings/default-theme"),
    defaultThemePut:      (theme) => request("PUT",  "/server-settings/default-theme", { theme: theme }),
    satelliteGet:         ()      => request("GET",  "/server-settings/satellite"),
    satellitePut:         (body)  => request("PUT",  "/server-settings/satellite", body),
    satelliteTest:        (body)  => request("POST", "/server-settings/satellite/test", body),
    // Local login source-IP restriction (login form + password endpoints).
    // The GET also reports the caller's IP as Polaris resolves it, which is
    // what reveals a trust-proxy misconfiguration before the scope is trusted.
    loginAccessGet:       ()      => request("GET",  "/server-settings/login-access"),
    loginAccessPut:       (body)  => request("PUT",  "/server-settings/login-access", body),
    // API documentation (/api) source-IP scope. GET also reports the caller's
    // resolved IP (trust-proxy visibility, same as login-access); PUT answers
    // { apiDocs, callerAllowed, nginx } — warn on callerAllowed false.
    apiDocsGet:           ()      => request("GET",  "/server-settings/api-docs"),
    apiDocsPut:           (body)  => request("PUT",  "/server-settings/api-docs", body),
    // nginx GUI (proxy mode is now the only mode). Six controls + cert rotation.
    proxyGet:             ()      => request("GET",  "/server-settings/proxy"),
    proxyPut:             (body)  => request("PUT",  "/server-settings/proxy", body),
    proxyApply:           (body)  => request("POST", "/server-settings/proxy/apply", body),
    proxyAdoptManagedMode:()      => request("POST", "/server-settings/proxy/adopt-managed-mode"),
    proxyCertPreflight:   (certFile, keyFile) => {
      var formData = new FormData();
      formData.append("cert", certFile);
      formData.append("key", keyFile);
      return fetch(API_BASE + "/server-settings/proxy/cert/preflight", {
        method: "POST",
        headers: _csrfHeaders(),
        body: formData,
      }).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        return _readResponseBody(res, "Cert preflight failed");
      });
    },
    proxyCertRotate:      (body)  => request("POST", "/server-settings/proxy/cert/rotate", body),
    // Automatic certificate renewal (business rule 222): status + settings,
    // an ACME dry run (unsaved settings merged over the saved ones), Renew
    // now (202, ordered on the next tick) and a folder re-scan.
    certRenewalGet:       ()      => request("GET",  "/server-settings/proxy/cert-renewal"),
    certRenewalPut:       (body)  => request("PUT",  "/server-settings/proxy/cert-renewal", body),
    certRenewalTest:      (body)  => request("POST", "/server-settings/proxy/cert-renewal/test", body),
    certRenewalRenewNow:  ()      => request("POST", "/server-settings/proxy/cert-renewal/renew-now"),
    certRenewalCheckNow:  ()      => request("POST", "/server-settings/proxy/cert-renewal/check-now"),
    getDatabase: ()       => request("GET", "/server-settings/database"),
    backupDatabase: (password) => {
      var opts = { method: "POST", headers: _csrfHeaders({ "Content-Type": "application/json" }) };
      if (password) opts.body = JSON.stringify({ password: password });
      return fetch(API_BASE + "/server-settings/database/backup", opts).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        if (!res.ok) return _readResponseBody(res, "Backup failed");
        var filename = "polaris-backup.gz";
        var cd = res.headers.get("Content-Disposition");
        if (cd) { var m = cd.match(/filename="?([^"]+)"?/); if (m) filename = m[1]; }
        return res.blob().then(function (blob) { return { blob: blob, filename: filename }; });
      });
    },
    restoreDatabase: (file, password) => {
      var formData = new FormData();
      formData.append("file", file);
      if (password) formData.append("password", password);
      return fetch(API_BASE + "/server-settings/database/restore", { method: "POST", headers: _csrfHeaders(), body: formData }).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        return _readResponseBody(res, "Restore failed");
      });
    },
    listBackups: () => request("GET", "/server-settings/database/backups"),
    backupTooling: () => request("GET", "/server-settings/database/backup-tooling"),
    // Scheduled backups. The GET returns the passphrase masked; echoing the mask
    // back on save means "keep the stored value".
    getBackupSchedule:  () => request("GET", "/server-settings/database/backup-schedule"),
    saveBackupSchedule: (body) => request("PUT", "/server-settings/database/backup-schedule", body),
    deleteBackup: (id) => request("DELETE", `/server-settings/database/backups/${id}`),
    downloadBackup: (id) => {
      return fetch(API_BASE + "/server-settings/database/backups/" + id + "/download").then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        if (!res.ok) return _readResponseBody(res, "Download failed");
        var filename = "backup.gz";
        var cd = res.headers.get("Content-Disposition");
        if (cd) { var m = cd.match(/filename="?([^"]+)"?/); if (m) filename = m[1]; }
        return res.blob().then(function (blob) { return { blob: blob, filename: filename }; });
      });
    },
    listTags:    ()       => request("GET", "/server-settings/tags"),
    // The picker-shaped catalogue (name/category/colour + the enforce flag).
    // Mounted above the serverSettingsSystem floor that listTags sits behind,
    // so every role that can tag something can read the tag list.
    tagCatalog:  ()       => request("GET", "/server-settings/tags/catalog"),
    createTag:   (body)   => request("POST", "/server-settings/tags", body),
    updateTag:   (id, body) => request("PUT", `/server-settings/tags/${id}`, body),
    deleteTag:   (id)     => request("DELETE", `/server-settings/tags/${id}`),
    getTagSettings: ()    => request("GET", "/server-settings/tags/settings"),
    updateTagSettings: (body) => request("PUT", "/server-settings/tags/settings", body),
    previewTagCriteria: (body) => request("POST", "/server-settings/tags/preview-criteria", body),
    tagFilterSchema: ()   => request("GET", "/server-settings/tags/filter-schema"),
    getBranding:  ()       => request("GET", "/server-settings/branding"),
    updateBranding: (body) => request("PUT", "/server-settings/branding", body),
    uploadLogo: (file) => {
      const formData = new FormData();
      formData.append("file", file);
      return fetch(API_BASE + "/server-settings/branding/logo", {
        method: "POST",
        headers: _csrfHeaders(),
        body: formData,
      }).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        return _readResponseBody(res, "Upload failed");
      });
    },
    deleteLogo: () => request("DELETE", "/server-settings/branding/logo"),
    getDns:      ()       => request("GET", "/server-settings/dns"),
    updateDns:   (body)   => request("PUT", "/server-settings/dns", body),
    testDns:     (body)   => trackedRequest("Testing DNS", "POST", "/server-settings/dns/test", body),
    getOui:         ()       => request("GET", "/server-settings/oui"),
    refreshOui:     ()       => trackedRequest("Refreshing OUI database", "POST", "/server-settings/oui/refresh"),
    lookupOui:      (pfx)    => request("GET", `/server-settings/oui/lookup/${encodeURIComponent(pfx)}`),
    getOuiOverrides:()       => request("GET", "/server-settings/oui/overrides"),
    addOuiOverride: (body)   => request("POST", "/server-settings/oui/overrides", body),
    deleteOuiOverride:(pfx)  => request("DELETE", `/server-settings/oui/overrides/${encodeURIComponent(pfx)}`),
    getPlaceholderMac:()     => request("GET", "/server-settings/reservation-mac"),
    setPlaceholderMac:(body) => request("PUT", "/server-settings/reservation-mac", body),
    listMibs: (params) => request("GET", "/server-settings/mibs" + toQuery(params)),
    getMibFacets: () => request("GET", "/server-settings/mibs/facets"),
    uploadMib: (file, fields) => {
      const formData = new FormData();
      formData.append("file", file);
      if (fields) {
        if (fields.manufacturer) formData.append("manufacturer", fields.manufacturer);
        if (fields.model) formData.append("model", fields.model);
        if (fields.notes) formData.append("notes", fields.notes);
      }
      return fetch(API_BASE + "/server-settings/mibs", {
        method: "POST",
        headers: _csrfHeaders(),
        body: formData,
      }).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        return _readResponseBody(res, "MIB upload failed");
      });
    },
    deleteMib: (id) => request("DELETE", `/server-settings/mibs/${id}`),
    downloadMibUrl: (id) => API_BASE + "/server-settings/mibs/" + encodeURIComponent(id) + "/download",
    // MIB Browse modal — structured object tree for one MIB. Result is a
    // ParsedMibStructured shape: moduleName, imports[], symbols[], tables[].
    getMibStructure: (id) => request("GET", `/server-settings/mibs/${id}/structure`),
    // MIB-aware walk — body { assetId, credentialId, objectName, maxRows? }
    // Returns either { kind: "scalars", entries: [...] } or
    // { kind: "table", table: { columns, rows: [{ index, cells }] }, ... }.
    walkMib: (id, body, signal) => request("POST", `/server-settings/mibs/${id}/walk`, body, signal),
    // Bundled standard MIBs (RFC/IEEE). `key` is the std:* dropdown id; the
    // route strips the `std:` prefix server-side and looks up the parsed
    // structure or runs the MIB-aware walk against the asset. Same response
    // shapes as the uploaded variants above.
    getStdMibStructure: (key) => {
      var k = key && key.indexOf("std:") === 0 ? key.slice(4) : key;
      return request("GET", "/server-settings/mibs/std/" + encodeURIComponent(k) + "/structure");
    },
    walkStdMib: (key, body, signal) => {
      var k = key && key.indexOf("std:") === 0 ? key.slice(4) : key;
      return request("POST", "/server-settings/mibs/std/" + encodeURIComponent(k) + "/walk", body, signal);
    },
    listManufacturerAliases:   ()      => request("GET",    "/manufacturer-aliases"),
    createManufacturerAlias:   (body)  => request("POST",   "/manufacturer-aliases", body),
    updateManufacturerAlias:   (id, b) => request("PUT",    `/manufacturer-aliases/${encodeURIComponent(id)}`, b),
    deleteManufacturerAlias:   (id)    => request("DELETE", `/manufacturer-aliases/${encodeURIComponent(id)}`),
    // Editable Manufacturer Profile (Slice 6). Reads = admin or assets-admin;
    // writes admin-only. The monitoring path doesn't consume these rows yet
    // — the resolver swap lands in a follow-up.
    listManufacturerProfiles:    ()      => request("GET",    "/server-settings/manufacturer-profiles"),
    // Typeahead for the add box — asset manufacturers + alias/OUI-override
    // canonicals, minus the ones that already have a profile.
    listManufacturerSuggestions: ()      => request("GET",    "/server-settings/manufacturer-profiles/suggestions"),
    // Manufacturers of SNMP-answering assets with no profile (business rule 172).
    listUnprofiledManufacturers: ()      => request("GET",    "/server-settings/manufacturer-profiles/unprofiled"),
    getManufacturerProfile:      (id)    => request("GET",    `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}`),
    createManufacturerProfile:   (body)  => request("POST",   "/server-settings/manufacturer-profiles", body),
    updateManufacturerProfile:   (id, body) => request("PUT", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}`, body),
    deleteManufacturerProfile:   (id)    => request("DELETE", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}`),
    updateProfileMetric:         (id, metricKey, body) =>
      request("PUT", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/metrics/${encodeURIComponent(metricKey)}`, body),
    createProfileMetricOverride: (id, metricKey, body) =>
      request("POST", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/metrics/${encodeURIComponent(metricKey)}/overrides`, body),
    updateProfileMetricOverride: (id, metricKey, overrideId, body) =>
      request("PUT", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/metrics/${encodeURIComponent(metricKey)}/overrides/${encodeURIComponent(overrideId)}`, body),
    deleteProfileMetricOverride: (id, metricKey, overrideId) =>
      request("DELETE", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/metrics/${encodeURIComponent(metricKey)}/overrides/${encodeURIComponent(overrideId)}`),
    createProfileWidget:         (id, body) =>
      request("POST", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/widgets`, body),
    updateProfileWidget:         (id, widgetId, body) =>
      request("PUT", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/widgets/${encodeURIComponent(widgetId)}`, body),
    deleteProfileWidget:         (id, widgetId) =>
      request("DELETE", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/widgets/${encodeURIComponent(widgetId)}`),
    // The assets a widget applies to + which have it switched on (business
    // rule 130), and the bulk switch: body { enable?: [assetId], disable?: [...] }.
    listProfileWidgetAssets:     (id, widgetId) =>
      request("GET", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/widgets/${encodeURIComponent(widgetId)}/assets`),
    // View Code: the profile as JSON with row ids; PUT makes it match (full replace).
    getManufacturerProfileCode:  (id) =>
      request("GET", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/code`),
    saveManufacturerProfileCode: (id, file) =>
      request("PUT", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/code`, { file: file }),
    // Portable profile file: export, then preview + apply on import.
    exportManufacturerProfile:   (id) =>
      request("GET", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/export`),
    previewManufacturerProfileImport: (file) =>
      request("POST", "/server-settings/manufacturer-profiles/import/preview", { file: file }),
    applyManufacturerProfileImport:   (file, items) =>
      request("POST", "/server-settings/manufacturer-profiles/import", { file: file, items: items }),
    // The Manufacturer Profile tab's widget arrangement for a profile (null = default grid).
    setProfileWidgetLayout:      (id, layout) =>
      request("PUT", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/widget-layout`, { layout: layout }),
    setProfileWidgetAssets:      (id, widgetId, body) =>
      request("PUT", `/server-settings/manufacturer-profiles/${encodeURIComponent(id)}/widgets/${encodeURIComponent(widgetId)}/assets`, body),
    getPgTuning: () => request("GET", "/server-settings/pg-tuning"),
    getQueueMode: () => request("GET", "/server-settings/queue-mode"),
    setQueueMode: (mode) => request("POST", "/server-settings/queue-mode", { mode: mode }),
    getCapacityAdvisor: () => request("GET", "/server-settings/capacity-advisor"),
    getPlatformLifecycle: (refresh) => request("GET", "/server-settings/platform-lifecycle" + (refresh ? "?refresh=1" : "")),
    stageCapacityAdvisor: (keys) => request("POST", "/server-settings/capacity-advisor/stage", { keys: keys }),
    getSampleRetention: () => request("GET", "/server-settings/sample-retention"),
    setSampleRetention: (retention) => request("PUT", "/server-settings/sample-retention", retention),
    getAgentEventLog: () => request("GET", "/server-settings/agent-event-log"),
    setAgentEventLog: (config) => request("PUT", "/server-settings/agent-event-log", config),
    generateSecurityToken: (which) => request("POST", "/server-settings/security-tokens/generate", { which: which }),
    // abortFirmwareRuns: the operator chose "abort and continue" after a 409
    // `firmware-upgrade-running` (rule 138) — every live flash is aborted in
    // their name before the restart.
    restart: (abortFirmwareRuns) => request("POST", "/server-settings/restart", abortFirmwareRuns ? { abortFirmwareRuns: true } : undefined),
    checkForUpdates: () => request("GET", "/server-settings/updates/check"),
    cancelUpdateCheck: () => request("POST", "/server-settings/updates/check/cancel"),
    getUpdateStatus: () => request("GET", "/server-settings/updates/status"),
    // Auth-only, redacted { state, step } — the nav bar's update panel for
    // users who cannot read the full status above.
    getUpdateActivity: () => request("GET", "/server-settings/updates/activity"),
    // allowWithoutBackup: only sent when the operator ticked the confirmation in
    // the Apply Update modal. Absent/false means the server ABORTS the update if
    // the pre-update backup fails.
    // abortFirmwareRuns: as for restart above (rule 138).
    applyUpdate:     (password, allowWithoutBackup, abortFirmwareRuns) => {
      const body = {};
      if (password) body.password = password;
      if (allowWithoutBackup) body.allowWithoutBackup = true;
      if (abortFirmwareRuns) body.abortFirmwareRuns = true;
      return request("POST", "/server-settings/updates/apply", Object.keys(body).length ? body : undefined);
    },
    dismissUpdate:   () => request("POST", "/server-settings/updates/dismiss"),
    getUpdateHistory: (limit) => request("GET", "/server-settings/updates/history" + (limit ? "?limit=" + limit : "")),
    getUpdateRepo:   () => request("GET", "/server-settings/updates/repo"),
    getUpdateSettings: () => request("GET", "/server-settings/updates/settings"),
    setUpdateSettings: (body) => request("PUT", "/server-settings/updates/settings", body),
  },
  // High availability (Server Settings -> High Availability, docs/HA.md).
  // The node-facing half of this API (/ha/enroll) is deliberately NOT here:
  // it is called by a bootstrap script on another host, never by the browser.
  ha: {
    status:     ()      => request("GET",  "/ha/status"),
    // Separate from status because it runs socket probes and shell-outs on the
    // server; the tab polls status every few seconds and asks for advisories
    // only when the operator edits an address or opens the card.
    advisories: (body)  => request("POST", "/ha/advisories", body || {}),
    enable:     (body)  => request("POST", "/ha/enable", body),
    disable:    ()      => request("POST", "/ha/disable"),
    // Returns { script, filename } along with the enrollment id — the raw
    // token exists only in this response, so there is no later download.
    mintToken:  (role)  => request("POST", "/ha/tokens", { role: role }),
    approve:    (id)    => request("POST", "/ha/enrollments/" + encodeURIComponent(id) + "/approve"),
    reject:     (id)    => request("POST", "/ha/enrollments/" + encodeURIComponent(id) + "/reject"),
    teardownScript: ()  => request("GET",  "/ha/teardown-script"),
  },
  search: {
    // `filter` = the global search gear's { monitored: [...], status: [...] }
    // (each a list; omitted = no narrowing, [] = match no asset).
    query: (q, filter) => request("GET", `/search?q=${encodeURIComponent(q)}` +
      (filter && filter.monitored ? "&monitored=" + encodeURIComponent(filter.monitored.join(",")) : "") +
      (filter && filter.status ? "&status=" + encodeURIComponent(filter.status.join(",")) : "")),
  },
  map: {
    sites:    (regionNames) => request("GET", "/map/sites" + (regionNames && regionNames.length ? "?regionTags=" + encodeURIComponent(regionNames.slice().sort().join(",")) : "")),
    topology: (id)      => request("GET", `/map/sites/${id}/topology`).then(_rebaseIconUrls),
    topologySearch: (id, q) => request("GET", `/map/sites/${id}/topology/search?q=${encodeURIComponent(q)}`),
    saveTopologyLayout:   (id, view, positions) => request("PUT",    `/map/sites/${id}/topology/layout`, { view, positions }),
    deleteTopologyLayout: (id, view)            => request("DELETE", `/map/sites/${id}/topology/layout?view=${encodeURIComponent(view)}`),
    // Explicit Save — stamps the restore point "Reset to last save" restores.
    saveTopologyCheckpoint: (id, view, positions) => request("POST", `/map/sites/${id}/topology/layout/checkpoint`, { view, positions }),
    // Saved topology views (business rules 147-149).
    satellite:          ()                 => request("GET",    "/map/satellite"),
    // Leaflet's tile template — under the API base, so the /dash wallboard
    // fetches from its own listener (/dash/api/v1), not the signed-in API.
    satelliteTileUrl:   ()                 => `${API_BASE}/map/satellite/{z}/{x}/{y}`,
    assetRegionViews:   (assetId)          => request("GET",    `/map/assets/${assetId}/region-views`),
    // The site's region tree (rule 153).
    regions:            (id)               => request("GET",    `/map/sites/${id}/regions`),
    buildRegions:       (id)               => request("POST",   `/map/sites/${id}/regions/build`, {}),
    resolveRegions:     (id, descriptions) => request("POST",   `/map/sites/${id}/regions/resolve`, { descriptions: descriptions }),
    createRegion:       (id, body)         => request("POST",   `/map/sites/${id}/regions`, body),
    updateRegion:       (id, nodeId, body) => request("PUT",    `/map/sites/${id}/regions/${nodeId}`, body),
    mergeRegion:        (id, nodeId, into) => request("POST",   `/map/sites/${id}/regions/${nodeId}/merge`, { into: into }),
    deleteRegion:       (id, nodeId)       => request("DELETE", `/map/sites/${id}/regions/${nodeId}`),
    topologyViews:      (id)               => request("GET",    `/map/sites/${id}/topology/views`),
    createTopologyView: (id, body)         => request("POST",   `/map/sites/${id}/topology/views`, body),
    updateTopologyView: (id, viewId, body) => request("PUT",    `/map/sites/${id}/topology/views/${viewId}`, body),
    // ArcGIS layers, read only (rule 188): params = { bbox, zoom } or { ids }.
    arcgisLayers:       ()                 => request("GET",    `/map/arcgis-layers`),
    arcgisFeatures:     (layerId, params)  => request("GET",    `/map/arcgis-layers/${encodeURIComponent(layerId)}/features?` + new URLSearchParams(params).toString()),
    cableRunLinks:      (id)               => request("GET",    `/map/sites/${id}/cable-run-links`),
    saveCableRunLinks:  (id, links)        => request("PUT",    `/map/sites/${id}/cable-run-links`, { links }),
    deleteTopologyView: (id, viewId)       => request("DELETE", `/map/sites/${id}/topology/views/${viewId}`),
    topologyViewModeChange: (id, viewId)   => request("GET",    `/map/sites/${id}/topology/views/${viewId}/mode-change`),
    topologyMoveImpact:     (id)           => request("GET",    `/map/sites/${id}/topology/move-impact`),
    topologyBackgroundUrl:  (id, imageId)  => `${API_BASE}/map/sites/${id}/topology/background/${imageId}`,
    uploadTopologyBackground: (id, viewId, file) => {
      const formData = new FormData();
      formData.append("file", file);
      return fetch(`${API_BASE}/map/sites/${id}/topology/views/${viewId}/background`, {
        method: "POST",
        headers: _csrfHeaders(),
        body: formData,
      }).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        return _readResponseBody(res, "Background upload failed");
      });
    },
    // Rule 182: a DXF as a floor plan — read it (no layers) or import it.
    topologyCad: (id, viewId, file, layers, units) => {
      const formData = new FormData();
      formData.append("file", file);
      if (layers) {
        formData.append("layers", JSON.stringify(layers));
        if (units !== undefined && units !== null) formData.append("units", String(units));
      }
      return fetch(`${API_BASE}/map/sites/${id}/topology/views/${viewId}/cad`, {
        method: "POST",
        headers: _csrfHeaders(),
        body: formData,
      }).then(function (res) {
        if (res.status === 401) { window.location.href = "/login.html"; return; }
        return _readResponseBody(res, layers ? "CAD import failed" : "The drawing could not be read");
      });
    },
    // Rule 148: assets=write — rewrites descriptions from polygon placements.
    commitTopologyLocationCodes: (id, changes) => request("POST", `/map/sites/${id}/topology/location-codes`, { changes }),
    commitTopologyCoordinates: (id, viewId, coordinates) => request("POST", `/map/sites/${id}/topology/views/${viewId}/coordinates`, { coordinates }),
  },
  applicationMap: {
    get:          ()                => request("GET",    "/application-map"),
    saveLayout:   (view, positions) => request("PUT",    "/application-map/layout", { view: view, positions: positions }),
    deleteLayout: (view)            => request("DELETE", "/application-map/layout?view=" + encodeURIComponent(view || "global")),
    // Discovery: named map rules (an asset scope + the items to pin on it),
    // applied now AND to assets discovered later.
    discovery:         ()      => request("GET",  "/application-map/discovery"),
    saveDiscovery:     (rules) => request("PUT",  "/application-map/discovery", { rules: rules }),
    // Scope-driven lookups for the wizard: which assets match, and what those
    // assets actually report (so the item picker isn't the whole fleet).
    discoveryFilterSchema: () => request("GET", "/application-map/discovery/filter-schema"),
    discoveryScope:     (scope, assetIds) => request("POST", "/application-map/discovery/scope-preview", { scope: scope, assetIds: assetIds || [] }),
    discoveryInventory: (scope) => request("POST", "/application-map/discovery/inventory", { scope: scope }),
    previewDiscovery:   (rule)  => request("POST", "/application-map/discovery/preview", { rule: rule }),
    unmapEverywhere:  (kind, name) => request("POST", "/application-map/discovery/unmap", { kind: kind, name: name }),
  },
  mapRegions: {
    list:   ()                     => request("GET",    "/map/regions"),
    create: (name, polygon, color) => request("POST",   "/map/regions", color ? { name, polygon, color } : { name, polygon }),
    update: (id, body)             => request("PUT",    `/map/regions/${id}`, body),
    delete: (id)                   => request("DELETE", `/map/regions/${id}`),
    // Drag-to-nest: parentId must be a region whose polygon contains this one
    // (400 otherwise); null = back to automatic nesting.
    setNesting: (id, parentId)     => request("PUT",    `/map/regions/${id}/nesting`, { parentId }),
    // The Save Regions review: full reconcile + strip stale region tags off
    // pinned FortiGates that are no longer inside the named polygon.
    reconcile: ()                  => request("POST",   "/map/regions/reconcile"),
    // Read-only geometry + the derived containment tree for the map's "Show
    // regions" button. A DIFFERENT endpoint from list() on purpose: this one
    // lives under the /map mount and is reachable at deviceMap:read, whereas
    // list() needs mapRegions:read — see the route's own comment.
    overlay: ()                    => request("GET",    "/map/region-overlay"),
  },
  auth: {
    me: () => request("GET", "/auth/me"),
    // Self-service. Body: { currentPassword, newPassword }. Local accounts
    // only; the admin-side reset is api.users.resetPassword().
    changePassword: (body) => request("PUT", "/auth/password", body),
    azureConfig: () => request("GET", "/auth/azure/config"),
    azureSettings: () => request("GET", "/auth/azure/settings"),
    updateAzureSettings: (body) => request("PUT", "/auth/azure/settings", body),
    testAzureSettings: () => request("POST", "/auth/azure/test"),
    oidcConfig: () => request("GET", "/auth/oidc/config"),
    oidcSettings: () => request("GET", "/auth/oidc/settings"),
    updateOidcSettings: (body) => request("PUT", "/auth/oidc/settings", body),
    testOidc: () => request("POST", "/auth/oidc/test"),
    ldapSettings: () => request("GET", "/auth/ldap/settings"),
    updateLdapSettings: (body) => request("PUT", "/auth/ldap/settings", body),
    testLdap: () => request("POST", "/auth/ldap/test"),
    entraProxyConfig: () => request("GET", "/auth/entra-proxy/config"),
    entraProxySettings: () => request("GET", "/auth/entra-proxy/settings"),
    updateEntraProxySettings: (body) => request("PUT", "/auth/entra-proxy/settings", body),
    testEntraProxy: () => request("POST", "/auth/entra-proxy/test"),

    // Password complexity policy. The GET is unauthenticated on the server —
    // the checklist has to render on the login page's forced-change step and in
    // the setup wizard, neither of which has a session.
    passwordPolicy: () => request("GET", "/auth/password-policy"),
    updatePasswordPolicy: (body) => request("PUT", "/auth/password-policy", body),

    // Passkeys. `passkeyConfig` is the unauthenticated availability probe the
    // login page uses; `passkeySettings` is the admin view of the same policy.
    passkeyConfig: () => request("GET", "/auth/passkeys/config"),
    passkeySettings: () => request("GET", "/auth/passkey-settings"),
    updatePasskeySettings: (body) => request("PUT", "/auth/passkey-settings", body),
    passkeys: () => request("GET", "/auth/passkeys"),
    passkeyRegisterOptions: (currentPassword) => request("POST", "/auth/passkeys/register/options", { currentPassword }),
    passkeyRegister: (body) => request("POST", "/auth/passkeys/register", body),
    renamePasskey: (id, name) => request("PATCH", "/auth/passkeys/" + encodeURIComponent(id), { name: name }),
    deletePasskey: (id) => request("DELETE", "/auth/passkeys/" + encodeURIComponent(id)),

    // My devices (business rule 212).
    devices: () => request("GET", "/auth/devices"),
    signOutDevice: (id) => request("POST", "/auth/devices/" + encodeURIComponent(id) + "/sign-out", {}),
    removeDevice: (id) => request("DELETE", "/auth/devices/" + encodeURIComponent(id)),
    renameDevice: (id, name) => request("PATCH", "/auth/devices/" + encodeURIComponent(id), { name: name }),
    signOutOtherDevices: () => request("POST", "/auth/devices/sign-out-others", {}),

    // The device screen (business rule 212(b)) — allowlisted past the gate.
    deviceStatus: () => request("GET", "/auth/device"),
    requestDevice: (label) => request("POST", "/auth/device/request", { label: label }),
    // Rule 212(e): an approver approves the browser they are on.
    selfApproveDevice: (label) => request("POST", "/auth/device/self-approve", { label: label }),
    enrollDevice: (code) => request("POST", "/auth/device/enroll", { code: code }),
    // Rule 212(d) Self-Registration: a one-time code to the account's own address.
    emailDeviceCode: () => request("POST", "/auth/device/email-code", {}),
  },

  // Registered-device approval (business rule 212(b)); the approver list (212(c)) gates it.
  devices: {
    pendingCount: () => request("GET", "/devices/pending-count"),
    // Rule 212(d): at the person's browser limit, name the one to de-register.
    approve: (id, replaceDeviceId) => request("POST", "/devices/" + encodeURIComponent(id) + "/approve",
      replaceDeviceId ? { replaceDeviceId: replaceDeviceId } : {}),
    reject: (id) => request("POST", "/devices/" + encodeURIComponent(id) + "/reject", {}),
    issueEnrollmentCode: (userId) => request("POST", "/devices/enrollment-codes", { userId: userId }),
    // Rule 212(c): one device for /device-approve.html, and the approver list.
    get: (id) => request("GET", "/devices/" + encodeURIComponent(id)),
    approvers: () => request("GET", "/devices/approvers"),
    previewApprovers: (body) => request("POST", "/devices/approvers/preview", body),
    saveApprovers: (body) => request("PUT", "/devices/approvers", body),
    // Rule 212(d): the Browser Registration tab (administrators only).
    settings: () => request("GET", "/devices/settings"),
    saveSettings: (body) => request("PUT", "/devices/settings", body),
    // "Which networks?": what an unsaved filter selects (count, first 200).
    previewNetworks: (body) => request("POST", "/devices/settings/network-preview", body),
  },
};

// `api` above is a top-level `const`, and a top-level const/let in a classic
// script lives in the global LEXICAL environment — it is NOT a property of
// `window`. So the bare identifier `api` resolves everywhere, while
// `window.api` is `undefined`, which is a trap for the shared modules that
// legitimately have to feature-detect the client before using it: both
// region-pills.js (the region catalogue behind every region pill and picker)
// and app.js's `wireTotpState` guarded on `window.api` and therefore
// short-circuited on EVERY page — the region picker reported "No map regions
// defined yet" and filed every stored assignment under "Unknown region tags",
// and the account menu's self-service 2FA row never rendered. Neither failed
// loudly, because both were written to degrade quietly when the client is
// absent. Publishing the object is what makes that guard mean what it says.
window.api = api;

/**
 * Multipart POST of one file plus arbitrary sibling form fields. Separate from
 * uploadFile() because that one hardcodes a `category` field; this carries the
 * keystore password alongside the .pfx so validation and install are one
 * request (a two-step "upload, then set the password" would leave an
 * unvalidated keystore installed in between).
 */
async function uploadFileFields(path, file, fields) {
  const formData = new FormData();
  formData.append("file", file);
  Object.keys(fields || {}).forEach(function (k) {
    if (fields[k] !== undefined && fields[k] !== null) formData.append(k, fields[k]);
  });

  const res = await fetch(API_BASE + path, {
    method: "POST",
    headers: _csrfHeaders(),
    body: formData,
  });

  if (res.status === 401) { window.location.href = "/login.html"; return; }
  return _readResponseBody(res, "Upload failed");
}

async function uploadFile(path, category, file) {
  const formData = new FormData();
  formData.append("file", file);
  formData.append("category", category);

  const res = await fetch(API_BASE + path, {
    method: "POST",
    headers: _csrfHeaders(),
    body: formData,
  });

  if (res.status === 401) { window.location.href = "/login.html"; return; }
  // Same defensive parse as `request` — and the likeliest caller to meet
  // nginx's 1 MB `client_max_body_size` head-on, since this one posts files.
  return _readResponseBody(res, "Upload failed");
}

function toQuery(params) {
  if (!params) return "";
  const qs = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
  return qs ? "?" + qs : "";
}

// ─── Clipboard (shared, 2026-08 audit) ──────────────────────────────────────
//
// One robust text-copy for every page: navigator.clipboard when available
// (secure contexts), else the textarea/execCommand legacy path (HTTP installs,
// older browsers). Resolves true/false — callers own their toast/flash UX.
// Previously two module-private robust helpers (map.js, ip-panel.js) next to
// ~19 raw writeText sites that silently failed on non-secure contexts.
function copyTextToClipboard(text) {
  function legacyCopy() {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = !!(document.execCommand && document.execCommand("copy"));
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(
        function () { return true; },
        function () { return legacyCopy(); },
      );
    }
  } catch (_) { /* fall through to legacy path */ }
  return Promise.resolve(legacyCopy());
}
window.copyTextToClipboard = copyTextToClipboard;

// ─── Shared status palettes (2026-08 audit) ─────────────────────────────────
//
// POLARIS_HEALTH_COLORS: the topology node-health hues (Device Map modal +
// widget, mobile topology, map.js endpoint nodes). Deliberately distinct from
// the CSS --color-* theme variables and from the assets-page monitor-state
// palette — do NOT remap. topology-render.js re-exposes this object as
// PolarisTopologyRender.HEALTH_NODE_COLORS.
window.POLARIS_HEALTH_COLORS = {
  up:          "#2e7d32", // green
  degraded:    "#f9a825", // amber
  down:        "#c62828", // red
  maintenance: "#9575cd", // purple — scheduler-held status="maintenance"
  unknown:     "#9e9e9e", // gray — unknown / dep-suppressed
  unmonitored: "#757575", // gray — unmonitored
  recovering:  "#0288d1", // blue — endpoint nodes only
  depDown:     "#607d8b", // slate — Device Map widget's dep-suppressed pin
  // Indigo — no down-detection automation covers the device, so Polaris has no
  // verdict to paint. Distinct from the grey "unknown", which claims we have no
  // samples: a passive device is polled and charted like any other.
  passive:     "#5c6bc0",
};

// The lighter material trio/quad the dashboard widgets use for pips + tiles
// (statusSummary, sitesWithIssues).
window.POLARIS_WIDGET_STATUS_COLORS = {
  ok:      "#66bb6a",
  warning: "#ffa726",
  down:    "#ef5350",
  neutral: "#90a4ae",
};

// Operator-facing label per monitorStatus value. Mirrors MONITOR_STATUS_LABELS
// in src/utils/monitorStatus.ts — change one, change both, or the assets pill
// and the search-hit pill (rendered from the server's label) drift apart.
//
// `warning` reads "Missed", not "Warning": the alert severities are also named
// warning/serious/critical, so a Status pill reading Warning was read as "an
// alert has fired about this device" when it only ever meant "a poll was
// missed and the down count has started". The stored value is untouched — this
// is the display name only.
window.POLARIS_MONITOR_STATUS_LABELS = {
  up:         "Up",
  warning:    "Missed",
  recovering: "Recovering",
  down:       "Down",
  unknown:    "Pending",
  passive:    "Passive",
};

// Label for a raw monitorStatus; unrecognized values pass through unchanged so
// a server-side addition renders as itself instead of vanishing.
function monitorStatusLabel(status) {
  if (!status) return window.POLARIS_MONITOR_STATUS_LABELS.unknown;
  return window.POLARIS_MONITOR_STATUS_LABELS[status] || String(status);
}
window.monitorStatusLabel = monitorStatusLabel;

// Copy a PNG blob to the clipboard. Resolves true on success, false when the
// clipboard image API is unavailable (HTTP context / permission denied) or the
// write fails — callers own their toast/download-fallback UX. Companion to
// copyTextToClipboard above; there is no legacy path for images.
function copyPngToClipboard(blob) {
  try {
    if (!navigator.clipboard || typeof ClipboardItem === "undefined" || !navigator.clipboard.write) {
      return Promise.resolve(false);
    }
    return navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]).then(
      function () { return true; },
      function () { return false; },
    );
  } catch (_) {
    return Promise.resolve(false);
  }
}
window.copyPngToClipboard = copyPngToClipboard;

// ─── Flat-criteria collector (2026-08 audit) ────────────────────────────────
//
// DOM → TagCriteria for the two flat criteria builders (the Maintenance
// schedule editor and the appmap Service & Process Discovery wizard's device
// step, which was ported from it). Both render rows as
// [field select][op?/integration-select?/value input][remove]; this walks
// them with the caller's selectors and produces the exact wire shape
// tagAssignmentService.normalizeCriteria accepts — comma-split multi-values,
// bare IPs promoted to /32 (v4) / /128 (v6), single-id integration rules,
// empty rows dropped, and null when nothing usable remains (null = "no
// criteria", NOT "match nothing"). The RENDER halves stay per-page (they
// diverge deliberately); the wire shape must never drift, so it lives here.
function collectTagCriteria(cfg) {
  var rules = [];
  document.querySelectorAll(cfg.rowSelector).forEach(function (row) {
    var field = row.querySelector(cfg.fieldSel).value;
    if (field === "integration") {
      var sel = row.querySelector(cfg.integrationSel);
      if (sel && sel.value) rules.push({ field: "integration", op: "exact", values: [sel.value] });
      return;
    }
    var input = row.querySelector(cfg.inputSel);
    var parts = (input && input.value ? input.value : "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    if (!parts.length) return;
    if (field === "subnet") {
      rules.push({
        field: "subnet", op: "inCidr",
        cidrs: parts.map(function (p) {
          if (p.indexOf("/") !== -1) return p;
          return p.indexOf(":") !== -1 ? p + "/128" : p + "/32";
        }),
      });
    } else {
      var opSel = row.querySelector(cfg.opSel);
      rules.push({ field: field, op: opSel ? opSel.value : "exact", values: parts });
    }
  });
  return rules.length ? { version: 1, match: "all", rules: rules } : null;
}
window.collectTagCriteria = collectTagCriteria;
