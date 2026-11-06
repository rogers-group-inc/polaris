/**
 * public/js/app.js — Shared UI utilities: nav, toasts, modals, helpers
 */

// ─── Theme ────────────────────────────────────────────────
//
// Three SELECTABLE themes in two families: `nightfall` is dark, `morning`/
// `noon` share the daylight overrides in styles.css. Listed in day order,
// which is the order the dial steps through them. The retired `dark`/`light`
// ids are not recognized anywhere any more — a browser holding one falls
// through to DEFAULT_THEME.
//
// Adding a theme = one entry here, one position in THEME_BAND_POS, one token
// block in styles.css, one id in theme-init.js's KNOWN list. Nothing else.
var THEMES = [
  { id: "morning",   label: "Morning",   family: "light", icon: _sunriseIcon },
  { id: "noon",      label: "Noon",      family: "light", icon: _sunIcon },
  { id: "nightfall", label: "Nightfall", family: "dark",  icon: _starIcon },
];

// Transit palettes: real themes with real token blocks that NOTHING can
// select. They exist so the band has somewhere to be between two selectable
// themes — advanceTheme() fades THROUGH each one that lies on the way and
// carries on without stopping, so noon → nightfall crosses the golden hour
// instead of cutting from near-white to indigo. Not in THEMES, so no picker,
// no keyboard step, and never persisted (see _setTheme).
var TRANSIT_THEMES = [
  { id: "afternoon", label: "Afternoon", family: "light", icon: _sunIcon, transit: true },
];

// Where each palette sits along the strip art (/img/brand/time-strip-desktop.webp), as a fraction of
// the strip's width. The engraving is a 24-hour clock unrolled, so six hours
// is a quarter of it and the two faces land half a strip apart the way noon
// and midnight should:
//
//   0.056   sun face                -> noon
//   0.306   red-rust late afternoon -> afternoon  (transit only)
//   0.556   moon face               -> nightfall
//   0.806   dawn gold               -> morning
//
// These are not decoration: each palette was sampled from its own position on
// this engraving, so the position and the tokens have to agree. Rightward
// along the strip is forward in time, which is why the ids read in day order.
// A position with no palette at all has no entry and the band travels straight
// past it; a TRANSIT position is passed through with its palette showing.
//
// MIRRORS `THEME_STRIP_POS` in public/js/mobile/app.js, which is the phone's
// half of the same control — the anchor was set by eye on the two FACES there
// and stepped by exactly a quarter, and the two tables must stay identical or
// the same theme sits under the marker at two different places on two
// screens. `tests/unit/themeBandParity.test.ts` reads both files and fails
// when they disagree. The phone document loads none of this file, which is
// why there are two tables and not one; changing one means changing both,
// keeping the quarter spacing and moving the anchor.
var THEME_BAND_POS = { noon: 0.056, afternoon: 0.306, nightfall: 0.556, morning: 0.806 };
// The desktop's own copy of the engraving: 1676 x 64, twice the band's 32 px
// height for high-density screens, WebP at quality 90 — 31 KB, where the
// shared 3456 x 132 PNG it replaced was 757 KB. The phone keeps a full-size
// one (/img/brand/time-strip.webp), since it draws the strip 72 px tall. Positions are
// fractions of the strip's width, so the resolution changes nothing else.
var THEME_BAND_ART = "/img/brand/time-strip-desktop.webp";
// The art's intrinsic size, written onto each <img> so the band can be
// MEASURED (and seated) in the first paint, before the image has decoded —
// with width/height the browser knows the aspect ratio up front. Without
// them the width read 0 until load, and the band painted unseated and jumped
// into place on every page change.
var THEME_BAND_ART_W = 1676, THEME_BAND_ART_H = 64;

// A shipped /img/brand/ file's URL with the running version as ?v=, from the
// cached branding payload. The server answers that immutable (src/app.ts), so
// a page change paints the art from cache instead of revalidating it first.
// No cached version yet (a first visit): the plain URL, revalidated as before.
function _brandArtUrl(path) {
  var v = "";
  try {
    var b = JSON.parse(localStorage.getItem("polaris-branding") || "null");
    if (b && b.version) v = String(b.version);
  } catch (e) { /* storage blocked — unversioned */ }
  return v ? path + "?v=" + encodeURIComponent(v) : path;
}

// The fallback for an unknown or retired saved value. Deliberately NOT
// THEMES[0]: display order and the default move independently, so reordering
// the dial never changes what a new install lands on.
var DEFAULT_THEME = "nightfall";

// No saved preference (fresh browser, or a user who has never touched the
// dial) follows the OS; matching on "light" leaves nightfall as the fallback
// for a browser that states no preference. Mirrors js/theme-init.js, which
// does the same for the login + setup pages. Deliberately does not persist:
// staying unsaved is what keeps the user tracking their system, and _setTheme
// is the opt-out.
(function () {
  var saved = null;
  try { saved = localStorage.getItem("polaris-theme"); } catch (e) {}
  if (saved && !_themeExists(saved)) saved = null;
  if (!saved) {
    var light = false;
    try { light = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches; } catch (e) {}
    saved = light ? "morning" : DEFAULT_THEME;
  }
  document.documentElement.setAttribute("data-theme", saved);
})();

// Page layout: how wide the shell may grow. Two capped columns centred in the
// window (the sidebar, tables and slide-overs all follow the column's edges)
// and one that fills the window. Stored per BROWSER, like the theme, because
// the right answer is a property of the monitor, not of the account — the same
// operator wants Auto on the ultrawide and 16:9 on the laptop. The CSS side is
// the --layout-max-width token keyed on :root[data-layout] in styles.css.
var LAYOUTS = [
  { id: "16x9",  label: "16:9",  title: "A 16:9 column centred in the window" },
  { id: "16x10", label: "16:10", title: "A 16:10 column centred in the window" },
  { id: "auto",  label: "Auto",  title: "Fill the browser window, however wide it is" },
];
var DEFAULT_LAYOUT = "16x9";
var LAYOUT_STORAGE_KEY = "polaris-layout";

// Unknown, missing or retired values land on the default rather than on a
// layout the stylesheet does not define (which would silently mean full-bleed).
function _layoutId(v) {
  for (var i = 0; i < LAYOUTS.length; i++) if (LAYOUTS[i].id === v) return v;
  return DEFAULT_LAYOUT;
}

function _currentLayout() {
  return _layoutId(document.documentElement.getAttribute("data-layout"));
}

(function () {
  var saved = null;
  try { saved = localStorage.getItem(LAYOUT_STORAGE_KEY); } catch (e) {}
  document.documentElement.setAttribute("data-layout", _layoutId(saved));
})();

// SELECTABLE ids only — transit palettes are deliberately absent, so a saved
// "afternoon" (which nothing should ever write) is rejected here the same way
// a retired "dark" is, and the browser lands on a real theme.
function _themeExists(id) {
  for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return true;
  return false;
}

/**
 * The theme record for `id`, or DEFAULT_THEME's when it names nothing.
 * Resolves selectable AND transit ids — _setTheme has to be able to apply a
 * waypoint, and isLightTheme has to answer correctly while one is showing.
 */
function _getTheme(id) {
  for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i];
  for (var j = 0; j < TRANSIT_THEMES.length; j++) if (TRANSIT_THEMES[j].id === id) return TRANSIT_THEMES[j];
  for (var k = 0; k < THEMES.length; k++) if (THEMES[k].id === DEFAULT_THEME) return THEMES[k];
  return THEMES[0];
}

function _getCurrentTheme() {
  return document.documentElement.getAttribute("data-theme") || DEFAULT_THEME;
}

// True for the daylight family. Use this instead of comparing against a theme
// id anywhere a surface picks an image, a basemap or a chart palette by
// brightness — an id check misses morning, noon and the afternoon waypoint.
function isLightTheme(id) {
  return _getTheme(id || _getCurrentTheme()).family === "light";
}
window.isLightTheme = isLightTheme;

// Where the band is now, in strip widths. May exceed 1 between a leg landing
// and the seam being normalised away. null until first paint.
var _bandPos = null;
var _bandSeamTimer = null;

// Every band on the page, not one by id: a second shell or a specimen card can
// each hold one, and they all read the same clock.
function _themeBandTracks() { return document.querySelectorAll(".theme-band-track"); }

// Writes _bandPos to every band on the page. `animate` false parks it with the
// transition suppressed — used for the first paint, for the seam jump, and on
// resize, where a visible slide would be a bug rather than feedback.
function _paintThemeBands(animate) {
  var tracks = _themeBandTracks();
  for (var i = 0; i < tracks.length; i++) {
    var track = tracks[i];
    var copy = track.firstElementChild;
    var win = track.parentElement;
    if (!copy || !win) continue;
    // Measured, not assumed: the art is a 2x asset sized by height, so its
    // rendered width depends on the band's height and the display's pixel
    // ratio, and the sidebar is hidden outright under the narrow breakpoint.
    var stripW = copy.getBoundingClientRect().width;
    // Before the art loads there is no width to measure and nothing to
    // position against. Seat on load rather than giving up, or the first click
    // travels from the band's left edge instead of from the theme showing.
    // A sidebar that is display:none measures zero with the image already
    // complete — that one is caught by the resize listener below, which
    // repaints as soon as the rail is back.
    if (!stripW) {
      if (!copy.complete) {
        copy.addEventListener("load", function () { _paintThemeBands(false); }, { once: true });
      }
      continue;
    }
    // Anchored one strip width left: copy two sits under the marker and copies
    // one and three cover the window either side, so no position leaves bare
    // surface beside the art.
    var x = win.getBoundingClientRect().width / 2 - (_bandPos + 1) * stripW;
    if (animate) {
      track.style.transform = "translateX(" + x + "px)";
    } else {
      var prev = track.style.transition;
      track.style.transition = "none";
      track.style.transform = "translateX(" + x + "px)";
      void track.offsetWidth;
      track.style.transition = prev;
    }
  }
}

// Parks every band at the current position (or at the current theme's, when
// there is none yet) with no animation. For first paint, and for a band added
// after boot — renderNav rebuilds the whole rail, so the track it painted a
// moment ago is a different node by the time the operator sees it.
function _seatThemeBands() {
  if (_bandPos === null) _bandPos = THEME_BAND_POS[_getCurrentTheme()];
  if (_bandPos === undefined) _bandPos = THEME_BAND_POS[DEFAULT_THEME];
  _paintThemeBands(false);
}

// Travels to `id`'s position, always leftward. Seats itself on `prevId` first
// if this is the page's first change, so there is a from-value to travel from.
function _advanceThemeBands(id, prevId) {
  var target = THEME_BAND_POS[id];
  if (target === undefined) return;
  if (_bandSeamTimer) {
    // A seam normalisation still owed from the previous leg: settle it now,
    // unanimated, before measuring this one — otherwise this leg would start
    // from a position a full strip width away from where it looks.
    clearTimeout(_bandSeamTimer);
    _bandSeamTimer = null;
    if (_bandPos !== null && _bandPos >= 1) { _bandPos -= 1; _paintThemeBands(false); }
  }
  if (_bandPos === null) {
    var seat = THEME_BAND_POS[prevId];
    _bandPos = seat === undefined ? target : seat;
    _paintThemeBands(false);
    if (seat === undefined) return;
  }
  // Forward-only: a target that is "behind" is reached by continuing off the
  // end of the strip and into the identical copy, never by running backwards.
  // This is the whole reason the day keeps moving one way.
  var forward = target - _bandPos;
  while (forward <= 0) forward += 1;
  _bandPos += forward;
  _paintThemeBands(true);
  if (_bandPos >= 1) {
    // The seam is what makes a finite strip endless: past the end of one copy
    // is identical pixels in the next, so exactly ONE strip width can be
    // subtracted unseen once the leg has landed. It must be a whole width
    // (anything else lands on different pixels and the jump shows) and it must
    // never run mid-transition.
    _bandSeamTimer = setTimeout(function () {
      _bandSeamTimer = null;
      _bandPos -= 1;
      _paintThemeBands(false);
    }, _themeLegMs(id));
  }
}

// A resized window moves the centre marker, so the band has to be re-seated
// under it — without animation, because nothing about a resize is a theme
// change. This is also what paints a band that could not be measured at all
// while the sidebar was hidden under the narrow breakpoint.
if (!window.__polarisBandResize) {
  window.__polarisBandResize = true;
  window.addEventListener("resize", function () {
    if (_bandPos !== null) _paintThemeBands(false);
  });
}

// Matches the crossfade duration in styles.css (the data-theme-fading block).
// Change one, change the other.
var THEME_FADE_MS = 800;
// Steps that take longer than THEME_FADE_MS, by DESTINATION. Nightfall →
// morning is one 800 ms step where noon → nightfall gets two (1.6 s), so dark
// to light came in a snap; it takes the same 1.6 s here. Every timer tied to a
// step's length reads _themeLegMs() — the fading attribute's removal (a
// transition whose rule leaves is cut short), the seam normalisation (never
// mid-travel) and the next leg's start — and the [data-theme="morning"] rule
// in the crossfade block of styles.css carries the same number for the
// palette and the band's travel. MIRRORS THEME_LEG_MS in mobile/app.js
// (themeBandParity.test.ts).
var THEME_LEG_MS = { morning: 1600 };
function _themeLegMs(id) { return THEME_LEG_MS[id] || THEME_FADE_MS; }
var _themeFadeTimer = null;

// The page glows run on their own, longer clock (the bare `html` rule in the
// crossfade block of styles.css). data-glow-turn names the turn — "morning-
// noon" — for that long, so a glow animation can key on WHICH turn it is
// (the sun rounding to a circle as it climbs) and outlive data-theme-fading,
// which comes off at 880 ms. Change GLOW_MS with the CSS's 2000ms.
var GLOW_MS = 2000;
var _glowTurnTimer = null;
function _markGlowTurn(fromId, toId) {
  var root = document.documentElement;
  root.setAttribute("data-glow-turn", fromId + "-" + toId);
  if (_glowTurnTimer) clearTimeout(_glowTurnTimer);
  _glowTurnTimer = setTimeout(function () {
    root.removeAttribute("data-glow-turn");
    _glowTurnTimer = null;
  }, GLOW_MS + 80);
}

function _prefersReducedMotion() {
  try {
    return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  } catch (e) { return false; /* no matchMedia — animate */ }
}

// Can this browser crossfade the theme change as ONE picture — a same-document
// view transition WITH types (the types carry the step's easing and length to
// the CSS)? Chromium 125+, Safari 18.2+, Firefox 147+. Anything else takes the per-element
// crossfade (data-theme-xfade). See the "Theme changes as one crossfade" block
// in styles.css for why: per-element transitions on a busy page were the
// 100-150 ms frames.
function _themeViewTransitions() {
  try {
    return typeof document.startViewTransition === "function" &&
      typeof ViewTransition !== "undefined" && "types" in ViewTransition.prototype;
  } catch (e) { return false; }
}

// Arms the palette crossfade for the length of one change. Called before
// data-theme moves, so the new values are what gets transitioned TO.
// data-theme-fading drives the band's travel and the timers either way;
// data-theme-xfade switches on the per-element colour transitions, and only
// when the change is NOT a view transition (which crossfades the page whole).
function _beginThemeFade(phase, ms, viaViewTransition) {
  if (_prefersReducedMotion()) return;
  var root = document.documentElement;
  root.setAttribute("data-theme-fading", phase || "solo");
  if (viaViewTransition) root.removeAttribute("data-theme-xfade");
  else root.setAttribute("data-theme-xfade", "");
  if (_themeFadeTimer) clearTimeout(_themeFadeTimer);
  _themeFadeTimer = setTimeout(function () {
    root.removeAttribute("data-theme-fading");
    root.removeAttribute("data-theme-xfade");
    _themeFadeTimer = null;
  }, (ms || THEME_FADE_MS) + 80);
}

/**
 * Applies a theme. `phase` positions this change within a multi-leg turn:
 * "solo" (or omitted), "in", "mid", "out" — see the data-theme-fading block
 * in styles.css.
 */
function _setTheme(theme, phase) {
  var t = _getTheme(theme);
  var prevId = document.documentElement.getAttribute("data-theme") || DEFAULT_THEME;
  // Only fade a real change — re-applying the current theme (a page re-boot,
  // another tab syncing) should be instant.
  var change = t.id !== prevId;
  var legMs = _themeLegMs(t.id);
  var viaVT = change && !_prefersReducedMotion() && _themeViewTransitions();
  if (change) { _beginThemeFade(phase, legMs, viaVT); _markGlowTurn(prevId, t.id); }
  if (viaVT) {
    // One crossfade of the whole page instead of thousands of per-element
    // colour transitions. The update runs after the browser has captured the
    // outgoing picture; the incoming one is live, so the glow and the band
    // keep moving inside it. The types give the CSS this step's easing and
    // length (styles.css, "Theme changes as one crossfade").
    document.startViewTransition({
      update: function () { _applyTheme(t, prevId); },
      types: ["polaris-theme", "polaris-theme-" + (phase || "solo"),
              legMs > THEME_FADE_MS ? "polaris-theme-slow" : "polaris-theme-std"],
    });
  } else {
    _applyTheme(t, prevId);
  }
}

// The DOM half of _setTheme, split out so a view transition can run it as its
// update callback (after the outgoing picture is captured).
function _applyTheme(t, prevId) {
  document.documentElement.setAttribute("data-theme", t.id);
  // Waypoints are never saved: a reload mid-turn must land on a real theme.
  if (!t.transit) { try { localStorage.setItem("polaris-theme", t.id); } catch (e) {} }
  // The band is TRANSFORMED, never rebuilt — see the .theme-band comment in
  // styles.css. Writing style.transform on the live track is what lets the
  // user watch it travel; re-rendering the <img> copies would snap it.
  // _advanceThemeBands seats itself on the OUTGOING theme when this is the
  // page's first change, so the first click has a from-value to travel from
  // rather than snapping straight to the destination.
  var i;
  _advanceThemeBands(t.id, prevId);
  // The aria-label is the ONLY place the theme is named. The band carries no
  // caption and no marker — the artwork under the centre is the whole of the
  // visual answer — so this is not a redundant announcement of something a
  // screen reader could reach another way; drop it and the control becomes an
  // unlabelled button that changes the page's colours.
  var bands = document.querySelectorAll(".theme-band");
  for (i = 0; i < bands.length; i++) {
    bands[i].setAttribute("aria-label", "Time of day: " + t.label + ". Move through the day.");
  }
  // Anything that cached colors at render time — canvases, Leaflet layers,
  // Cytoscape stylesheets, hand-rolled SVG charts — listens for this rather
  // than hooking the band.
  document.dispatchEvent(new CustomEvent("themechange", { detail: { theme: t.id, family: t.family } }));
}

// Forward distance from position `a` to position `b` in the band's own
// direction of travel, 0–1. Used to work out which waypoints lie on the way.
function _bandForwardGap(a, b) { return ((b - a) % 1 + 1) % 1; }

// Where the band is headed: the destination of a sweep still in flight, or
// simply what is showing. Clicking mid-sweep steps on from the DESTINATION,
// not from the waypoint currently painted — otherwise a click during the
// golden hour would treat afternoon as the current theme and never reach
// nightfall.
var _themeDest = null;
var _themeChainTimer = null;

// One click, one step — but the step can have waypoints. The band replaced the
// row-menu picker: a menu made the operator read three words and aim at one,
// where the band shows where they are in the day and moves them along it.
//
// It lands only on THEMES entries. Any TRANSIT_THEMES position between here
// and there is faded through on the way: noon → nightfall passes the red-rust
// late afternoon, so the room goes near-white → golden hour → indigo in one
// gesture and stops at nightfall. The band travels in the same steps, so the
// palette and the artwork are always showing the same hour.
function advanceTheme() {
  if (_themeChainTimer) { clearTimeout(_themeChainTimer); _themeChainTimer = null; }
  var from = _themeDest || _getCurrentTheme();
  var i = THEMES.indexOf(_getTheme(from));
  var dest = THEMES[(i + 1) % THEMES.length].id;

  var a = THEME_BAND_POS[from] || 0;
  var span = _bandForwardGap(a, THEME_BAND_POS[dest] || 0) || 1;
  var stops = TRANSIT_THEMES
    .filter(function (t) {
      var d = _bandForwardGap(a, THEME_BAND_POS[t.id] || 0);
      return d > 0 && d < span;
    })
    .sort(function (x, y) {
      return _bandForwardGap(a, THEME_BAND_POS[x.id] || 0) -
             _bandForwardGap(a, THEME_BAND_POS[y.id] || 0);
    })
    .map(function (t) { return t.id; });

  _themeDest = dest;
  var queue = stops.concat([dest]);
  var legs = queue.length;
  var n = 0;
  (function step() {
    // No gap and no re-easing between legs: the next fade starts the instant
    // the last one lands, and the phase splits one ease across the whole turn,
    // so noon → afternoon → nightfall reads as a single continuous sweep
    // rather than two changes with a stop in the middle.
    var phase = legs === 1 ? "solo" : (n === 0 ? "in" : (n === legs - 1 ? "out" : "mid"));
    n++;
    var leg = queue.shift();
    _setTheme(leg, phase);
    if (!queue.length) { _themeDest = null; return; }
    _themeChainTimer = setTimeout(step, _themeLegMs(leg));
  })();
}
window.advanceTheme = advanceTheme;

// Aliases for callers that predate the band. `openThemeMenu` no longer opens
// anything — there is no theme menu to open.
function toggleTheme() { advanceTheme(); }
function openThemeMenu() { advanceTheme(); }

// Delegated, so a band rendered by anything — renderNav, a second shell —
// travels without being wired up. Never add a direct listener to a .theme-band
// as well, or one click advances two steps.
if (!document.documentElement.hasAttribute("data-theme-band-wired")) {
  document.documentElement.setAttribute("data-theme-band-wired", "");
  document.addEventListener("click", function (e) {
    if (e.target && e.target.closest && e.target.closest(".theme-band")) advanceTheme();
  });
}
function _sunIcon() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>';
}

function _sunriseIcon() {
  return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M17 18a5 5 0 00-10 0"/><line x1="12" y1="2" x2="12" y2="9"/><line x1="4.22" y1="10.22" x2="5.64" y2="11.64"/><line x1="1" y1="18" x2="3" y2="18"/><line x1="21" y1="18" x2="23" y2="18"/><line x1="18.36" y1="11.64" x2="19.78" y2="10.22"/><line x1="23" y1="22" x2="1" y2="22"/><polyline points="8 6 12 2 16 6"/></svg>';
}

// Nightfall: a filled crescent built as a MASKED DISC — one circle kept, an
// offset circle punched out. Hand-fitted arcs collapse to a hairline or read
// as a full ring at the 15px this renders at; the mask keeps the taper.
function _starIcon() {
  return '<svg viewBox="0 0 24 24" fill="none"><mask id="pk-moon"><circle cx="12" cy="12" r="9" fill="#fff"/><circle cx="18" cy="10" r="9" fill="#000"/></mask><circle cx="12" cy="12" r="9" fill="currentColor" mask="url(#pk-moon)"/></svg>';
}

// ─── Current User ────────────────────────────────────────────────────────────
//
// After the dynamic-roles cutover `currentUserRole` carries the role NAME
// (string) for the few surfaces that need role identity (visual badge,
// sidebar polling). All real capability checks consult
// `currentRolePermissions` via the permAtLeast(functionKey, level) helper —
// the canX() back-compat shims have been rewritten to call it so existing
// call sites keep working.
//
// `currentEffectiveRegions` is the union of role.regionTags and user.regionTags.
// Storage-only in v1; consumers (asset/subnet/reservation list filters,
// map view) will read it in a follow-on change.

var currentUserRole = null;          // role name (string)
var currentUserRoleColor = null;     // role.color (#rrggbb) or null
var currentRolePermissions = {};     // { [functionKey]: "none"|"read"|"write"|"fullwrite" }
var currentEffectiveRegions = [];    // string[]
var currentUserRegions = [];         // user.regionTags
var currentUsername = null;
var currentUserAuthProvider = "local"; // "local" | "azure" | "oidc" | "ldap"
// What "auto" resolves to in a server-rendered surface (an alert email), so
// the account menu can SAY so instead of describing it abstractly. Null until
// /auth/me lands.
var currentServerTimezone = null;
// Business rule 128: is IPv6 on for this install? Every IPv6 surface (the
// primary IPv6 line, the Interfaces IPv6 column, observed rows) draws only
// while this is true. False until /auth/me lands — a surface drawn earlier
// simply shows no IPv6, which is the safe answer.
var polarisIpv6Enabled = false;
var polarisIpv6Dialable = false; // IPv6 on AND this server can reach it (rule 128)
var _userReadyResolve = null;
var userReady = new Promise(function (resolve) { _userReadyResolve = resolve; });

async function fetchCurrentUser() {
  try {
    // Raw fetch on purpose (CQ-F026): /auth/me answers 200 { authenticated:false }
    // for a signed-out caller, and api.js's request() would turn any 401 on the
    // way into a /login.html redirect before this boot step could handle it.
    var data = await fetch("/api/v1/auth/me").then(function (r) { return r.json(); });
    if (data.authenticated) {
      currentUserRole = (data.role && data.role.name) || null;
      currentUserRoleColor = (data.role && data.role.color) || null;
      currentRolePermissions = (data.role && data.role.permissions) || {};
      currentUsername = data.username;
      currentUserAuthProvider = data.authProvider || "local";
      currentUserRegions = (data.regionTags && data.regionTags.user) || [];
      currentEffectiveRegions = (data.regionTags && data.regionTags.effective) || [];
      currentServerTimezone = data.serverTimezone || null;
      polarisIpv6Enabled = data.ipv6Enabled === true;
      polarisIpv6Dialable = data.ipv6Dialable === true;
      _tzPref = data.timezone || "auto";
      // Hand the account's zone to the formatters in api.js, which read it
      // synchronously from localStorage at load — this call is what keeps that
      // cache honest when the choice was changed on another device.
      if (typeof setDisplayTimeZone === "function") setDisplayTimeZone(data.timezone);
      reportBrowserTimezone(data.detectedTimezone);
      try {
        localStorage.setItem("polaris-user", JSON.stringify({
          role: currentUserRole,
          roleColor: currentUserRoleColor,
          permissions: currentRolePermissions,
          username: data.username,
          regions: currentEffectiveRegions,
        }));
      } catch (_) {}
    } else {
      try { localStorage.removeItem("polaris-user"); } catch (_) {}
    }
  } catch (_) {}
  if (_userReadyResolve) { _userReadyResolve(); _userReadyResolve = null; }
  return currentUserRole;
}

/**
 * Tell the server what zone this browser is in, so "auto" can mean the
 * operator's own wall clock on a surface that HAS no browser — an alert email.
 *
 * Fire-and-forget, and only when it actually differs from what the server
 * already has: this runs on every page load, so comparing first is what keeps
 * it a write per RELOCATION rather than a write per navigation. A failure is
 * silent by design — the whole point is a boot that never notices this.
 */
function reportBrowserTimezone(known) {
  var tz = null;
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (_) { return; }
  if (!tz || tz === known) return;
  try {
    api.timezone.detected(tz).catch(function () {});
  } catch (_) {}
}

// permAtLeast(functionKey, level) — the canonical capability check.
// none < read < write < fullwrite. Use this for any "can the user do X"
// branch; the canX() shims below are convenience wrappers for the most
// common patterns.
var _PERM_RANK = { none: 0, read: 1, write: 2, fullwrite: 3 };
function permLevel(key) { return currentRolePermissions[key] || "none"; }
function permAtLeast(key, level) {
  return (_PERM_RANK[permLevel(key)] || 0) >= (_PERM_RANK[level] || 0);
}

// Role-name shims — kept for places that genuinely need to know the role
// identity (sidebar admin-only menu items, role-name display badge). DO
// NOT use these for new capability checks — use permAtLeast(key, level).
function isAdmin() { return currentUserRole === "admin"; }

// Capability shims — rewritten to consult the permission matrix. The
// names map to the closest function-key check that matches the old
// hardcoded-role behavior. Custom roles with the relevant grant pass.
function canManageNetworks() { return permAtLeast("subnets", "fullwrite"); }
// Mirrors the server's isAdminEquivalentPermissions (users + roles fullwrite):
// the predicate behind admin-only overrides such as force-deleting a network
// that still holds active reservations.
function isAdminEquivalent() { return permAtLeast("users", "fullwrite") && permAtLeast("roles", "fullwrite"); }
// IP blocks are their OWN function key: POST/PUT/DELETE /blocks gate on
// ipBlocks:write, so the Blocks tab's Add / Edit / Delete must not ride the
// subnets gate above (a subnets:fullwrite role without ipBlocks:write saw
// controls that could only 403, and an ipBlocks:write role never saw them).
function canManageBlocks() { return permAtLeast("ipBlocks", "write"); }
function canManageAssets() { return permAtLeast("assets", "write"); }
// Business rule 141 (e): Read-Write reaches the devices you added or that
// carry one of your tags; Full Read-Write every device. The server says
// which, per row (`canEdit` / `canQuarantine` / `canMaintain` on GET /assets
// and GET /assets/:id), so a verb is offered only where its click succeeds.
// A row without the flag (an older payload, a partial object) is treated as
// reachable — the server is the control either way.
function _scopedVerb(key, flag, a) {
  if (permAtLeast(key, "fullwrite")) return true;
  if (!permAtLeast(key, "write")) return false;
  return !a || a[flag] !== false;
}
function canEditAsset(a) { return _scopedVerb("assets", "canEdit", a); }
function canQuarantineAsset(a) { return _scopedVerb("assetsQuarantine", "canQuarantine", a); }
function canMaintainAsset(a) { return _scopedVerb("maintenanceManagement", "canMaintain", a); }
// Quarantine is its OWN function key, not part of `assets` — a role can manage
// asset records without being allowed to push MAC blocks to FortiGates, and
// (per the built-in matrix) vice versa. Every server route under
// /assets/:id/quarantine* gates on assetsQuarantine, so anything offering those
// verbs in the UI must check this and not canManageAssets(), or the control
// appears for operators whose click can only 403.
function canQuarantineAssets() { return permAtLeast("assetsQuarantine", "write"); }
// Deploying the Polaris Agent is the one act on the `assets` key that reaches
// OUTSIDE Polaris to change a host: it runs an installer over a stored SSH /
// WinRM credential and leaves a service behind. Every agent
// install / retry / reinstall / upgrade / uninstall route (and the bulk
// deploy) is its own key, `agentDeploy`, so anything OFFERING those verbs must
// check this and not canManageAssets() — an assets:write operator keeps full
// inventory editing and gets no dead Install button. Reads (what version is
// installed, which scripts exist) stay at `assets=read`.
function canDeployAgent() { return permAtLeast("agentDeploy", "write"); }
// The other two dangerous acts split off assets / alerts the same day
// (2026-11-03): merging any two records, and clearing an alert.
function canMergeAssets() { return permAtLeast("assetMerge", "write"); }
function canClearAlerts() { return permAtLeast("alertClear", "write"); }
// The tag registry AND putting a tag on any record ride one key, Tags: a
// tag is write reach for everyone who holds it (business rule 141), so
// assigning one is an administrator's act, not part of editing the record.
// Every picker that edits tags asks this; without it the picker is static.
function canManageTags() { return permAtLeast("tags", "write"); }
// Probing is its own key and — since 2026-09-04 — a READ-ONLY one: a probe
// dials the device and writes nothing in Polaris, so `read` IS the grant
// (business rule 43). Anything offering Poll Now / SNMP Walk / a DNS lookup
// must check this rather than isUserOrAbove() or isAdmin(), both of which
// answer a different question: the first showed the button to a role granted
// IP-space writes and nothing on probes (its click could only 403), and the
// second hid it from every custom role that holds the grant.
function canProbeAssets() { return permAtLeast("assetsProbe", "read"); }
// The dependency-down SIMULATION is not a probe — it stamps
// `dependencyTestUntil` and can briefly mask a real outage — so it sits on
// `assetMonitorSettings=fullwrite`, admin-only in every built-in role.
function canSimulateDependencyDown() { return permAtLeast("assetMonitorSettings", "fullwrite"); }
function canManageMaintenance() { return permAtLeast("maintenanceManagement", "write"); }
function isUserOrAbove() { return permAtLeast("subnets", "write") || permAtLeast("reservations", "write"); }
// Rule 141 (f): the Conflicts view is visible at READ — a duplicate-reservation
// conflict is resolved at reservations:write, not discoveryConflicts:write —
// and each card says what THIS caller may do (`canResolve` / `canRelease`).
function canReviewConflicts() { return permAtLeast("discoveryConflicts", "read"); }
function canResolveConflicts() { return permAtLeast("discoveryConflicts", "write"); }
function canReserveIps() { return permAtLeast("reservations", "write"); }
function canCreateNetworks() { return permAtLeast("subnets", "write"); }
// Add Network dialogs: the operator never picks a block — the server places a
// new network in the most specific block containing its CIDR. This fills a
// read-only Block field from the typed CIDR (debounced; the containment math
// stays server-side in src/utils/cidr.ts), so the operator sees where it will
// land before saving. A stale reply (the CIDR changed while it was in flight)
// is dropped rather than painted over the newer answer. The field is a
// preview only; the create response's `block` is what the server chose.
function wireResolvedBlockField(cidrInputId, blockFieldId) {
  var input = document.getElementById(cidrInputId);
  var field = document.getElementById(blockFieldId);
  if (!input || !field) return;
  var timer = null;
  var seq = 0;
  function show(text) { field.value = text; }
  input.addEventListener("input", function () {
    clearTimeout(timer);
    var cidr = input.value.trim();
    if (!cidr) { seq++; show(""); return; }
    timer = setTimeout(async function () {
      var mine = ++seq;
      try {
        var out = await api.subnets.resolveBlock(cidr);
        if (mine !== seq) return;
        show(out && out.block
          ? out.block.name + " (" + out.block.cidr + ")"
          : (cidr.indexOf("/") < 0 ? "" : "No block contains this network"));
      } catch (_) {
        if (mine === seq) show("");
      }
    }, 250);
  });
}

function canEditSubnet(subnet) {
  if (permAtLeast("subnets", "fullwrite")) return true;
  if (!permAtLeast("subnets", "write")) return false;
  // Rule 141 (e): the server judges own-or-tagged per row (`canEdit`); the
  // creator comparison is the fallback for a row that lacks the flag.
  if (subnet && typeof subnet.canEdit === "boolean") return subnet.canEdit;
  return !!(subnet && subnet.createdBy && subnet.createdBy === currentUsername);
}
// Credentials carry the ownership dimension: write = your own rows only,
// fullwrite = any row. A null createdBy is UNOWNED (rows predating the
// column) and reachable only at fullwrite — same rule the server's
// assertOwnership applies, so the button and the route agree.
function canEditCredential(cred) {
  if (permAtLeast("credentials", "fullwrite")) return true;
  if (!permAtLeast("credentials", "write")) return false;
  return !!(cred && cred.createdBy && cred.createdBy === currentUsername);
}
function canEditReservation(reservation) {
  if (permAtLeast("reservations", "fullwrite")) return true;
  if (!permAtLeast("reservations", "write")) return false;
  if (reservation && typeof reservation.canEdit === "boolean") return reservation.canEdit;
  return !!(reservation && reservation.createdBy && reservation.createdBy === currentUsername);
}

// ─── Discovery-source vocabulary ─────────────────────────────────────────────
// AssetSource.sourceKind -> the name an operator reads. Lives here rather than
// on the Assets page because three surfaces render it: the asset Sources tab,
// the merge modal's comparison, and the duplicate-IP conflict card — and the
// last two are reachable from the Events page, which does not load assets.js.
// A kind with no entry falls through to the raw string, which is readable
// enough that a new integration is never blocked on updating this map.
var _assetSourceLabels = {
  "entra":              "Microsoft Entra ID",
  "intune":             "Microsoft Intune",
  "ad":                 "Active Directory",
  "fortigate-firewall": "FortiGate (firewall)",
  "fortiswitch":        "FortiSwitch",
  "fortiap":            "FortiAP",
  "fortigate-endpoint": "FortiGate / FortiManager (endpoint)",
  "snmp-sysdescr": "Device self-report (SNMP sysDescr)",
  "fortinet-live":      "Device self-report (FortiOS firmware)",
  "vcenter-vm":         "VMware vCenter (VM)",
  "vcenter-host":       "VMware vCenter (ESXi host)",
  "arc":                "Azure Arc",
  "arc-k8s":            "Azure Arc (Kubernetes)",
  "polaris-agent":      "Polaris Agent",
  "manual":             "Manual / other",
};

// ─── Sidebar Navigation ──────────────────────────────────────────────────────

// `perm` hides the entry unless the role holds that function key at that
// level; `anyPerm` hides it unless AT LEAST ONE of the listed pairs holds —
// which is what a multi-tab page needs (IPAM is IP Blocks + Networks, and a
// role granted only one of them still has somewhere to land; `reservations`
// is deliberately NOT in IPAM's set — a reservation is only reachable through
// its subnet's IP panel, so subnets:read is what makes the page usable).
// Every entry whose page can 403 needs one of the two: without it the sidebar
// advertises a page whose first fetch is the only thing that tells the
// operator they can't be there. Dashboard is deliberately ungated — its
// routes carry no permission gate and it's the post-login landing page.
const NAV_ITEMS = [
  { href: "/",                label: "Dashboard",    icon: "layoutDashboard" },
  { href: "/map.html",        label: "Device Map",   icon: "network", perm: ["deviceMap", "read"] },
  { href: "/appmap.html",     label: "Application Map", icon: "workflow", perm: ["applicationMap", "read"] },
  // Agent-run path checks. Gate in lockstep with pageRequiredPermission
  // in src/app.ts.
  { href: "/path-monitor.html", label: "Path Monitor", icon: "route", perm: ["pathChecks", "read"] },
  { href: "/ipam.html",       label: "IP Management", icon: "blocks", anyPerm: [["ipBlocks", "read"], ["subnets", "read"]] },
  { href: "/assets.html",         label: "Assets",       icon: "monitor", perm: ["assets", "read"] },
  { href: "/events.html",         label: "Events",       icon: "activity", perm: ["events", "read"] },
  { href: "/automations.html", label: "Automations", icon: "bot", perm: ["automationManagement", "read"] },
  // Was gated on canManageNetworks() (subnets:fullwrite) — the wrong key
  // entirely: a role granted integrations couldn't see the page, and a role
  // granted IP space but not integrations saw it and 403'd. No built-in role
  // changes hands (readonly/user/assetsadmin hold integrations:none, and
  // networkadmin holds :write).
  { href: "/integrations.html",  label: "Integrations", icon: "plug", perm: ["integrations", "read"] },
  { href: "/users.html",        label: "Users",        icon: "shieldUser", adminOnly: true },
];

// Last known push status + the account's notification preference, plus an
// in-flight guard. Module-level because the control is rebuilt from scratch
// every time the user menu opens — there is no long-lived button to repaint,
// so the state has to outlive the menu.
var _pushState = null;
var _pushBusy = false;
var _notifPref = null;

// renderNav (and with it wireNotificationPrefs) runs twice on a cold cache —
// once off the cached user, once after /auth/me lands. One enrollment offer
// per page load, checked at most once.
var _pushOfferHandled = false;

// The three answers to "how do you want to be alerted", in menu order. Kept
// here rather than fetched from GET /me/notification-preference's `options`
// so the menu can be built the instant the preference resolves — the server
// still owns the vocabulary, and an unknown value simply renders as itself.
var NOTIF_PREF_LABELS = { email: "Email", push: "Push", any: "Email and push" };
var NOTIF_PREF_ORDER = ["email", "push", "any"];

// The account's display timezone, from /auth/me. Module-level for the same
// reason _notifPref is: the account menu is rebuilt from scratch on every open,
// so the current value has to outlive the menu. Null until /auth/me lands.
var _tzPref = null;
// The zone list, fetched ONCE and only when the picker is first opened — it is
// the whole IANA database (~400 names) and no page needs it to render.
var _tzOptions = null;

// Last known TOTP enrollment state for the account menu's two-factor row, and
// a one-per-page-load fetch guard. Same reason as _pushState: the row is built
// fresh every time the menu opens, so there's no control to repaint.
var _totpState = null;
var _totpFetched = false;

// The same arrangement for the passkey row: one fetch per page load, read when
// the menu is built. Kept apart from _totpState because the two answer
// different questions — this one also carries whether the INSTALL offers
// passkeys at all, which no TOTP payload knows.
var _passkeyState = null;
var _passkeyFetched = false;

/**
 * Notification preference + push enrollment for the user menu.
 *
 * There is no "enable push" switch any more, because enrollment is not a
 * decision — it is the CONSEQUENCE of one. The operator says how they want to
 * be alerted (Email / Push / both), that answer is stored on the ACCOUNT, and
 * every browser they sign in on reconciles its own subscription to it here.
 * Which is the whole point: a switch flipped on a laptop reached exactly that
 * laptop, so "I turned push on" and "my phone buzzes" were different facts.
 *
 * Gated on alerts:read, which is what the push routes themselves require —
 * pushSubscriptions.ts states the intent outright ("any viewer may opt into
 * push"). The user menu renders on every page, so the control is reachable
 * from anywhere; the old one lived on /automations.html, which a role with
 * alerts but no automation management could not even open.
 *
 * Registering the worker here (rather than lazily) means the push handler is
 * live on every page for anyone already enrolled, and syncToPreference repairs
 * a rotated endpoint on the way past.
 */
function wireNotificationPrefs() {
  if (!permAtLeast("alerts", "read")) return;
  if (!window.polarisPush || !polarisPush.isSupported()) {
    // No push in this browser at all — the preference is still the account's
    // and still editable here; this device simply can't be one of its targets.
    Promise.resolve()
      .then(function () { return api.push.preference(); })
      .then(function (r) { _notifPref = (r && r.preference) || "email"; })
      // Same fallback as the supported branch below: a failed read must still
      // leave a row the operator can SET the preference from, since a hidden
      // row is indistinguishable from "this account has no such setting".
      .catch(function () { _notifPref = _notifPref || "email"; });
    return;
  }

  polarisPush.registerSW().catch(function () { /* push is optional */ });

  // Wrapped rather than called bare: this runs inside the sidebar render, so
  // a synchronous throw here would take the navigation down with it. A
  // notification preference is never worth that.
  Promise.resolve()
    .then(function () { return api.push.preference(); })
    .then(function (r) {
      _notifPref = (r && r.preference) || "email";
      // Enroll or un-enroll THIS browser to match. Silent by design: it never
      // prompts (no user activation at boot), so a browser that has never been
      // asked simply stays un-enrolled and the menu row says so.
      return polarisPush.syncToPreference(_notifPref, "desktop");
    })
    .catch(function () { _notifPref = _notifPref || "email"; })
    .then(function () {
      return polarisPush.status().then(function (st) { _pushState = st || null; }).catch(function () {});
    })
    // Status first, so the offer can answer "does the server even do push?"
    // from the reading already in hand instead of fetching the key again.
    .then(function () { return _maybeOfferPushEnrollment(); });
}

/**
 * Ask a browser that has never been asked whether it should receive push.
 *
 * The reconcile above enrolls this browser silently when permission is already
 * granted — which is every browser that has enrolled before. A browser signing
 * in for the first time sits at permission "default", and nothing may enroll
 * it without the permission prompt, which needs live user activation. Without
 * this, an operator whose account prefers push had to go and re-pick the
 * preference from the account menu on every new laptop, browser profile or
 * re-install, and nothing told them so: the alert simply never arrived there.
 *
 * Asked once per account per browser (polarisPush records it), and inside the
 * alerts:read gate wireNotificationPrefs already applies — the push routes
 * themselves say any viewer may opt into push.
 */
function _maybeOfferPushEnrollment() {
  if (_pushOfferHandled) return;
  if (!window.polarisPush || !polarisPush.shouldOfferEnrollment) return;
  _pushOfferHandled = true;
  return polarisPush
    .shouldOfferEnrollment(_notifPref, { username: currentUsername, status: _pushState })
    .then(function (offer) { if (offer) _openPushOfferDialog(); })
    .catch(function () { /* an offer nobody asked for is never worth an error */ });
}

/**
 * The offer itself.
 *
 * Recorded as made the moment it opens rather than when a button is clicked.
 * openModal's other exits — the X, a click on the scrim, Escape — hand back no
 * callback, and an offer that reopens on every page navigation until it is
 * answered through one specific button is a nag. So: asked once, however it
 * ends, and the body says where to go afterwards.
 *
 * enable() is called as the FIRST statement of the click handler, before
 * closeModal and before any await, because Notification.requestPermission()
 * needs the click's transient user activation and Safari drops it across an
 * await — the same ordering rule as _chooseNotifPref and push.js's enable().
 */
function _openPushOfferDialog() {
  if (typeof openModal !== "function") return;
  var body =
    '<p style="font-size:0.9rem;color:var(--color-text-primary);margin:0 0 0.75rem">' +
      'Your account is set to be notified by ' +
      escapeHtml((NOTIF_PREF_LABELS[_notifPref] || _notifPref).toLowerCase()) +
      ', but this browser has never been enrolled. Turn push notifications on here?' +
    '</p>' +
    '<p style="font-size:0.85rem;color:var(--color-text-secondary);margin:0">' +
      'Your browser will ask for permission. You can turn push on or off at any time from ' +
      'the Notifications row in your account menu.' +
    '</p>';
  var footer =
    '<button class="btn btn-secondary" id="push-offer-dismiss">Not now</button>' +
    '<button class="btn btn-primary" id="push-offer-enable">Enable</button>';
  openModal("Push notifications", body, footer);
  polarisPush.recordOfferMade(currentUsername);

  var dismissBtn = document.getElementById("push-offer-dismiss");
  if (dismissBtn) dismissBtn.onclick = function () { closeModal(); };

  var enableBtn = document.getElementById("push-offer-enable");
  if (!enableBtn) return;
  enableBtn.onclick = function () {
    var enrolling = polarisPush.enable({ surface: "desktop" });
    closeModal();
    enrolling.then(function () {
      if (typeof showToast === "function") showToast("Push notifications are on for this browser", "success");
    }, function (err) {
      if (typeof showToast === "function") {
        showToast((err && err.message) || "This browser refused push notifications.", "warning");
      }
    }).then(function () {
      return polarisPush.status().then(function (st) { _pushState = st || null; }).catch(function () {});
    });
  };
}

/**
 * The user menu's notification row: what this account currently prefers, and a
 * way into the three choices. Null only for a role below alerts:read or before
 * the preference has resolved — a row that named the wrong current setting
 * would be worse than a row that isn't there yet.
 */
function _notifPrefMenuItem(anchor) {
  if (!permAtLeast("alerts", "read")) return null;
  if (!_notifPref) return null;
  return {
    label: "Notifications: " + (NOTIF_PREF_LABELS[_notifPref] || _notifPref),
    icon: ICONS.bell,
    onSelect: function () { _openNotifPrefMenu(anchor); },
  };
}

/**
 * The user menu's timezone row.
 *
 * Unlike the notification row this has NO permission gate: what zone a
 * timestamp is drawn in changes nothing about which data an account can reach,
 * so gating it on any function key would leave some legitimate signed-in user
 * unable to fix their own clock. It matches the route, which is authenticated
 * only.
 *
 * Labelled with the resolved answer rather than the literal "auto", because
 * "Automatic" alone doesn't tell the operator what their EMAIL will say — and
 * that surface is the reason the setting exists.
 */
function _tzMenuItem() {
  if (!_tzPref) return null;
  var label = _tzPref === "auto" ? "Automatic" : _tzPref;
  return {
    label: "Timezone: " + label,
    icon: ICONS.clock,
    onSelect: function () { _openTimezoneModal(); },
  };
}

/**
 * The user menu's layout row. No permission gate and no async state: it is a
 * display preference held in this browser, so it always renders, labelled with
 * the layout in force.
 */
function _layoutMenuItem(anchor) {
  var cur = _currentLayout();
  var label = cur;
  for (var i = 0; i < LAYOUTS.length; i++) if (LAYOUTS[i].id === cur) label = LAYOUTS[i].label;
  return {
    label: "Layout: " + label,
    icon: ICONS.monitor,
    onSelect: function () { _openLayoutMenu(anchor); },
  };
}

/**
 * The three-way layout chooser, opened on the same anchor once the account
 * menu has closed (showRowMenu closes before it runs a handler) — the same
 * shape as the notification-preference chooser.
 */
function _openLayoutMenu(anchor) {
  if (typeof showRowMenu !== "function") return;
  var cur = _currentLayout();
  var items = LAYOUTS.map(function (l) {
    return {
      label: l.label + (l.id === cur ? "  ✓" : ""),
      title: l.title,
      onSelect: function () { _setLayout(l.id); },
    };
  });
  showRowMenu(anchor, items, { label: "Page layout", align: "end" });
}

// Applies live: the shell width and the slide-over offset both read the CSS
// token, so an open panel moves with the column and nothing needs a reload.
function _setLayout(id) {
  id = _layoutId(id);
  document.documentElement.setAttribute("data-layout", id);
  try { localStorage.setItem(LAYOUT_STORAGE_KEY, id); } catch (e) {}
}

/**
 * The zone picker. A modal with a native <select> rather than the row-menu
 * chooser the notification preference uses: that one has three options and
 * this one has the whole tz database, which a menu cannot show and a native
 * select can (it scrolls, and type-ahead finds a zone by name).
 */
function _openTimezoneModal() {
  if (typeof openModal !== "function") return;
  var loading = _tzOptions ? "" : '<div class="muted">Loading zones…</div>';
  openModal(
    "Display timezone",
    '<div class="form-group"><label for="tz-select">Show times in</label>' +
      '<select id="tz-select"' + (_tzOptions ? "" : " disabled") + '></select></div>' +
      loading +
      '<div class="muted" style="margin-top:10px;font-size:12px" id="tz-hint"></div>',
    '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
      '<button class="btn btn-primary" id="tz-save">Save</button>',
  );

  var hint = document.getElementById("tz-hint");
  if (hint) {
    // Deliberately says what this does NOT cover. An alert email is one message
    // to everyone the automation names (business rule 25), so it is written on
    // the install's clock and names the zone in its footer — this setting moves
    // the UI and nothing else, and an operator who expects otherwise will
    // reasonably read a 3-hour gap as a bug.
    hint.textContent = currentServerTimezone
      ? 'Automatic follows this browser. Times in alert emails are not affected — an alert is one ' +
        'message to everyone it names, so it is written in the server timezone (' + currentServerTimezone +
        ') and says so in its footer.'
      : 'Automatic follows this browser. Times in alert emails are not affected — an alert is one ' +
        'message to everyone it names, so it is written in the server timezone and says so in its footer.';
  }

  var save = document.getElementById("tz-save");
  if (save) {
    save.addEventListener("click", function () {
      var sel = document.getElementById("tz-select");
      if (!sel || sel.disabled) return;
      _saveTimezone(sel.value);
    });
  }

  var fill = function (zones) {
    _tzOptions = zones;
    var sel = document.getElementById("tz-select");
    if (!sel) return; // modal closed while the list was in flight
    var opts = ['<option value="auto">Automatic (this browser)</option>'];
    for (var i = 0; i < zones.length; i++) {
      opts.push('<option value="' + escapeHtml(zones[i]) + '">' + escapeHtml(zones[i]) + "</option>");
    }
    sel.innerHTML = opts.join("");
    sel.value = _tzPref || "auto";
    // A stored zone this build no longer lists would otherwise leave the
    // select on its first entry, so Save would silently change the setting.
    if (sel.value !== (_tzPref || "auto")) {
      sel.insertAdjacentHTML("afterbegin",
        '<option value="' + escapeHtml(_tzPref) + '">' + escapeHtml(_tzPref) + " (current)</option>");
      sel.value = _tzPref;
    }
    sel.disabled = false;
    var l = document.querySelector(".modal-body .muted");
    if (l && l.textContent === "Loading zones…") l.remove();
  };

  if (_tzOptions) { fill(_tzOptions); return; }
  api.timezone.get()
    .then(function (r) { fill((r && r.options) || []); })
    .catch(function () {
      var sel = document.getElementById("tz-select");
      if (sel) sel.innerHTML = '<option value="auto">Automatic (this browser)</option>';
      if (sel) sel.disabled = false;
      showToast("Couldn't load the timezone list", "error");
    });
}

/**
 * Persist a chosen zone and repaint.
 *
 * A full reload rather than a re-render: absolute times are formatted at render
 * time all over the app (tables, charts, slide-overs, cached widget HTML), and
 * there is no repaint hook that reaches all of them. Reloading is the only
 * thing that guarantees the operator doesn't end up reading half a page in the
 * old zone.
 */
function _saveTimezone(tz) {
  api.timezone.set(tz)
    .then(function (r) {
      _tzPref = (r && r.timezone) || tz;
      if (typeof setDisplayTimeZone === "function") setDisplayTimeZone(_tzPref);
      closeModal();
      window.location.reload();
    })
    .catch(function (err) {
      showToast((err && err.message) || "Couldn't save the timezone", "error");
    });
}

/**
 * The three-way chooser, opened from the account menu against the same anchor
 * (the showRowMenu pattern). A menu-item click is real user activation, so
 * picking "Push" here CAN raise the browser's permission prompt — which is
 * exactly why the choice lives in a menu rather than in a dialog with a Save
 * button several awaits away from the click.
 */
function _openNotifPrefMenu(anchor) {
  if (typeof showRowMenu !== "function") return;
  // Only the server having no Web Push channel makes the push options
  // pointless. An unsupported or permission-denied BROWSER does not: the
  // preference belongs to the account, and the operator's phone may well be
  // able to receive what this laptop can't.
  var pushOffered = !_pushState || _pushState.enabledOnServer !== false;
  var items = NOTIF_PREF_ORDER.map(function (pref) {
    var wantsPush = pref !== "email";
    var blocked = wantsPush && !pushOffered;
    return {
      label: NOTIF_PREF_LABELS[pref] + (pref === _notifPref ? "  ✓" : ""),
      disabled: blocked,
      title: blocked
        ? "Web Push isn't configured on this server — an admin sets it up on Automations → Delivery."
        : undefined,
      onSelect: function () { _chooseNotifPref(pref); },
    };
  });
  showRowMenu(anchor, items, { label: "Notification preference" });
}

/**
 * Apply a chosen preference: enroll this browser first (while the click's
 * activation is still live), then persist.
 *
 * NEVER await before enable() — awaiting burns the click's transient user
 * activation and Safari then refuses the permission prompt. That is why this
 * branches off the cached _pushState instead of re-reading status(); see the
 * ordering comment in push.js.
 *
 * The preference is SAVED even when this browser refuses the prompt. It is an
 * account-wide answer, and the operator's other devices may honour it — so
 * the toast says what happened here rather than the save silently not
 * happening.
 */
function _chooseNotifPref(pref) {
  if (_pushBusy || pref === _notifPref) return;
  _pushBusy = true;
  var wantPush = pref === "push" || pref === "any";
  var needPrompt = wantPush && window.polarisPush && polarisPush.isSupported() &&
    _pushState && _pushState.permission !== "granted";

  // First, synchronously, while the click still counts.
  var enroll = needPrompt
    ? polarisPush.enable({ surface: "desktop" }).then(function () { return null; },
        function (err) { return (err && err.message) || "This browser refused push notifications."; })
    : Promise.resolve(null);

  enroll.then(function (enrollErr) {
    return api.push.setPreference(pref).then(function () {
      _notifPref = pref;
      // Reconcile whatever the enrollment attempt left behind — in
      // particular, switching to Email must un-enroll this browser.
      return (window.polarisPush && polarisPush.isSupported()
        ? polarisPush.syncToPreference(pref, "desktop")
        : Promise.resolve("")
      ).then(function () {
        if (typeof showToast !== "function") return;
        if (enrollErr) showToast("Preference saved: " + NOTIF_PREF_LABELS[pref] + ". " + enrollErr, "warning");
        else showToast("Notifications: " + NOTIF_PREF_LABELS[pref], "success");
      });
    });
  }).catch(function (err) {
    if (typeof showToast === "function") showToast((err && err.message) || "Couldn't save your notification preference", "error");
  }).then(function () {
    _pushBusy = false;
    if (!window.polarisPush || !polarisPush.isSupported()) return;
    return polarisPush.status().then(function (st) { _pushState = st || null; }).catch(function () {});
  });
}

/**
 * Two-factor (TOTP) enrollment state for the user menu's row.
 *
 * Fetched once per page load — the account menu is the only surface that
 * reads it, and it's rebuilt per open. Deliberately NOT gated on
 * `currentUserAuthProvider`: renderNav also runs off the localStorage cache,
 * which doesn't carry the provider (it defaults to "local"), so the row gates
 * on the status payload's OWN authProvider instead. That's also the value the
 * /auth/totp/* routes enforce against, so the menu can't offer a control the
 * server will refuse.
 */
function wireTotpState() {
  if (_totpFetched) return;
  if (!window.PolarisTotpSelf || !window.api || !api.totp) return;
  _totpFetched = true;
  PolarisTotpSelf.status()
    .then(function (st) { _totpState = st || null; })
    .catch(function () { _totpState = null; });
}

/**
 * The user menu's change-password row, or null when it isn't on offer.
 *
 * Gated on the SAME payload the two-factor row reads — `/auth/totp/status`
 * returns the account's `authProvider`, and one fetch driving both rows beats
 * a second round trip that answers the identical question. The reason it is
 * not `currentUserAuthProvider` is the one wireTotpState gives above: the
 * cached-nav path defaults that to "local", which would offer an SSO user a
 * control the server refuses with "managed by your identity provider".
 *
 * Local accounts get this here for the same reason they get TOTP here:
 * /users.html holds the only other password field in the product and is
 * page-gated `users`, so an ordinary local user had nowhere to change their
 * own password even though `PUT /auth/password` asks for no permission at all.
 */
function _changePasswordMenuItem() {
  if (!window.PolarisPasswordSelf) return null;
  if (!_totpState || _totpState.authProvider !== "local") return null;
  return {
    label: "Change password",
    icon: ICONS.key,
    title: "Requires your current password",
    onSelect: function () { PolarisPasswordSelf.open({ username: currentUsername }); },
  };
}

/**
 * The user menu's two-factor row, or null when it isn't on offer: no shared
 * module on the page, state not read yet, or an SSO/LDAP account whose
 * directory owns MFA (the enroll route rejects those outright).
 *
 * Local accounts get a self-service second factor here because /users.html —
 * where this flow used to live exclusively — is admin-gated, so an ordinary
 * local user could never reach it despite the routes being self-service.
 */
function _totpMenuItem() {
  if (!window.PolarisTotpSelf) return null;
  if (!_totpState || _totpState.authProvider !== "local") return null;

  var label, title;
  if (_totpState.enabled) {
    label = "Disable two-factor auth";
    title = "Requires a current authenticator code or a backup code"
      + (_totpState.backupCodesRemaining ? " (" + _totpState.backupCodesRemaining + " backup codes left)" : "");
  } else if (_totpState.enrolling) {
    // A secret was minted but never confirmed — enroll() re-issues one, so
    // the row resumes the flow rather than pretending nothing happened.
    label = "Finish two-factor setup";
    title = "Enrollment was started but never confirmed";
  } else {
    label = "Set up two-factor auth";
    title = "Add an authenticator-app code to your login";
  }
  return { label: label, icon: ICONS.shield, title: title, onSelect: _openTotpSelf };
}

/**
 * Re-read enrollment state so the row relabels after the flow changed it.
 * Exposed because /users.html hosts the same flow off its own row menu — the
 * cached row would otherwise still read "Set up two-factor auth" on the page
 * where the operator just enabled it.
 */
function refreshTotpState() {
  if (!window.PolarisTotpSelf) return;
  PolarisTotpSelf.status()
    .then(function (st) { _totpState = st || null; })
    .catch(function () {});
}

/** Open the enroll/disable flow, refreshing the cached row state after. */
function _openTotpSelf() {
  PolarisTotpSelf.open({ onChange: refreshTotpState });
}

/**
 * Passkey state for the user menu's row. One fetch per page load, same
 * arrangement as wireTotpState — and the same reason it is not gated on
 * `currentUserAuthProvider`: the cached-nav path defaults that to "local".
 */
function wirePasskeyState() {
  if (_passkeyFetched) return;
  if (!window.PolarisPasskeys || !window.api || !api.auth) return;
  _passkeyFetched = true;
  PolarisPasskeys.summary()
    .then(function (st) { _passkeyState = st || null; })
    .catch(function () { _passkeyState = null; });
}

/** Re-read passkey state so the row's count relabels after the flow changed it. */
function refreshPasskeyState() {
  if (!window.PolarisPasskeys) return;
  PolarisPasskeys.summary()
    .then(function (st) { _passkeyState = st || null; })
    .catch(function () {});
}

/**
 * The user menu's passkey row, or null when it isn't on offer.
 *
 * Three ways it stays hidden: no shared module on the page, an SSO/LDAP
 * account (whose provider owns credentials), or an install where passkeys are
 * switched off AND this user has none — someone holding credentials from
 * before the switch still gets the row, because removing them is the one thing
 * they might now want to do.
 */
function _passkeyMenuItem() {
  if (!window.PolarisPasskeys) return null;
  if (!_passkeyState || _passkeyState.authProvider !== "local") return null;

  var availability = _passkeyState.availability || {};
  var off = availability.mode === "off";
  if (off && !_passkeyState.count) return null;

  var label = _passkeyState.count
    ? "Passkeys (" + _passkeyState.count + ")"
    : "Set up a passkey";
  var title = off
    ? "Passkeys are disabled on this install — you can still remove the ones you registered"
    : (availability.unavailableReason
      ? availability.unavailableReason
      : "Sign in with this device's PIN, fingerprint or face instead of a password");
  return {
    label: label,
    icon: ICONS.key,
    title: title,
    onSelect: function () { PolarisPasskeys.open({ onChange: refreshPasskeyState }); },
  };
}

const ICONS = {
  grid: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>',
  mapPin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z"/><circle cx="12" cy="10" r="3"/></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 21l-7-5-7 5V5a2 2 0 012-2h10a2 2 0 012 2z"/></svg>',
  monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect class="ac" x="2" y="3" width="20" height="14" rx="2" ry="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
  // The pulse's accent is a gradient, not a whole shape: red at the spike
  // tips (y 3 and 21), the entry's own colour across the baseline at y 12.
  // Only the active entry points its stroke at it (styles.css → .ac-tips).
  activity: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><defs><linearGradient id="ac-activity-tips" gradientUnits="userSpaceOnUse" x1="0" y1="3" x2="0" y2="21"><stop offset="0.25" style="stop-color:var(--color-brand-red)"/><stop offset="0.45" style="stop-color:currentColor"/><stop offset="0.55" style="stop-color:currentColor"/><stop offset="0.75" style="stop-color:var(--color-brand-red)"/></linearGradient></defs><polyline class="ac-tips" points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  plug: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path class="ac" d="M18 8v5a6 6 0 01-12 0V8h12z"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87"/><path d="M16 3.13a4 4 0 010 7.75"/></svg>',
  bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8a6 6 0 00-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 01-3.46 0"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><polyline points="9 12 11 14 15 10"/></svg>',
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3L21 2"/><path d="M17 6l3 3"/><path d="M14 9l3 3"/></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  share2: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>',
  zap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  // Sidebar icons. The shape marked class="ac" is stroked in brand red
  // when its nav entry is the active page (styles.css → .sidebar-nav a.active .ac).
  layoutDashboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect class="ac" x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>',
  network: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="16" y="16" width="6" height="6" rx="1"/><rect x="2" y="16" width="6" height="6" rx="1"/><rect class="ac" x="9" y="2" width="6" height="6" rx="1"/><path d="M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"/><path d="M12 12V8"/></svg>',
  workflow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect class="ac" x="3" y="3" width="8" height="8" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect x="13" y="13" width="8" height="8" rx="2"/></svg>',
  route: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle class="ac" cx="18" cy="5" r="3"/></svg>',
  blocks: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect class="ac" x="8" y="2" width="8" height="5" rx="1"/><rect x="2" y="17" width="6" height="5" rx="1"/><rect x="9" y="17" width="6" height="5" rx="1"/><rect x="16" y="17" width="6" height="5" rx="1"/><path d="M12 7v10M5 17v-3h14v3"/></svg>',
  bot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="11" width="18" height="10" rx="2"/><circle class="ac" cx="12" cy="5" r="2"/><path class="ac" d="M12 7v4"/><line x1="8" y1="16" x2="8.01" y2="16"/><line x1="16" y1="16" x2="16.01" y2="16"/></svg>',
  shieldUser: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><circle class="ac" cx="12" cy="9" r="2.5"/><path class="ac" d="M8 16a4 4 0 0 1 8 0"/></svg>',
  // Round caps are load-bearing: the dot is a 0.01-long line, invisible
  // under butt caps, which left a bare curl instead of a question mark.
  help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  logout: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle class="ac" cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>',
};

function renderNav() {
  const current = window.location.pathname;
  const sidebar = document.getElementById("sidebar");
  if (!sidebar) return;

  const visibleItems = NAV_ITEMS.filter(function (item) {
    if (item.adminOnly) return isAdmin();
    if (item.perm) return permAtLeast(item.perm[0], item.perm[1]);
    if (item.anyPerm) {
      return item.anyPerm.some(function (pair) { return permAtLeast(pair[0], pair[1]); });
    }
    return true;
  });

  // The strip's art URL, versioned so it paints from cache (see _brandArtUrl).
  var bandSrc = _brandArtUrl(THEME_BAND_ART);
  sidebar.innerHTML = `
    <div class="sidebar-brand">
      <img alt="" class="sidebar-logo brand-mark brand-mark-sidebar" decoding="sync" style="visibility:hidden">
      <h1 style="font-size:1.1rem;font-weight:600;margin:0.5rem 0 0;color:var(--color-text-primary);text-align:center;visibility:hidden;display:none">Polaris</h1>
      <p style="font-size:0.78rem;color:var(--color-text-tertiary);margin:0.15rem 0 0;text-align:center;visibility:hidden">Network Management Tool</p>
    </div>
    <ul class="sidebar-nav">
      ${visibleItems.map(item => {
        let isActive = current === item.href || (item.href === "/" && (current === "/index.html" || current === "/"));
        // IPAM absorbs the legacy /blocks.html and /subnets.html surfaces;
        // mark the IPAM entry active when the user is on those URLs (they
        // get redirected by the express layer but the active class needs
        // to match either form pre-redirect on hard reloads).
        if (item.href === "/ipam.html" && (current === "/blocks.html" || current === "/subnets.html")) {
          isActive = true;
        }
        let dot = "";
        if (item.href === "/events.html") {
          // Single sidebar alert dot. Lives only on Events — the page whose
          // Alerts panel holds conflicts, the push queue and stale
          // reservations. Red for a pending conflict or a failed push, yellow
          // for stale reservations or pushes still retrying; red takes
          // precedence (see refreshConflictDot). There is intentionally no
          // second dot.
          dot = '<span class="nav-conflict-dot" id="nav-conflict-dot" style="display:none"></span>';
        }
        return `<li><a href="${item.href}" class="${isActive ? "active" : ""}">${ICONS[item.icon]}<span>${item.label}</span>${dot}</a></li>`;
      }).join("")}
    </ul>
    <div style="margin-top:auto">
      <div id="role-review-status" class="query-status role-review-status" style="display:none"></div>
      <div id="integration-failed-status" class="query-status integration-failed-status" style="display:none"></div>
      <div id="fmg-proxy-advice" class="query-status fmg-proxy-advice" style="display:none"></div>
      <div id="signing-failure-alert" class="query-status signing-failure-alert" style="display:none"></div>
      <div id="platform-advisory-alert" style="display:none"></div>
      <div id="update-status" class="query-status update-status" style="display:none"></div>
      <div id="query-status" class="query-status" style="display:none"></div>
      <div id="capacity-critical-alert" class="capacity-critical-alert" style="display:none"></div>
      ${(isAdmin() || canManageAssets() || permAtLeast("credentials", "write") || permAtLeast("firmware", "read")) ? `<div style="padding:0.5rem 0.5rem 0;border-top:1px solid var(--color-border-light)">
        <a href="/server-settings.html" class="sidebar-bottom-link${current === '/server-settings.html' ? ' active' : ''}">${ICONS.settings}<span>Server Settings</span></a>
      </div>` : ''}
      <!-- The theme band sits here, below Server Settings and above the
           version line. Push enrollment and logout stay in the user menu
           behind the page-header badge (renderUserBadge) — push in
           particular must stay reachable for an alerts:read role that cannot
           open /automations.html, where the only enrollment control once
           lived. The padding/border pair depends on whether the Server
           Settings block above rendered: without it this block owns the
           separator from the nav.

           One click steps to the next theme and the band travels to bring that
           theme's hour to the CENTRE of the window; noon → nightfall fades
           through the afternoon waypoint on the way. No menu opens. The click
           is handled by the delegated listener next to advanceTheme() — do NOT
           wire one here as well, or a click advances two steps.

           Deliberately bare: no caption naming the theme and no centre marker.
           The artwork under the middle of the window is the whole of the
           visual answer, which is why the aria-label is the only place the
           theme is named and must stay (and must keep being repainted by
           _setTheme) — without it this is an unlabelled button that changes
           every colour on the page. NOTE this comment lives inside a template
           literal: a backtick anywhere in it ends the string, and the page
           dies on a SyntaxError with the sidebar never rendering at all.

           The art is repeated THREE times on purpose — the track is anchored
           one strip width left of centre, so copies one and three cover
           the window on either side at every position a leg can reach, and
           travelling off the end of one copy lands on identical pixels in the
           next (which is what lets the JS subtract a strip width unseen). Two
           copies leave bare surface beside the art just before the seam is
           normalised away. The track carries NO position here: it has to be
           measured against the rendered art, so _seatThemeBands() below is
           what places it once this markup is in the document. -->
      <div style="padding:${(isAdmin() || canManageAssets()) ? '0.25rem' : '0.5rem'} 0.5rem 0.5rem;${(isAdmin() || canManageAssets()) ? '' : 'border-top:1px solid var(--color-border-light);'}">
        <button type="button" id="btn-theme-band" class="theme-band" aria-label="Time of day: ${_getTheme(_getCurrentTheme()).label}. Move through the day.">
          <span class="theme-band-window">
            <span class="theme-band-track" id="theme-band-track">
              <img src="${bandSrc}" width="${THEME_BAND_ART_W}" height="${THEME_BAND_ART_H}" decoding="sync" alt="" draggable="false">
              <img src="${bandSrc}" width="${THEME_BAND_ART_W}" height="${THEME_BAND_ART_H}" decoding="sync" alt="" draggable="false">
              <img src="${bandSrc}" width="${THEME_BAND_ART_W}" height="${THEME_BAND_ART_H}" decoding="sync" alt="" draggable="false">
            </span>
          </span>
        </button>
      </div>
      <div id="sidebar-version" style="padding:0 0.75rem 0.75rem;text-align:center;font-size:0.7rem;color:var(--color-text-tertiary);letter-spacing:0.02em"></div>
    </div>
  `;


  // The band has to be placed AFTER the markup lands, not interpolated into
  // it: its position is measured against the rendered width of the artwork,
  // which depends on the band's height and the display's pixel ratio and is
  // unknowable while this is still a string. renderNav also rebuilds the whole
  // rail, so every re-render hands _paintThemeBands a brand-new track that has
  // never been positioned — an unseated one sits at the strip's left edge and
  // the next click travels from there instead of from the theme showing.
  _seatThemeBands();

  wireNotificationPrefs();
  wireTotpState();
  wirePasskeyState();

  // Wire up query status indicator
  _onQueriesChanged = renderQueryStatus;

  // Every sidebar poller rides this instead of a bare setInterval: a
  // backgrounded tab stops asking (appmap.js's `if (!document.hidden)` gate,
  // generalized), and coming back re-reads immediately rather than waiting out
  // up to a full interval on stale numbers. Six uncoordinated intervals here
  // were ~39 requests/minute per open tab, indefinitely, whether or not anyone
  // was looking — multiplied by tabs and operators, that was the largest
  // server-side cost in the frontend audit.
  function pollVisible(fn, ms) {
    var timer = setInterval(function () { if (!document.hidden) fn(); }, ms);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) fn();
    });
    return timer;
  }

  // Poll server for background discoveries (e.g. integration discovery after navigation)
  var _serverDiscoveries = [];
  async function pollDiscoveries() {
    try {
      var result = await api.integrations.discoveries();
      _serverDiscoveries = result.discoveries || [];
    } catch (_) {
      _serverDiscoveries = [];
    }
    renderQueryStatus();
    if (typeof window._onDiscoveriesChanged === "function") window._onDiscoveriesChanged(_serverDiscoveries);
  }
  pollDiscoveries();
  pollVisible(pollDiscoveries, 4000);

  // Expose for renderQueryStatus closure and for callers that need an immediate refresh
  window._getServerDiscoveries = function () { return _serverDiscoveries; };
  window._pollDiscoveries = pollDiscoveries;

  // Live firmware flashes (business rule 138) share the discoveries' panel:
  // asset, who started it, the stage it is on, and an Abort. Whoever can open
  // an asset (assets:read) can watch its flash; Abort needs assets:write.
  // Self-paced like the update poller below — 5 s while a flash is live, 15 s
  // otherwise — and a hidden tab stops asking.
  var _firmwareRuns = [];
  var _firmwareTimer = null;
  async function pollFirmwareRuns() {
    try {
      var result = await api.assets.activeFirmwareRuns();
      _firmwareRuns = (result && result.runs) || [];
    } catch (_) {
      _firmwareRuns = [];
    }
    renderQueryStatus();
  }
  function _scheduleFirmwarePoll() {
    if (_firmwareTimer) clearTimeout(_firmwareTimer);
    _firmwareTimer = setTimeout(function () {
      if (document.hidden) { _scheduleFirmwarePoll(); return; }
      pollFirmwareRuns().then(_scheduleFirmwarePoll, _scheduleFirmwarePoll);
    }, _firmwareRuns.length ? 5000 : 15000);
  }
  if (permAtLeast("assets", "read")) {
    pollFirmwareRuns().then(_scheduleFirmwarePoll, _scheduleFirmwarePoll);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) pollFirmwareRuns().then(_scheduleFirmwarePoll, _scheduleFirmwarePoll);
    });
  }
  window._getFirmwareRuns = function () { return _firmwareRuns; };
  // The card calls this right after a flash starts, so the panel shows it
  // without sitting out the idle interval.
  window._pollFirmwareRuns = function () {
    if (!permAtLeast("assets", "read")) return Promise.resolve();
    return pollFirmwareRuns().then(_scheduleFirmwarePoll, _scheduleFirmwarePoll);
  };

  // ─── New-user role-review notifications ────────────────────────────────
  // Admin-only sidebar panel. Lists users who just completed their first
  // login so an admin can decide whether to promote them off the default
  // role. Dismiss is global — clearing the flag hides the entry for every
  // admin at once.
  var _roleReviewUsers = [];
  async function pollRoleReviewNotifications() {
    if (!isAdmin()) return;
    try {
      var result = await api.users.roleReviewNotifications();
      _roleReviewUsers = (result && result.users) || [];
    } catch (_) {
      _roleReviewUsers = [];
    }
    renderRoleReviewStatus();
  }
  if (isAdmin()) {
    pollRoleReviewNotifications();
    pollVisible(pollRoleReviewNotifications, 30000);
  }
  window._pollRoleReviewNotifications = pollRoleReviewNotifications;
  window._getRoleReviewUsers = function () { return _roleReviewUsers; };

  // ─── Failed-integration notice ────────────────────────────────────────
  // Sidebar panel surfacing integrations whose most recent credential test
  // failed. lastTestOk changes only when an operator runs Test Connection,
  // so polling at 30 s is plenty — the underlying state changes slowly.
  // Silently degrades on permission denial (the route requires
  // integrations=read; users without it just see nothing).
  var _failedIntegrations = [];
  // FortiManager integrations still on the proxy transport with more gates than
  // the server's throughput threshold. Rides the same payload deliberately —
  // see the route comment; a slow-moving advisory does not deserve its own poll.
  var _fmgProxyAdvice = [];
  async function pollFailedIntegrations() {
    try {
      var result = await api.integrations.healthSummary();
      _failedIntegrations = (result && result.failed) || [];
      _fmgProxyAdvice = (result && result.proxyAdvice) || [];
    } catch (_) {
      _failedIntegrations = [];
      _fmgProxyAdvice = [];
    }
    renderIntegrationFailedStatus();
    renderFmgProxyAdvice();
  }
  pollFailedIntegrations();
  pollVisible(pollFailedIntegrations, 30000);
  window._getFailedIntegrations = function () { return _failedIntegrations; };
  window._getFmgProxyAdvice = function () { return _fmgProxyAdvice; };

  // ─── Agent code-signing failure alert ─────────────────────────────────
  // Dismissable sidebar alert: the last agent build shipped UNSIGNED
  // Windows binaries (code signing enabled but failed — the build is
  // fail-open by design). Visible only to roles that can deploy agents
  // (assets:write — same gate as the per-asset agent install routes).
  // Dismissal is per-user + per-failure: the localStorage key stores the
  // failure's `at` stamp, so a NEW failure re-shows the alert. Cleared
  // server-side by the next fully-signed build or by disabling signing.
  var _signingFailure = null;
  async function pollSigningAlert() {
    if (!canManageAssets()) return;
    try {
      var result = await api.assets.agentSigningAlert();
      _signingFailure = (result && result.failure) || null;
    } catch (_) {
      _signingFailure = null;
    }
    renderSigningFailureAlert();
  }
  if (canManageAssets()) {
    pollSigningAlert();
    pollVisible(pollSigningAlert, 30000);
  }
  window._getSigningFailure = function () { return _signingFailure; };

  // ─── Open security advisories on this host's platform ─────────────────
  // Dismissable sidebar alert naming every installed component below its
  // track's securityFloor (Platform Lifecycle grade `unpatched`). Shown to
  // roles that can change server settings — the people who act on it.
  // Reads the same memoised payload as the Maintenance card (6 h server-side
  // memo), so a slow poll costs nothing; the data only moves when a package
  // is upgraded or Polaris updates its dataset, and both restart the app.
  var _platformAdvisories = [];
  async function pollPlatformAdvisories() {
    if (!permAtLeast("serverSettingsSystem", "write")) return;
    try {
      var result = await api.serverSettings.getPlatformLifecycle();
      _platformAdvisories = ((result && result.components) || []).filter(function (c) {
        return c.grade && c.grade.state === "unpatched" && c.grade.securityFloor;
      });
    } catch (_) {
      _platformAdvisories = [];
    }
    renderPlatformAdvisoryAlert();
  }
  if (permAtLeast("serverSettingsSystem", "write")) {
    pollPlatformAdvisories();
    pollVisible(pollPlatformAdvisories, 600000);
  }
  window._getPlatformAdvisories = function () { return _platformAdvisories; };

  // ─── In-app update progress ───────────────────────────────────────────
  // Sidebar panel that mirrors the discovery indicator while an in-app
  // update is being applied (Server Settings → Maintenance kicks it off,
  // but it should be visible from any page). Shown to EVERY signed-in user —
  // the update restarts the app under all of them — and only while the update
  // is actually running (state applying/restarting). It used to be admin-only
  // because the full /updates/status is serverSettingsSystem-gated, so the
  // people the restart surprised were exactly the ones never told. Callers who
  // can read the full status keep reading it (the panel then shows the step's
  // message too); everyone else reads /updates/activity, an auth-only
  // projection carrying just the state and the current step's name.
  var _updateStatus = null;
  var _updateFullStatus = permAtLeast("serverSettingsSystem", "read");
  async function pollUpdateProgress() {
    try {
      _updateStatus = _updateFullStatus
        ? await api.serverSettings.getUpdateStatus()
        : await api.serverSettings.getUpdateActivity();
    } catch (_) {
      // Mid-restart the web process is briefly unreachable and the poll
      // fails. Keep the last known status so the panel persists across the
      // restart window instead of flickering out; only clear it when we
      // weren't already mid-update.
      if (!(_updateStatus && (_updateStatus.state === "applying" || _updateStatus.state === "restarting"))) {
        _updateStatus = null;
      }
    }
    renderUpdateStatus();
  }
  // Self-scheduling instead of a flat interval: 5 s while an update is
  // actually mid-flight (responsive enough for per-step progress), 15 s
  // otherwise. It was a flat 5 s for the whole session — 12 requests a
  // minute, forever, to learn that no update is running — then 60 s idle,
  // which held only for the admin who clicked Apply (Apply kicks the poller):
  // every OTHER open tab could sleep through the whole applying phase and
  // meet the restart with no warning. 15 s is an in-memory read. A hidden tab
  // stops asking unless an update IS in flight, where the operator may well
  // switch away and back.
  var _updateTimer = null;
  function _updateApplying() {
    return !!(_updateStatus && (_updateStatus.state === "applying" || _updateStatus.state === "restarting"));
  }
  function _scheduleUpdatePoll() {
    if (_updateTimer) clearTimeout(_updateTimer);
    _updateTimer = setTimeout(_runUpdatePoll, _updateApplying() ? 5000 : 15000);
  }
  function _runUpdatePoll() {
    if (document.hidden && !_updateApplying()) { _scheduleUpdatePoll(); return; }
    pollUpdateProgress().then(_scheduleUpdatePoll, _scheduleUpdatePoll);
  }
  pollUpdateProgress().then(_scheduleUpdatePoll, _scheduleUpdatePoll);
  // Same immediate re-read every pollVisible() poller gets on un-hiding: an
  // update that started while the tab was in the background is already
  // several steps in, and the panel exists to be seen — waiting out the
  // remaining idle interval can outlast the whole applying phase.
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) window._pollUpdateProgress();
  });
  // Callers that just kicked an update (or want the panel fresh now) get an
  // immediate read AND a re-paced loop — without this an Apply click could
  // sit out the idle interval before the sidebar panel showed progress. The
  // Apply button in server-settings.js is the one caller that MUST use this:
  // with a short applying phase, the sidebar otherwise slept through the
  // entire update and the panel never appeared at all.
  window._pollUpdateProgress = function () {
    return pollUpdateProgress().then(function (r) { _scheduleUpdatePoll(); return r; }, function (e) { _scheduleUpdatePoll(); throw e; });
  };
  window._getUpdateStatus = function () { return _updateStatus; };

  // Inject global search bar + user badge into page header
  renderGlobalSearch();
  renderUserBadge();

  // Single Events-page sidebar dot — poll every 30 s; exposed on window so
  // events.js can refresh it after operator actions. Combines every
  // Events-page alert signal — everything the Alerts panel shows: discovery
  // conflicts and permanently failed pushes (danger), pushes still retrying
  // and stale-reservation alerts (warning). Red precedence, so a danger
  // signal is never masked by a warning one. There is no separate IPAM dot.
  async function refreshConflictDot() {
    var dot = document.getElementById("nav-conflict-dot");
    if (!dot) return;
    try {
      var counts = await Promise.all([
        canReviewConflicts()
          ? api.conflicts.count().catch(function () { return { count: 0 }; })
          : Promise.resolve({ count: 0 }),
        api.reservations.pushQueueCount().catch(function () { return { count: 0, failed: 0 }; }),
        api.reservations.alertsCount().catch(function () { return { count: 0 }; }),
      ]);
      var conflictCount = (counts[0] && counts[0].count) || 0;
      var queueCount = (counts[1] && counts[1].count) || 0;
      var failedCount = (counts[1] && counts[1].failed) || 0;
      var alertCount = (counts[2] && counts[2].count) || 0;
      // A push that failed for good is drawn red in the push queue, so it is
      // danger here too — only stale alerts and pushes still retrying are a
      // warning. Same rule as the Alerts button's badge (events.js).
      var dangerCount = conflictCount + failedCount;
      var total = conflictCount + queueCount + alertCount;
      dot.style.display = total > 0 ? "inline-block" : "none";
      // Red (danger) wins over yellow (warning).
      dot.classList.toggle("nav-conflict-dot--warning", dangerCount === 0 && total > 0);
    } catch (_) {}
  }
  refreshConflictDot();
  pollVisible(refreshConflictDot, 30000);
  window.refreshConflictDot = refreshConflictDot;

  // Re-apply branding when it already loaded — the brand block above renders
  // visibility:hidden until applyBranding clears it, and on pages that re-run
  // renderNav after boot (map.js re-renders after its own fetchCurrentUser)
  // the fetchBranding() apply can land BEFORE that re-render, leaving the
  // logo / app name / version invisible until the next full page load.
  if (_branding) applyBranding(_branding, true);
}

function _getUserInitials(username) {
  if (!username) return "?";
  var parts = username.replace(/[._-]/g, " ").trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  return username.substring(0, 2).toUpperCase();
}

function _getInitialsColor(username) {
  var hash = 0;
  for (var i = 0; i < (username || "").length; i++) hash = username.charCodeAt(i) + ((hash << 5) - hash);
  var colors = ["#4a9eff", "#34d399", "#f59e0b", "#f472b6", "#a78bfa", "#fb923c", "#38bdf8", "#4ade80"];
  return colors[Math.abs(hash) % colors.length];
}

function _getRoleLabel(role) {
  switch (role) {
    case "admin":        return "Admin";
    case "networkadmin": return "Network Admin";
    case "assetsadmin":  return "Assets Admin";
    case "user":         return "User";
    default:             return role || "";
  }
}

function _getRoleBadgeClass(role) {
  switch (role) {
    case "admin":        return "badge-admin";
    case "networkadmin": return "badge-network-admin";
    case "assetsadmin":  return "badge-assets-admin";
    case "user":         return "badge-available";
    default:             return "badge-readonly";
  }
}

// ─── Role badge color helpers ────────────────────────────────────────────────
// A role can carry a stored `color` (#rrggbb). When present it drives the badge
// inline (translucent fill + solid text + border, matching the .badge-* CSS
// recipe) so renamed built-ins and custom roles keep their color. When absent,
// callers fall back to the legacy name-keyed badge classes above.

// Inline style string for a role badge given its stored color — only the
// `--hue` of a `.hue-pill` (styles.css), so the caller's badge must carry that
// class. Returns "" when the color is missing/invalid so the caller can fall
// back to a CSS class. The label is never the raw colour: a role coloured pale
// yellow or white would vanish on daylight, a navy one on nightfall.
function roleBadgeStyleFromColor(color) {
  var m = /^#?([0-9a-fA-F]{6})$/.exec(String(color || "").trim());
  return m ? "--hue:#" + m[1] : "";
}

// A pleasant random `#rrggbb` for the new-role color picker default — random
// hue, fixed mid saturation/lightness so every default reads as a usable badge.
function randomRoleColor() {
  var h = Math.floor(Math.random() * 360), s = 0.62, l = 0.55;
  var c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2;
  var rgb = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x]
    : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return "#" + rgb.map(function (v) {
    return ("0" + Math.round((v + m) * 255).toString(16)).slice(-2);
  }).join("");
}

// ─── Global search ──────────────────────────────────────────────────────────
// Injects a search input into .page-header on every authenticated page. Ctrl/Cmd+K
// focuses it; typing queries /api/v1/search and renders a grouped dropdown.

var _searchDebounceTimer = null;
var _searchLastQuery = "";
var _searchActiveResults = null;

function _searchPlaceholder() {
  var path = window.location.pathname;
  if (path.indexOf("/assets.html") !== -1) return "Search assets, hostnames, MACs, serials…";
  if (path.indexOf("/subnets.html") !== -1) return "Search networks, CIDRs, reservations, IPs…";
  if (path.indexOf("/blocks.html") !== -1) return "Search blocks, CIDRs, networks…";
  if (path.indexOf("/events.html") !== -1) return "Search everything — IPs, MACs, hosts, assets…";
  return "Search IPs, CIDRs, hosts, MACs, assets… (Ctrl+K)";
}

function renderGlobalSearch() {
  var pageHeader = document.querySelector(".page-header");
  if (!pageHeader) return;
  if (pageHeader.querySelector(".global-search")) return; // already mounted

  // The Ctrl+K shortcut below, advertised in the box. CSS shows it only while
  // the box is empty and unfocused, so it never sits under typed text, the
  // clear button or the spinner; aria-keyshortcuts says it to a screen reader.
  var nav = typeof navigator !== "undefined" ? navigator : {};
  var mac = /Mac|iPhone|iPad/.test(nav.platform || nav.userAgent || "");
  var wrap = document.createElement("div");
  wrap.className = "global-search";
  wrap.innerHTML =
    '<input type="search" id="global-search-input" autocomplete="off" spellcheck="false" placeholder="' + escapeHtml(_searchPlaceholder()) + '"' +
      ' aria-keyshortcuts="' + (mac ? "Meta+K" : "Control+K") + '">' +
    '<kbd class="global-search-kbd" aria-hidden="true">' + (mac ? "⌘ K" : "Ctrl K") + '</kbd>' +
    '<span id="global-search-spinner" class="global-search-spinner" hidden aria-hidden="true"></span>' +
    '<button type="button" id="global-search-gear" class="global-search-gear" title="Search settings" aria-label="Search settings" aria-haspopup="dialog" aria-expanded="false">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="3"/>' +
      '<path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>' +
      '</svg></button>' +
    '<div id="global-search-dropdown" class="global-search-dropdown" style="display:none"></div>' +
    '<div id="global-search-settings" class="global-search-settings" role="dialog" aria-label="Search settings" hidden></div>';

  // Insert between h2 and page-header-actions (if present)
  var actions = pageHeader.querySelector(".page-header-actions");
  if (actions) pageHeader.insertBefore(wrap, actions);
  else pageHeader.appendChild(wrap);

  var input = document.getElementById("global-search-input");
  var dropdown = document.getElementById("global-search-dropdown");

  input.addEventListener("input", function () {
    var q = input.value.trim();
    saveSearchDraft(input.value);
    clearTimeout(_searchDebounceTimer);
    if (q.length < 2) {
      // Empty input → fall back to the focus-state shortcut hints so
      // operators see the scope abbreviations again the moment they
      // clear the box. A 1-char query still hides the dropdown so
      // accidental keystrokes don't flash the hint panel.
      if (q.length === 0) _showSearchShortcutHints();
      else { dropdown.style.display = "none"; dropdown.innerHTML = ""; }
      _searchLastQuery = "";
      _searchActiveResults = null;
      _setSearchBusy(false);
      return;
    }
    _searchDebounceTimer = setTimeout(function () { _performSearch(q); }, 180);
  });

  input.addEventListener("keydown", function (e) {
    if (e.key === "Escape") { input.blur(); _hideSearchDropdown(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter") {
      _handleSearchKeyNav(e);
    }
  });

  // An empty box always opens on the shortcuts (and the recent searches
  // above them) — never on an earlier query's results, which would be
  // results for text no longer in the box. Text still in the box (the
  // operator clicked away without picking) brings its results back; text
  // restored from the draft on a new page has none cached yet, so it is
  // searched again. Focus never selects the text — the operator clicks to
  // place the cursor, and Ctrl/⌘+A (native; nothing intercepts it in a
  // field — see _rowSelectKeyTbody) selects it all to overwrite.
  input.addEventListener("focus", function () {
    _hideSearchSettings();
    var q = input.value.trim();
    if (!q) _showSearchShortcutHints();
    else if (_searchActiveResults) dropdown.style.display = "block";
    // A bare scope prefix (a shortcut hint just clicked) is not a query yet:
    // leave the hints up.
    else if (q.length >= 2 && !/^\w+:$/.test(q)) _performSearch(q);
  });
  _restoreSearchDraft(input);

  var gear = document.getElementById("global-search-gear");
  gear.addEventListener("click", function (e) {
    e.stopPropagation();
    var panel = document.getElementById("global-search-settings");
    if (panel.hidden) { _showSearchSettings(); return; }
    _hideSearchSettings();
    if (input.value.trim() && _searchActiveResults) dropdown.style.display = "block";
  });
  _syncSearchGear();

  document.addEventListener("click", function (e) {
    if (!wrap.contains(e.target)) { _hideSearchDropdown(); _hideSearchSettings(); }
  });
  document.addEventListener("keydown", function (e) {
    var panel = document.getElementById("global-search-settings");
    if (e.key === "Escape" && panel && !panel.hidden) { _hideSearchSettings(); gear.focus(); }
  });

  // Ctrl+K / Cmd+K — focus the search globally
  document.addEventListener("keydown", function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      input.focus();
      input.select();
    }
  });
}

// ─── Global search settings (the gear) ──────────────────────────────────────
// Which assets the box returns: monitored and/or unmonitored, and which
// lifecycle states. Per user, kept in this browser under the same
// "polaris-prefs-<name>-<username>" shape as the asset panel's chart prefs.
// Narrows the Assets and Device Map groups only — blocks, networks,
// reservations, IPs and IPsec hits are not assets and are never filtered.
// The server applies it (searchService's SearchAssetFilter), so a scoped
// `a:` search's 200-row budget is spent on rows that will be shown.

var SEARCH_MONITORED_OPTIONS = [
  { value: "monitored",   label: "Monitored" },
  { value: "unmonitored", label: "Unmonitored" },
];
var SEARCH_STATUS_OPTIONS = [
  { value: "active",         label: "Active" },
  { value: "maintenance",    label: "Maintenance" },
  { value: "storage",        label: "Storage" },
  { value: "decommissioned", label: "Decommissioned" },
  { value: "disabled",       label: "Disabled" },
  { value: "quarantined",    label: "Quarantined" },
];
var SEARCH_DEFAULT_PREFS = { monitored: ["monitored", "unmonitored"], status: ["active", "maintenance"] };

function _searchPrefsKey() {
  return "polaris-prefs-search-" + (typeof currentUsername === "string" && currentUsername ? currentUsername : "");
}

/** The signed-in user's search filter, { monitored: [...], status: [...] }. */
function loadSearchPrefs() {
  var stored = null;
  try { stored = JSON.parse(localStorage.getItem(_searchPrefsKey()) || "null"); } catch (_) {}
  // Unknown values are dropped (an option renamed since it was saved); a
  // missing or malformed list falls back to its default, an empty one stays.
  function pick(list, options, fallback) {
    if (!Array.isArray(list)) return fallback.slice();
    return options.map(function (o) { return o.value; }).filter(function (v) { return list.indexOf(v) !== -1; });
  }
  return {
    monitored: pick(stored && stored.monitored, SEARCH_MONITORED_OPTIONS, SEARCH_DEFAULT_PREFS.monitored),
    status: pick(stored && stored.status, SEARCH_STATUS_OPTIONS, SEARCH_DEFAULT_PREFS.status),
  };
}

function saveSearchPrefs(p) {
  try { localStorage.setItem(_searchPrefsKey(), JSON.stringify(p)); } catch (_) {}
}

function _searchPrefsAreDefault(p) {
  return p.monitored.join(",") === SEARCH_DEFAULT_PREFS.monitored.join(",") &&
    p.status.join(",") === SEARCH_DEFAULT_PREFS.status.join(",");
}

// The gear takes the accent colour while the filter differs from the
// default, so a search that "can't find" a device points at the reason.
function _syncSearchGear() {
  var gear = document.getElementById("global-search-gear");
  if (!gear) return;
  var custom = !_searchPrefsAreDefault(loadSearchPrefs());
  gear.classList.toggle("is-custom", custom);
  gear.title = custom ? "Search settings (changed from the default)" : "Search settings";
}

function _showSearchSettings() {
  var panel = document.getElementById("global-search-settings");
  var gear = document.getElementById("global-search-gear");
  if (!panel) return;
  _hideSearchDropdown();
  var p = loadSearchPrefs();
  function boxes(key, options) {
    return options.map(function (o) {
      return '<label class="gs-setting"><input type="checkbox" data-pref="' + key + '" value="' + o.value + '"' +
        (p[key].indexOf(o.value) !== -1 ? " checked" : "") + '> ' + escapeHtml(o.label) + '</label>';
    }).join("");
  }
  panel.innerHTML =
    '<div class="gs-group-label">Assets</div>' +
    '<div class="gs-settings-grid">' + boxes("monitored", SEARCH_MONITORED_OPTIONS) + '</div>' +
    '<div class="gs-group-label">Device states</div>' +
    '<div class="gs-settings-grid">' + boxes("status", SEARCH_STATUS_OPTIONS) + '</div>' +
    '<div class="gs-settings-foot">' +
      '<span>Applies to asset and Device Map results</span>' +
      '<button type="button" class="btn btn-sm btn-secondary" id="global-search-settings-reset">Reset to defaults</button>' +
    '</div>';
  panel.hidden = false;
  if (gear) gear.setAttribute("aria-expanded", "true");

  function onChange() {
    var next = { monitored: [], status: [] };
    panel.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
      if (cb.checked) next[cb.getAttribute("data-pref")].push(cb.value);
    });
    saveSearchPrefs(next);
    _syncSearchGear();
    // A query already in the box is re-run under the new filter, so the
    // results are current the moment the panel closes.
    var input = document.getElementById("global-search-input");
    var q = input ? input.value.trim() : "";
    if (q.length >= 2) _performSearch(q);
  }
  panel.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
    cb.addEventListener("change", onChange);
  });
  document.getElementById("global-search-settings-reset").addEventListener("click", function () {
    panel.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
      cb.checked = SEARCH_DEFAULT_PREFS[cb.getAttribute("data-pref")].indexOf(cb.value) !== -1;
    });
    onChange();
  });
}

function _hideSearchSettings() {
  var panel = document.getElementById("global-search-settings");
  var gear = document.getElementById("global-search-gear");
  if (panel) panel.hidden = true;
  if (gear) gear.setAttribute("aria-expanded", "false");
}

// Toggle the in-flight spinner on the right edge of the search bar.
function _setSearchBusy(busy) {
  var spinner = document.getElementById("global-search-spinner");
  if (spinner) spinner.hidden = !busy;
}

async function _performSearch(q) {
  var dropdown = document.getElementById("global-search-dropdown");
  _searchLastQuery = q;
  _setSearchBusy(true);
  try {
    var results = await api.search.query(q, loadSearchPrefs());
    if (results.query !== _searchLastQuery) return; // stale response — a newer query owns the spinner
    _searchActiveResults = results;
    _renderSearchDropdown(results);
    // Re-run from the gear panel: the results wait behind it until it closes.
    var settings = document.getElementById("global-search-settings");
    if (settings && !settings.hidden) _hideSearchDropdown();
    _setSearchBusy(false);
  } catch (err) {
    if (q !== _searchLastQuery) return; // stale failure — don't clear a newer query's spinner
    dropdown.innerHTML = '<div class="global-search-empty">Search failed: ' + escapeHtml(err.message || "Unknown error") + '</div>';
    dropdown.style.display = "block";
    _setSearchBusy(false);
  }
}

// ─── Active-alert indicator ──────────────────────────────────────────────────
//
// Lives here rather than in assets.js because THREE surfaces draw it and only
// one of them is the assets page: the Assets list's Name column, the asset
// slide-over's Alerts tab, and the global search dropdown — which renders on
// every page, half of which never load assets.js. A guarded call from there
// would have shown the dot on some pages and not others, which is worse than
// not showing it at all.
//
// A dot beside the hostname in the Assets list, and the slide-over's Alerts tab
// itself, both saying "something is wrong with this device" in the colour of
// the WORST active alert on it. The animation lives in styles.css
// (.alert-strobe-* — including the prefers-reduced-motion opt-out); all these
// decide is the colour and whether it should be moving.
//
// Two properties worth keeping:
//   • THE COLOUR IS THE SAME VOCABULARY EVERYWHERE. assetAlertStrobeColor maps
//     each severity onto the SAME --color-sev-* token the .badge-level-* pills
//     and the acknowledge card read, so an alert looks the same severity in the
//     list, in the tab, in the slide-over table and in the email. An unknown
//     severity falls back to the danger token rather than to nothing: Polaris
//     is still asserting something is wrong, and a colourless indicator
//     understates that (business rule 36's posture on an unresolved severity).
//   • IT STROBES ONLY WHILE SOMETHING IS UNACKNOWLEDGED. An acknowledged alert
//     is still active and still marked — it has just stopped asking, which is
//     what keeps a wallboard of pulsing dots from becoming background noise.

/** Severity → the CSS colour the indicator takes. */
function assetAlertStrobeColor(severity) {
  var token = {
    notice: "--color-sev-notice",
    informational: "--color-sev-informational",
    info: "--color-sev-informational",
    warning: "--color-sev-warning",
    serious: "--color-sev-serious",
    error: "--color-sev-critical",
    critical: "--color-sev-critical",
  }[severity];
  return "var(" + (token || "--color-sev-critical") + ")";
}

/**
 * Severity rank, mirroring ALERT_SEVERITY_RANK in src/utils/alertSeverity.ts.
 * The browser cannot import that, and the server-side copy is what picks the
 * colour of the LIST's indicator — so the two must agree that `serious`
 * outranks `warning` or a device would strobe one colour in the list and
 * another in its own slide-over.
 */
function _alertSevRank(sev) {
  return { notice: 1, informational: 2, info: 2, warning: 3, serious: 4, error: 5, critical: 5 }[sev] || 0;
}

/**
 * The Assets-list dot, from the row's `activeAlert` summary
 * ({severity, count, unacknowledged}, or null when nothing is firing).
 *
 * The title says which of the two states it is in, because the difference
 * between "moving" and "not moving" is not something to make anyone squint at
 * — and it is the only thing a reduced-motion viewer has, the animation being
 * off for them entirely.
 */
function assetAlertDotHTML(asset) {
  return alertSummaryDotHTML(asset && asset.activeAlert);
}

/**
 * The same dot from a bare summary, for the callers that hold one without an
 * asset row around it — the search dropdown, whose hits carry `alert` (stamped
 * by `withAlertSummaries` in searchService). Same markup, so a device looks
 * equally alarmed whether it is found by scrolling or by typing its name.
 */
function alertSummaryDotHTML(a) {
  if (!a || !a.count) return "";
  var handled = !a.unacknowledged;
  var sev = a.severity || "critical";
  var title = a.count === 1
    ? "1 active " + sev + " alert" + (handled ? " — acknowledged" : "")
    : a.count + " active alerts, worst " + sev +
      (handled ? " — all acknowledged" : " — " + a.unacknowledged + " unacknowledged");
  return '<span class="alert-strobe-dot' + (handled ? " is-handled" : "") +
    '" style="--strobe-color:' + assetAlertStrobeColor(sev) + '"' +
    ' role="img" aria-label="' + escapeHtml(title) + '" title="' + escapeHtml(title) + '"></span>';
}

function _renderSearchDropdown(results) {
  var dropdown = document.getElementById("global-search-dropdown");
  var sites = results.sites || [];
  // Skip the virtual-Device-Map synthesis when the operator typed a
  // non-map scope prefix (`a:`, `r:`, `n:`, `b:` / long forms). The
  // backend already returns only that group's hits; synthesizing map
  // rows from the asset list would defeat the scope.
  var scopeMatch = (results.query || "").match(/^(block|asset|reservation|network|ipsec|vpn|b|a|r|n|v):/i);
  var endpointMapHits = scopeMatch ? [] : (results.assets || [])
    .filter(function (h) { return h.context && h.context.siteId; })
    .map(function (h) {
      return Object.assign({}, h, {
        context: Object.assign({}, h.context, { mapEntry: true }),
      });
    });
  var allSites = sites.concat(endpointMapHits);
  // IPsec tunnels + VPN connections (the asset IPsec tab's rows); absent from
  // a response an older server wrote.
  var ipsecHits = results.ipsec || [];
  var total = results.blocks.length + results.subnets.length + results.reservations.length + results.assets.length + results.ips.length + allSites.length + ipsecHits.length;
  if (total === 0) {
    // The gear's filter is always narrowing something (the default leaves out
    // four device states), so an empty result says where else to look.
    dropdown.innerHTML = '<div class="global-search-empty">No matches for "' + escapeHtml(results.query) + '"' +
      '<div class="global-search-empty-hint">Assets outside the search settings (the gear) are not shown.</div></div>';
    dropdown.style.display = "block";
    return;
  }

  // Asset/site hits carry `status` (the assets-table monitor pill, computed
  // server-side); map its kind onto the existing badge classes so the
  // dropdown pill matches the assets list exactly.
  var pillClassByKind = {
    "unmonitored": "badge-unmonitored",
    "up":          "badge-monitored",
    "warning":     "badge-monitor-warning",
    "down":        "badge-monitor-down",
    "recovering":  "badge-monitor-recovering",
    "pending":     "badge-monitor-recovering",
    "passive":     "badge-monitor-passive",
    "dep-down":    "badge-monitor-dep-down",
    "dep-test":    "badge-monitor-dep-test",
    "maintenance": "badge-maintenance",
    // An IPsec tunnel with some phase-2 selectors up and some down.
    "partial":     "badge-monitor-warning",
  };

  function section(label, hits) {
    if (!hits.length) return "";
    var rows = hits.map(function (h) {
      var pill = "";
      if (h.status && pillClassByKind[h.status.kind]) {
        pill = ' <span class="badge gs-item-pill ' + pillClassByKind[h.status.kind] + '">' + escapeHtml(h.status.label) + '</span>';
      }
      // Asset + site hits carry the same active-alert summary the Assets
      // list's dot reads (`h.alert`, one query for the whole result set), so a
      // device that strobes in the list strobes when you search for it. Before
      // the pill: the alert is the reason to look, the monitor state is the
      // detail — and a hit can carry both (an alerting device is often Up).
      var alertDot = h.alert ? alertSummaryDotHTML(h.alert) : "";
      return '<div class="gs-item" data-type="' + h.type + '" data-id="' + escapeHtml(h.id) + '"' +
        (h.context ? ' data-context="' + escapeHtml(JSON.stringify(h.context)) + '"' : '') + '>' +
        '<div class="gs-item-title">' + escapeHtml(h.title) + alertDot + pill + '</div>' +
        (h.subtitle ? '<div class="gs-item-sub">' + escapeHtml(h.subtitle) + '</div>' : '') +
      '</div>';
    }).join("");
    return '<div class="gs-group"><div class="gs-group-label">' + label + '</div>' + rows + '</div>';
  }

  // Page-aware section ordering — the section relevant to the page
  // the operator is currently on goes first so the most likely
  // intended pick is at the top of the dropdown. The remaining
  // sections fall through in a stable default order behind it.
  var sections = [
    { key: "ips",          label: "IP",          hits: results.ips },
    { key: "blocks",       label: "Blocks",      hits: results.blocks },
    { key: "subnets",      label: "Networks",    hits: results.subnets },
    { key: "reservations", label: "Reservations", hits: results.reservations },
    { key: "assets",       label: "Assets",      hits: results.assets },
    { key: "sites",        label: "Device Map",  hits: allSites },
    { key: "ipsec",        label: "IPsec / VPN", hits: ipsecHits },
  ];
  var pinned = _searchSectionForCurrentPage();
  if (pinned) {
    var idx = sections.findIndex(function (s) { return s.key === pinned; });
    if (idx > 0) {
      var hoisted = sections.splice(idx, 1)[0];
      sections.unshift(hoisted);
    }
  }
  var html = sections.map(function (s) { return section(s.label, s.hits); }).join("");

  dropdown.innerHTML = html;
  dropdown.style.display = "block";

  dropdown.querySelectorAll(".gs-item").forEach(function (el) {
    el.addEventListener("click", function () {
      var type = el.getAttribute("data-type");
      var id = el.getAttribute("data-id");
      var ctx = el.getAttribute("data-context");
      openSearchResult({ type: type, id: id, context: ctx ? JSON.parse(ctx) : null });
    });
  });
}

function _hideSearchDropdown() {
  var dropdown = document.getElementById("global-search-dropdown");
  if (dropdown) dropdown.style.display = "none";
}

// ─── Recent searches ────────────────────────────────────────────────────────
// The last RECENT_SEARCH_LIMIT queries the operator picked a result from,
// newest first, shown above the shortcuts. "Made a search" means opened a
// hit (openSearchResult) — recording every debounced keystroke would fill
// the list with "co", "cor", "core". sessionStorage, so the list lives as
// long as the browser TAB: it survives the page navigation a hit often
// causes, and a new tab starts empty. Keyed by username like the gear's
// settings, so a sign-out and sign-in as someone else in the same tab does
// not show them the previous user's searches.

var RECENT_SEARCH_LIMIT = 5;

function _recentSearchKey() {
  return "polaris-search-recent-" + (typeof currentUsername === "string" && currentUsername ? currentUsername : "");
}

/** This tab's recent searches, newest first. */
function loadRecentSearches() {
  var list = null;
  try { list = JSON.parse(sessionStorage.getItem(_recentSearchKey()) || "null"); } catch (_) {}
  if (!Array.isArray(list)) return [];
  return list.filter(function (q) { return typeof q === "string" && q.trim(); }).slice(0, RECENT_SEARCH_LIMIT);
}

/** Put `q` at the head of the list; an earlier copy (any case) moves up instead of repeating. */
function rememberRecentSearch(q) {
  q = String(q || "").trim();
  if (!q) return;
  var lower = q.toLowerCase();
  var next = [q].concat(loadRecentSearches().filter(function (r) { return r.toLowerCase() !== lower; }))
    .slice(0, RECENT_SEARCH_LIMIT);
  try { sessionStorage.setItem(_recentSearchKey(), JSON.stringify(next)); } catch (_) {}
}

// ─── Search draft ───────────────────────────────────────────────────────────
// What the operator typed and has not finished — no result opened yet. Kept
// while they click away (the input simply keeps it) and across a page load in
// the same tab (sessionStorage, written on every keystroke), so leaving a
// page mid-search costs nothing. Cleared by openSearchResult, and by emptying
// the box. Per user, like the recent searches.

function _searchDraftKey() {
  return "polaris-search-draft-" + (typeof currentUsername === "string" && currentUsername ? currentUsername : "");
}

function saveSearchDraft(text) {
  try {
    if (String(text || "").trim()) sessionStorage.setItem(_searchDraftKey(), String(text));
    else sessionStorage.removeItem(_searchDraftKey());
  } catch (_) {}
}

function loadSearchDraft() {
  try { return sessionStorage.getItem(_searchDraftKey()) || ""; } catch (_) { return ""; }
}

// Put this tab's draft back into a freshly mounted box. The username keys
// it, and on a first sign-in there is no cached user yet at mount — then
// wait for /auth/me. Never over text the operator typed in the meantime.
function _restoreSearchDraft(input) {
  function apply() {
    if (input.value) return;
    var draft = loadSearchDraft();
    if (draft) input.value = draft;
  }
  if (typeof currentUsername === "string" && currentUsername) apply();
  else if (typeof userReady !== "undefined" && userReady && typeof userReady.then === "function") userReady.then(apply);
}

// Show the scope-shortcut help panel when the search bar is focused with
// no query in flight. Clicking a hint pre-fills the input with the scope
// prefix and a trailing space so the operator can keep typing. This tab's
// recent searches sit above it; clicking one re-runs it.
function _showSearchShortcutHints() {
  var dropdown = document.getElementById("global-search-dropdown");
  if (!dropdown) return;
  var recent = loadRecentSearches();
  var recentHtml = recent.length
    ? '<div class="gs-group gs-recent-group">' +
      '  <div class="gs-group-label">Recent searches</div>' +
      recent.map(function (q) {
        return '<div class="gs-recent" data-query="' + escapeHtml(q) + '" title="Search again">' + escapeHtml(q) + '</div>';
      }).join("") +
      '</div>'
    : "";
  var hints = [
    { prefix: "block:",       short: "b:", label: "Search IP blocks only" },
    { prefix: "network:",     short: "n:", label: "Search networks (subnets) only" },
    { prefix: "asset:",       short: "a:", label: "Search assets only" },
    { prefix: "reservation:", short: "r:", label: "Search reservations only" },
    { prefix: "map:",         short: "m:", label: "Search pinned firewalls (Device Map) only" },
    { prefix: "tag:",         short: "t:", label: "Search by tag across networks & assets" },
    { prefix: "ipsec:",       short: "v:", label: "Search IPsec tunnels and VPN connections only" },
  ];
  var rows = hints.map(function (h) {
    return '<div class="gs-hint" data-prefix="' + escapeHtml(h.prefix) + '">' +
      '<div class="gs-hint-keys"><span class="gs-hint-key">' + escapeHtml(h.prefix) + '</span>' +
        '<span class="gs-hint-or">or</span>' +
        '<span class="gs-hint-key">' + escapeHtml(h.short) + '</span></div>' +
      '<div class="gs-hint-label">' + escapeHtml(h.label) + '</div>' +
    '</div>';
  }).join("");
  dropdown.innerHTML = recentHtml +
    '<div class="gs-group gs-hint-group">' +
    '  <div class="gs-group-label">Search shortcuts — scoped searches return up to 200 results (no top-8 cap)</div>' +
    rows +
    '  <div class="gs-hint-foot">Type multiple words to match all of them · wrap a phrase in "quotes" to keep spaces</div>' +
    '</div>';
  dropdown.style.display = "block";

  dropdown.querySelectorAll(".gs-hint").forEach(function (el) {
    el.addEventListener("click", function () {
      var input = document.getElementById("global-search-input");
      if (!input) return;
      input.value = el.getAttribute("data-prefix") + " ";
      saveSearchDraft(input.value);
      input.focus();
      // Keep the hint panel up — the operator hasn't typed a query yet.
    });
  });
  dropdown.querySelectorAll(".gs-recent").forEach(function (el) {
    el.addEventListener("click", function () {
      var input = document.getElementById("global-search-input");
      if (!input) return;
      var q = el.getAttribute("data-query");
      input.value = q;
      saveSearchDraft(q);
      clearTimeout(_searchDebounceTimer);
      _searchActiveResults = null;
      // Focusing runs the search (the focus handler searches text it has no
      // results for) — the same search typing runs, minus the debounce, and
      // under the gear's CURRENT settings. Only when the box already held
      // focus does no focus event fire, so search directly.
      var hadFocus = document.activeElement === input;
      input.focus();
      if (hadFocus) _performSearch(q);
    });
  });
}

function _handleSearchKeyNav(e) {
  var dropdown = document.getElementById("global-search-dropdown");
  if (!dropdown || dropdown.style.display === "none") return;
  var items = Array.from(dropdown.querySelectorAll(".gs-item"));
  if (!items.length) return;
  var idx = items.findIndex(function (el) { return el.classList.contains("active"); });
  if (e.key === "ArrowDown") {
    e.preventDefault();
    idx = (idx + 1) % items.length;
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    idx = (idx - 1 + items.length) % items.length;
  } else if (e.key === "Enter") {
    e.preventDefault();
    var active = idx >= 0 ? items[idx] : items[0];
    active.click();
    return;
  }
  items.forEach(function (el) { el.classList.remove("active"); });
  items[idx].classList.add("active");
  items[idx].scrollIntoView({ block: "nearest" });
}

// Dispatch a search result to the right page + modal. Navigates via hash so
// the target page's init code picks it up and opens the modal on load. If the
// user is already on the target page, opens the modal directly.
function openSearchResult(hit) {
  _hideSearchDropdown();
  var input = document.getElementById("global-search-input");
  if (input) {
    rememberRecentSearch(input.value);
    input.value = "";
  }
  saveSearchDraft(""); // a finished search leaves no draft behind
  // The box is empty now, so the results it held describe nothing in it:
  // drop them, or the next focus would show them again instead of the
  // shortcuts and recent searches.
  _searchLastQuery = "";
  _searchActiveResults = null;

  var target = _searchTargetFor(hit);
  if (!target) return;

  if (window.location.pathname === target.page) {
    target.handler();
  } else if (typeof target.open === "function") {
    // The record's slide-over, in place — every page can host one
    // (PolarisPanels loads the panel's scripts on demand), so a hit no
    // longer costs the operator the page they were on.
    target.open();
  } else {
    window.location.href = target.page + target.hash;
  }
}

// Return the section key (matching the `sections` array in
// _renderSearchDropdown) that should be hoisted to the top when the
// operator is on the corresponding page. Null = use the default order.
function _searchSectionForCurrentPage() {
  var p = window.location.pathname || "";
  if (p === "/map.html")     return "sites";
  if (p === "/subnets.html") return "subnets";
  if (p === "/assets.html")  return "assets";
  if (p === "/blocks.html")  return "blocks";
  return null;
}

function _searchTargetFor(hit) {
  if (hit.type === "site") {
    // Site hit — pan to the marker AND open its topology modal, like
    // clicking the marker would. Same hash convention as below so
    // navigation from another page reaches the same end state.
    return {
      page: "/map.html",
      hash: "#site=" + encodeURIComponent(hit.id) + "&topology=1",
      handler: function () {
        if (typeof window.polarisMapOpenSiteTopology === "function") {
          window.polarisMapOpenSiteTopology(hit.id, null);
        }
      },
    };
  }
  if (hit.type === "asset") {
    var ctx = hit.context || {};
    // Virtual Device Map entry (mapEntry flag set by _renderSearchDropdown) —
    // open the FortiGate's topology modal focused on this endpoint.
    if (ctx.mapEntry) {
      if (window.location.pathname === "/map.html" &&
          typeof window.polarisMapOpenSiteTopology === "function") {
        var focusQuery = ctx.focusHostname || ctx.focusIpAddress || ctx.focusMacAddress || null;
        return {
          page: "/map.html",
          hash: "",
          handler: function () { window.polarisMapOpenSiteTopology(ctx.siteId, focusQuery); },
        };
      }
      var qHashFocus = ctx.focusHostname || ctx.focusIpAddress || ctx.focusMacAddress || "";
      var hash = "#site=" + encodeURIComponent(ctx.siteId) + "&topology=1" +
        (qHashFocus ? "&q=" + encodeURIComponent(qHashFocus) : "");
      return {
        page: "/map.html",
        hash: hash,
        handler: function () {
          if (typeof window.polarisMapOpenSiteTopology === "function") {
            window.polarisMapOpenSiteTopology(ctx.siteId, qHashFocus || null);
          }
        },
      };
    }
    // Regular asset hit (the Assets group, and all an `a:` scope returns) —
    // the asset slide-over, in place, on every page including the Device
    // Map. Panning to the marker / opening the topology is the Device Map
    // group's job; doing it here too made `a:` unable to open an asset there.
    return {
      page: "/assets.html",
      hash: "#view=asset:" + encodeURIComponent(hit.id),
      handler: function () { if (typeof openViewModal === "function") openViewModal(hit.id); },
      open: function () { PolarisPanels.openAsset(hit.id); },
    };
  }
  if (hit.type === "ipsec") {
    // A tunnel or VPN connection lives on the IPsec tab of the gate that
    // terminates it — open that gate's slide-over on that tab. `id` is
    // `<gateId>|tunnel|<name>`; the gate id also rides in context.assetId.
    var ictx = hit.context || {};
    var gateId = ictx.assetId || String(hit.id || "").split("|")[0];
    if (!gateId) return null;
    return {
      page: "/assets.html",
      hash: "#view=asset:" + encodeURIComponent(gateId) + "&tab=ipsec",
      handler: function () { if (typeof openViewModal === "function") openViewModal(gateId, { tab: "ipsec" }); },
      open: function () { PolarisPanels.openAsset(gateId, { tab: "ipsec" }); },
    };
  }
  if (hit.type === "block") {
    // On the IPAM page a block hit opens its editor; anywhere else the
    // drill-in slide-over (the block's networks) is the one surface that can
    // be hosted in place.
    return {
      page: "/ipam.html",
      hash: "#tab=blocks&view=block:" + encodeURIComponent(hit.id),
      handler: function () { if (typeof openBlockEditModal === "function") openBlockEditModal(hit.id); },
      open: function () { PolarisPanels.openBlock(hit.id); },
    };
  }
  if (hit.type === "subnet") {
    return {
      page: "/ipam.html",
      hash: "#tab=networks&subnet=" + encodeURIComponent(hit.id),
      handler: function () { if (typeof openIpPanel === "function") openIpPanel(hit.id); },
      open: function () { PolarisPanels.openNetwork(hit.id); },
    };
  }
  if (hit.type === "reservation") {
    // Route to the network slide-over so the operator sees the reservation
    // in its containing subnet context (IP-panel auto-scrolls + highlights
    // the row); supplies focusReservation= so ip-panel resolves the IP from
    // the reservation id even on hard reload.
    var resvSubnetId = hit.subnetId || (hit.context && hit.context.subnetId);
    if (resvSubnetId) {
      return {
        page: "/ipam.html",
        hash: "#tab=networks&subnet=" + encodeURIComponent(resvSubnetId) + "&focusReservation=" + encodeURIComponent(hit.id),
        handler: function () {
          if (typeof openIpPanel === "function") openIpPanel(resvSubnetId, { focusReservationId: hit.id });
        },
        open: function () { PolarisPanels.openNetwork(resvSubnetId, { focusReservationId: hit.id }); },
      };
    }
    // Fallback when the search hit didn't carry a subnetId — open the
    // reservation modal directly.
    return {
      page: "/ipam.html",
      hash: "#tab=networks&view=reservation:" + encodeURIComponent(hit.id),
      handler: function () { if (typeof openReservationModal === "function") openReservationModal(hit.id); },
    };
  }
  if (hit.type === "ip") {
    var ctx = hit.context || {};
    if (ctx.subnetId) {
      var hash = "#tab=networks&ip=" + encodeURIComponent(ctx.subnetId) + "@" + encodeURIComponent(ctx.ipAddress || "");
      return {
        page: "/ipam.html",
        hash: hash,
        handler: function () {
          if (typeof openIpPanel === "function") openIpPanel(ctx.subnetId, { focusIp: ctx.ipAddress });
        },
        open: function () { PolarisPanels.openNetwork(ctx.subnetId, { focusIp: ctx.ipAddress }); },
      };
    }
  }
  return null;
}

// Called on init — inspects the URL hash and opens the referenced modal if
// the current page matches the hash's entity type. No-op otherwise so we
// don't mis-dispatch (e.g. calling Subnets' openEditModal on the Blocks page).
function processSearchHash() {
  var hash = window.location.hash || "";
  var path = window.location.pathname;
  var onIpamPage = path.indexOf("/ipam.html") !== -1;

  // #view=<type>:<id> — legacy single-param form (still emitted by Blocks/
  // Networks legacy redirects). Match on either the legacy page paths or
  // the new IPAM consolidated page.
  // An optional &tab=<key> names the asset slide-over tab to land on (the
  // Active Alerts widget's navigation fallback sends tab=notifications).
  var m = /#view=(\w+):([^&]+)/.exec(hash);
  if (m) {
    var type = m[1], id = decodeURIComponent(m[2]);
    var tabM = /[#&]tab=([^&]+)/.exec(hash);
    var viewTab = tabM ? decodeURIComponent(tabM[1]) : null;
    setTimeout(function () {
      if (type === "asset" && path.indexOf("/assets.html") !== -1 && typeof openViewModal === "function") {
        openViewModal(id, viewTab ? { tab: viewTab } : undefined);
      } else if (type === "block" && (onIpamPage || path.indexOf("/blocks.html") !== -1) && typeof openBlockEditModal === "function") {
        openBlockEditModal(id);
      } else if (type === "subnet" && (onIpamPage || path.indexOf("/subnets.html") !== -1) && typeof openSubnetEditModal === "function") {
        openSubnetEditModal(id);
      } else if (type === "reservation" && (onIpamPage || path.indexOf("/subnets.html") !== -1) && typeof openReservationModal === "function") {
        openReservationModal(id);
      }
    }, 150);
    return;
  }

  // IPAM-style hash params: #tab=networks&subnet=<id>&focusReservation=<id>
  // and the legacy plain #ip=<sid>@<ip> form (still emitted by the redirect
  // from /subnets.html#ip=... ). Both surfaces converge on openIpPanel here.
  if (onIpamPage) {
    var params = {};
    hash.replace(/^#/, "").split("&").forEach(function (kv) {
      var p = kv.split("=");
      if (p.length === 2) params[decodeURIComponent(p[0])] = decodeURIComponent(p[1]);
    });
    // The ipam orchestrator + subnets.js applyHashFilters already handle the
    // tab=networks + subnet=/focusReservation= path (they fire before this).
    // This branch covers #tab=networks&ip=<subnetId>@<ip> only.
    if (params.tab === "networks" && params.ip) {
      var ipParts = params.ip.split("@");
      if (ipParts.length === 2) {
        var subnetIdNew = ipParts[0];
        var focusIpNew = ipParts[1];
        setTimeout(function () {
          if (typeof openIpPanel !== "function") return;
          if (focusIpNew && api && api.subnets && typeof api.subnets.get === "function") {
            api.subnets.get(subnetIdNew).then(function (s) {
              openIpPanel(subnetIdNew, { focusIp: focusIpNew, subnetCidr: s && s.cidr });
            }, function () {
              openIpPanel(subnetIdNew, { focusIp: focusIpNew });
            });
          } else {
            openIpPanel(subnetIdNew);
          }
        }, 200);
      }
      return;
    }
  }

  // Legacy #ip=<sid>@<ip> on /subnets.html (also reachable via redirect from
  // /subnets.html → /ipam.html).
  var ipM = /^#ip=([^@]+)@(.+)$/.exec(hash);
  if (ipM && (onIpamPage || path.indexOf("/subnets.html") !== -1)) {
    var subnetId = decodeURIComponent(ipM[1]);
    var focusIp = decodeURIComponent(ipM[2]);
    setTimeout(function () {
      if (typeof openIpPanel !== "function") return;
      // Fetch the subnet metadata first so the panel can compute which page
      // contains focusIp before the initial render — avoids opening on page 1
      // and then re-fetching when the IP lives further into a large subnet.
      if (focusIp && typeof api !== "undefined" && api.subnets && typeof api.subnets.get === "function") {
        api.subnets.get(subnetId).then(function (s) {
          openIpPanel(subnetId, { focusIp: focusIp, subnetCidr: s && s.cidr });
        }, function () {
          openIpPanel(subnetId, { focusIp: focusIp });
        });
      } else {
        openIpPanel(subnetId);
      }
    }, 150);
  }
}

function renderUserBadge() {
  if (!currentUsername) return;
  var header = document.querySelector(".page-header-actions");
  if (!header) {
    var pageHeader = document.querySelector(".page-header");
    if (!pageHeader) return;
    header = document.createElement("div");
    header.className = "page-header-actions";
    pageHeader.appendChild(header);
  }

  // Idempotent: drop any previously-rendered badge. renderNav (and hence this)
  // can fire more than once per page load (cache-warm-then-server path in
  // app.js; page-specific DOMContentLoaded handlers like map.js that re-run
  // renderNav after their own fetchCurrentUser).
  var existing = header.querySelectorAll(".user-badge");
  for (var i = 0; i < existing.length; i++) {
    // An open account menu is body-mounted and fixed, so it would outlive the
    // badge it hangs off. Close it here rather than leaving it anchored to a
    // detached node — scoped to THIS badge so a re-render can't shut a row
    // menu somewhere else on the page.
    if (_rowMenuTeardown && _rowMenuTeardown.anchor === existing[i]) closeRowMenu({ silent: true });
    existing[i].remove();
  }

  var initials = _getUserInitials(currentUsername);
  var color = _getInitialsColor(currentUsername);

  var roleLabel = _getRoleLabel(currentUserRole);
  // Prefer the role's stored color (survives renames + works for custom roles);
  // fall back to the legacy name-keyed badge class when no color is set.
  var roleColorStyle = roleBadgeStyleFromColor(currentUserRoleColor);
  var roleBadgeAttrs = roleColorStyle
    ? 'class="badge hue-pill" style="font-size:0.7rem;padding:1px 6px;' + roleColorStyle + '"'
    : 'class="badge ' + _getRoleBadgeClass(currentUserRole) + '" style="font-size:0.7rem;padding:1px 6px"';

  // The badge is the account menu's trigger — theme, notification preference
  // and logout hang off it rather than off the sidebar bottom, so per-account
  // actions sit with the account identity instead of with the navigation.
  var badge = document.createElement("button");
  badge.type = "button";
  badge.className = "user-badge user-menu-trigger";
  badge.setAttribute("aria-haspopup", "menu");
  badge.setAttribute("aria-expanded", "false");
  badge.innerHTML =
    '<div class="user-badge-avatar" style="background:' + color + '">' + escapeHtml(initials) + '</div>' +
    '<span class="user-badge-name">' + escapeHtml(currentUsername) + '</span>' +
    (roleLabel ? '<span ' + roleBadgeAttrs + '>' + escapeHtml(roleLabel) + '</span>' : '') +
    '<svg class="user-badge-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg>';
  badge.title = currentUsername + ' (' + roleLabel + ')';
  badge.addEventListener("click", function () { openUserMenu(badge); });
  header.appendChild(badge);
  if (typeof _renderHelpButton === "function") _renderHelpButton(header, badge);
}

// The operator documentation, on the upstream project's GitHub wiki. It is a
// LINK OUT rather than a page Polaris serves, so it is not available on an
// air-gapped install — which is why every page's own behaviour is still
// discoverable in the UI and nothing here is load-bearing. The wiki's source
// lives in this repo under docs/wiki/ and is published from there; a fork
// serving its own documentation changes this one constant.
var WIKI_URL = "https://github.com/rogers-group-inc/polaris/wiki";

// Which wiki page documents the page the operator is on: the page file, then
// (for a tabbed page) the open tab, falling back to the wiki's Home. Page
// names are docs/wiki/*.md without the extension — a renamed wiki page must
// be renamed here too (check:wiki does not see this table).
var WIKI_PAGE_FOR = {
  "index": "Dashboard", "": "Dashboard",
  "ipam": "IPAM", "blocks": "IPAM", "subnets": "IPAM",
  "assets": "Assets",
  "map": "Device-Map",
  "appmap": "Application-Map",
  "path-monitor": "Path-Monitor",
  "events": "Events",
  "automations": "Automations",
  "integrations": "Integrations",
  "users": "Users-Roles-and-Permissions",
  "server-settings": "Server-Settings",
};
var WIKI_PAGE_FOR_TAB = {
  "automations": { delivery: "Delivery-Channels", scripts: "Automation-Scripts", contacts: "Address-Book" },
  "events": { calendar: "Maintenance-Windows" },
  "integrations": { agents: "Polaris-Agent" },
};

function _currentWikiPage() {
  var file = (location.pathname.split("/").pop() || "").replace(/\.html$/, "");
  var tabs = WIKI_PAGE_FOR_TAB[file];
  if (tabs) {
    var active = document.querySelector(".table-head-row .page-tab.active");
    var key = active && active.getAttribute("data-tab");
    if (key && tabs[key]) return tabs[key];
  }
  return WIKI_PAGE_FOR[file] || "";
}

// The Help button, left of the account badge: the wiki page for this page
// (and tab), in a new tab. It always renders — the wiki documents every page,
// and a reader who cannot find a feature is exactly who needs it.
function _renderHelpButton(header, badge) {
  var old = header.querySelector(".page-help-btn");
  if (old) old.remove();
  var btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-secondary btn-icon-only page-help-btn";
  btn.title = "Help for this page (opens the Polaris wiki in a new tab)";
  btn.innerHTML = ICONS.help + "Help";
  btn.addEventListener("click", function () {
    var page = _currentWikiPage();
    // noopener: the wiki is a third-party origin and must not get a handle on
    // this window.
    window.open(WIKI_URL + (page ? "/" + page : ""), "_blank", "noopener");
  });
  header.insertBefore(btn, badge);
}

/**
 * The account menu behind the page-header user badge: notification
 * preference, timezone, page layout, credentials, help, logout. Items are built per open so
 * the preference / 2FA rows reflect current state without anything to keep
 * repainted. The theme
 * toggle lives at the bottom of the sidebar, not here — it is a display
 * preference rather than an account action, and an always-visible control
 * beats one behind a menu for something operators flip often.
 */
function openUserMenu(anchor) {
  if (typeof showRowMenu !== "function") return;

  var items = [];

  var pref = _notifPrefMenuItem(anchor);
  if (pref) items.push(pref);

  var tz = _tzMenuItem();
  if (tz) items.push(tz);

  var layout = _layoutMenuItem(anchor);
  if (layout) items.push(layout);

  // Credentials group: password first, then the second factor on it.
  var pw = _changePasswordMenuItem();
  if (pw) items.push(pw);

  var totp = _totpMenuItem();
  if (totp) items.push(totp);

  var passkeys = _passkeyMenuItem();
  if (passkeys) items.push(passkeys);

  // Help is no longer here: it is its own button left of this badge
  // (_renderHelpButton), opening the wiki page for the page it is on.

  // Only separate Logout from something — with no preference or 2FA row the
  // menu is Logout alone, and a leading rule would be a divider above nothing.
  if (items.length) items.push({ separator: true });
  items.push({
    label: "Logout",
    icon: ICONS.logout,
    danger: true,
    onSelect: function () {
      // Raw fetch on purpose (CQ-F026): api.js's request() sends a 401 to /login.html,
      // and an already-expired session must still finish logging out and land here.
      fetch("/api/v1/auth/logout", { method: "POST", headers: _csrfHeaders() })
        .catch(function () { /* log out locally regardless */ })
        .then(function () { window.location.href = "/signed-out.html"; });
    },
  });

  showRowMenu(anchor, items, { label: "Account menu", align: "end" });
}

// ─── Branding ──────────────────────────────────────────────────────────────

var _branding = null;

function applyBranding(b, skipCache) {
  if (!b) return;
  _branding = b;
  if (!skipCache) {
    try { localStorage.setItem("polaris-branding", JSON.stringify(b)); } catch (_) {}
  }
  // Hardware-sensor display unit rides the branding payload — hand it to the
  // converter now so a changed preference (or a first load with no cached
  // branding) takes effect on this page without a reload.
  if (window.PolarisTempUnit) window.PolarisTempUnit.setFromBranding(b);

  // Update sidebar logo + name. Which mark (operator's logo vs the shipped
  // Polaris art for the current theme) and whether the name is text at all are
  // PolarisBrandLogo's call — see public/js/brand-logo.js.
  var sidebarLogo = document.querySelector(".sidebar-logo");
  var placement = window.PolarisBrandLogo
    ? PolarisBrandLogo.applyTo(sidebarLogo, b, "sidebar")
    : { showName: true, showSubtitle: Boolean(b.subtitle) };
  if (sidebarLogo) sidebarLogo.style.visibility = "";
  var sidebarName = document.querySelector(".sidebar-brand h1");
  if (sidebarName) {
    sidebarName.textContent = b.appName || "Polaris";
    sidebarName.style.display = placement.showName ? "" : "none";
    sidebarName.style.visibility = "";
  }
  var sidebarSub = document.querySelector(".sidebar-brand p");
  if (sidebarSub) {
    sidebarSub.textContent = b.subtitle || "";
    sidebarSub.style.display = placement.showSubtitle ? "" : "none";
    sidebarSub.style.visibility = "";
  }

  // Update page title
  var titleEl = document.querySelector("title");
  if (titleEl) {
    var current = titleEl.textContent;
    // Replace "Polaris — X" or "AppName — X" pattern
    var dashIdx = current.indexOf(" \u2014 ");
    if (dashIdx === -1) dashIdx = current.indexOf(" — ");
    if (dashIdx !== -1) {
      titleEl.textContent = (b.appName || "Polaris") + current.substring(dashIdx);
    } else {
      titleEl.textContent = b.appName || "Polaris";
    }
  }

  // Favicon follows an operator's UPLOAD only. The `customLogo` check is
  // load-bearing: the shipped default logoUrl is now the light-inked symbol
  // (for the PWA icon's dark canvas), so swapping it in unconditionally — as
  // this did while the default was the same file the page already declared —
  // would force light ink onto light browser chrome and make the icon vanish.
  // setFavicon updates BOTH declared links; see brand-logo.js.
  if (b.customLogo && b.logoUrl && window.PolarisBrandLogo) {
    PolarisBrandLogo.setFavicon(b.logoUrl);
  }

  // Update version in sidebar
  var versionEl = document.getElementById("sidebar-version");
  if (versionEl && b.version) {
    versionEl.textContent = "v" + b.version;
  }

  // Check for available updates (admin only)
  if (isAdmin()) checkSidebarUpdate();
}

// Swap the sidebar mark when the theme flips (the toggle, or the OS changing
// under a user who never picked one) — the Polaris art is theme-specific and
// the wrong variant is near-invisible. Logo only: applyBranding also kicks an
// update check, which has nothing to do with a color scheme.
if (window.PolarisBrandLogo) {
  PolarisBrandLogo.onThemeChange(function () {
    if (_branding) PolarisBrandLogo.applyTo(document.querySelector(".sidebar-logo"), _branding, "sidebar");
  });
}

async function fetchBranding() {
  try {
    var cached = JSON.parse(localStorage.getItem("polaris-branding") || "null");
    // Skipped when the early rail render (_renderNavFromCache) already put it
    // on the page: each apply kicks an admin update check.
    if (cached && !_branding) applyBranding(cached, true);
  } catch (_) {}
  try {
    var b = await api.serverSettings.getBranding();
    applyBranding(b);
  } catch (_) {
    if (!_branding) applyBranding({ appName: "Polaris", subtitle: "Network Management Tool", logoUrl: "/img/brand/polaris-symbol-dark.png", version: "" });
  }
}

async function checkSidebarUpdate() {
  try {
    var status = await api.serverSettings.getUpdateStatus();
    var versionEl = document.getElementById("sidebar-version");
    if (!versionEl) return;

    // Remove any existing update badge
    var existing = document.getElementById("sidebar-update-badge");
    if (existing) existing.remove();

    if (status.state === "available") {
      var badge = document.createElement("div");
      badge.id = "sidebar-update-badge";
      badge.innerHTML =
        '<a href="/server-settings.html?tab=database" class="sidebar-update-link">' +
          '<span class="sidebar-update-dot"></span>' +
          'Update available: v' + escapeHtml(status.latestVersion) +
        '</a>';
      versionEl.parentNode.insertBefore(badge, versionEl.nextSibling);
    }
  } catch (_) {}
}

function renderQueryStatus() {
  var container = document.getElementById("query-status");
  if (!container) return;

  var serverDiscoveries = (window._getServerDiscoveries && window._getServerDiscoveries()) || [];
  var firmwareRuns = (window._getFirmwareRuns && window._getFirmwareRuns()) || [];
  var totalCount = activeQueries.length + serverDiscoveries.length + firmwareRuns.length;

  if (!totalCount) {
    container.style.display = "none";
    container.innerHTML = "";
    return;
  }

  var queryCount = activeQueries.length;
  var discoveryCount = serverDiscoveries.length;
  var firmwareCount = firmwareRuns.length;
  var kinds = (queryCount > 0 ? 1 : 0) + (discoveryCount > 0 ? 1 : 0) + (firmwareCount > 0 ? 1 : 0);
  var labelText;
  if (kinds > 1) {
    labelText = totalCount + ' operation' + (totalCount === 1 ? '' : 's') + ' running';
  } else if (firmwareCount > 0) {
    labelText = firmwareCount + ' firmware upgrade' + (firmwareCount === 1 ? '' : 's') + ' running';
  } else if (discoveryCount > 0) {
    labelText = discoveryCount + ' discover' + (discoveryCount === 1 ? 'y' : 'ies') + ' running';
  } else {
    labelText = queryCount + ' quer' + (queryCount === 1 ? 'y' : 'ies') + ' running';
  }
  var canAbortFirmware = permAtLeast("assets", "write");

  container.style.display = "block";
  container.innerHTML =
    '<div class="query-status-header">' +
      '<span class="query-spinner"></span>' +
      '<span class="query-status-label">' + labelText + '</span>' +
    '</div>' +
    '<ul class="query-status-list">' +
      activeQueries.map(function (q) {
        return '<li>' +
          '<span class="query-status-name">' + escapeHtml(q.label) + '</span>' +
          '<button class="query-abort-btn" data-qid="' + q.id + '" title="Abort">&#x2715;</button>' +
        '</li>';
      }).join("") +
      serverDiscoveries.map(function (d) {
        var slowSet = {};
        if (d.slowDevices) d.slowDevices.forEach(function (name) { slowSet[name] = true; });
        var nameClass = d.slow ? 'query-status-name query-status-name-slow' : 'query-status-name';
        var nameTitle = d.slow ? ' title="This discovery is running longer than normal"' : '';
        // FMG-only progress summary: "N/M complete · K offline · J unread".
        // Standalone FortiGate discoveries are a single device — counts add
        // no information there. Each skip count is shown only when non-zero so
        // the common case stays compact.
        //
        // The two are NOT interchangeable and must never be summed into one
        // "skipped" figure again. Offline is routine on a Fortinet estate — a
        // staged gate awaiting deployment sits offline in FMG for weeks and
        // discovery deliberately pulls its cached CMDB config instead. UNREAD
        // means discovery never reached the device at all: it silently keeps
        // the data from whenever it was last read, while monitoring dials its
        // IP and reports it healthy. Rolling the two together is what let an
        // 1801F HA pair sit on stale firmware unnoticed (prod 2026-09).
        var progressLine = '';
        if (d.type === 'fortimanager' && d.totalDevices != null) {
          var done = d.completedCount || 0;
          var skipOff = d.skippedOfflineCount || 0;
          var skipErr = d.skippedErrorCount || 0;
          var parts = [done + '/' + d.totalDevices + ' complete'];
          if (skipOff > 0) parts.push(skipOff + ' offline');
          if (skipErr > 0) parts.push(skipErr + ' unread');
          progressLine = '<span class="query-status-progress">' + escapeHtml(parts.join(' · ')) + '</span>';
        }
        return '<li><div style="min-width:0;flex:1">' +
          '<span class="' + nameClass + '"' + nameTitle + '>Discovering ' + escapeHtml(d.name) + (d.slow ? ' — slow' : '') + '</span>' +
          progressLine +
          (d.activeDevices && d.activeDevices.length ? d.activeDevices.map(function (dev) {
            var cls = 'query-status-device query-status-device-link' + (slowSet[dev] ? ' query-status-device-slow' : '');
            var t = slowSet[dev]
              ? ' title="This FortiGate is taking longer than normal — click to open asset details"'
              : ' title="Open asset details"';
            return '<span class="' + cls + '"' + t +
              ' role="button" tabindex="0" data-device-name="' + escapeHtml(dev) + '">' +
              escapeHtml(dev) + '</span>';
          }).join('') : '') +
          '</div>' +
          '<button class="query-abort-btn" data-discovery-id="' + escapeHtml(d.id) + '" data-discovery-name="' + escapeHtml(d.name) + '" title="Abort">&#x2715;</button>' +
          '</li>';
      }).join("") +
      firmwareRuns.map(function (r) {
        var aborting = !!r.abortRequestedBy || !!_firmwareAborting[r.id];
        var parts = ['by ' + r.startedBy, aborting ? 'aborting…' : firmwareStageLabel(r.stage)];
        var pct = !aborting && firmwareFlashPercent(r.progress);
        if (pct) parts.push(pct);
        return '<li><div style="min-width:0;flex:1">' +
          '<span class="query-status-name">Upgrading ' +
            '<span class="query-status-device-link" role="button" tabindex="0" data-fw-asset-id="' + escapeHtml(r.assetId) + '" title="Open asset details">' + escapeHtml(r.assetName) + '</span>' +
            ' → ' + escapeHtml(r.toVersion) +
          '</span>' +
          '<span class="query-status-progress">' + escapeHtml(parts.join(' · ')) + '</span>' +
          '</div>' +
          (canAbortFirmware && !aborting
            ? '<button class="query-abort-btn" data-fw-run-id="' + escapeHtml(r.id) + '" title="Abort the firmware upgrade">&#x2715;</button>'
            : '') +
          '</li>';
      }).join("") +
    '</ul>' +
    (activeQueries.length > 1
      ? '<button class="query-abort-all-btn" id="abort-all-btn">Abort All</button>'
      : '');

  container.querySelectorAll(".query-abort-btn").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      var discoveryId = btn.getAttribute("data-discovery-id");
      if (discoveryId) {
        var discoveryName = btn.getAttribute("data-discovery-name") || "discovery";
        var ok = await showConfirm('Abort discovery of "' + discoveryName + '"?');
        if (!ok) return;
        try { await api.integrations.abortDiscover(discoveryId); } catch (_) {}
        return;
      }
      var fwRunId = btn.getAttribute("data-fw-run-id");
      if (fwRunId) {
        var run = firmwareRuns.find(function (x) { return x.id === fwRunId; });
        if (run) await abortFirmwareRunFromPanel(run);
        return;
      }
      var qid = parseFloat(btn.getAttribute("data-qid"));
      var q = activeQueries.find(function (x) { return x.id === qid; });
      if (!q) return;
      var ok = await showConfirm('Abort "' + q.label + '"?');
      if (!ok) return;
      q.controller.abort();
      _unregisterQuery(qid);
    });
  });

  var abortAllBtn = document.getElementById("abort-all-btn");
  if (abortAllBtn) {
    abortAllBtn.addEventListener("click", async function () {
      var ok = await showConfirm("Abort all running operations?");
      if (ok) abortAllQueries();
    });
  }

  // Clicking (or Enter/Space on) a FortiGate name in the discovery popup opens
  // that firewall's asset slide-over.
  // A firmware row's asset name carries the asset id, so it opens directly.
  container.querySelectorAll(".query-status-device-link").forEach(function (el) {
    var open = function () {
      var assetId = el.getAttribute("data-fw-asset-id");
      if (assetId) openAssetById(assetId);
      else openDiscoveryDevice(el.getAttribute("data-device-name"));
    };
    el.addEventListener("click", open);
    el.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        open();
      }
    });
  });
}

// ─── Live firmware flashes in the operations panel (business rule 138) ─────

// Runs this tab has asked to abort and is waiting on — the row says
// "aborting…" at once instead of after the next poll.
var _firmwareAborting = {};

var FIRMWARE_STAGE_LABELS = {
  preflight: "checking the device",
  staging: "uploading the image",
  compat: "checking compatibility",
  deploying: "flashing",
  rebooting: "rebooting",
  verifying: "verifying the new version",
  recovering: "waiting for monitoring",
};

function firmwareStageLabel(stage) {
  return FIRMWARE_STAGE_LABELS[stage] || (stage ? stage : "starting");
}

// The flash's own percent (a FortiSwitch reports erase / write / verify /
// restart), naming the latest phase that has moved; "" when it reports none.
function firmwareFlashPercent(progress) {
  if (!progress) return "";
  var order = ["restart", "verify", "write", "erase"];
  for (var i = 0; i < order.length; i++) {
    var v = progress[order[i]];
    if (typeof v === "number" && v > 0) return order[i] + " " + Math.round(v) + "%";
  }
  return "";
}

// Stages after which the device has been told to flash and carries on by
// itself — the confirm says so rather than promising the device is untouched.
var FIRMWARE_FLASHING_STAGES = { deploying: true, rebooting: true, verifying: true, recovering: true };

async function abortFirmwareRunFromPanel(run) {
  var name = run.assetName;
  var msg;
  if (FIRMWARE_FLASHING_STAGES[run.stage]) {
    msg = name + " has already been told to flash. Aborting stops Polaris following it and ends its maintenance window, " +
      "but the device keeps flashing and reboots on its own, and alerts may fire while it does.\n\n" +
      "Verify its version afterwards. Abort the firmware upgrade anyway?";
  } else if (run.stage === "staging") {
    msg = "Abort the firmware upgrade of " + name + "?\n\n" +
      "The image is still uploading. A FortiSwitch is left on its current firmware. A FortiGate or FortiAP starts flashing " +
      "as soon as the whole image has arrived, so if the upload has just finished it may already be flashing.";
  } else {
    msg = "Abort the firmware upgrade of " + name + "?\n\nThe device has not been flashed and keeps its current firmware.";
  }
  if (!await showConfirm(msg)) return;
  _firmwareAborting[run.id] = true;
  renderQueryStatus();
  try {
    var res = await api.assets.abortFirmwareRun(run.assetId, run.id);
    var ended = res && res.run;
    showToast(ended && ended.status === "failed" ? "Firmware upgrade of " + name + " aborted" : "Abort sent — the upgrade of " + name + " is stopping", "success");
  } catch (err) {
    showToast("Couldn't abort the upgrade of " + name + ": " + ((err && err.message) || "request failed"), "error");
  } finally {
    delete _firmwareAborting[run.id];
    if (typeof window._pollFirmwareRuns === "function") await window._pollFirmwareRuns();
  }
}

function openAssetById(assetId) {
  if (typeof openViewModal === "function") openViewModal(assetId);
  else window.location.href = "/assets.html#view=asset:" + encodeURIComponent(assetId);
}

// Resolve a discovery "currently querying" FortiGate name to its Asset and open
// the asset details slide-over. The popup surfaces FortiGate device names, which
// equal the firewall Asset's hostname (see connectionPathService's hostname
// lookup). On the Assets page we open the slide-over in place; elsewhere we
// route through the same #view=asset: hash the global search uses, so
// processSearchHash opens it after navigation. No match (the transient FMG
// self-entry, or a FortiGate not yet inventoried) surfaces a toast rather than
// failing silently.
async function openDiscoveryDevice(name) {
  if (!name) return;
  var list;
  try {
    var rows = await api.assets.list({ search: name, limit: 25 });
    list = Array.isArray(rows) ? rows : (rows && rows.assets) || [];
  } catch (_) {
    showToast("Couldn't look up " + name, "error");
    return;
  }
  var lower = name.toLowerCase();
  var match =
    list.find(function (a) { return (a.hostname || "").toLowerCase() === lower && a.assetType === "firewall"; }) ||
    list.find(function (a) { return (a.hostname || "").toLowerCase() === lower; }) ||
    list.find(function (a) { return (a.dnsName || "").toLowerCase() === lower; });
  if (!match) {
    showToast("No matching asset for " + name, "error");
    return;
  }
  openAssetById(match.id);
}

// ─── New-user role-review notifications ────────────────────────────────────
// Renders the admin-only "new user — review role" panel in the sidebar.
// Reads from the closure-scoped _roleReviewUsers array populated by
// pollRoleReviewNotifications above. Each row has a per-user dismiss button
// that hits DELETE /users/:id/role-review (global dismiss).

function renderRoleReviewStatus() {
  var container = document.getElementById("role-review-status");
  if (!container) return;
  var users = (window._getRoleReviewUsers && window._getRoleReviewUsers()) || [];
  if (!users.length) {
    container.style.display = "none";
    container.innerHTML = "";
    return;
  }
  container.style.display = "block";
  var label = users.length === 1 ? "new user logged in" : "new users logged in";
  container.innerHTML =
    '<div class="query-status-header role-review-header">' +
      '<span class="role-review-icon">&#x2728;</span>' +
      '<span class="query-status-label">' + users.length + ' ' + label + '</span>' +
    '</div>' +
    '<ul class="query-status-list">' +
      users.map(function (u) {
        var who = u.displayName ? (u.displayName + ' (' + u.username + ')') : u.username;
        var roleName = (u.role && typeof u.role === 'object') ? (u.role.name || 'readonly')
          : (typeof u.role === 'string' ? u.role : 'readonly');
        var sub = 'Role: ' + roleName + (u.authProvider === 'azure' ? ' · SSO' : '');
        return '<li><div style="min-width:0;flex:1">' +
          '<span class="query-status-name" title="' + escapeHtml(who) + '">' + escapeHtml(who) + '</span>' +
          '<span class="query-status-progress">' + escapeHtml(sub) + ' — may need role change</span>' +
          '</div>' +
          '<button class="query-abort-btn role-review-dismiss" data-user-id="' + escapeHtml(u.id) + '" title="Dismiss">&#x2715;</button>' +
          '</li>';
      }).join("") +
    '</ul>';

  container.querySelectorAll(".role-review-dismiss").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      var uid = btn.getAttribute("data-user-id");
      if (!uid) return;
      btn.disabled = true;
      try {
        await api.users.dismissRoleReview(uid);
      } catch (_) {
        btn.disabled = false;
        return;
      }
      if (typeof window._pollRoleReviewNotifications === "function") {
        window._pollRoleReviewNotifications();
      }
    });
  });
}

// ─── Failed-integration notice ──────────────────────────────────────────────
// Renders the sidebar panel listing integrations whose latest credential test
// failed. Reads from the closure-scoped _failedIntegrations array populated by
// pollFailedIntegrations above. Clicking the panel navigates to
// /integrations.html so the operator can inspect and re-test.

function renderIntegrationFailedStatus() {
  var container = document.getElementById("integration-failed-status");
  if (!container) return;
  var failed = (window._getFailedIntegrations && window._getFailedIntegrations()) || [];
  if (!failed.length) {
    container.style.display = "none";
    container.innerHTML = "";
    return;
  }
  container.style.display = "block";
  var label = failed.length === 1 ? "integration not reachable" : "integrations not reachable";
  function typeLabel(t) {
    if (t === "fortimanager") return "FortiManager";
    if (t === "fortigate") return "FortiGate";
    if (t === "windowsserver") return "Windows Server";
    if (t === "entraid") return "Entra ID";
    if (t === "activedirectory") return "Active Directory";
    if (t === "vcenter") return "vCenter";
    if (t === "azurearc") return "Azure Arc";
    if (t === "unraid") return "Unraid";
    if (t === "truenas") return "TrueNAS SCALE";
    if (t === "proxmox") return "Proxmox VE";
    if (t === "genericapi") return "Generic API";
    if (t === "llm") return "AI Assistant";
    return t || "";
  }
  container.innerHTML =
    '<div class="query-status-header integration-failed-header">' +
      '<span class="integration-failed-icon" aria-hidden="true">&#9888;</span>' +
      '<span class="query-status-label">' + failed.length + ' ' + label + '</span>' +
    '</div>' +
    '<ul class="query-status-list">' +
      failed.map(function (i) {
        var sub = typeLabel(i.type);
        if (i.lastTestAt) {
          var when = new Date(i.lastTestAt);
          if (!isNaN(when.getTime())) sub += ' · last test ' + when.toLocaleString();
        } else {
          sub += ' · never tested';
        }
        return '<li><div style="min-width:0;flex:1">' +
          '<span class="query-status-name integration-failed-name" title="' + escapeHtml(i.name) + '">' + escapeHtml(i.name) + '</span>' +
          '<span class="query-status-progress">' + escapeHtml(sub) + '</span>' +
          '</div></li>';
      }).join("") +
    '</ul>';

  // Whole panel clicks through to the integrations page. Skip clicks that
  // originated on a button (defensive — there are none today, but parity with
  // the role-review panel pattern).
  container.style.cursor = "pointer";
  container.onclick = function (e) {
    if (e.target && e.target.tagName === "BUTTON") return;
    window.location.href = "/integrations.html";
  };
}

// ─── FortiManager proxy-transport advisory ──────────────────────────────────
// A FortiManager integration on the proxy transport funnels every per-device
// live query through /sys/proxy/json, which FMG serializes at concurrency 1 —
// so poll time grows linearly with the managed-gate count. Past the server's
// threshold that is the wrong transport, and the operator should know without
// having to open the integration modal to read the hint inside it.
//
// Deliberately about THROUGHPUT, not capability. Proxy mode's inability to
// collect a FortiGate's REST streams is a separate (and fixable) matter; if
// this copy claimed "proxy can't monitor", it would read as wrong the moment
// that lands.
//
// Dismissible, unlike the capacity banner: this is advice, and an operator who
// has consciously chosen proxy mode should be able to silence it. Dismissal is
// per-user and keyed on the integration id + gate count, so adding gates to an
// already-dismissed integration re-raises it.
function _fmgProxyAdviceDismissKey() {
  return "polaris.fmg-proxy-advice.dismissed." + (currentUsername || "anon");
}

function renderFmgProxyAdvice() {
  var container = document.getElementById("fmg-proxy-advice");
  if (!container) return;
  var advice = (window._getFmgProxyAdvice && window._getFmgProxyAdvice()) || [];

  // Signature changes when a gate is added/removed, so the advisory returns
  // after the fleet grows rather than staying silenced forever.
  var signature = advice.map(function (a) { return a.id + ":" + a.managedFortigates; }).join(",");
  var dismissed = null;
  try { dismissed = localStorage.getItem(_fmgProxyAdviceDismissKey()); } catch (_) {}

  if (!advice.length || dismissed === signature) {
    container.style.display = "none";
    container.innerHTML = "";
    container.onclick = null;
    return;
  }

  container.style.display = "block";
  container.innerHTML =
    '<div class="query-status-header fmg-proxy-advice-header">' +
      '<span class="fmg-proxy-advice-icon" aria-hidden="true">&#9888;</span>' +
      '<span class="query-status-label">Consider bypassing the FortiManager proxy</span>' +
      '<button class="query-abort-btn fmg-proxy-advice-dismiss" title="Dismiss (re-appears as the fleet grows)">&#x2715;</button>' +
    '</div>' +
    '<ul class="query-status-list">' +
      advice.map(function (a) {
        return '<li><div style="min-width:0;flex:1">' +
          '<span class="query-status-name" title="' + escapeHtml(a.name) + '">' + escapeHtml(a.name) + '</span>' +
          '<span class="query-status-progress">' + a.managedFortigates + ' FortiGates · proxy polls them one at a time</span>' +
          '</div></li>';
      }).join("") +
    '</ul>';

  var dismissBtn = container.querySelector(".fmg-proxy-advice-dismiss");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      try { localStorage.setItem(_fmgProxyAdviceDismissKey(), signature); } catch (_) {}
      renderFmgProxyAdvice();
    });
  }

  container.style.cursor = "pointer";
  container.onclick = function (e) {
    if (e.target && e.target.tagName === "BUTTON") return;
    window.location.href = "/integrations.html";
  };
}

// ─── Agent code-signing failure alert ───────────────────────────────────────
// Renders the dismissable sidebar alert when the last agent build shipped
// unsigned Windows binaries (fail-open signing). Reads the closure-scoped
// _signingFailure populated by pollSigningAlert. Dismissal is per-user +
// per-failure via localStorage: the key stores the failure's `at` stamp, so
// dismissing hides THIS failure across reloads while a new failure (different
// stamp) re-surfaces the panel. Clicking through opens the Polaris Agents card.

function _signingAlertDismissKey() {
  return "polaris.signing-alert.dismissed." + (currentUsername || "anon");
}

function renderSigningFailureAlert() {
  var container = document.getElementById("signing-failure-alert");
  if (!container) return;
  var failure = (window._getSigningFailure && window._getSigningFailure()) || null;

  var dismissedAt = null;
  try { dismissedAt = localStorage.getItem(_signingAlertDismissKey()); } catch (_) {}

  if (!failure || dismissedAt === failure.at) {
    container.style.display = "none";
    container.innerHTML = "";
    container.onclick = null;
    return;
  }

  var when = new Date(failure.at);
  var sub = "v" + (failure.version || "?");
  if (!isNaN(when.getTime())) sub += " · " + when.toLocaleString();
  container.style.display = "block";
  container.innerHTML =
    '<div class="query-status-header signing-failure-header">' +
      '<span class="signing-failure-icon" aria-hidden="true">&#9888;</span>' +
      '<span class="query-status-label">Agent code signing failed</span>' +
      '<button class="query-abort-btn signing-failure-dismiss" title="Dismiss (re-appears on a new failure)">&#x2715;</button>' +
    '</div>' +
    '<ul class="query-status-list">' +
      '<li><div style="min-width:0;flex:1">' +
        '<span class="query-status-name">Windows agent binaries shipped UNSIGNED</span>' +
        '<span class="query-status-progress" title="' + escapeHtml(failure.error || "") + '">' + escapeHtml(sub) + '</span>' +
      '</div></li>' +
    '</ul>';

  var dismissBtn = container.querySelector(".signing-failure-dismiss");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      try { localStorage.setItem(_signingAlertDismissKey(), failure.at); } catch (_) {}
      renderSigningFailureAlert();
    });
  }

  // Click-through to the Polaris Agents card (Integrations → Polaris Agents),
  // where the Code signing pane names the specific problem.
  container.style.cursor = "pointer";
  container.onclick = function (e) {
    if (e.target && e.target.tagName === "BUTTON") return;
    window.location.href = "/integrations.html";
  };
}

// ─── Open security advisories (platform) ────────────────────────────────────
// Renders one dismissable sidebar alert PER installed component with an open
// security advisory, into the #platform-advisory-alert wrapper. Reads the
// closure-scoped _platformAdvisories populated by pollPlatformAdvisories.
//
// Dismissal is per-user and per-ADVISORY: localStorage holds the
// "<component>:<CVE>" pairs the user has dismissed, and a component's alert
// returns only when one of ITS pairs is outside that set. Dismissing Node
// leaves PostgreSQL's alert alone, and upgrading within a line while the same
// CVEs stay open is not news. An exact-match signature (the FortiManager
// advice's shape) would get both wrong.
//
// Coloured by the vendor's worst CVE rating alone — high/critical red, medium
// amber, low blue — NOT by the card's grade, which adds a step for a
// network-exposed component. The sidebar answers "how bad are these CVEs".

var _ADVISORY_RANK = { low: 0, medium: 1, high: 2, critical: 3 };

function _platformAdvisoryDismissKey() {
  return "polaris.platform-advisories.dismissed." + (currentUsername || "anon");
}

function _platformAdvisoryPairs(c) {
  return (c.grade.securityFloor.advisories || []).map(function (a) { return c.id + ":" + a.id; });
}

function _platformAdvisoryTint(rating) {
  if (rating === "critical" || rating === "high") return "red";
  if (rating === "medium") return "amber";
  return "watch";
}

function _worstAdvisoryRating(advisories) {
  var worst = null;
  (advisories || []).forEach(function (a) {
    if (worst === null || (_ADVISORY_RANK[a.severity] ?? -1) > (_ADVISORY_RANK[worst] ?? -1)) worst = a.severity;
  });
  return worst;
}

function renderPlatformAdvisoryAlert() {
  var container = document.getElementById("platform-advisory-alert");
  if (!container) return;
  var components = (window._getPlatformAdvisories && window._getPlatformAdvisories()) || [];

  var dismissed = [];
  try { dismissed = JSON.parse(localStorage.getItem(_platformAdvisoryDismissKey()) || "[]"); } catch (_) {}
  if (!Array.isArray(dismissed)) dismissed = [];

  var shown = components.filter(function (c) {
    return _platformAdvisoryPairs(c).some(function (p) { return dismissed.indexOf(p) === -1; });
  });

  if (!shown.length) {
    container.style.display = "none";
    container.innerHTML = "";
    return;
  }

  container.style.display = "block";
  container.innerHTML = shown.map(function (c, i) {
    var sf = c.grade.securityFloor;
    var n = (sf.advisories || []).length;
    var rating = _worstAdvisoryRating(sf.advisories);
    var ids = (sf.advisories || []).map(function (a) { return a.id + " (" + a.severity + ")"; }).join(", ");
    return '<div class="query-status platform-advisory-alert platform-advisory-' + _platformAdvisoryTint(rating) +
        '" data-index="' + i + '" title="' + escapeHtml(ids) + '">' +
      '<div class="query-status-header platform-advisory-header">' +
        // Same triangle, same 14px box, as the capacity alert below it.
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="platform-advisory-icon" aria-hidden="true"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>' +
        '<span class="query-status-label">' + escapeHtml(c.label) + ' security update</span>' +
        '<button class="query-abort-btn platform-advisory-dismiss" title="Dismiss (re-appears when a new advisory opens)">&#x2715;</button>' +
      '</div>' +
      '<ul class="query-status-list">' +
        '<li><div style="min-width:0;flex:1">' +
          '<span class="query-status-name">' +
            escapeHtml(c.observedVersion || "") + " · " + n + " CVE" + (n === 1 ? "" : "s") +
            (rating ? " · " + escapeHtml(rating) : "") +
          '</span>' +
          '<span class="query-status-progress">update to ' + escapeHtml(sf.version) + '</span>' +
        '</div></li>' +
      '</ul>' +
    '</div>';
  }).join("");

  container.querySelectorAll(".platform-advisory-alert").forEach(function (panel) {
    var c = shown[Number(panel.getAttribute("data-index"))];
    panel.querySelector(".platform-advisory-dismiss").addEventListener("click", function (e) {
      e.stopPropagation();
      // Keep only pairs still open (so the list cannot grow forever), plus
      // this component's.
      var open = [];
      components.forEach(function (x) { open = open.concat(_platformAdvisoryPairs(x)); });
      var next = dismissed.filter(function (p) { return open.indexOf(p) !== -1; });
      _platformAdvisoryPairs(c).forEach(function (p) { if (next.indexOf(p) === -1) next.push(p); });
      try { localStorage.setItem(_platformAdvisoryDismissKey(), JSON.stringify(next)); } catch (_) {}
      renderPlatformAdvisoryAlert();
    });
    // Click-through to the Platform Lifecycle card on the Maintenance tab.
    panel.style.cursor = "pointer";
    panel.addEventListener("click", function (e) {
      if (e.target && e.target.closest && e.target.closest("button")) return;
      window.location.href = "/server-settings.html?tab=maintenance";
    });
  });
}

// ─── In-app update progress ─────────────────────────────────────────────────
// Renders the sidebar panel shown while an in-app update is being applied.
// Reads the closure-scoped _updateStatus populated by pollUpdateProgress.
// Only visible while state is "applying" or "restarting" — the "available"
// badge near the version (checkSidebarUpdate) handles the not-yet-started
// case, and complete/failed are surfaced on the Maintenance card. Shows just
// the step the pipeline is currently on (not the full checklist — that lives
// on the Maintenance card). The whole panel clicks through there for detail.

function renderUpdateStatus() {
  var container = document.getElementById("update-status");
  if (!container) return;
  var status = (window._getUpdateStatus && window._getUpdateStatus()) || null;
  var active = status && (status.state === "applying" || status.state === "restarting");
  if (!active) {
    container.style.display = "none";
    container.innerHTML = "";
    container.onclick = null;
    return;
  }

  var label = status.state === "restarting" ? "Update — restarting" : "Applying update";
  var steps = Array.isArray(status.steps) ? status.steps : [];
  var current = steps.find(function (st) { return st.status === "running"; });
  // Between steps (or in the restart phase) nothing is mid-flight — fall back
  // to the coarse status.step string, then to a sensible default.
  var currentName = (current && current.name) || status.step ||
    (status.state === "restarting" ? "Restarting service" : "");
  var currentMsg = current && current.message;

  container.style.display = "block";
  container.innerHTML =
    '<div class="query-status-header update-status-header">' +
      '<span class="query-spinner"></span>' +
      '<span class="query-status-label">' + escapeHtml(label) + '</span>' +
    '</div>' +
    (currentName
      ? '<ul class="query-status-list"><li><div style="min-width:0;flex:1">' +
          '<span class="query-status-name">' + escapeHtml(currentName) + '</span>' +
          (currentMsg ? '<span class="query-status-progress">' + escapeHtml(currentMsg) + '</span>' : '') +
          '</div></li></ul>'
      : "");

  // The click-through lands on the Maintenance card, which only
  // serverSettingsSystem readers can open — everyone else gets the panel
  // without a link that would bounce them.
  if (permAtLeast("serverSettingsSystem", "read")) {
    container.style.cursor = "pointer";
    container.onclick = function () {
      window.location.href = "/server-settings.html?tab=database";
    };
  } else {
    container.style.cursor = "";
    container.onclick = null;
  }
}

// ─── Tracked PDF Export ─────────────────────────────────────────────────────
// Wraps a PDF export workflow in the query status tracker so it appears in the
// sidebar with an abort button.  `fn` receives an AbortSignal and must throw or
// return early when the signal fires.

async function trackedPdfExport(label, fn) {
  var controller = new AbortController();
  var qid = _registerQuery(label, controller);
  try {
    await fn(controller.signal);
  } catch (err) {
    if (err.name === "AbortError" || controller.signal.aborted) {
      showToast("PDF export aborted", "error");
    } else {
      console.error("Export error:", err);
      showToast("Export failed: " + (err.message || "Unknown error"), "error");
    }
  } finally {
    _unregisterQuery(qid);
  }
}

// ─── CSV export + Toasts ────────────────────────────────────────────────────
// downloadCsv/_csvRow and getToastContainer/showToast are canonical in
// api.js (loaded before this file on every page, incl. dash/mobile) since
// the 2026-08 audit — the dash-boot forks are gone.


// ─── Modal ────────────────────────────────────────────────────────────────────

var _modalDrag = { active: false, startX: 0, startY: 0, offsetX: 0, offsetY: 0 };

// The off-click close-button flash (flashModalCloseBtn and its escalation
// state) lives in public/js/panel-lock.js, loaded before this file.

// ─── Modal accessibility (focus trap + restore + Escape) ──────────────────────
// Shared helpers so every openModal / showConfirm caller gets dialog semantics,
// a Tab focus-trap, Escape-to-close, and focus restoration for free.
function _focusableIn(container) {
  var sel = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  return Array.prototype.slice.call(container.querySelectorAll(sel))
    .filter(function (el) { return el.offsetParent !== null; });
}
// Trap Tab within `container`; call `onEscape` on Escape. Returns a teardown fn.
function _trapFocus(container, onEscape) {
  function onKey(e) {
    if (e.key === "Escape") { e.preventDefault(); onEscape(); return; }
    if (e.key !== "Tab") return;
    var f = _focusableIn(container);
    if (!f.length) { e.preventDefault(); container.focus(); return; }
    var first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  document.addEventListener("keydown", onKey, true);
  return function () { document.removeEventListener("keydown", onKey, true); };
}
function _focusFirstIn(container) {
  var f = _focusableIn(container);
  if (f.length) f[0].focus(); else container.focus();
}
var _modalReturnFocus = null;  // element refocused when the shared modal closes
var _modalKeyTeardown = null;  // active focus-trap teardown for the shared modal
var _modalStepKeyTeardown = null; // active stepper-key teardown for the shared modal
var _modalReadOnlyTeardown = null; // active read-only lock on the shared modal (openModal options.readOnly)

/**
 * Lock the shared modal's body for VIEWING: every field is disabled, every
 * body button is hidden (styles.css → .modal.modal-readonly) except those
 * marked `data-ro-keep` (fold chevrons, View code, Export), and drags are
 * refused. A MutationObserver re-applies it to whatever the dialog renders
 * later — a wizard builds steps on entry and re-renders rows — so the lock
 * cannot be outrun by content that did not exist when the modal opened.
 * Returns the teardown; openModal / closeModal call it.
 */
function _lockModalReadOnly(modal) {
  var body = modal.querySelector(".modal-body");
  modal.classList.add("modal-readonly");
  function lock(root) {
    if (!root || !root.querySelectorAll) return;
    var fields = root.matches && root.matches("input, select, textarea") ? [root] : [];
    root.querySelectorAll("input, select, textarea").forEach(function (el) { fields.push(el); });
    fields.forEach(function (el) {
      // Only when it is not already: re-setting an attribute queues another
      // mutation record, and the observer below would chase its own tail.
      if (el.hasAttribute("data-ro-keep") || el.disabled) return;
      el.disabled = true;
    });
    root.querySelectorAll('[contenteditable]:not([contenteditable="false"])').forEach(function (el) { el.setAttribute("contenteditable", "false"); });
    var drags = root.getAttribute && root.getAttribute("draggable") === "true" ? [root] : [];
    root.querySelectorAll('[draggable="true"]').forEach(function (el) { drags.push(el); });
    drags.forEach(function (el) { el.setAttribute("draggable", "false"); });
  }
  lock(body);
  // Added nodes AND re-enabled fields: the dialog's own sync code flips
  // `.disabled` by property as it reacts to state (a wizard toggles a checkbox
  // on when its trigger qualifies), which removes the attribute.
  var obs = new MutationObserver(function (records) {
    records.forEach(function (r) {
      if (r.type === "attributes") { lock(r.target); return; }
      r.addedNodes.forEach(function (n) { if (n.nodeType === 1) lock(n); });
    });
  });
  obs.observe(body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "draggable"] });
  function refuse(e) { e.preventDefault(); e.stopPropagation(); }
  body.addEventListener("dragstart", refuse, true);
  body.addEventListener("drop", refuse, true);
  return function () {
    obs.disconnect();
    body.removeEventListener("dragstart", refuse, true);
    body.removeEventListener("drop", refuse, true);
    modal.classList.remove("modal-readonly");
  };
}

// ─── Stepped-modal keyboard navigation ────────────────────────────────────────
//
// Every wizard footer is `Cancel · ← Back · Next → · Save`, with only the
// buttons that apply to the current step on screen (each toggled through an
// inline `style.display` by the wizard's own syncFooter). `wireModalStepKeys`
// puts the keyboard on that footer so a six-step form can be walked without
// reaching for the mouse:
//
//   → / ←   click Next / Back, whenever that button is showing
//   Enter   Next while Next is showing; the submit button only once it is not
//
// Enter is deliberately NOT "submit the dialog". On a stepped form the primary
// button under the operator's eye is Next, so Enter on step 2 has to mean step
// 3 — an Enter that instead saved a form the operator hadn't finished would
// create half-built automations, and the wizards keep every later step's
// validation for when it is reached.
//
// Registered against openModal's ONE shared #modal-overlay, which is why the
// teardown hangs off the same two places `_modalKeyTeardown` does: a wizard
// never has to remember to unwire on close, and the next modal to use that
// overlay — a plain form with a single Save — cannot inherit these keys.
function wireModalStepKeys(opts) {
  if (_modalStepKeyTeardown) { _modalStepKeyTeardown(); _modalStepKeyTeardown = null; }
  function onKey(e) {
    if (e.key !== "Enter" && e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    // A field-level handler that already acted owns the key: both wizard
    // typeaheads preventDefault on Enter while a suggestion is highlighted.
    if (e.defaultPrevented || e.repeat) return;
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // Only keys typed inside the shared modal. A dialog stacked OVER the
    // wizard (the code editor, the address book, a showConfirm) builds its own
    // overlay, so this leaves that layer's Enter alone.
    var t = e.target;
    if (!t || !t.closest || !t.closest("#modal-overlay")) return;
    var tag = (t.tagName || "").toUpperCase();
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      // Arrows belong to the caret in a text field and to the options of a
      // select; the footer only hears them from elsewhere in the dialog.
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable) return;
      var move = _stepKeyBtn(e.key === "ArrowRight" ? opts.next : opts.back);
      if (!move) return;
      e.preventDefault();
      move.click();
      _focusVisibleStepPanel(move);
      return;
    }
    // Enter: a textarea keeps it for newlines, and a focused button or link
    // keeps its own activation (Tab to Back, press Enter, and you go back).
    if (tag === "TEXTAREA" || t.closest("button, a[href]")) return;
    var next = _stepKeyBtn(opts.next);
    var btn = next || _stepKeyBtn(opts.submit);
    if (!btn) return;
    e.preventDefault();
    btn.click();
    if (next) _focusVisibleStepPanel(next);
  }
  document.addEventListener("keydown", onKey);
  _modalStepKeyTeardown = function () { document.removeEventListener("keydown", onKey); };
  return _modalStepKeyTeardown;
}

// A footer button that is on screen and clickable, by id or element. Visibility
// is read off the inline `display` those footers toggle — deliberately NOT
// `offsetParent === null` the way `_focusableIn` does it, because happy-dom has
// no layout engine and that test would call every button hidden, making the DOM
// tests vacuous.
function _stepKeyBtn(ref) {
  var el = typeof ref === "string" ? document.getElementById(ref) : ref;
  if (!el || el.disabled || el.hidden) return null;
  if (el.isConnected === false) return null;
  if (el.style && el.style.display === "none") return null;
  return el;
}

// Move focus into the step that just became visible, so the next keystroke
// isn't typed into a field on the step the operator has left (a hidden field
// keeps focus, swallows the arrows, and reads as a dead keyboard). Falls back
// to the button that did the moving, which keeps Enter and the arrows live.
function _focusVisibleStepPanel(fallback) {
  var overlay = document.getElementById("modal-overlay");
  var panel = overlay && overlay.querySelector(".step-panel.visible");
  var f = panel ? _focusableIn(panel) : [];
  if (f.length) { try { f[0].focus(); return; } catch (_) { /* element gone */ } }
  if (fallback && typeof fallback.focus === "function") {
    try { fallback.focus(); } catch (_) { /* element gone */ }
  }
}
if (typeof window !== "undefined") window.wireModalStepKeys = wireModalStepKeys;

// ─── Panel lock ─────────────────────────────────────────────────────────────
// Lives in public/js/panel-lock.js (loaded before this file on every page,
// and on the /dash wallboard, which has no app.js): initPanelLock,
// isPanelLocked, _ensureLockButton, _injectPanelLockButtons.

/**
 * Keep `tr.selected` in step with the row checkboxes under `scope` (a tbody,
 * a table, or anything containing them).
 *
 * The class is what pairs the bulk bar's count with WHICH rows it means — a
 * checkbox alone is a poor cue on a wide table where the checkbox column has
 * scrolled out of view. Call it after any wholesale tbody re-render and after
 * a select-all: assigning `.checked` in script does NOT fire a change event,
 * so the delegated listener below never sees those.
 */
function syncSelectedRows(scope) {
  var root = scope || document;
  root.querySelectorAll(".cb-col input[type=checkbox]").forEach(function (cb) {
    var tr = cb.closest("tr");
    if (tr) tr.classList.toggle("selected", cb.checked);
  });
}
if (typeof window !== "undefined") window.syncSelectedRows = syncSelectedRows;

// One delegated listener covers every list page's single-row clicks, so a page
// only has to call syncSelectedRows for the two cases this can't see.
document.addEventListener("change", function (e) {
  var cb = e.target;
  if (!cb || cb.type !== "checkbox") return;
  var cell = cb.closest && cb.closest("td.cb-col");
  if (!cell) return;
  var tr = cell.closest("tr");
  if (tr) tr.classList.toggle("selected", cb.checked);
});

// ─── Row selection: click, drag, Shift+click, Ctrl+click ────────────────────
// Every list table whose rows carry a `td.cb-col` checkbox is selected by
// clicking the ROW, the way a file explorer selects files: click = this row
// only, Ctrl/⌘+click = toggle, Shift+click = range from the last click,
// click-and-drag = range (Ctrl+drag adds to what was already selected),
// Ctrl/⌘+A = every row of the table last clicked. The checkbox column is
// hidden (styles.css, table-sf.js) but the boxes stay as the state carrier:
// this controller sets them and fires a bubbling `change`, so each page's own
// change listener — the selection Set, the bulk bar, `tr.selected` above —
// keeps working without knowing how the row was picked.
//
// A plain click or plain drag REPLACES the selection, and a page whose
// selection outlives the visible rows (the Assets list keeps picks across
// pages) hears `polaris:rowselect-clear` on the tbody first, so it can drop
// the off-page ones too.
var ROW_SELECT_SKIP = "a, button, input, select, textarea, label, summary, [contenteditable], " +
  "[role=button], .row-menu-trigger, [data-row-menu], .fav-star, .copy-on-click, [data-no-row-select]";
var _rowSel = null;          // the gesture in progress
var _rowSelLastTbody = null; // Ctrl+A's target
var _rowSelAnchor = null;    // Shift+click's start row

// A `<tr data-row-menu-row>` with no checkbox (a table with no bulk verbs: the
// Users, Automations, IPAM and Path Monitor lists) is selectable too — the
// standard table gestures are click selects, click the name opens, double
// click opens, right click is the menu. Its stand-in box keeps the state on
// `tr.selected` itself, so every gesture below works without knowing which
// kind of row it has.
function _rowClassBox(tr) {
  if (!tr._rowSelBox) {
    tr._rowSelBox = {
      disabled: false,
      get checked() { return tr.classList.contains("selected"); },
      set checked(on) { tr.classList.toggle("selected", !!on); },
      dispatchEvent: function () { return true; },
    };
  }
  return tr._rowSelBox;
}
function _rowSelectBox(tr) {
  if (!tr || !tr.cells) return null;
  for (var i = 0; i < tr.cells.length; i++) {
    if (!tr.cells[i].classList.contains("cb-col")) continue;
    var cb = tr.cells[i].querySelector("input[type=checkbox]");
    return cb && !cb.disabled ? cb : null;
  }
  return tr.hasAttribute && tr.hasAttribute("data-row-menu-row") ? _rowClassBox(tr) : null;
}
// Every tbody holding a selected row, of either kind.
var ROW_SELECT_CHECKED = "td.cb-col input[type=checkbox]:checked, tr[data-row-menu-row].selected";
function _rowSelectRows(tbody) {
  return Array.prototype.filter.call(tbody.children, function (tr) {
    return tr.tagName === "TR" && tr.style.display !== "none" && _rowSelectBox(tr);
  });
}
function _rowSelectSet(tr, on) {
  var cb = _rowSelectBox(tr);
  if (!cb || cb.checked === on) return;
  cb.checked = on;
  cb.dispatchEvent(new window.Event("change", { bubbles: true }));
}
function _rowSelectClearOthers(tbody, keep) {
  tbody.dispatchEvent(new window.CustomEvent("polaris:rowselect-clear", { bubbles: true }));
  _rowSelectRows(tbody).forEach(function (tr) { if (tr !== keep) _rowSelectSet(tr, false); });
}
// A right click on a row that is not selected makes it the selection, as a file
// explorer does, so a row menu acting on "the selection" acts on the row that
// was clicked; a right click on a selected row keeps the whole selection.
function _rowSelectForMenu(tr) {
  var cb = _rowSelectBox(tr);
  if (!cb || cb.checked || !tr.parentNode || tr.parentNode.tagName !== "TBODY") return;
  _rowSelLastTbody = tr.parentNode;
  _rowSelAnchor = tr;
  _rowSelCursor = null;
  _rowSelectClearOthers(tr.parentNode, tr);
  _rowSelectSet(tr, true);
}
// Rows between the anchor and `cur` take `state`; the rest go back to what they
// were when the gesture began (additive) or off (replacing).
function _rowSelectApplyRange(g, cur) {
  var rows = _rowSelectRows(g.tbody);
  var a = rows.indexOf(g.anchor), b = rows.indexOf(cur);
  if (a < 0 || b < 0) return;
  var lo = Math.min(a, b), hi = Math.max(a, b);
  rows.forEach(function (tr, i) {
    if (i >= lo && i <= hi) _rowSelectSet(tr, g.state);
    else _rowSelectSet(tr, g.additive ? g.base.has(tr) : false);
  });
}
function _rowSelectScroller(el) {
  for (var n = el.parentElement; n && n !== document.body; n = n.parentElement) {
    var oy = window.getComputedStyle(n).overflowY;
    if ((oy === "auto" || oy === "scroll") && n.scrollHeight > n.clientHeight) return n;
  }
  return document.scrollingElement || document.documentElement;
}
function _rowSelectRowOf(g, el) {
  var tr = el && el.closest ? el.closest("tr") : null;
  return tr && tr.parentNode === g.tbody && _rowSelectBox(tr) ? tr : null;
}
function _rowSelectRowAt(g, x, y) {
  return _rowSelectRowOf(g, document.elementFromPoint(x, y));
}
// Holding the pointer near the top or bottom edge of the scrolling box keeps
// the drag going past what is on screen.
function _rowSelectAutoScroll() {
  var g = _rowSel;
  if (!g || !g.dragging) return;
  var box = g.scroller.getBoundingClientRect();
  var top = Math.max(box.top, 0), bottom = Math.min(box.bottom, window.innerHeight);
  var EDGE = 32, step = 0;
  if (g.y < top + EDGE) step = -Math.ceil((top + EDGE - g.y) / 3);
  else if (g.y > bottom - EDGE) step = Math.ceil((g.y - (bottom - EDGE)) / 3);
  if (step) {
    g.scroller.scrollTop += step;
    var tr = _rowSelectRowAt(g, g.x, Math.min(Math.max(g.y, top + 2), bottom - 2));
    if (tr && tr !== g.last) { g.last = tr; _rowSelectApplyRange(g, tr); }
  }
  g.raf = window.requestAnimationFrame(_rowSelectAutoScroll);
}

// Clicking off a table clears its selection. "Off" excludes what acts ON the
// selection (the bulk bar, its menus, the page buttons — the Assets list keeps
// picks across pages) and anything floating over the page (a dialog, a menu, a
// slide-over) unless the table itself lives in it, so the Alerts tab's picks
// clear on a click elsewhere in the asset panel while the Assets list's survive
// a confirm dialog. A press on a scrollbar is not a click off either.
var ROW_SELECT_KEEP = ".bulk-bar, #pagination, .pagination, .slideover-pagination, .page-controls, [data-keep-selection]";
var ROW_SELECT_FLOATING = "#modal-overlay, .modal-overlay, .slideover, .slideover-overlay, [role=dialog], [role=menu], " +
  ".row-context-menu, .sf-multi-popover, .toast-container";
function _rowSelectOnScrollbar(t, e) {
  if (!t.getBoundingClientRect || !(t.clientWidth || t.clientHeight)) return false;
  var r = t.getBoundingClientRect();
  return e.clientX >= r.left + t.clientLeft + t.clientWidth || e.clientY >= r.top + t.clientTop + t.clientHeight;
}
function _rowSelectClickOff(t, e) {
  if (t.closest(ROW_SELECT_KEEP) || _rowSelectOnScrollbar(t, e)) return;
  var tbodies = [];
  document.querySelectorAll(ROW_SELECT_CHECKED).forEach(function (cb) {
    var tb = cb.closest("tbody");
    if (tb && tbodies.indexOf(tb) < 0) tbodies.push(tb);
  });
  // Also the table last clicked, so a page holding picks only on other pages
  // (nothing checked on screen) still hears the clear.
  if (_rowSelLastTbody && _rowSelLastTbody.isConnected && tbodies.indexOf(_rowSelLastTbody) < 0) tbodies.push(_rowSelLastTbody);
  var floating = t.closest(ROW_SELECT_FLOATING);
  tbodies.forEach(function (tb) {
    var table = tb.closest("table") || tb;
    if (table.contains(t)) return;
    if (floating && !floating.contains(tb)) return;
    _rowSelectClearOthers(tb, null);
    if (_rowSelAnchor && _rowSelAnchor.parentNode === tb) _rowSelAnchor = null;
  });
}

document.addEventListener("mousedown", function (e) {
  if (e.button !== 0) return;
  var t = e.target;
  if (!t || !t.closest) return;
  _rowSelectClickOff(t, e);
  var tr = t.closest("tr");
  if (!tr || !tr.parentNode || tr.parentNode.tagName !== "TBODY" || !_rowSelectBox(tr)) return;
  var skip = t.closest(ROW_SELECT_SKIP);
  if (skip && tr.contains(skip)) return;
  var tbody = tr.parentNode;
  _rowSelLastTbody = tbody;
  var ctrl = e.ctrlKey || e.metaKey;
  var anchorOk = _rowSelAnchor && _rowSelAnchor.parentNode === tbody && _rowSelectBox(_rowSelAnchor);
  if (e.shiftKey) {
    // Shift+click: no drag, no text selection, anchor stays put.
    e.preventDefault();
    var anchor = anchorOk ? _rowSelAnchor : tr;
    if (!ctrl) tbody.dispatchEvent(new window.CustomEvent("polaris:rowselect-clear", { bubbles: true }));
    _rowSelectApplyRange({ tbody: tbody, anchor: anchor, state: true, additive: ctrl,
      base: new Set(_rowSelectRows(tbody).filter(function (r) { return _rowSelectBox(r).checked; })) }, tr);
    return;
  }
  var base = new Set(_rowSelectRows(tbody).filter(function (r) { return _rowSelectBox(r).checked; }));
  _rowSelAnchor = tr;
  _rowSelCursor = null;
  _rowSel = {
    tbody: tbody, anchor: tr, last: tr, additive: ctrl, base: base,
    // Ctrl paints the clicked row's NEW state across the drag; a plain drag selects.
    state: ctrl ? !_rowSelectBox(tr).checked : true,
    ctrl: ctrl, dragging: false, x: e.clientX, y: e.clientY, raf: 0,
    scroller: _rowSelectScroller(tbody),
  };
  if (ctrl) {
    // Ctrl+click acts on press, so Ctrl+drag starts from a settled row.
    e.preventDefault();
    _rowSelectSet(tr, _rowSel.state);
  }
});

document.addEventListener("mousemove", function (e) {
  var g = _rowSel;
  if (!g) return;
  if (!(e.buttons & 1)) { _rowSelectEnd(true); return; }
  g.x = e.clientX; g.y = e.clientY;
  var tr = _rowSelectRowOf(g, e.target);
  if (!g.dragging) {
    // A drag inside one row is left alone (it may be selecting text in a cell);
    // it becomes a row drag the moment it reaches another row.
    if (!tr || tr === g.anchor) return;
    g.dragging = true;
    document.body.classList.add("row-select-dragging");
    try { window.getSelection().removeAllRanges(); } catch (_) { /* no selection API */ }
    if (!g.additive) g.tbody.dispatchEvent(new window.CustomEvent("polaris:rowselect-clear", { bubbles: true }));
    g.raf = window.requestAnimationFrame(_rowSelectAutoScroll);
  }
  if (tr && tr !== g.last) { g.last = tr; _rowSelectApplyRange(g, tr); }
});

function _rowSelectEnd(aborted, repeat) {
  var g = _rowSel;
  if (!g) return;
  _rowSel = null;
  if (g.raf) window.cancelAnimationFrame(g.raf);
  document.body.classList.remove("row-select-dragging");
  if (aborted || g.dragging || g.ctrl) return;
  // A plain click. Text the operator just highlighted inside the row is a copy,
  // not a pick.
  var sel = window.getSelection && window.getSelection();
  if (sel && !sel.isCollapsed && g.anchor.contains(sel.anchorNode)) return;
  var cb = _rowSelectBox(g.anchor);
  if (!cb) return;
  var onlyThis = cb.checked && g.base.size === 1;
  _rowSelectClearOthers(g.tbody, g.anchor);
  // Clicking the one selected row again deselects it — a table has no empty
  // space to click to clear a single pick. Not the second click of a double
  // click, though: that opens the row, and it should stay selected.
  _rowSelectSet(g.anchor, repeat || !onlyThis);
}
document.addEventListener("mouseup", function (e) { if (e.button === 0) _rowSelectEnd(false, e.detail > 1); });
window.addEventListener("blur", function () { _rowSelectEnd(true); });

// The keyboard. Ctrl/⌘+A selects every row of the table; with a selection on
// screen, Esc clears it, ↑ / ↓ move it one row (Shift+↑ / ↓ extend it from the
// anchor, as Shift+click does), and Enter does a left click on the one
// selected row's name — its `primary` verb, Open. None of them act while
// focus is in a field, or through a dialog, a menu or a slide-over that does
// not hold the table: whatever is on top owns the keyboard.
var _rowSelCursor = null;    // the row ↑ / ↓ last moved to (Shift moves it, not the anchor)

function _rowSelectKeyTbody(e) {
  var t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return null;
  var tbody = _rowSelLastTbody;
  // No table clicked yet (or it is gone): the one table that holds a selected
  // row is the target, so one asset selected + Ctrl+A selects the page however
  // that asset came to be selected. Two tables holding picks is ambiguous.
  if (!tbody || !tbody.isConnected || !tbody.offsetParent) {
    var holding = [];
    document.querySelectorAll(ROW_SELECT_CHECKED).forEach(function (cb) {
      var tb = cb.closest("tbody");
      if (tb && tb.offsetParent && holding.indexOf(tb) < 0) holding.push(tb);
    });
    tbody = holding.length === 1 ? holding[0] : null;
  }
  if (!tbody) return null;
  var modal = document.querySelector("#modal-overlay.open, .modal-overlay.open");
  if (modal && !modal.contains(tbody)) return null;
  var panels = document.querySelectorAll(".slideover-overlay.open");
  if (panels.length && !panels[panels.length - 1].contains(tbody)) return null;
  if (document.querySelector(".row-context-menu, .btn-dropdown-menu.open")) return null;
  return tbody;
}

document.addEventListener("keydown", function (e) {
  if (e.defaultPrevented || e.altKey) return;
  var key = e.key;
  var ctrl = e.ctrlKey || e.metaKey;
  var selectAll = ctrl && !e.shiftKey && (key === "a" || key === "A");
  var arrow = !ctrl && (key === "ArrowDown" || key === "ArrowUp");
  var plain = !ctrl && !e.shiftKey;
  if (!selectAll && !arrow && !(plain && (key === "Escape" || key === "Enter"))) return;
  var tbody = _rowSelectKeyTbody(e);
  if (!tbody) return;
  var rows = _rowSelectRows(tbody);
  if (!rows.length) return;
  if (selectAll) {
    e.preventDefault();
    rows.forEach(function (tr) { _rowSelectSet(tr, true); });
    return;
  }
  // The rest act only on a selection that is on screen, so an arrow key on a
  // page whose table holds nothing still scrolls the page.
  var picked = rows.filter(function (tr) { return _rowSelectBox(tr).checked; });
  if (!picked.length) return;
  if (key === "Escape") {
    // Before the slide-over's own Escape (it skips a prevented event): the
    // first Esc drops the picks in a table inside a panel, the next closes it.
    e.preventDefault();
    _rowSelectClearOthers(tbody, null);
    _rowSelAnchor = _rowSelCursor = null;
    return;
  }
  if (key === "Enter") {
    // A focused button or link already answers Enter natively.
    if (e.target && e.target.closest && e.target.closest("a, button, summary, [role=button]")) return;
    if (picked.length !== 1) return;
    var trigger = picked[0].querySelector(".row-menu-trigger, [data-row-menu]");
    if (!trigger) return;
    e.preventDefault();
    trigger.click();
    return;
  }
  // ↑ / ↓ from the cursor (the row last moved to), else the anchor, else the
  // nearest end of the selection.
  var down = key === "ArrowDown";
  var from = [_rowSelCursor, _rowSelAnchor].filter(function (r) {
    return r && r.parentNode === tbody && rows.indexOf(r) >= 0;
  })[0] || (down ? picked[picked.length - 1] : picked[0]);
  var next = rows[rows.indexOf(from) + (down ? 1 : -1)];
  e.preventDefault();
  if (!next) return;
  if (e.shiftKey) {
    var anchor = _rowSelAnchor && _rowSelAnchor.parentNode === tbody && rows.indexOf(_rowSelAnchor) >= 0 ? _rowSelAnchor : from;
    _rowSelAnchor = anchor;
    tbody.dispatchEvent(new window.CustomEvent("polaris:rowselect-clear", { bubbles: true }));
    _rowSelectApplyRange({ tbody: tbody, anchor: anchor, state: true, additive: false }, next);
  } else {
    _rowSelectClearOthers(tbody, next);
    _rowSelectSet(next, true);
    _rowSelAnchor = next;
  }
  _rowSelCursor = next;
  _rowSelLastTbody = tbody;
  if (typeof next.scrollIntoView === "function") next.scrollIntoView({ block: "nearest" });
});

/**
 * Reveal an overlay that animates in: add `.open` on the next animation frame
 * so the transition has a start state, with a timeout floor because
 * requestAnimationFrame does NOT fire in a hidden tab — a panel opened in a
 * background tab would otherwise be built and never shown, staying invisible
 * until the tab is next looked at. Idempotent: whichever fires first wins.
 *
 * `after` runs once, immediately after the class lands (focus, sizing).
 */
function revealOverlay(el, after) {
  if (!el) return;
  var opened = false;
  var reveal = function () {
    if (opened) return;
    opened = true;
    el.classList.add("open");
    if (typeof after === "function") after();
  };
  requestAnimationFrame(reveal);
  setTimeout(reveal, 50);
}
if (typeof window !== "undefined") window.revealOverlay = revealOverlay;

// ─── Slide-overs from any page ──────────────────────────────────────────────
//
// The asset, network (IP) and block slide-overs each live in their own script
// (assets.js, ip-panel.js, block-panel.js) and used to be reachable only on
// the pages that load them; everywhere else a click-through navigated to the
// panel's home page with a #view= hash and the operator lost their place.
// PolarisPanels loads a panel's scripts on demand — in order, once, skipping
// any the page already carries — then opens it in place, so every page can
// pivot into any record without paying for assets.js up front. CSP permits
// it: the files are same-origin, which `script-src 'self'` covers regardless
// of how the <script> element reaches the document.
//
// Each bundle is the SAME ordered list the panel's home page loads statically
// (index.html / map.html / ipam.html carry the commented versions) — keep
// them in step when a panel grows a dependency. A file's DOMContentLoaded
// page-init never runs when it lands late, which is exactly the off-page case
// those handlers already guard for.
var _PANEL_SCRIPT_BUNDLES = {
  asset: [
    "/js/vendor/jspdf.umd.min.js",
    "/js/vendor/jspdf.plugin.autotable.min.js",
    "/js/vendor/html-to-image.min.js",
    "/js/table-sf.js",
    "/js/favorites.js",
    "/js/polling-methods.js",
    "/js/integrations.js",
    "/js/temp-unit.js",
    "/js/chart-severity.js",
    "/js/monitor-states.js",
    "/js/monitor-down-after.js",
    "/js/asset-merge-modal.js",
    "/js/assets.js",
    "/js/condition-builder.js",
    "/js/automations-address-book.js",
    "/js/automations-wizard.js",
    "/js/automations-portability.js",
    "/js/recurrence-editor.js",
    "/js/assets-maintenance.js",
  ],
  network: ["/js/table-sf.js", "/js/placeholder-mac.js", "/js/reservation-notes.js", "/js/ip-panel.js"],
  block: ["/js/block-panel.js"],
};
// The global each bundle must leave behind — also the "already here" test, so
// a page that loads a panel statically never fetches a byte.
var _PANEL_OPENERS = { asset: "openViewModal", network: "openIpPanel", block: "openBlockPanel" };
var _panelScriptLoads = {};   // src → Promise; a script is requested once per page

function _loadPanelScript(src) {
  if (_panelScriptLoads[src]) return _panelScriptLoads[src];
  if (document.querySelector('script[src="' + src + '"]')) {
    _panelScriptLoads[src] = Promise.resolve();
    return _panelScriptLoads[src];
  }
  _panelScriptLoads[src] = new Promise(function (resolve, reject) {
    var s = document.createElement("script");
    s.src = src;
    s.async = false;
    s.onload = function () { resolve(); };
    s.onerror = function () {
      delete _panelScriptLoads[src];   // let a later open retry after a blip
      reject(new Error("Failed to load " + src));
    };
    document.body.appendChild(s);
  });
  return _panelScriptLoads[src];
}

// Resolves once `kind`'s opener is callable. Sequential on purpose: the files
// declare globals the next one reads at evaluation time.
function ensurePanelScripts(kind) {
  var opener = _PANEL_OPENERS[kind];
  var list = _PANEL_SCRIPT_BUNDLES[kind];
  if (!opener || !list) return Promise.reject(new Error("Unknown panel: " + kind));
  if (typeof window[opener] === "function") return Promise.resolve();
  return list.reduce(function (p, src) {
    return p.then(function () { return _loadPanelScript(src); });
  }, Promise.resolve()).then(function () {
    if (typeof window[opener] !== "function") throw new Error(opener + " is not defined after loading the " + kind + " panel");
  });
}

// The components of a GROUPED alert (business rule 75), in a modal — the row
// menu verb on the Active Alerts widget and the asset Alerts tab. Loaded on
// first use, like a panel bundle: two surfaces on different pages open it and
// neither page should carry it for the operators who never click it.
// `alertOrId` is a row already holding `members` (no fetch) or an alert id.
function openAlertMembers(alertOrId, opts) {
  return _loadPanelScript("/js/alert-members-modal.js").then(function () {
    return window.PolarisAlertMembers.open(alertOrId, opts);
  }).catch(function (err) {
    if (typeof showToast === "function") showToast((err && err.message) || "Couldn't open the alert's components", "error");
  });
}

// ─── The floating AI assistant (business rule 95) ──────────────────────────
// Desktop app pages only (the ones with a #sidebar — not login, the ack page,
// the Dash wallboard or the phone SPA). Nothing is fetched for a role without
// `assistant` read, and nothing is loaded until GET /assistant/status says an
// llm integration is enabled — an install without one pays one small request
// per page and never sees a button. The CSS and two scripts come in through
// the same once-per-page loader the slide-over bundles use.
//
// The widget's files are linked statically by every app page (before app.js)
// and drawn from cache before first paint (PolarisAssistant.earlyMount, at
// the end of this file) so a page change does not blink it. This is the
// authoritative check that follows: it confirms or removes what was drawn.
function _bootAssistant() {
  if (!document.getElementById("sidebar")) return;
  var drop = function () { if (window.PolarisAssistant) window.PolarisAssistant.unmount(); };
  if (typeof permAtLeast !== "function" || !permAtLeast("assistant", "read")) { drop(); return; }
  if (!window.api || !api.assistant) return;
  api.assistant.status().then(function (status) {
    if (!status || !status.enabled) { drop(); return; }
    if (!document.querySelector('link[href="/css/assistant.css"]')) {
      var link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "/css/assistant.css";
      document.head.appendChild(link);
    }
    return _loadPanelScript("/js/assistant-markdown.js")
      .then(function () { return _loadPanelScript("/js/assistant.js"); })
      .then(function () { if (window.PolarisAssistant) window.PolarisAssistant.mount(status); });
  }).catch(function () { /* the assistant is optional; never break a page over it */ });
}

// When the scripts cannot be loaded (a proxy that blocks a file, a half-
// deployed update) the deep link is still the right answer — it is what every
// caller did before the panel could open in place.
function _panelFallbackNavigate(href) {
  window.location.href = href;
  return false;
}

// Deep-link hash the network slide-over is reachable by on /ipam.html. Two
// forms because two readers exist: subnets.js applyHashFilters takes
// subnet= (+ focusReservation=), processSearchHash takes ip=<sid>@<ip>.
function networkPanelHash(subnetId, opts) {
  var o = opts || {};
  if (o.focusIp) return "#tab=networks&ip=" + encodeURIComponent(subnetId) + "@" + encodeURIComponent(o.focusIp);
  return "#tab=networks&subnet=" + encodeURIComponent(subnetId) +
    (o.focusReservationId ? "&focusReservation=" + encodeURIComponent(o.focusReservationId) : "");
}

var PolarisPanels = {
  ensure: ensurePanelScripts,

  // Asset details (openViewModal in assets.js). opts.tab lands on a tab.
  // Resolves true when the panel opened in place, false when it could not
  // (the Dash wallboard has no session, so a panel there would only 401 —
  // the click stays a no-op, as it always was).
  openAsset: function (id, opts) {
    if (!id || window.POLARIS_DASH_LOCAL) return Promise.resolve(false);
    var href = "/assets.html#view=asset:" + encodeURIComponent(id) +
      (opts && opts.tab ? "&tab=" + encodeURIComponent(opts.tab) : "");
    return ensurePanelScripts("asset").then(function () {
      window.openViewModal(id, opts || undefined);
      return true;
    }, function () { return _panelFallbackNavigate(href); });
  },

  // Network slide-over (openIpPanel in ip-panel.js) — the reservation table
  // of one subnet. opts: focusIp / focusReservationId scroll to a row;
  // subnetCidr lets the panel land on the right page of a large subnet
  // without a second fetch, and is looked up here when focusIp is given
  // without it.
  openNetwork: function (subnetId, opts) {
    if (!subnetId || window.POLARIS_DASH_LOCAL) return Promise.resolve(false);
    var o = Object.assign({}, opts || {});
    var href = "/ipam.html" + networkPanelHash(subnetId, o);
    return ensurePanelScripts("network").then(function () {
      var cidrP = (o.focusIp && !o.subnetCidr && typeof api !== "undefined" && api.subnets && typeof api.subnets.get === "function")
        ? api.subnets.get(subnetId).then(function (s) { if (s && s.cidr) o.subnetCidr = s.cidr; }, function () {})
        : Promise.resolve();
      return cidrP.then(function () {
        window.openIpPanel(subnetId, Object.keys(o).length ? o : undefined);
        return true;
      });
    }, function () { return _panelFallbackNavigate(href); });
  },

  // Block drill-in (openBlockPanel in block-panel.js) — the networks inside
  // one block.
  openBlock: function (blockId) {
    if (!blockId || window.POLARIS_DASH_LOCAL) return Promise.resolve(false);
    var href = "/ipam.html#tab=blocks&view=block:" + encodeURIComponent(blockId);
    return ensurePanelScripts("block").then(function () {
      window.openBlockPanel(blockId);
      return true;
    }, function () { return _panelFallbackNavigate(href); });
  },
};
if (typeof window !== "undefined") window.PolarisPanels = PolarisPanels;

// True when `overlayEl` is the slide-over the operator is looking at: it is
// open, no other slide-over was opened after it (every .slideover-overlay is
// z-index 1050, so the later one in the DOM paints on top — see
// raiseSlideover; that is why no slide-over may carry a z-index of its own),
// and no modal is stacked over it. Escape and keyboard
// chords gate on this, so a key meant for the top panel never closes the one
// underneath.
function isTopmostSlideover(overlayEl) {
  if (!overlayEl || !overlayEl.classList || !overlayEl.classList.contains("open")) return false;
  var mo = document.getElementById("modal-overlay");
  if (mo && mo.classList.contains("open")) return false;
  var open = document.querySelectorAll(".slideover-overlay.open");
  return open.length > 0 && open[open.length - 1] === overlayEl;
}
if (typeof window !== "undefined") window.isTopmostSlideover = isTopmostSlideover;

// Escape closes `overlayEl`'s slide-over when it is the topmost layer — the
// one Escape handler every slide-over uses. Exactly one open slide-over is
// topmost when the key lands, so exactly one handler matches; it then stops
// the event, because once it has closed, the panel beneath IS topmost and a
// handler registered after this one would close that too — one keypress,
// two panels gone. Handlers registered earlier already ran and declined.
//
// `overlayEl` may also be a FUNCTION returning the overlay, for a panel that
// re-renders its overlay element on every open (the Users page's role panel):
// wired once, it finds whichever element is current when the key lands,
// instead of leaving a listener behind per open.
function wireSlideoverEscape(overlayEl, close) {
  if (!overlayEl || typeof close !== "function") return;
  var current = typeof overlayEl === "function" ? overlayEl : function () { return overlayEl; };
  document.addEventListener("keydown", function (e) {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (!isTopmostSlideover(current())) return;
    e.stopImmediatePropagation();
    close();
  });
}
if (typeof window !== "undefined") window.wireSlideoverEscape = wireSlideoverEscape;

// Move a CLOSED slide-over overlay to the end of <body> before it opens, so it
// paints over every slide-over already open. The overlays are created once and
// kept, so DOM order is first-open order, not open order: a network panel
// opened early in a session and then re-opened from inside the asset panel
// would otherwise slide in BEHIND the panel that asked for it. A no-op for an
// open overlay (a panel pivoting in place must not be re-inserted under its
// own nested drilldowns) and for one with no slide-over after it.
function raiseSlideover(overlayEl) {
  if (!overlayEl || overlayEl.parentNode !== document.body) return;
  if (!overlayEl.classList.contains("slideover-overlay") || overlayEl.classList.contains("open")) return;
  var later = overlayEl.nextElementSibling;
  while (later) {
    if (later.classList && later.classList.contains("slideover-overlay")) { document.body.appendChild(overlayEl); return; }
    later = later.nextElementSibling;
  }
}
if (typeof window !== "undefined") window.raiseSlideover = raiseSlideover;

// Build a slide-over's skeleton, append it to <body> and wire it — the one
// factory every JS-built slide-over uses (CQ-F025). It produces:
//
//   div.slideover-overlay#<prefix>-overlay > div.slideover#<id> >
//     .slideover-resize-handle
//     .slideover-header > .slideover-header-top (h3 + close button.btn-icon),
//                         .slideover-meta, then opts.headerHTML
//     .slideover-body
//     .slideover-footer (only when opts.footer is given)
//
// and wires backdrop click (target equality), the close button, Escape
// (wireSlideoverEscape — topmost only) and the resize bar/grip
// (initSlideoverResize, when opts.resizeKey is set). Callers keep their own
// "already built?" check, so a panel stays lazily built on first open.
//
// opts:
//   id           the .slideover's id (required)
//   prefix       base for every other id (default: id) — overlay <prefix>-overlay,
//                title -title, close -close, meta -meta, body -body, footer -footer;
//                pass an explicit xxxId to override one, or null to omit it
//   overlayClass extra class on the overlay (e.g. "slideover-nested")
//   panelStyle   inline style on the .slideover
//   dialog       true → role="dialog" aria-labelledby=<titleId> tabindex="-1"
//   title        the <h3>'s inner HTML (the caller escapes it)
//   titleLead    true → wrap the <h3> in .slideover-header-lead
//   closeTitle   the close button's title (default "Close"; null omits it)
//   closeLabel   the close button's aria-label (default none)
//   meta         false omits the .slideover-meta row (default true)
//   headerHTML   markup after the meta row, inside .slideover-header
//   bodyHTML / bodyStyle   the body's initial content / inline style
//   footer       true → an empty .slideover-footer; a string → its inner HTML
//   close        what backdrop / close button / Escape call (default: remove
//                .open, then opts.onClose)
//   onClose      cleanup after the default close
//   resizeKey    localStorage key for initSlideoverResize ("polaris.panel.width.<name>")
//
// Returns { overlay, panel, body, footer, open(after), close() }: open raises
// the overlay over any open slide-over (DOM order is stacking order) and
// reveals it; `after` runs once it is revealed.
function buildSlideover(opts) {
  opts = opts || {};
  var prefix = opts.prefix || opts.id;
  var idOf = function (key, suffix) {
    var v = opts[key];
    if (v === null) return null;
    return v !== undefined ? v : prefix + "-" + suffix;
  };
  var attr = function (name, value) {
    return value == null ? "" : " " + name + '="' + String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '"';
  };
  var titleId = idOf("titleId", "title");
  var bodyId = idOf("bodyId", "body");
  var footerId = idOf("footerId", "footer");
  var closeId = idOf("closeId", "close");

  var overlay = document.createElement("div");
  overlay.id = idOf("overlayId", "overlay");
  overlay.className = "slideover-overlay" + (opts.overlayClass ? " " + opts.overlayClass : "");
  var h3 = "<h3" + attr("id", titleId) + ">" + (opts.title || "") + "</h3>";
  overlay.innerHTML =
    '<div class="slideover"' + attr("id", opts.id) +
      (opts.dialog ? ' role="dialog"' + attr("aria-labelledby", titleId) + ' tabindex="-1"' : "") +
      attr("style", opts.panelStyle) + ">" +
      '<div class="slideover-resize-handle"></div>' +
      '<div class="slideover-header">' +
        '<div class="slideover-header-top">' +
          (opts.titleLead ? '<div class="slideover-header-lead">' + h3 + "</div>" : h3) +
          '<button class="btn-icon"' + attr("id", closeId) +
            attr("title", opts.closeTitle === undefined ? "Close" : opts.closeTitle) +
            attr("aria-label", opts.closeLabel) + ">&times;</button>" +
        "</div>" +
        (opts.meta === false ? "" : '<div class="slideover-meta"' + attr("id", idOf("metaId", "meta")) + "></div>") +
        (opts.headerHTML || "") +
      "</div>" +
      '<div class="slideover-body"' + attr("id", bodyId) + attr("style", opts.bodyStyle) + ">" + (opts.bodyHTML || "") + "</div>" +
      (opts.footer
        ? '<div class="slideover-footer"' + attr("id", footerId) + ">" + (typeof opts.footer === "string" ? opts.footer : "") + "</div>"
        : "") +
    "</div>";
  document.body.appendChild(overlay);

  var panel = overlay.firstChild;
  var close = typeof opts.close === "function" ? opts.close : function () {
    overlay.classList.remove("open");
    if (typeof opts.onClose === "function") opts.onClose();
  };
  overlay.addEventListener("click", function (e) { if (e.target === overlay) close(); });
  var closeBtn = panel.querySelector(".slideover-header-top > .btn-icon");
  if (closeBtn) closeBtn.addEventListener("click", function () { close(); });
  if (typeof wireSlideoverEscape === "function") wireSlideoverEscape(overlay, close);
  if (opts.resizeKey && typeof initSlideoverResize === "function") initSlideoverResize(panel, opts.resizeKey);

  return {
    overlay: overlay,
    panel: panel,
    body: panel.querySelector(".slideover-body"),
    footer: panel.querySelector(".slideover-footer"),
    open: function (after) {
      if (typeof raiseSlideover === "function") raiseSlideover(overlay);
      revealOverlay(overlay, after);
    },
    close: close,
  };
}
if (typeof window !== "undefined") window.buildSlideover = buildSlideover;

// Any <a href="/assets.html#view=asset:<id>[&tab=<key>]"> — the deep link the
// dashboard widgets, the Events page's conflict cards and the alert email all
// emit — opens the asset panel in place on a plain left click. Modifier and
// middle clicks keep the href so "open in a new tab" still works, an explicit
// target does too, and a listener that already handled the click (the Down
// Assets widget's acknowledge menu calls preventDefault) is left alone.
// Guarded against app.js being evaluated twice.
function _wirePanelDeepLinks() {
  if (typeof document === "undefined" || window.__polarisPanelLinksWired) return;
  window.__polarisPanelLinksWired = true;
  document.addEventListener("click", function (e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href^="/assets.html#view=asset:"]') : null;
    if (!a) return;
    var tgt = a.getAttribute("target");
    if (tgt && tgt !== "_self") return;
    var m = /#view=asset:([^&]+)(?:&tab=([^&]+))?/.exec(a.getAttribute("href") || "");
    if (!m) return;
    e.preventDefault();
    PolarisPanels.openAsset(decodeURIComponent(m[1]), m[2] ? { tab: decodeURIComponent(m[2]) } : undefined);
  });
}
_wirePanelDeepLinks();

// ─── Modal tabs + form parts ────────────────────────────────────────────────
//
// A tall config form stays ONE modal with tabs — never a wizard, never a new
// page. These two are the canonical pair; assets.js and integrations.js each
// grew a byte-identical private copy, and both now delegate here.
//
// tabs: [{ key, label, html }] — panel ids are `<prefix>-tab-<key>`.
//
// Keep field ids UNIQUE ACROSS TABS so one read pass collects the whole form:
// a per-tab read silently drops whatever the operator never opened.

function tabbedBodyHTML(prefix, tabs) {
  return '<div class="page-tabs" id="' + prefix + '-tabs" style="margin-bottom:1rem">' +
      tabs.map(function (t, i) {
        return '<button type="button" class="page-tab' + (i === 0 ? " active" : "") +
          '" data-tab="' + escapeHtml(t.key) + '">' + escapeHtml(t.label) + "</button>";
      }).join("") +
    "</div>" +
    tabs.map(function (t, i) {
      return '<div class="page-tab-panel' + (i === 0 ? " active" : "") +
        '" id="' + prefix + "-tab-" + escapeHtml(t.key) + '">' + t.html + "</div>";
    }).join("");
}

function wireModalTabs(prefix) {
  var tabs = document.querySelectorAll("#" + prefix + "-tabs .page-tab");
  Array.prototype.forEach.call(tabs, function (btn) {
    btn.addEventListener("click", function () {
      Array.prototype.forEach.call(tabs, function (b) { b.classList.remove("active"); });
      Array.prototype.forEach.call(
        document.querySelectorAll('[id^="' + prefix + '-tab-"]'),
        function (p) { p.classList.remove("active"); },
      );
      btn.classList.add("active");
      var panel = document.getElementById(prefix + "-tab-" + btn.getAttribute("data-tab"));
      if (panel) panel.classList.add("active");
    });
  });
}

// Form section parts. Config modals build their sections from these rather
// than hand-rolling the same markup, so they read as one design language.
//   sectionHeading("Connection Settings")  → uppercase tertiary label
//   formDivider()                          → 1px rule between groups
//   infoBox("<html>")                      → accent-tinted informational block
//   checkboxRow(id, label, checked)        → 'auto'-width box + label on a line
//   calloutHTML(variant, title, bodyHtml)  → left-accent emphasis callout

function sectionHeading(text) {
  return '<p style="font-size:0.75rem;text-transform:uppercase;letter-spacing:1px;' +
    'color:var(--color-text-tertiary);margin-bottom:0.75rem">' + escapeHtml(text) + "</p>";
}

function formDivider() {
  return '<hr style="border:none;border-top:1px solid var(--color-border);margin:1rem 0">';
}

// Compatibility / scope constraints stated UP FRONT — versions, on-prem vs
// cloud, what the integration will and won't reach. Bold the specific values.
function infoBox(html) {
  return '<div style="background:color-mix(in srgb, var(--color-accent) 8%, transparent);' +
    'border:1px solid color-mix(in srgb, var(--color-accent) 20%, transparent);' +
    'border-radius:var(--radius-md);padding:0.6rem 0.75rem;margin-bottom:1rem;font-size:0.82rem;' +
    'color:var(--color-text-secondary);line-height:1.5">' + html + "</div>";
}

function checkboxRow(id, label, checked) {
  return '<div class="form-group" style="display:flex;align-items:center;gap:8px">' +
      '<input type="checkbox" id="' + escapeHtml(id) + '"' + (checked ? " checked" : "") +
        ' style="width:auto">' +
      '<label for="' + escapeHtml(id) + '" style="margin:0">' + escapeHtml(label) + "</label>" +
    "</div>";
}

// Every highlighted note (security blast-radius warnings, tip/alternative
// boxes, permission requirements) renders through this one helper. `variant`
// selects the accent from real theme tokens (so it adapts across themes); the
// faint tint is derived from that same token via color-mix. `title` is the bold
// lead row (icon prepended automatically); `bodyHtml` is raw HTML as hint text.
var CALLOUT_VARIANTS = {
  warning: { color: "var(--color-warning)", icon: "&#9888;" },        // warning sign — security / silent-failure caveats
  tip:     { color: "var(--color-accent)", icon: "&#128161;" },       // light bulb — alternatives / suggestions
  note:    { color: "var(--color-text-secondary)", icon: "" },        // neutral informational
};
function calloutHTML(variant, title, bodyHtml) {
  var v = CALLOUT_VARIANTS[variant] || CALLOUT_VARIANTS.note;
  return '<div style="border-left:3px solid ' + v.color + ';' +
      'background:color-mix(in srgb, ' + v.color + ' 9%, transparent);' +
      'border-radius:0 var(--radius-sm) var(--radius-sm) 0;padding:0.6rem 0.8rem;margin-top:0.75rem">' +
      (title
        ? '<p style="margin:0 0 0.4rem 0;font-weight:600;color:' + v.color + '">' +
            (v.icon ? v.icon + " " : "") + title + '</p>'
        : '') +
      '<p class="hint" style="margin:0">' + bodyHtml + '</p>' +
    '</div>';
}

// ─── Location-code nesting diagram ──────────────────────────────────────────
// How the a:/b:/f:/r:/jb: description codes nest on the Device Map: each tier
// is a box inside the one above it, drawn in that tier's hull colour and
// border style. Shown under the grouping-shortcut hint wherever a description
// is edited (the Device Map's right-click editor, the asset Edit form). The
// colours MIRROR LOC_GROUP_KINDS in topology-render.js (dark = color, daylight
// = colorLight) — that file is not loaded on every page that edits a
// description; tests/unit/locationDiagram.test.ts holds the two equal.
var LOC_DIAGRAM_TIERS = [
  { code: "a",  name: "Area",         example: "Depot",         color: "#f472b6", colorLight: "#be185d", dash: "solid" },
  { code: "b",  name: "Building",     example: "Shop",         color: "#4fc3f7", colorLight: "#0369a1", dash: "solid" },
  { code: "f",  name: "Floor",        example: "2",            color: "#a78bfa", colorLight: "#6d28d9", dash: "dashed" },
  { code: "r",  name: "Room",         example: "North Closet", color: "#4ade80", colorLight: "#15803d", dash: "solid" },
  { code: "jb", name: "Junction box", example: "112-305",      color: "#f59e0b", colorLight: "#b45309", dash: "dashed" },
];
function locationCodesDiagramHTML() {
  var light = typeof isLightTheme === "function" && isLightTheme();
  var inner = '<div class="loc-diagram-device"><span class="loc-diagram-dot"></span>this device</div>';
  for (var i = LOC_DIAGRAM_TIERS.length - 1; i >= 0; i--) {
    var t = LOC_DIAGRAM_TIERS[i];
    inner =
      '<div class="loc-diagram-box" style="--loc-c:' + (light ? t.colorLight : t.color) + ';border-style:' + t.dash + '">' +
        '<div class="loc-diagram-label"><code>' + t.code + ':' + t.example + '</code> ' + t.name + '</div>' +
        inner +
      '</div>';
  }
  return '<div class="loc-diagram" role="img" aria-label="Area contains building, building contains floor, floor contains room, room contains junction box">' +
      inner +
    '</div>' +
    '<div class="loc-diagram-caption">Each code draws a box inside the one above it. Skip any level you ' +
      'don\u2019t need \u2014 <code>b:Shop f:2</code> puts a device in Floor 2 of Shop with no area, room or junction box.</div>';
}

// ─── Integration modal (the standard shape) ─────────────────────────────────
//
// Every "connect us to another system" dialog is the SAME dialog. Polaris grew
// seven of them by hand (FortiManager, FortiGate, Active Directory, Entra ID,
// Windows Server, vCenter, Azure Arc) and they drifted: two tab
// implementations, footers in different orders, and per-type required-field
// chains copy-pasted with different rules. This is the one shape:
//
//   title    "<Action> <Product> Integration" — never a bare "Add Integration"
//            or "Edit Integration", because the operator picked a product to
//            get here and the title should confirm it.
//   body     General tab first (identity + connection), Monitoring second where
//            it exists, then feature tabs. One tab per concern; a concern with
//            three fields is a section inside General, not a tab of its own.
//   footer   Test Connection · Cancel · Create/Save Changes. Test is a
//            secondary on the LEFT: it is the rehearsal, not the commitment.
//   test     gated on the fields the request actually needs, and the toast
//            NAMES what is missing — never fire a request you know will fail
//            and report the server's error as if it were news.
//
// Saving is deliberately NEVER blocked on a passing test: an operator
// configuring ahead of a firewall change has a legitimate reason to save
// something that cannot connect yet. `onSave` receives `{ tested }` if it wants
// to act on it. Both buttons disable and relabel while in flight — these calls
// reach a remote system and can take seconds.
//
// Unlike the UI kit's version this does NOT scrape the form for you: Polaris's
// per-type config readers (_formConfigForType and the per-class block readers)
// handle nested blocks, arrays and keep-current secrets, so `onTest`/`onSave`
// read the form themselves and this owns only the shell.
//
//   openIntegrationModal({
//     product: "FortiManager", action: "Add",
//     prefix: "intg-edit",
//     tabs: [{key,label,html}, …],          // or `html` for a single-pane form
//     requires: [["f-host","host"], ["f-apiToken","API token"]],
//     onWire:  function () {…},             // per-type wiring, runs after open
//     onTest:  function () {…},             // return {ok} or throw
//     onSave:  function (ctx) {…},          // ctx.tested; throw to stay open
//   })
function openIntegrationModal(cfg) {
  var prefix = cfg.prefix || "intg";
  var action = cfg.action || "Add";
  var tabs = cfg.tabs || null;
  var body = tabs ? tabbedBodyHTML(prefix, tabs) : (cfg.html || "");
  var saveLabel = cfg.saveLabel || (action === "Edit" ? "Save Changes" : "Create");
  var busyLabel = cfg.busyLabel || (action === "Edit" ? "Saving…" : "Creating…");
  var footer =
    '<button class="btn btn-secondary" id="' + prefix + '-test">Test Connection</button>' +
    '<button class="btn btn-secondary" id="' + prefix + '-cancel">Cancel</button>' +
    '<button class="btn btn-primary" id="' + prefix + '-save">' + escapeHtml(saveLabel) + "</button>";

  openModal(action + " " + cfg.product + " Integration", body, footer, { wide: true });
  if (tabs) wireModalTabs(prefix);
  if (cfg.onWire) cfg.onWire();

  // Names the missing fields rather than saying "fill in the form": the whole
  // point of testing before saving is to find out what is wrong.
  function missingFields() {
    var missing = [];
    (cfg.requires || []).forEach(function (pair) {
      var el = document.getElementById(pair[0]);
      if (el && !String(el.value || "").trim()) missing.push(pair[1] || pair[0]);
    });
    return missing;
  }

  function busy(btn, label, fn) {
    var original = btn.textContent;
    btn.disabled = true;
    btn.textContent = label;
    return Promise.resolve().then(fn).catch(function (err) {
      if (err && err.name === "AbortError") showToast("Aborted", "error");
      else showToast((err && err.message) || "Request failed", "error");
    }).then(function () {
      btn.disabled = false;
      btn.textContent = original;
    });
  }

  var tested = false;
  var testBtn = document.getElementById(prefix + "-test");
  var saveBtn = document.getElementById(prefix + "-save");
  var cancelBtn = document.getElementById(prefix + "-cancel");

  if (testBtn) testBtn.addEventListener("click", function () {
    var missing = missingFields();
    if (missing.length) {
      showToast("Fill in " + missing.join(", ") + " first", "error");
      return;
    }
    if (!cfg.onTest) return;
    busy(testBtn, "Testing…", function () {
      return Promise.resolve(cfg.onTest()).then(function (result) {
        tested = !!(result && result.ok);
      });
    });
  });

  if (saveBtn) saveBtn.addEventListener("click", function () {
    if (!cfg.onSave) return;
    busy(saveBtn, busyLabel, function () {
      return Promise.resolve(cfg.onSave({ tested: tested }));
    });
  });

  // A wired listener, not an inline onclick="closeModal()" — the footer is
  // built here, so its handlers belong here too.
  if (cancelBtn) cancelBtn.addEventListener("click", function () {
    if (cfg.onCancel) cfg.onCancel();
    closeModal();
  });

  return { wasTested: function () { return tested; } };
}

function openModal(title, bodyHTML, footerHTML, options) {
  let overlay = document.getElementById("modal-overlay");
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "modal-overlay";
    overlay.className = "modal-overlay";
    overlay.innerHTML = '<div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title" tabindex="-1"><div class="modal-header"><h3 id="modal-title"></h3><button class="btn-icon modal-close" aria-label="Close dialog">&times;</button></div><div class="modal-body"></div><div class="modal-footer"></div></div>';
    document.body.appendChild(overlay);
    overlay.addEventListener("click", function (e) {
      if (e.target === overlay) {
        // Locked → keep the dialog open (flash the X as a hint); unlocked →
        // an off-click dismisses it. See "Panel lock" above.
        if (typeof isPanelLocked === "function" && isPanelLocked("modal")) {
          flashModalCloseBtn(overlay.querySelector(".modal-close"));
        } else {
          closeModal();
        }
      }
    });
    overlay.querySelector(".modal-close").addEventListener("click", closeModal);
    var modalEl = overlay.querySelector(".modal");
    var headerEl = overlay.querySelector(".modal-header");
    // The move cursor rides on the wiring, not on .modal-header itself: a
    // modal that builds its own overlay gets no drag handler, and a bare CSS
    // rule was advertising one to every such dialog (the Device Map topology
    // modal most visibly). If you wire drag on another header, set this there.
    headerEl.classList.add("is-draggable");
    headerEl.addEventListener("mousedown", function (e) {
      if (e.target.closest(".modal-close") || e.target.closest(".panel-lock-btn")) return;
      _modalDrag.active = true;
      _modalDrag.startX = e.clientX - _modalDrag.offsetX;
      _modalDrag.startY = e.clientY - _modalDrag.offsetY;
      document.body.style.userSelect = "none";
      e.preventDefault();
    });
    document.addEventListener("mousemove", function (e) {
      if (!_modalDrag.active) return;
      _modalDrag.offsetX = e.clientX - _modalDrag.startX;
      _modalDrag.offsetY = e.clientY - _modalDrag.startY;
      modalEl.style.transform = "translate(" + _modalDrag.offsetX + "px, " + _modalDrag.offsetY + "px)";
    });
    document.addEventListener("mouseup", function () {
      if (_modalDrag.active) {
        _modalDrag.active = false;
        document.body.style.userSelect = "";
      }
    });
  }
  var modal = overlay.querySelector(".modal");
  _modalDrag.offsetX = 0;
  _modalDrag.offsetY = 0;
  modal.style.transform = "";
  modal.classList.remove("modal-wide", "modal-large", "modal-xl");
  if (options && options.wide) modal.classList.add("modal-wide");
  if (options && options.large) modal.classList.add("modal-large");
  if (options && options.xl) modal.classList.add("modal-xl");
  if (_modalReadOnlyTeardown) { _modalReadOnlyTeardown(); _modalReadOnlyTeardown = null; }
  overlay.querySelector(".modal-header h3").textContent = title;
  overlay.querySelector(".modal-body").innerHTML = bodyHTML;
  overlay.querySelector(".modal-footer").innerHTML = footerHTML || "";
  // A view-only dialog (e.g. an automation opened by a role without write).
  if (options && options.readOnly) _modalReadOnlyTeardown = _lockModalReadOnly(modal);
  var slideoverOpen = !!document.querySelector(".slideover-overlay.open");
  overlay.classList.toggle("above-slideover", slideoverOpen);
  if (typeof initPanelLock === "function") {
    initPanelLock();
    _injectPanelLockButtons();
  }
  // Remember what had focus so closeModal can restore it; trap Tab + Escape
  // inside the dialog while it's open.
  _modalReturnFocus = document.activeElement;
  if (_modalKeyTeardown) { _modalKeyTeardown(); }
  _modalKeyTeardown = _trapFocus(modal, closeModal);
  // The previous occupant of this overlay may have been a wizard; its stepper
  // keys must not survive into a dialog whose footer means something else.
  if (_modalStepKeyTeardown) { _modalStepKeyTeardown(); _modalStepKeyTeardown = null; }
  // rAF so the transition has a start state to animate from — but rAF does
  // NOT fire in a hidden tab, which would leave the dialog built and invisible
  // until the tab is next looked at. The timeout is the floor; `reveal` is
  // idempotent so whichever fires first wins.
  var opened = false;
  var reveal = function () {
    if (opened) return;
    opened = true;
    overlay.classList.add("open");
    _focusFirstIn(modal);
  };
  requestAnimationFrame(reveal);
  setTimeout(reveal, 50);
}

function closeModal() {
  var overlay = document.getElementById("modal-overlay");
  if (overlay) {
    overlay.classList.remove("open");
    overlay.classList.remove("above-slideover");
  }
  if (_modalKeyTeardown) { _modalKeyTeardown(); _modalKeyTeardown = null; }
  if (_modalStepKeyTeardown) { _modalStepKeyTeardown(); _modalStepKeyTeardown = null; }
  if (_modalReadOnlyTeardown) { _modalReadOnlyTeardown(); _modalReadOnlyTeardown = null; }
  if (_modalReturnFocus && typeof _modalReturnFocus.focus === "function") {
    try { _modalReturnFocus.focus(); } catch (_) { /* element gone */ }
  }
  _modalReturnFocus = null;
  if (typeof _modalFlashResetTimer !== "undefined" && _modalFlashResetTimer) clearTimeout(_modalFlashResetTimer);
  if (typeof _modalFlashLevel !== "undefined") _modalFlashLevel = 0;
}

// ─── Row context menu ─────────────────────────────────────────────────────────
//
// The list pages put their per-row verbs behind the row's NAME rather than an
// Actions column of buttons: one affordance, no column competing with the data
// for horizontal space, and room to add a verb without re-cutting the layout.
//
// Why this is `position: fixed` on <body> rather than the existing
// `.btn-dropdown-menu` pattern (which is absolute inside a positioned wrapper):
// every list table scrolls inside `.table-wrapper-sticky`, so an absolutely
// positioned menu in a <td> is clipped by that overflow the moment it's taller
// than the remaining rows. Fixed + body-mounted escapes the clip; the cost is
// that the menu must close on scroll, since it can no longer follow its anchor.
//
// items: [{ label, onSelect, danger?, disabled?, title?, primary? } | { separator: true }]
//
// Left click OPENS, right click shows the menu. An item marked `primary: true`
// is what a plain click (or Enter on the focused trigger) does: showRowMenu
// runs it straight away instead of drawing the menu. A right click — or the
// keyboard's Menu key / Shift+F10, which fire the same `contextmenu` event — on
// a `.row-menu-trigger` or `[data-row-menu]` element replays the click with the
// menu forced (_rowMenuForced), so every call site's own click handler builds
// the items exactly as before and the menu opens at the pointer. A menu with no
// primary item (the account menu, Export, a user row — nothing to "open") shows
// on either button. A caller that builds its items asynchronously reads
// rowMenuGesture() synchronously in its click handler and passes the result as
// `opts.menuAt`, because the forced flag only lives for the replayed click.
//
// A `<tr data-row-menu-row>` widens the right-click target to the whole row:
// a right click anywhere on it replays the click on the row's own trigger, so
// the menu is the same one the name gives. Fields and real links inside the
// row keep the browser's menu (copy / paste, open in a new tab). In a
// selectable table it also selects the row first unless it already is
// (_rowSelectForMenu), so the menu can offer verbs over the selection.
//
// The same `<tr data-row-menu-row>` makes a DOUBLE click anywhere on the row
// replay a plain click on its trigger — the row's primary verb (Open), or,
// for a row with no primary (a Users-page user), its menu. A double click on
// the trigger itself is left alone (its first click already opened the row),
// as is one on a field, a button, a label or a link inside the row.
var _rowMenuTeardown = null;
var _rowMenuForced = null;

/**
 * Is the click being handled right now a request for the MENU (a right click
 * replayed by the contextmenu listener)? Returns the pointer position to open
 * it at ({ x, y }, or { x: null } for a keyboard Menu key), else null.
 */
function rowMenuGesture() {
  return _rowMenuForced;
}

if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("contextmenu", function (e) {
    if (e.defaultPrevented || e.shiftKey) return; // Shift+right-click keeps the browser's own menu
    var t = e.target;
    var trigger = t && typeof t.closest === "function" ? t.closest(".row-menu-trigger, [data-row-menu]") : null;
    if (!trigger) {
      var row = t && typeof t.closest === "function" ? t.closest("tr[data-row-menu-row]") : null;
      if (!row || t.closest('input, textarea, select, [contenteditable], a[href]:not([href="#"])')) return;
      trigger = row.querySelector(".row-menu-trigger, [data-row-menu]");
      if (!trigger) return;
      t = trigger;
    }
    e.preventDefault();
    var menuRow = trigger.closest("tr[data-row-menu-row]");
    if (menuRow) _rowSelectForMenu(menuRow);
    // A keyboard-raised contextmenu reports (0, 0); anchor under the trigger then.
    var fromPointer = e.clientX || e.clientY;
    _rowMenuForced = fromPointer ? { x: e.clientX, y: e.clientY } : { x: null, y: null };
    try {
      t.dispatchEvent(new window.MouseEvent("click", {
        bubbles: true, cancelable: true, view: window,
        clientX: e.clientX, clientY: e.clientY,
      }));
    } finally {
      _rowMenuForced = null;
    }
  });

  document.addEventListener("dblclick", function (e) {
    if (e.defaultPrevented || e.button !== 0) return;
    var t = e.target;
    var row = t && typeof t.closest === "function" ? t.closest("tr[data-row-menu-row]") : null;
    if (!row) return;
    // Any link, the in-page "#" ones included: its own click already went somewhere.
    if (t.closest(".row-menu-trigger, [data-row-menu], button, input, textarea, select, label, [contenteditable], a")) return;
    var trigger = row.querySelector(".row-menu-trigger, [data-row-menu]");
    if (!trigger) return;
    // A double click also selects the word under the pointer; drop it.
    try { window.getSelection().removeAllRanges(); } catch (_) { /* no selection API */ }
    trigger.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
  });
}

/** Close whatever row menu is open. Safe to call when none is. */
function closeRowMenu(opts) {
  if (_rowMenuTeardown) _rowMenuTeardown(opts || {});
}

// `.row-context-menu`'s z-index in styles.css. Duplicated here because the
// lift below has to know when it would be a DEMOTION; keep the two in step.
var ROW_MENU_BASE_Z = 900;

// Stamped on the anchor for as long as its menu is open, and removed on every
// close path. The contract it publishes: "a position:fixed menu is pinned to
// this element — do not move it." Anything that scrolls or animates a
// container on its own initiative reads it and holds: the dashboard's NOC
// auto-scroll (dashboard.js → startAutoScroll) pauses the widget body that
// holds a stamped row, because one 1px creep tick fires the scroll handler
// below, which closes the menu the operator was still reaching for. The hover
// pause cannot cover that case — the menu is mounted on <body>, so moving the
// pointer onto it is a mouseleave from the widget.
var ROW_MENU_OPEN_ATTR = "data-rowmenu-open";

/**
 * The z-index a row menu needs to clear the layer its ANCHOR sits in: the
 * greatest z-index on the anchor's ancestors, plus one. Returns 0 when nothing
 * above the CSS base (900) is in play, so a plain list-page menu keeps the
 * stylesheet's value and stays under the modal overlay it usually opens.
 *
 * Reads computed style rather than a list of known overlay classes: the layers
 * a menu can be opened from already number half a dozen (modal 1000,
 * slide-over 1050, above-slideover modal 1075, monitor-confirm 1100,
 * sf-multi-popover 1200, address-book picker 1300 / its editor 1320) and a
 * hardcoded bump would be wrong for the next one either way.
 */
function _rowMenuLayer(anchor) {
  var max = 0;
  for (var el = anchor; el && el !== document.body; el = el.parentElement) {
    var z = parseInt(window.getComputedStyle(el).zIndex, 10);
    if (!isNaN(z) && z > max) max = z;
  }
  return max >= ROW_MENU_BASE_Z ? max + 1 : 0;
}

function showRowMenu(anchor, items, opts) {
  if (!anchor || !items || !items.length) return;
  var at = (opts && opts.menuAt) || _rowMenuForced;
  // A plain click runs the primary verb instead of showing the menu.
  if (!at) {
    var primary = items.find(function (it) { return it && it.primary && !it.disabled && typeof it.onSelect === "function"; });
    if (primary) {
      closeRowMenu({ silent: true });
      try { primary.onSelect(); } catch (err) { if (typeof showToast === "function") showToast((err && err.message) || "Action failed", "error"); }
      return;
    }
  }
  // A second click on the same anchor toggles rather than stacking menus — a
  // left click only; a second right click re-opens the menu at the new point.
  var reopening = !at && _rowMenuTeardown && _rowMenuTeardown.anchor === anchor;
  closeRowMenu({ silent: true });
  if (reopening) return;

  var menu = document.createElement("div");
  menu.className = "btn-dropdown-menu row-context-menu open";
  menu.setAttribute("role", "menu");
  if (opts && opts.label) menu.setAttribute("aria-label", opts.label);

  var buttons = [];
  items.forEach(function (it) {
    if (!it) return;
    if (it.separator) {
      var hr = document.createElement("div");
      hr.className = "dropdown-divider";
      menu.appendChild(hr);
      return;
    }
    if (it.heading) {
      var h = document.createElement("div");
      h.className = "dropdown-heading";
      h.textContent = it.heading;
      menu.appendChild(h);
      return;
    }
    var b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "menuitem");
    // `icon` is developer-supplied SVG markup (ICONS / _sunIcon), never user
    // data, so innerHTML is safe here; the label stays textContent regardless.
    if (it.icon) {
      b.innerHTML = it.icon;
      var lbl = document.createElement("span");
      lbl.textContent = it.label;
      b.appendChild(lbl);
      b.className = "has-icon" + (it.danger ? " danger" : "");
    } else {
      b.textContent = it.label;
      if (it.danger) b.className = "danger";
    }
    if (it.title) b.title = it.title;
    if (it.disabled) {
      b.disabled = true;
    } else {
      b.addEventListener("click", function () {
        // Close BEFORE the handler runs: most of these open a modal or a
        // slide-over, and a lingering fixed menu would float over it.
        closeRowMenu();
        try { it.onSelect(); } catch (err) { if (typeof showToast === "function") showToast((err && err.message) || "Action failed", "error"); }
      });
      buttons.push(b);
    }
    menu.appendChild(b);
  });
  if (!buttons.length && !menu.childNodes.length) return;

  // The menu is body-mounted and `position: fixed`, so its stacking is decided
  // against the other BODY-level layers — not against the surface the row is
  // on. At the CSS base (900) that is right for a list page (above the sticky
  // header, below the modal a verb opens) and wrong everywhere else: a menu
  // opened from INSIDE a slide-over (overlay 1050) or a modal (1000 / 1075)
  // rendered behind the very panel that owns the row, which is how the asset
  // details General tab's upstream rows shipped in 2026-09. Lift it to just
  // above its anchor's own layer.
  var layer = _rowMenuLayer(anchor);
  if (layer) menu.style.zIndex = String(layer);

  document.body.appendChild(menu);

  // Position under the anchor, flipped when it would leave the viewport.
  var r = anchor.getBoundingClientRect();
  var mw = menu.offsetWidth;
  var mh = menu.offsetHeight;
  var pad = 6;
  // Opened by a right click: at the pointer, as a context menu sits.
  if (at && at.x != null) r = { top: at.y, bottom: at.y, left: at.x, right: at.x };
  var top = r.bottom + 4;
  if (top + mh > window.innerHeight - pad) {
    var above = r.top - 4 - mh;
    top = above >= pad ? above : Math.max(pad, window.innerHeight - pad - mh);
  }
  // Left-aligned to the anchor by default; `align:"end"` right-aligns it, which
  // is what a trigger sitting at the right edge of the page header wants.
  var left = (opts && opts.align === "end") ? r.right - mw : r.left;
  if (left + mw > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - pad - mw);
  if (left < pad) left = pad;
  menu.style.top = top + "px";
  menu.style.left = left + "px";

  // ── Dismissal + keyboard ────────────────────────────────────────────────
  function onDocPointerDown(e) {
    // `contains` on the anchor, not identity: a trigger with child elements
    // (the account badge's avatar / name / caret) would otherwise close here
    // on pointerdown and immediately re-open on the click, so a second click
    // could never dismiss it.
    if (!menu.contains(e.target) && !anchor.contains(e.target)) closeRowMenu();
  }
  function onKeyDown(e) {
    if (e.key === "Escape") { e.stopPropagation(); closeRowMenu(); return; }
    if (e.key === "Tab") { closeRowMenu(); return; }
    if (!buttons.length) return;
    var idx = buttons.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      var next = e.key === "ArrowDown"
        ? (idx < 0 ? 0 : (idx + 1) % buttons.length)
        : (idx <= 0 ? buttons.length - 1 : idx - 1);
      buttons[next].focus();
    } else if (e.key === "Home") { e.preventDefault(); buttons[0].focus(); }
    else if (e.key === "End") { e.preventDefault(); buttons[buttons.length - 1].focus(); }
  }
  // Capture-phase scroll so a scroll inside the table wrapper closes it too —
  // the menu is fixed and cannot track its anchor. But only a scroll that
  // MOVED the anchor is a reason to close: the dashboard's NOC auto-scroll
  // creeps every overflowing widget body by a pixel every 80ms, and closing on
  // those made the account menu flash open and vanish on that page. A scroll in
  // a container that doesn't hold the anchor leaves the menu correctly placed.
  function onScroll(e) {
    var t = e && e.target;
    // Document-level scroll (target is the Document node) moves everything.
    if (!t || t.nodeType === 9 || typeof t.contains !== "function") { closeRowMenu(); return; }
    if (t.contains(anchor)) closeRowMenu();
  }
  function onScrollOrResize() { closeRowMenu(); }

  document.addEventListener("pointerdown", onDocPointerDown, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", onScrollOrResize);

  _rowMenuTeardown = function (o) {
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onScrollOrResize);
    if (menu.parentNode) menu.parentNode.removeChild(menu);
    _rowMenuTeardown = null;
    if (anchor) {
      anchor.setAttribute("aria-expanded", "false");
      anchor.removeAttribute(ROW_MENU_OPEN_ATTR);
    }
    // Hand focus back so keyboard users don't land at the top of the document —
    // except when another affordance is about to claim it (silent close).
    if (!(o && o.silent) && typeof anchor.focus === "function") {
      try { anchor.focus(); } catch (_) { /* row re-rendered */ }
    }
  };
  _rowMenuTeardown.anchor = anchor;

  anchor.setAttribute("aria-expanded", "true");
  anchor.setAttribute(ROW_MENU_OPEN_ATTR, "");
  // A right click focuses the MENU, not its first item: Chrome draws a focus
  // ring on a programmatically focused item whenever the last input was a key
  // — and Ctrl+click to build a selection is one — so the first item came up
  // boxed. The capture-phase arrow handler above still works from here, and
  // the first ↓ lands on the first item. A keyboard-raised menu (Menu key,
  // Shift+F10: at.x null) and a plain click's menu keep the item focus.
  if (at && at.x != null) {
    menu.tabIndex = -1;
    try { menu.focus({ preventScroll: true }); } catch (_) { menu.focus(); }
  } else if (buttons.length) {
    buttons[0].focus();
  }
}

if (typeof window !== "undefined") {
  window.showRowMenu = showRowMenu;
  window.closeRowMenu = closeRowMenu;
  window.rowMenuGesture = rowMenuGesture;
}

// ─── Stacked Overlay (a dialog above an open modal) ───────────────────────────

/**
 * Build a dismissible overlay ABOVE any open modal — the stacked-modal pattern.
 * Returns { overlay, dialog, close }; `onClose` fires for backdrop click,
 * Escape and the close button.
 *
 * Why this exists rather than calling openModal: openModal creates and then
 * REUSES one shared #modal-overlay, overwriting its .modal-body innerHTML — so
 * calling it from inside an open modal destroys that modal's form DOM and loses
 * whatever the operator had typed. Layer rungs: 1300 over a base modal, 1320
 * when a third layer must sit over the second.
 *
 * Lives here (rather than in the file that first needed it) because every
 * dependency is in app.js and app.js loads on every page: the automations code
 * editor opens from the wizard, which loads on five pages, only one of which
 * loads the address book.
 */
function buildOverlay(z, title, bodyHtml, footerHtml, onClose, wide) {
  var overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.style.zIndex = String(z);
  overlay.innerHTML =
    '<div class="modal' + (wide ? " modal-large" : " modal-wide") + '" role="dialog" aria-modal="true" tabindex="-1">' +
      '<div class="modal-header"><h3>' + escapeHtml(title) + '</h3>' +
        '<button class="btn-icon modal-close" type="button" aria-label="Close dialog">&times;</button></div>' +
      '<div class="modal-body">' + bodyHtml + '</div>' +
      '<div class="modal-footer">' + footerHtml + '</div>' +
    '</div>';
  document.body.appendChild(overlay);

  var dialog = overlay.querySelector(".modal");
  var prevFocus = document.activeElement;
  var closed = false;
  var teardownTrap = _trapFocus(dialog, function () { close(); });

  function close() {
    if (closed) return;
    closed = true;
    teardownTrap();
    overlay.classList.remove("open");
    // Remove on transition end, with a timer fallback for reduced-motion.
    overlay.addEventListener("transitionend", function () {
      if (overlay.parentNode) overlay.remove();
    }, { once: true });
    setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 400);
    if (prevFocus && typeof prevFocus.focus === "function") { try { prevFocus.focus(); } catch (_) {} }
    if (onClose) onClose();
  }

  // Panel lock: one global switch governs EVERY modal, so these stacked
  // overlays take the same toggle app.js injects into the shared #modal-overlay
  // (its MutationObserver only looks at that one element, hence the direct
  // call) and honor it the same way — an off-click while locked flashes the X
  // + bloom instead of dismissing. Guarded so the module still works on a page
  // that somehow loads without app.js.
  var closeBtn = overlay.querySelector(".modal-close");
  if (typeof _ensureLockButton === "function") {
    _ensureLockButton(overlay.querySelector(".modal-header"), "modal");
  }
  closeBtn.addEventListener("click", close);
  overlay.addEventListener("click", function (ev) {
    if (ev.target !== overlay) return;
    if (typeof isPanelLocked === "function" && isPanelLocked("modal")) {
      if (typeof flashModalCloseBtn === "function") flashModalCloseBtn(closeBtn);
      return;
    }
    close();
  });
  // See openModal: rAF alone never fires in a hidden tab.
  var opened = false;
  var reveal = function () {
    if (opened) return;
    opened = true;
    overlay.classList.add("open");
    _focusFirstIn(dialog);
  };
  requestAnimationFrame(reveal);
  setTimeout(reveal, 50);

  return { overlay: overlay, dialog: dialog, close: close };
}

// ─── Confirm Dialog ───────────────────────────────────────────────────────────

function showConfirm(message) {
  return new Promise(function (resolve) {
    // Build a dedicated overlay rather than reusing openModal's single shared
    // #modal-overlay. openModal overwrites that element's body/footer innerHTML,
    // so calling it while another modal is open (e.g. the Edit Integration
    // auto-monitor guards) would destroy that modal's form DOM. A standalone
    // overlay at a higher z-index STACKS above any open modal, leaving its
    // markup intact so a save flow can still read the form after the confirm
    // resolves. white-space:pre-wrap preserves \n line breaks in the message.
    var overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.style.zIndex = "1300";
    overlay.innerHTML =
      '<div class="modal" role="dialog" aria-modal="true" aria-label="Confirm" tabindex="-1">' +
        '<div class="modal-header"><h3>Confirm</h3></div>' +
        '<div class="modal-body"><p style="font-size:0.9rem;color:var(--color-text-secondary);white-space:pre-wrap"></p></div>' +
        '<div class="modal-footer">' +
          '<button class="btn btn-secondary" data-confirm="cancel">Cancel</button>' +
          '<button class="btn btn-danger" data-confirm="ok">Confirm</button>' +
        '</div>' +
      '</div>';
    overlay.querySelector(".modal-body p").textContent = message;
    document.body.appendChild(overlay);
    var dialog = overlay.querySelector(".modal");
    var cancelBtn = overlay.querySelector('[data-confirm="cancel"]');
    var okBtn = overlay.querySelector('[data-confirm="ok"]');
    var prevFocus = document.activeElement;
    var settled = false;
    var teardownTrap = _trapFocus(dialog, function () { done(false); });
    function done(val) {
      if (settled) return;
      settled = true;
      teardownTrap();
      overlay.classList.remove("open");
      overlay.addEventListener("transitionend", function () {
        if (overlay.parentNode) overlay.remove();
      }, { once: true });
      // Fallback in case the transition doesn't fire (reduced-motion, etc.).
      setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 400);
      if (prevFocus && typeof prevFocus.focus === "function") {
        try { prevFocus.focus(); } catch (_) { /* element gone */ }
      }
      resolve(val);
    }
    cancelBtn.onclick = function () { done(false); };
    okBtn.onclick = function () { done(true); };
    // Keyboard: Enter confirms, Escape cancels (`_trapFocus` wires Escape).
    // Confirm also TAKES focus on open, so the default action is the one the
    // operator can see is default — but Enter is handled here rather than left
    // to the focused button, so it still confirms if anything on the page has
    // stolen focus back.
    //
    // Two things this must not do. An operator who Tabs to Cancel and presses
    // Enter cancels: that key belongs to the button they chose. And an
    // auto-REPEATING Enter is swallowed outright, because these dialogs open
    // from row menus whose items are themselves activated with Enter — the
    // repeat of that same keypress lands on a button that appeared mid-press,
    // and a held key must never confirm a destructive act nobody has read.
    dialog.addEventListener("keydown", function (e) {
      if (e.key !== "Enter") return;
      if (e.repeat) { e.preventDefault(); return; }
      if (e.target === cancelBtn) return;
      e.preventDefault();
      done(true);
    });
    // See openModal: rAF alone never fires in a hidden tab.
    var shown = false;
    var reveal = function () {
      if (shown) return;
      shown = true;
      overlay.classList.add("open");
      try { okBtn.focus(); } catch (_) { _focusFirstIn(dialog); }
    };
    requestAnimationFrame(reveal);
    setTimeout(reveal, 50);
  });
}

/**
 * showConfirm's sibling for a question with MORE than two answers: resolves to
 * the chosen choice's `id`, or `null` if the operator cancelled (Escape,
 * backdrop, or the Cancel button).
 *
 * Exists because showConfirm is binary by contract — Confirm or Cancel — and
 * some decisions genuinely have a third answer that is not "no". The first use
 * is the asset form's duplicate-address dialog (business rule 40(i)): save and
 * submit the collision for conflict review, or save and go straight to the
 * merge review, or cancel. Two stacked confirms would ask the same question
 * twice; a checkbox would hide the more consequential path behind a default.
 *
 * Same overlay discipline as showConfirm — a standalone element at z-index
 * 1300 that STACKS over an open modal without touching its DOM, so a save flow
 * can still read the form after this resolves. Keyboard: Escape cancels via
 * `_trapFocus`; Enter activates the FOCUSED button and nothing else — with
 * three or more answers there is no default an operator can be assumed to
 * have read, so unlike showConfirm this never confirms on a stray Enter, and
 * a held (auto-repeating) Enter is swallowed for the same reason it is there.
 *
 * opts: { title, choices: [{ id, label, kind: "primary" | "secondary" | "danger" }],
 *         cancelLabel }
 * Choices render in order; the first receives focus on open.
 */
function showChoice(message, opts) {
  opts = opts || {};
  var choices = Array.isArray(opts.choices) ? opts.choices.filter(function (c) { return c && c.id; }) : [];
  return new Promise(function (resolve) {
    var overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.style.zIndex = "1300";
    var title = opts.title || "Choose";
    overlay.innerHTML =
      '<div class="modal" role="dialog" aria-modal="true" tabindex="-1">' +
        '<div class="modal-header"><h3></h3></div>' +
        '<div class="modal-body"><p style="font-size:0.9rem;color:var(--color-text-secondary);white-space:pre-wrap"></p></div>' +
        '<div class="modal-footer" style="flex-wrap:wrap;gap:0.5rem">' +
          '<button class="btn btn-secondary" data-choice="cancel"></button>' +
        '</div>' +
      '</div>';
    var dialog = overlay.querySelector(".modal");
    dialog.setAttribute("aria-label", title);
    dialog.querySelector(".modal-header h3").textContent = title;
    // textContent throughout: the message interpolates hostnames straight
    // from the database.
    overlay.querySelector(".modal-body p").textContent = message || "";
    var footer = overlay.querySelector(".modal-footer");
    var cancelBtn = overlay.querySelector('[data-choice="cancel"]');
    cancelBtn.textContent = opts.cancelLabel || "Cancel";
    var firstBtn = null;
    choices.forEach(function (c) {
      var b = document.createElement("button");
      b.className = "btn " + (c.kind === "danger" ? "btn-danger" : c.kind === "secondary" ? "btn-secondary" : "btn-primary");
      b.setAttribute("data-choice", String(c.id));
      b.textContent = c.label || String(c.id);
      b.onclick = function () { done(String(c.id)); };
      footer.appendChild(b);
      if (!firstBtn) firstBtn = b;
    });

    document.body.appendChild(overlay);
    var prevFocus = document.activeElement;
    var settled = false;
    var teardownTrap = _trapFocus(dialog, function () { done(null); });
    function done(val) {
      if (settled) return;
      settled = true;
      teardownTrap();
      overlay.classList.remove("open");
      overlay.addEventListener("transitionend", function () {
        if (overlay.parentNode) overlay.remove();
      }, { once: true });
      setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 400);
      if (prevFocus && typeof prevFocus.focus === "function") {
        try { prevFocus.focus(); } catch (_) { /* element gone */ }
      }
      resolve(val);
    }
    cancelBtn.onclick = function () { done(null); };
    // A held Enter must not pick an answer nobody has read (see showConfirm).
    // A deliberate Enter falls through to the focused button's own click.
    dialog.addEventListener("keydown", function (e) {
      if (e.key === "Enter" && e.repeat) e.preventDefault();
    });
    var shown = false;
    var reveal = function () {
      if (shown) return;
      shown = true;
      overlay.classList.add("open");
      try { (firstBtn || cancelBtn).focus(); } catch (_) { _focusFirstIn(dialog); }
    };
    requestAnimationFrame(reveal);
    setTimeout(reveal, 50);
  });
}

/**
 * showConfirm's sibling for the case where the operator has to TYPE something:
 * resolves to the entered string, or `null` if they cancelled.
 *
 * `null` vs `""` is the whole contract, and callers depend on it — an empty
 * string is a deliberate "no reason given" on an optional field, while null
 * means "don't do this at all". It matches `window.prompt`'s semantics, which is
 * what this replaces: prompt() is styled by the browser, unreachable in the
 * mobile PWA, and suppressed outright by some browsers (and by Chrome in
 * cross-origin iframes), so an operator could be left unable to complete an
 * action with no visible reason why.
 *
 * opts: { title, label, placeholder, value, okLabel, danger, required,
 *         requiredMessage, multiline, maxLength, help,
 *         password (masked input, value not trimmed) }
 */
function showPrompt(message, opts) {
  opts = opts || {};
  return new Promise(function (resolve) {
    // Standalone overlay at the same z-index as showConfirm, for the same
    // reason: it must stack over an open modal without destroying its DOM.
    var overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.style.zIndex = "1300";
    var title = opts.title || "Enter a value";
    var field = opts.multiline
      ? '<textarea id="prompt-input" rows="3" style="width:100%;resize:vertical"></textarea>'
      : (opts.password
        ? '<input type="password" id="prompt-input" autocomplete="current-password" style="width:100%">'
        : '<input type="text" id="prompt-input" style="width:100%">');
    overlay.innerHTML =
      '<div class="modal" role="dialog" aria-modal="true" tabindex="-1">' +
        '<div class="modal-header"><h3></h3></div>' +
        '<div class="modal-body">' +
          '<p class="prompt-message" style="font-size:0.9rem;color:var(--color-text-secondary);white-space:pre-wrap;margin:0 0 0.75rem"></p>' +
          '<div class="form-group" style="margin-bottom:0">' +
            '<label for="prompt-input" class="prompt-label"></label>' +
            field +
            '<p class="hint prompt-help" style="margin:0.35rem 0 0;display:none"></p>' +
            '<p class="prompt-error" style="margin:0.35rem 0 0;font-size:0.82rem;color:var(--color-danger);display:none"></p>' +
          '</div>' +
        '</div>' +
        '<div class="modal-footer">' +
          '<button class="btn btn-secondary" data-prompt="cancel">Cancel</button>' +
          '<button class="btn" data-prompt="ok"></button>' +
        '</div>' +
      '</div>';

    var dialog = overlay.querySelector(".modal");
    dialog.setAttribute("aria-label", title);
    dialog.querySelector(".modal-header h3").textContent = title;
    // textContent throughout: every one of these is caller-supplied copy, and
    // some callers interpolate a hostname straight from discovery.
    var msgEl = overlay.querySelector(".prompt-message");
    if (message) msgEl.textContent = message; else msgEl.style.display = "none";
    var labelEl = overlay.querySelector(".prompt-label");
    if (opts.label) labelEl.textContent = opts.label; else labelEl.style.display = "none";
    if (opts.help) {
      var helpEl = overlay.querySelector(".prompt-help");
      helpEl.textContent = opts.help;
      helpEl.style.display = "";
    }
    var input = overlay.querySelector("#prompt-input");
    if (opts.placeholder) input.placeholder = opts.placeholder;
    if (opts.value) input.value = opts.value;
    if (opts.maxLength) input.maxLength = opts.maxLength;
    var okBtn = overlay.querySelector('[data-prompt="ok"]');
    okBtn.textContent = opts.okLabel || "OK";
    okBtn.classList.add(opts.danger ? "btn-danger" : "btn-primary");

    document.body.appendChild(overlay);
    var prevFocus = document.activeElement;
    // Escape / backdrop resolve null — cancelling must never read as "".
    var teardownTrap = _trapFocus(dialog, function () { done(null); });

    function done(val) {
      teardownTrap();
      overlay.classList.remove("open");
      overlay.addEventListener("transitionend", function () {
        if (overlay.parentNode) overlay.remove();
      }, { once: true });
      setTimeout(function () { if (overlay.parentNode) overlay.remove(); }, 400);
      if (prevFocus && typeof prevFocus.focus === "function") {
        try { prevFocus.focus(); } catch (_) { /* element gone */ }
      }
      resolve(val);
    }

    var errEl = overlay.querySelector(".prompt-error");
    function submit() {
      // A password is taken exactly as typed: trimming it would change it.
      var v = opts.password ? input.value : input.value.trim();
      if (opts.required && !v) {
        // Don't resolve — an empty required field is a correction, not a cancel.
        // Say so: a red border alone reads as a button that did nothing, which
        // is exactly how "I clicked Acknowledge and nothing happened" starts.
        input.focus();
        input.classList.add("input-error");
        errEl.textContent = opts.requiredMessage || "This can't be left blank.";
        errEl.style.display = "";
        return;
      }
      done(v);
    }

    overlay.querySelector('[data-prompt="cancel"]').onclick = function () { done(null); };
    okBtn.onclick = submit;
    input.addEventListener("input", function () {
      input.classList.remove("input-error");
      errEl.style.display = "none";
    });
    // Enter submits a single-line field; a textarea keeps Enter for newlines.
    if (!opts.multiline) {
      input.addEventListener("keydown", function (e) {
        if (e.key === "Enter") { e.preventDefault(); submit(); }
      });
    }

    // See openModal: rAF alone never fires in a hidden tab.
    var shown = false;
    var reveal = function () {
      if (shown) return;
      shown = true;
      overlay.classList.add("open");
      try { input.focus(); } catch (_) { _focusFirstIn(dialog); }
    };
    requestAnimationFrame(reveal);
    setTimeout(reveal, 50);
  });
}
if (typeof window !== "undefined") window.showPrompt = showPrompt;

function showFormModal(title, formHTML, confirmLabel) {
  return new Promise(function (resolve) {
    var footer = '<button class="btn btn-secondary" id="form-modal-cancel">Cancel</button>' +
      '<button class="btn btn-primary" id="form-modal-ok">' + escapeHtml(confirmLabel || "OK") + '</button>';
    openModal(title, formHTML, footer);
    document.getElementById("form-modal-cancel").onclick = function () { closeModal(); resolve(false); };
    document.getElementById("form-modal-ok").onclick = function () { closeModal(); resolve(true); };
  });
}

// ─── Pagination Helper ───────────────────────────────────────────────────────

/**
 * Render page-size selector + numbered page buttons into a container.
 * @param {string}   containerId   - ID of the pagination div
 * @param {number}   total         - Total number of items
 * @param {number}   pageSize      - Current page size
 * @param {number}   currentPage   - Current 1-based page number
 * @param {function} onPageChange  - Called with new page number (1-based)
 * @param {function} onSizeChange  - Called with new page size
 */
/**
 * Bound every .table-wrapper-sticky on the page to the viewport so vertical
 * scrolling happens INSIDE the wrapper: the sticky thead (styles.css) pins to
 * its top edge, and everything above — bulk bar, top pagination — stays put
 * because the page itself no longer needs to scroll. The reserve leaves room
 * for the bottom pagination row below the wrapper. max-height (not height) so
 * short result sets keep a short table. Called from renderPageControls /
 * clearPageControls (so it re-measures after every list render — the empty
 * top pagination row grows when controls first appear, shifting the wrapper's
 * document-space top) and on window resize; pages with their own pagination
 * renderer (Events) call it directly. No-op on pages without the class.
 */
function sizeStickyTableWrappers() {
  document.querySelectorAll(".table-wrapper-sticky").forEach(function (w) {
    // Inside a folder card the wrapper is sized by the card's flex column
    // (styles.css "Folder CARD"), not by the viewport.
    if (w.closest(".folder-card")) { w.style.maxHeight = ""; return; }
    var docTop = w.getBoundingClientRect().top + window.scrollY;
    var h = window.innerHeight - docTop - 72;
    w.style.maxHeight = Math.max(260, Math.round(h)) + "px";
  });
}
window.addEventListener("resize", sizeStickyTableWrappers);

/**
 * Clear both the bottom and optional top pagination containers.
 */
function clearPageControls(containerId) {
  var mainEl = document.getElementById(containerId);
  if (mainEl) mainEl.innerHTML = "";
  var topEl = document.getElementById(containerId + "-top");
  if (topEl) topEl.innerHTML = "";
  sizeStickyTableWrappers();
}

function renderPageControls(containerId, total, pageSize, currentPage, onPageChange, onSizeChange, opts) {
  var containers = [];
  var mainEl = document.getElementById(containerId);
  if (mainEl) containers.push(mainEl);
  var topEl = document.getElementById(containerId + "-top");
  if (topEl) containers.push(topEl);
  if (containers.length === 0) return;

  var totalPages = Math.max(1, Math.ceil(total / pageSize));

  // Page number buttons
  var pageButtons = "";
  var startPage = Math.max(1, currentPage - 2);
  var endPage = Math.min(totalPages, startPage + 4);
  if (endPage - startPage < 4) startPage = Math.max(1, endPage - 4);

  if (startPage > 1) {
    pageButtons += '<button class="btn btn-secondary btn-sm pg-btn" data-page="1">1</button>';
    if (startPage > 2) pageButtons += '<span style="color:var(--color-text-tertiary)">...</span>';
  }
  for (var p = startPage; p <= endPage; p++) {
    if (p === currentPage) {
      pageButtons += '<button class="btn btn-primary btn-sm pg-btn" data-page="' + p + '" disabled>' + p + '</button>';
    } else {
      pageButtons += '<button class="btn btn-secondary btn-sm pg-btn" data-page="' + p + '">' + p + '</button>';
    }
  }
  if (endPage < totalPages) {
    if (endPage < totalPages - 1) pageButtons += '<span style="color:var(--color-text-tertiary)">...</span>';
    pageButtons += '<button class="btn btn-secondary btn-sm pg-btn" data-page="' + totalPages + '">' + totalPages + '</button>';
  }

  var navHtml =
    '<button class="btn btn-secondary btn-sm pg-prev" ' + (currentPage <= 1 ? 'disabled' : '') + '>&laquo; Prev</button>' +
    pageButtons +
    '<button class="btn btn-secondary btn-sm pg-next" ' + (currentPage >= totalPages ? 'disabled' : '') + '>Next &raquo;</button>' +
    // nowrap: at narrow widths this label would otherwise break between the
    // number and the word, which reads as two separate facts.
    '<span style="font-size:0.82rem;color:var(--color-text-tertiary);margin-left:8px;white-space:nowrap">' + total + ' items</span>';

  // Standard list-controls row: a 3-column grid keeps the page navigation
  // centered across the full width regardless of the right cluster's size.
  // Left cell empty, center = pagination, right cell = action buttons + the
  // page-size ("Show N") selector (rendered when onSizeChange is supplied).
  // Replaces the older absolute-positioned action-button cluster. Documented
  // in polaris-ui-canon → "Paginated list controls row".
  var pageSizes = (opts && opts.pageSizes) || [15, 25, 50, 100];
  var hasTop = !!topEl; // render the size selector only once (top row when present)
  // opts.topNav === false: the top row carries only the right cluster (action
  // buttons + "Show N") and no page navigation — the page buttons stay in the
  // bottom row. Implied when the -top row sits in a .table-head-row, where it
  // shares a line with the tab strip (Assets, Automations, IPAM).
  var topNav = !(opts && opts.topNav === false) &&
    !(topEl && topEl.closest && topEl.closest(".table-head-row"));

  containers.forEach(function (container) {
    if (container === topEl && !topNav) {
      container.style.display = "flex";
      container.style.margin = "";
      container.style.gridTemplateColumns = "";
      container.innerHTML =
        '<div class="pg-right" style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end"></div>';
      _fillPageControlsRight(container.querySelector(".pg-right"), true);
      return;
    }
    container.style.display = "grid";
    // Breathing room against the table: the top row sits above the wrapper and
    // the bottom row below it, and flush against the border both read as table
    // chrome rather than as controls FOR the table.
    container.style.margin = (container === topEl) ? "0 0 10px" : "10px 0 0";
    // minmax(0,1fr) rather than 1fr: a 1fr track refuses to shrink below its
    // content, so on a narrow table the side columns push into the centered
    // nav instead of letting it wrap.
    container.style.gridTemplateColumns = "minmax(0,1fr) auto minmax(0,1fr)";
    container.style.alignItems = "center";
    container.style.gap = "12px";
    container.style.position = "";
    container.innerHTML =
      '<span></span>' +
      '<div class="pg-center" style="display:flex;align-items:center;gap:12px;justify-content:center;flex-wrap:wrap">' + navHtml + '</div>' +
      '<div class="pg-right" style="display:flex;align-items:center;gap:6px;justify-self:end;flex-wrap:wrap;justify-content:flex-end"></div>';

    container.querySelector('.pg-prev').addEventListener("click", function () {
      if (currentPage > 1) onPageChange(currentPage - 1);
    });
    container.querySelector('.pg-next').addEventListener("click", function () {
      if (currentPage < totalPages) onPageChange(currentPage + 1);
    });
    container.querySelectorAll(".pg-btn").forEach(function (btn) {
      btn.addEventListener("click", function () {
        onPageChange(parseInt(btn.getAttribute("data-page"), 10));
      });
    });

    // When the top row lives in a tab row (topNav off) it already carries the
    // action buttons, so the bottom row is page navigation only — Refresh /
    // Clear Filters are not repeated at the foot of the page.
    _fillPageControlsRight(container.querySelector('.pg-right'), !hasTop || container === topEl, topNav || container === topEl);
  });
  sizeStickyTableWrappers();

  function _fillPageControlsRight(right, withSize, withButtons) {
    if (withButtons !== false && opts && opts.actionButtons && opts.actionButtons.length) {
      opts.actionButtons.forEach(function (cfg) {
        // { el }: a page's OWN button (its primary Add), moved into the row at
        // this position on every render — its listeners, menu and permission
        // gating (display set by the page) travel with the element. Only in a
        // tab row (.table-head-row); elsewhere the button stays where the page
        // put it (the standalone blocks / subnets pages).
        if (cfg.el) {
          if (right.closest(".table-head-row")) right.appendChild(cfg.el);
          return;
        }
        var btn = document.createElement("button");
        btn.className = "btn btn-secondary btn-sm" + (cfg.className ? " " + cfg.className : "");
        btn.textContent = cfg.label;
        // Optional: a button whose label changes with context (Assets' Clear
        // Filters / Reset Filter) says which one it is here.
        if (cfg.title) btn.title = cfg.title;
        btn.addEventListener("click", cfg.onClick);
        right.appendChild(btn);
      });
    }
    if (typeof onSizeChange === "function" && withSize) {
      // No "Show" label: each option says what it is ("25 / page").
      var sel = document.createElement("select");
      sel.className = "page-size-select";
      sel.style.width = "auto";
      sel.setAttribute("aria-label", "Rows per page");
      pageSizes.forEach(function (s) {
        var o = document.createElement("option");
        o.value = String(s); o.textContent = s + " / page";
        if (s === pageSize) o.selected = true;
        sel.appendChild(o);
      });
      sel.addEventListener("change", function () { onSizeChange(parseInt(sel.value, 10) || pageSize); });
      right.appendChild(sel);
    }
  }
}

// Folder tabs + the folder card's scroll fades live in public/js/folder-tabs.js
// (loaded on every page with a .table-head-row or a .folder-card, including the
// /dash wallboard, which does not load this file).

// ─── Helpers ──────────────────────────────────────────────────────────────────

// escapeHtml is the canonical global from api.js (loaded first on every page).

function formatDate(dateStr) {
  if (!dateStr) return "-";
  var d = new Date(dateStr);
  var base = { month: "short", day: "numeric", year: "numeric" };
  try {
    return d.toLocaleDateString(undefined, Object.assign({}, base, timeZoneOpts()));
  } catch (_) {
    // A stored zone this browser's ICU can't apply — the browser's own beats
    // rendering nothing.
    return d.toLocaleDateString(undefined, base);
  }
}

// Compact device-uptime duration: "42d 6h" / "6h 12m" / "12m" / "<1m".
// Shows the two most-significant non-zero units. Mirror of the server-side
// formatUptime in src/utils/uptime.ts. Returns "—" for null/invalid input.
function formatUptime(seconds) {
  if (seconds == null || !isFinite(seconds) || seconds < 0) return "—";
  var s = Math.floor(seconds);
  if (s < 60) return "<1m";
  var days = Math.floor(s / 86400);
  var hours = Math.floor((s % 86400) / 3600);
  var mins = Math.floor((s % 3600) / 60);
  if (days > 0) return hours > 0 ? days + "d " + hours + "h" : days + "d";
  if (hours > 0) return mins > 0 ? hours + "h " + mins + "m" : hours + "h";
  return mins + "m";
}

function statusBadge(status) {
  return '<span class="badge badge-' + escapeHtml(status) + '">' + escapeHtml(status) + '</span>';
}

// ─── Subnet utilization cell ─────────────────────────────────────────────────
// How full a network is, as the canonical utilization bar (.util-row /
// -bar-track / -bar-fill) plus a right-aligned figure. Lives here rather than
// in subnets.js because three surfaces on three pages draw the same reading and
// must not drift: the IPAM → Networks list (ipam.html + the legacy
// subnets.html), the block drill-in panel (block-panel.js on ipam.html +
// blocks.html), and — by sharing its colour bands — the Block utilization
// dashboard widget. app.js is the only script all of those load.
//
// The bands are the Block utilization widget's verbatim (widgets/
// blockUtilization.js): > 75% red, > 50% amber, otherwise the accent blue. A
// network reading amber on the dashboard and blue on the list reads as a bug in
// one of the two.
function subnetUtilBarColor(pct) {
  return pct > 75 ? "#ff1744" : pct > 50 ? "#ffd600" : "#4fc3f7";
}

/**
 * @param {number|null} pct    utilizationPercent off the subnet row (null = no denominator)
 * @param {number|null} used   active reservations holding an address
 * @param {number|null} usable usable host addresses in the CIDR
 */
// `title` (optional) replaces the hover text — the IP Blocks list uses the
// same bar for address space carved into networks, not hosts reserved.
function subnetUtilCellHTML(pct, used, usable, title) {
  // No denominator (IPv6, or a CIDR the server could not measure) is a muted
  // em dash, never a 0%-wide bar — an empty bar is a positive claim that the
  // network is empty.
  if (pct == null) return '<span style="color:var(--color-text-tertiary)">&mdash;</span>';
  // A reservation sitting on the network or broadcast address can push the
  // numerator past the usable count; the bar clamps, the tooltip doesn't.
  var w = Math.max(0, Math.min(100, pct));
  if (!title) title = used != null && usable != null
    ? used + " of " + usable + " usable addresses reserved (" + pct + "%)"
    : pct + "% of usable addresses reserved";
  // A /24 with one address taken is 0.4%, and "0%" beside a bar reads as an
  // empty network — which is exactly the claim the em-dash rule above exists to
  // avoid. Anything occupied but under half a percent says "<1%" instead.
  var label = pct > 0 && Math.round(pct) === 0 ? "&lt;1%" : Math.round(pct) + "%";
  return '<div class="util-row" title="' + escapeHtml(title) + '">' +
    '<div class="util-bar-track"><div class="util-bar-fill" style="width:' + w + '%;background:' + subnetUtilBarColor(w) + '"></div></div>' +
    '<span style="width:34px;flex:0 0 auto;text-align:right;font-size:0.78rem;color:var(--color-text-secondary)">' + label + '</span>' +
  '</div>';
}

// Trimmed value of an input by id — THE copy (was five identical top-level
// copies across page scripts, shadowing each other on co-loaded pages).
function val(id) { return document.getElementById(id).value.trim(); }

function randomTagColor() {
  var palette = ["#4fc3f7","#4ade80","#f59e0b","#f472b6","#a78bfa","#fb923c","#38bdf8","#34d399","#e879f9","#facc15","#f87171","#2dd4bf","#818cf8","#c084fc"];
  return palette[Math.floor(Math.random() * palette.length)];
}

// A tag's stored color is either a hex or a SEVERITY REFERENCE ("severity:warning").
// A reference resolves to the same theme token the severity bands paint with
// (PolarisChartSeverity's SEV_COLOR — keep the two maps in step), so a Priority tag
// reads exactly as its severity does on every theme. A fixed hex cannot: the
// --color-sev-* palette is retuned per theme (styles.css :root + daylight block).
var TAG_SEVERITY_COLORS = {
  notice: "var(--color-sev-notice)",
  informational: "var(--color-sev-informational)",
  warning: "var(--color-sev-warning)",
  serious: "var(--color-sev-serious)",
  critical: "var(--color-sev-critical)",
};
var TAG_SEVERITY_ORDER = ["notice", "informational", "warning", "serious", "critical"];

/** The severity a stored tag color references, or null for a plain hex. */
function tagColorSeverity(color) {
  var m = /^severity:([a-z]+)$/.exec(String(color || ""));
  return m && TAG_SEVERITY_COLORS[m[1]] ? m[1] : null;
}

/** A stored tag color as a CSS color — a hex, or the severity's theme token.
 *  Anything else (a malformed value) comes back empty so no caller writes it
 *  into a style attribute. */
function tagColorCss(color) {
  var sev = tagColorSeverity(color);
  if (sev) return TAG_SEVERITY_COLORS[sev];
  return /^#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?$/.test(String(color || "")) ? color : "";
}

/** That color at `pct`% over transparent — the tint every tag chip draws its
 *  background and border with. color-mix, not a hex alpha suffix, because a
 *  theme token has no hex to append to. */
function tagColorTint(color, pct) {
  var css = tagColorCss(color);
  return css ? "color-mix(in srgb, " + css + " " + pct + "%, transparent)" : "";
}

/** The inline half of a `.hue-pill` (styles.css) for a tag colour: just the
 *  `--hue` custom property, or "" when the colour is unusable. Fill, label and
 *  border all come from the class, which clamps the label's lightness per theme
 *  — never write a stored colour into a chip's `color:` directly, because a
 *  pale one (yellow, white) vanishes on daylight and a deep one on nightfall. */
function tagHueStyle(color) {
  var css = tagColorCss(color);
  return css ? "--hue:" + css : "";
}

// ─── Tag field (enforced or free-text) ─────────────────────────────────────

// `failed` is the difference between "this install has no tags" and "we could
// not find out" — the picker says which, instead of inviting the operator to
// add a tag to a registry it just couldn't read.
var _tagCache = { loaded: false, failed: false, enforce: false, tags: [] };

function _ensureTagCache() {
  if (_tagCache.loaded) return Promise.resolve();
  // ONE read, and deliberately the catalogue route rather than the registry's
  // own GET /server-settings/tags + /tags/settings pair: those sit behind the
  // serverSettingsSystem read floor, which every non-admin built-in role is
  // seeded "none" on, so both calls 403'd and the catch below left the picker
  // claiming the install had no tags.
  return api.serverSettings.tagCatalog().then(function (payload) {
    _tagCache.enforce = !!(payload && payload.enforce === true);
    // The cache feeds the pickers only, so the Arc-owned rows never enter it.
    _tagCache.tags = ((payload && payload.tags) || []).filter(function (t) { return t && !isPickerHiddenTag(t.name); });
    _tagCache.failed = false;
    _tagCache.loaded = true;
  }).catch(function () {
    _tagCache.tags = [];
    _tagCache.failed = true;
    _tagCache.loaded = true;
  });
}

// region: tags are editable like any other tag (2026-08). They used to be a
// hidden "protected prefix" the picker filtered out and force-preserved on
// save, because the add-only reconciler couldn't tell a hand-applied tag from
// its own — but mapRegionService now records provenance (RegionTagAssignment),
// so a tag added here is operator-owned and never auto-stripped, and removing
// an auto-applied one on an in-region device just re-adds it next reconcile.
// The Map Regions category carries a hint saying exactly that.
var REGION_TAG_CATEGORY = "Map Regions";

// Class + inline style for one tag chip. Selected/unselected must be tellable
// apart at a glance for ANY tag color, so the distinction rides three channels
// — an unselected chip (.hue-off) dims its border and text as well as its
// background; a selected one (.hue-strong) carries a full border. Background
// alpha alone (the old 44-vs-11 split) left every chip's full-strength border +
// text looking equally "on" in a dark theme. A chip with no usable colour gets
// neither, and keeps the plain .tag-picker-chip look.
function _tagChipHue(color, checked) {
  var style = tagHueStyle(color);
  if (!style) return { cls: '', style: '' };
  return { cls: ' hue-pill ' + (checked ? 'hue-strong' : 'hue-off'), style: style };
}

// Creating a registry tag is gated write (the top rung) on serverSettingsSystem; a failed
// catalogue read also means we can't offer it (we'd be adding to a list we
// couldn't show).
function _canCreateRegistryTags() {
  if (_tagCache.failed) return false;
  // The registry is the Tags key's (2026-11-03) — the same grant as assigning.
  return typeof permAtLeast === "function" && permAtLeast("tags", "write");
}

/**
 * Build tag field HTML. Call _ensureTagCache() before using this.
 * selected: array of currently selected tag names
 */
function _renderTagChips(selected) {
  var cats = {};
  var registered = {};
  _tagCache.tags.forEach(function (t) {
    var cat = t.category || "General";
    if (!cats[cat]) cats[cat] = [];
    cats[cat].push(t);
    registered[t.name] = true;
  });
  var catNames = Object.keys(cats).sort();
  var html = '';
  // Tags the item carries that have no registry row — discovery's own tags
  // (azurearc, auto-discovered, arc-*, fortiswitch, entraid…), or ones applied
  // before the registry had a row for them. getTagFieldValue reads only the
  // rendered checkboxes, so a tag with no chip was silently DROPPED on every
  // save of the edit form. They render ticked in their own group instead:
  // kept unless the operator unticks one.
  var unlisted = selected.filter(function (name, i) {
    return !registered[name] && !isPickerHiddenTag(name) && selected.indexOf(name) === i;
  });

  if (_tagCache.tags.length === 0 && unlisted.length === 0) {
    html += '<p class="hint" style="margin:0">' + (
      _tagCache.failed
        ? 'Could not load the tag list. Reload the page to try again.'
        : (_canCreateRegistryTags()
            ? 'No tags defined yet. Use the form below to add one.'
            : 'No tags defined yet. An administrator adds them under Server Settings → Tags.')
    ) + '</p>';
  } else {
    catNames.forEach(function (cat) {
      html += '<div class="tag-picker-category">' +
        '<span class="tag-picker-cat-label">' + escapeHtml(cat) + '</span>';
      cats[cat].forEach(function (t) {
        html += _tagChipHTML(t.name, t.color, selected.indexOf(t.name) !== -1);
      });
      if (cat === REGION_TAG_CATEGORY) {
        // These are also written by the Device Map region reconciler; say what
        // an edit here actually does so a re-appearing tag isn't a mystery.
        html += '<p class="hint" style="flex-basis:100%;margin:2px 0 0">' +
          'Region tags are auto-applied to devices inside a Device Map region — removing one from a device still in the region re-adds it on the next reconcile. A tag you add here yourself is never auto-removed.' +
        '</p>';
      }
      html += '</div>';
    });
    if (unlisted.length > 0) {
      html += '<div class="tag-picker-category">' +
        '<span class="tag-picker-cat-label">Not in tag list</span>';
      unlisted.forEach(function (name) { html += _tagChipHTML(name, '', true); });
      html += '<p class="hint" style="flex-basis:100%;margin:2px 0 0">' +
        'Added by discovery or before the tag list had them. Kept on save unless you untick one — a discovery tag you untick comes back on the next run.' +
      '</p></div>';
    }
  }
  return html;
}

// `azure:` tags belong to the Azure Arc sync (it strips and re-adds every one
// each run) and are left OUT of the tag picker — no chip, ticked or not — so
// an operator can never put an Azure tag on a device whose Arc resource does
// not carry it. Every other surface (lists, details, filters, search) still
// shows them. The server keeps an asset's `azure:` tags through every operator
// write (withArcOwnedTags in src/utils/tagNormalize.ts), which is what lets the
// edit form save a tag list without them.
var AZURE_TAG_PREFIX = "azure:";

/** True for a tag the picker never offers (the Arc-owned `azure:` namespace). */
function isPickerHiddenTag(name) {
  return String(name == null ? "" : name).toLowerCase().indexOf(AZURE_TAG_PREFIX) === 0;
}

function _tagChipHTML(name, color, checked) {
  var hue = _tagChipHue(color, checked);
  return '<label class="tag-picker-chip' + (checked ? ' selected' : '') + hue.cls + '" style="' + hue.style + '">' +
    '<input type="checkbox" name="f-tags-cb" value="' + escapeHtml(name) + '"' + (checked ? ' checked' : '') + '>' +
    escapeHtml(name) +
  '</label>';
}

function tagFieldHTML(selected, opts) {
  selected = selected || [];
  opts = opts || {};

  // Putting a tag on a record is the Tags key's grant, whatever the record's
  // own key says (business rule 141: a tag is write reach for everyone who
  // holds it). Without it the field is the static read-only rendering below,
  // and the form posts the tags back unchanged — which the server's
  // tag-change check lets through.
  var mayEditTags = typeof canManageTags !== "function" || canManageTags();

  // Read-only: render selected tags as static badges, no checkboxes or "add new" row.
  if (opts.readOnly || !mayEditTags) {
    // Every tag the record carries is SHOWN, `azure:` ones included (the
    // read-only view is the one place they are visible). What is POSTED back
    // leaves them out, as the editable picker does: they are the Arc sync's
    // and `withArcOwnedTags` keeps them server-side.
    var visibleSelected = selected;
    var roHint = (!opts.readOnly && !mayEditTags)
      ? '<p class="hint">Changing tags needs Read-Write on Tags.</p>'
      : '';
    if (visibleSelected.length === 0) {
      return '<div class="form-group"><label>Tags</label><p style="color:var(--color-text-tertiary);margin:0">—</p>' + roHint + '</div>';
    }
    var tagsByName = {};
    _tagCache.tags.forEach(function (t) { tagsByName[t.name] = t; });
    var chips = visibleSelected.map(function (name) {
      var t = tagsByName[name];
      var hue = _tagChipHue(t && t.color ? t.color : '', true);
      // The hidden checked box keeps the collector (collectTagField) posting
      // the tags the record already carries, so a save from a form that may
      // not edit tags is "unchanged", not "cleared".
      return '<span class="tag-picker-chip selected' + hue.cls + '" style="' + hue.style + '">' +
        (isPickerHiddenTag(name) ? '' : '<input type="checkbox" name="f-tags-cb" value="' + escapeHtml(name) + '" checked hidden>') +
        escapeHtml(name) +
      '</span>';
    }).join('');
    return '<div class="form-group"><label>Tags</label><div class="tag-picker" style="pointer-events:none">' + chips + '</div>' + roHint + '</div>';
  }

  var html = '<div class="form-group"><label>Tags</label>' +
    '<div class="tag-picker" id="f-tags-picker">' +
    _renderTagChips(selected) +
    '</div>';

  // Adding a registry row is a server-settings mutation (POST /server-settings
  // /tags is fullwrite-gated), so only offer it to a caller who holds that
  // grant — the users.js picker's posture. Everyone else got a "+ Add Tag"
  // button whose only outcome was a 403 toast, which read as the tag feature
  // being broken rather than as not theirs.
  if (!_tagCache.enforce && _canCreateRegistryTags()) {
    var catOptions = '';
    var seenCats = {};
    _tagCache.tags.forEach(function (t) {
      var c = t.category || "General";
      if (!seenCats[c]) { seenCats[c] = true; catOptions += '<option value="' + escapeHtml(c) + '">'; }
    });

    html += '<div class="tag-add-row" id="f-tags-add-row" style="display:flex;gap:6px;align-items:center;margin-top:6px">' +
      '<input type="text" id="f-tag-new-name" placeholder="Tag name" style="flex:1;min-width:0">' +
      '<input type="text" id="f-tag-new-cat" list="f-tag-cat-list" placeholder="Category" style="width:120px">' +
      '<datalist id="f-tag-cat-list">' + catOptions + '</datalist>' +
      '<input type="color" id="f-tag-new-color" value="' + randomTagColor() + '" title="Tag color" style="width:36px;height:36px;padding:2px;border:1px solid var(--color-border);border-radius:var(--radius-md);cursor:pointer">' +
      '<button type="button" class="btn btn-sm btn-primary" id="f-tag-add-btn">+ Add Tag</button>' +
      '</div>' +
      '<p class="hint">Select tags above or add new ones</p>';
  }

  html += '</div>';
  return html;
}

/**
 * Read selected tags from the form — works for both enforced and free-text modes.
 */
function getTagFieldValue() {
  var checked = [];
  document.querySelectorAll('input[name="f-tags-cb"]:checked').forEach(function (cb) {
    checked.push(cb.value);
  });
  return checked;
}

/**
 * Wire up tag picker toggle styling after the form is rendered.
 */
function _wireChipListeners(container) {
  container.querySelectorAll('.tag-picker-chip input').forEach(function (cb) {
    cb.addEventListener("change", function () {
      var label = cb.parentElement;
      if (cb.checked) {
        label.classList.add("selected");
      } else {
        label.classList.remove("selected");
      }
      var tag = _tagCache.tags.find(function (t) { return t.name === cb.value; });
      if (tag && tag.color && tagHueStyle(tag.color)) {
        label.classList.toggle("hue-strong", cb.checked);
        label.classList.toggle("hue-off", !cb.checked);
      }
    });
  });
}

function wireTagPicker() {
  var picker = document.getElementById("f-tags-picker");
  if (!picker) return;
  _wireChipListeners(picker);

  var addBtn = document.getElementById("f-tag-add-btn");
  if (!addBtn) return;
  addBtn.addEventListener("click", async function () {
    var nameEl = document.getElementById("f-tag-new-name");
    var catEl = document.getElementById("f-tag-new-cat");
    var colorEl = document.getElementById("f-tag-new-color");
    var name = nameEl.value.trim();
    if (!name) { nameEl.focus(); return; }

    addBtn.disabled = true;
    try {
      var newTag = await api.serverSettings.createTag({
        name: name,
        category: catEl.value.trim() || "General",
        color: colorEl.value || randomTagColor(),
      });
      _tagCache.tags.push(newTag);

      // Get currently selected tags before re-rendering
      var selected = getTagFieldValue();
      selected.push(newTag.name);

      // Re-render chips and re-wire
      picker.innerHTML = _renderTagChips(selected);
      _wireChipListeners(picker);

      // Update category datalist
      var datalist = document.getElementById("f-tag-cat-list");
      if (datalist) {
        var seen = {};
        _tagCache.tags.forEach(function (t) {
          var c = t.category || "General";
          if (!seen[c]) { seen[c] = true; }
        });
        datalist.innerHTML = Object.keys(seen).map(function (c) {
          return '<option value="' + escapeHtml(c) + '">';
        }).join('');
      }

      nameEl.value = "";
    } catch (err) {
      showToast(err.message, "error");
    } finally {
      addBtn.disabled = false;
    }
  });

  // Allow Enter key in the name field to trigger add
  var nameInput = document.getElementById("f-tag-new-name");
  if (nameInput) {
    nameInput.addEventListener("keydown", function (e) {
      if (e.key === "Enter") { e.preventDefault(); addBtn.click(); }
    });
  }
}

// ─── Admin-only UI ───────────────────────────────────────────────────────────

function hideAdminOnlyElements() {
  document.querySelectorAll("[data-admin-only]").forEach(function (el) {
    if (!isAdmin()) el.style.display = "none";
  });
  document.querySelectorAll("[data-manage-networks]").forEach(function (el) {
    if (!canManageNetworks()) el.style.display = "none";
  });
  document.querySelectorAll("[data-manage-blocks]").forEach(function (el) {
    if (!canManageBlocks()) el.style.display = "none";
  });
  document.querySelectorAll("[data-create-networks]").forEach(function (el) {
    if (!canCreateNetworks()) el.style.display = "none";
  });
  document.querySelectorAll("[data-manage-assets]").forEach(function (el) {
    if (!canManageAssets()) el.style.display = "none";
  });
  // Tagging is the Tags key's grant, not asset editing's (rule 141): the
  // bulk Tags button must not ride data-manage-assets.
  document.querySelectorAll("[data-manage-tags]").forEach(function (el) {
    if (!canManageTags()) el.style.display = "none";
  });
  // Separate from data-manage-assets for the same reason quarantine is:
  // deploying the Polaris Agent is its own key (`agentDeploy`), so a control
  // that pushes an installer onto a host must not ride the asset-editing
  // gate (an assets:write role would see a button that can only 403).
  document.querySelectorAll("[data-deploy-agent]").forEach(function (el) {
    if (!canDeployAgent()) el.style.display = "none";
  });
  // Separate from data-manage-assets: quarantine is its own function key, so a
  // control that pushes a MAC block must not ride the asset-editing gate.
  document.querySelectorAll("[data-quarantine-assets]").forEach(function (el) {
    if (!canQuarantineAssets()) el.style.display = "none";
  });
  document.querySelectorAll("[data-maintenance-mgmt]").forEach(function (el) {
    if (!canManageMaintenance()) el.style.display = "none";
  });
  document.querySelectorAll("[data-review-conflicts]").forEach(function (el) {
    if (!canReviewConflicts()) el.style.display = "none";
  });
  // Generic multi-key gate: `data-perm-any="assets:write,networkScan:read"`
  // hides the element unless AT LEAST ONE pair holds — the element-level twin
  // of the sidebar's `anyPerm` (see NAV_ITEMS). The single-key attributes
  // above stay as they are: each names one capability. This one exists for a
  // control that fronts two SEPARATELY gated things and so can't be expressed
  // by any of them — the Assets page's "+ Add Asset(s)" menu, whose two rows
  // are an asset form (`assets`) and a network Discovery (`networkScan`).
  document.querySelectorAll("[data-perm-any]").forEach(function (el) {
    var ok = (el.getAttribute("data-perm-any") || "").split(",").some(function (spec) {
      var parts = spec.trim().split(":");
      return parts.length === 2 && permAtLeast(parts[0].trim(), parts[1].trim());
    });
    if (!ok) el.style.display = "none";
  });
}

// ─── Client-side Auto-Logout ──────────────────────────────────────────────

var _autoLogoutTimer = null;
var _autoLogoutMs = 0;

function initAutoLogout() {
  api.auth.azureConfig().then(function (cfg) {
    if (!cfg || !cfg.autoLogoutMinutes || cfg.autoLogoutMinutes <= 0) return;
    _autoLogoutMs = cfg.autoLogoutMinutes * 60 * 1000;
    _resetAutoLogoutTimer();
    // Reset timer on user activity
    ["mousemove", "keydown", "click", "scroll", "touchstart"].forEach(function (evt) {
      document.addEventListener(evt, _resetAutoLogoutTimer, { passive: true });
    });
  }).catch(function () {});
}

function _resetAutoLogoutTimer() {
  if (_autoLogoutTimer) clearTimeout(_autoLogoutTimer);
  if (_autoLogoutMs <= 0) return;
  _autoLogoutTimer = setTimeout(function () {
    // Session expired client-side — logout
    // Raw fetch on purpose (CQ-F026): api.js's request() sends a 401 to /login.html,
    // and an already-expired session must still finish logging out and land here.
    fetch("/api/v1/auth/logout", { method: "POST", headers: _csrfHeaders() }).catch(function () {});
    window.location.href = "/signed-out.html?reason=inactivity";
  }, _autoLogoutMs);
}

// ─── Capacity Critical Alert (sidebar) ────────────────────────────────────────

// Renders the non-dismissible critical alert when capacity.severity is
// "critical". Critical is a capacity emergency (disk near full, autovacuum
// stalled, projected DB size > 8x host RAM) and must not be silenceable
// from the UI. Warning and Watch reasons live on the Database card under
// Server Settings → Maintenance. Accepts the legacy "red" string for one
// release cycle so a stale browser tab on an old build doesn't suppress
// the banner after server-side rollout.
function renderCapacityCriticalAlert(capacity) {
  var el = document.getElementById("capacity-critical-alert");
  if (!el) return;

  var sev = capacity ? capacity.severity : null;
  var isCritical = sev === "critical" || sev === "red";
  if (!isCritical) {
    el.style.display = "none";
    return;
  }

  var criticalReasons = (capacity.reasons || []).filter(function (r) {
    return r.severity === "critical" || r.severity === "red";
  });
  if (criticalReasons.length === 0) {
    el.style.display = "none";
    return;
  }

  // Show the topmost reason; the Maintenance tab lists them all.
  var top = criticalReasons[0];
  var moreCount = criticalReasons.length - 1;

  el.innerHTML =
    '<div class="pg-tuning-header">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="pg-tuning-icon"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>' +
      '<span>Capacity — Immediate Attention</span>' +
    '</div>' +
    '<div class="pg-tuning-body">' +
      '<p class="pg-tuning-text">' + escapeHtml(top.message) + '</p>' +
      (moreCount > 0
        ? '<p class="pg-tuning-text" style="opacity:0.75;font-style:italic">+ ' + moreCount + ' more critical issue' + (moreCount > 1 ? 's' : '') + '</p>'
        : '') +
    '</div>' +
    '<div class="pg-tuning-actions">' +
      '<a href="/server-settings.html?tab=maintenance" class="btn btn-sm btn-secondary">View capacity &rarr;</a>' +
    '</div>';
  el.style.display = "block";
}

// Polls /pg-tuning at page load to feed the capacity critical alert. Amber and
// watch reasons (pg_tuning_needed, db_io_pressure, db_pool_undersized, …)
// surface on the Database card; only red drives this sidebar alert.
function checkCapacity() {
  if (!isAdmin()) return;
  api.serverSettings.getPgTuning().then(function (data) {
    renderCapacityCriticalAlert(data && data.capacity);
  }).catch(function () {
    // Silently ignore — non-critical check
  });
}

// ─── Slide-over resize ────────────────────────────────────────────────────────

function initSlideoverResize(panelEl, storageKey) {
  var handle = panelEl.querySelector(".slideover-resize-handle");
  if (!handle) return;

  var stored = 0;
  try { stored = parseInt(localStorage.getItem(storageKey) || "0", 10); } catch (_) {}
  if (stored >= 380) panelEl.style.width = stored + "px";

  var minW = 380;
  function maxW() { return Math.round(window.innerWidth * 0.9); }

  // The grip: a chip centred on the bar, the slide-over's twin of the Device
  // Map topology pane's edge arrow. Dragging it resizes like the bar; a click
  // without a drag toggles the panel between its own width and the widest it
  // goes, and back. The expanded width is not saved — the stored width stays
  // the operator's dragged one.
  var grip = handle.querySelector(".slideover-resize-grip");
  if (!grip) {
    grip = document.createElement("button");
    grip.type = "button";
    grip.className = "slideover-resize-grip";
    grip.innerHTML = '<span class="slideover-resize-grip-arrow" aria-hidden="true"></span>';
    handle.appendChild(grip);
  }
  function syncGrip() {
    var expanded = panelEl.classList.contains("slideover-expanded");
    grip.title = expanded ? "Restore width (drag to resize)" : "Widen (drag to resize)";
    grip.setAttribute("aria-label", expanded ? "Restore panel width" : "Widen panel");
    grip.setAttribute("aria-pressed", expanded ? "true" : "false");
  }
  syncGrip();

  var moved = false;
  grip.addEventListener("click", function (e) {
    e.stopPropagation();
    if (moved) return;   // the end of a drag, not a click
    if (panelEl.classList.contains("slideover-expanded")) {
      panelEl.classList.remove("slideover-expanded");
      panelEl.style.width = panelEl.dataset.widthBeforeExpand || "";
    } else {
      panelEl.dataset.widthBeforeExpand = panelEl.style.width || "";
      panelEl.classList.add("slideover-expanded");
      panelEl.style.width = maxW() + "px";
    }
    syncGrip();
  });

  handle.addEventListener("mousedown", function (e) {
    e.preventDefault();
    handle.classList.add("dragging");
    var panelRight = panelEl.getBoundingClientRect().right;
    var startX = e.clientX;
    var limit = maxW();
    moved = false;

    function onMove(e) {
      if (Math.abs(e.clientX - startX) > 3) moved = true;
      if (!moved) return;
      var w = Math.max(minW, Math.min(limit, Math.round(panelRight - e.clientX)));
      panelEl.style.width = w + "px";
    }

    function onUp(e) {
      handle.classList.remove("dragging");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      if (!moved) return;
      // A drag ends the expanded state: the panel is now the width dragged to.
      panelEl.classList.remove("slideover-expanded");
      syncGrip();
      var w = Math.max(minW, Math.min(limit, Math.round(panelRight - e.clientX)));
      try { localStorage.setItem(storageKey, w); } catch (_) {}
      // Grace period. A fast drag outruns the repaint, so the button often
      // comes up over the dimmed backdrop rather than the bar. The browser
      // then sends a click to the nearest element under both the press and the
      // release — the overlay — and every slide-over closes on an overlay
      // click. Swallow clicks for a moment after a drag so letting go never
      // closes the panel.
      var until = Date.now() + 400;
      function swallow(ev) {
        if (Date.now() > until) { window.removeEventListener("click", swallow, true); return; }
        ev.stopPropagation();
        ev.preventDefault();
        window.removeEventListener("click", swallow, true);
      }
      window.addEventListener("click", swallow, true);
      setTimeout(function () { window.removeEventListener("click", swallow, true); }, 450);
    }

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
}

// ─── Init ─────────────────────────────────────────────────────────────────────

// Render nav immediately from cache so the sidebar doesn't flash on navigation.
// Restore the permission matrix + regions alongside the role NAME so the
// first `hideAdminOnlyElements()` call gates correctly — without this, every
// permission-gated element (Conflicts button, etc.) would be hidden until
// the post-fetch re-render and the change-detection branch below skipped
// re-rendering when only the matrix shifted. Returns what it rendered from,
// for the DOMContentLoaded handler's change detection; null on a cold cache.
function _renderNavFromCache() {
  try {
    var cachedUser = JSON.parse(localStorage.getItem("polaris-user") || "null");
    if (cachedUser && cachedUser.role) {
      currentUserRole = cachedUser.role;
      currentUserRoleColor = cachedUser.roleColor || null;
      currentUsername = cachedUser.username;
      currentRolePermissions = cachedUser.permissions || {};
      currentEffectiveRegions = Array.isArray(cachedUser.regions) ? cachedUser.regions : [];
      renderNav();
      hideAdminOnlyElements();
      // The cached logo and name too: renderNav paints them hidden until
      // branding arrives, so without this the rail would blink its brand
      // out and back on every page change.
      try {
        var cachedBranding = JSON.parse(localStorage.getItem("polaris-branding") || "null");
        if (cachedBranding) applyBranding(cachedBranding, true);
      } catch (_) {}
      return { role: cachedUser.role, perms: JSON.stringify(currentRolePermissions) };
    }
  } catch (_) {}
  return null;
}
var _navFromCache = null;

document.addEventListener("DOMContentLoaded", async function () {
  // Normally already done — at the end of this file, before first paint (see
  // the bottom). Here for a page whose #sidebar was not in the DOM yet then.
  if (!_navFromCache) _navFromCache = _renderNavFromCache();
  var roleBeforeFetch = _navFromCache ? _navFromCache.role : null;
  var permsBeforeFetch = _navFromCache ? _navFromCache.perms : null;

  // Wires the observer + backdrop guard and loads the preference under whatever
  // username the cache gave us (possibly none).
  if (typeof initPanelLock === "function") initPanelLock({ user: currentUsername });

  await fetchCurrentUser();

  // Re-key to the authoritative username, reload and re-sync the buttons. This
  // is why initPanelLock has to be idempotent rather than run-once.
  if (typeof initPanelLock === "function") initPanelLock({ user: currentUsername });

  // Re-render if the cache was cold OR the role name changed OR the matrix
  // shifted (an admin edited the role since the last cached snapshot).
  // Comparing the JSON-serialized matrix is cheap and avoids any
  // gated element staying hidden when the cold-path snapshot was stale.
  var permsAfterFetch = JSON.stringify(currentRolePermissions || {});
  if (!roleBeforeFetch || currentUserRole !== roleBeforeFetch || permsBeforeFetch !== permsAfterFetch) {
    renderNav();
    hideAdminOnlyElements();
  }
  // Page scripts that gate a control on permAtLeast() at DOMContentLoaded read
  // the CACHED snapshot (empty on a first login, stale after a role edit);
  // this is their cue to re-check against the authoritative one.
  // dashboard-saved.js's Dashboards ▾ menu was dead until it listened.
  document.dispatchEvent(new CustomEvent("polaris:user-loaded"));

  fetchBranding();
  initAutoLogout();
  checkCapacity();
  _bootAssistant();

  // Let each page's own DOMContentLoaded handler finish first, then consume
  // any #view=<type>:<id> or #ip=... hash a search click-through left us.
  setTimeout(processSearchHash, 0);
});

// ─── Build the rail before first paint ────────────────────────────────────────
// app.js loads at the end of <body>, so #sidebar is already in the DOM when this
// runs and everything above is defined. Building the rail from the cached user
// and branding HERE, rather than at DOMContentLoaded, puts a finished rail in
// the page's first paint. That is what the cross-document view transition
// (@view-transition in styles.css) snapshots: the sidebar is a named element
// that holds still across a page change, and a rail painted empty and filled
// a moment later would crossfade to blank and pop back in. Each page also
// holds its first paint until the parser reaches #polaris-nav-ready, the
// marker right after this script (<link rel="expect" blocking="render"> in
// its <head>), so the snapshot cannot be taken before this has run.
if (document.getElementById("sidebar")) _navFromCache = _renderNavFromCache();
// The AI assistant, drawn from cache in the same pre-paint pass so the
// page-change crossfade keeps it in place (assistant.js loads before app.js;
// _bootAssistant confirms or removes it once the user is fetched).
if (document.getElementById("sidebar") && window.PolarisAssistant) {
  try { window.PolarisAssistant.earlyMount(); } catch (_) { /* never block the page over it */ }
}
