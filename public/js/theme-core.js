/**
 * public/js/theme-core.js — the ONE theme engine.
 *
 * Three surfaces carry the same time-of-day control: the sidebar band on every
 * desktop page (app.js), the corner ribbon on the Dash wallboard (dash-boot.js)
 * and the More tab's strip on the phone (mobile/app.js). None of those
 * documents loads the others' JavaScript, which is why each used to carry its
 * own copy of everything below and a test held the copies' numbers equal.
 * Now each page loads this file BEFORE its host script, and the host builds
 * one engine with createThemeEngine(host), passing only what genuinely
 * differs:
 *
 *   track    the selector of the sliding art (".theme-band-track" /
 *            ".theme-strip-track"); the window is the track's parent.
 *   control  the delegated click target (".theme-band" / ".theme-strip").
 *   measure  an element's rendered width. Default getBoundingClientRect —
 *            the wallboard passes layout widths instead, because its ribbon
 *            is ROTATED 45° and getBoundingClientRect answers a rotated
 *            element's axis-aligned box (the strip would seat at the wrong
 *            hour).
 *   onApply  (t, prevId) side effects after the palette and the track have
 *            moved: the aria-label / caption, the phone's status bar.
 *
 * The engine owns data-theme, the saved preference, the crossfade, the glow
 * turn, the track's travel and seam, the waypoint sweep, the `themechange`
 * event, and the delegated click + resize listeners. theme-init.js stays a
 * separate standalone file: it runs in <head> before the CSS on every page,
 * including login and setup, which load none of this.
 *
 * Classic script, no dependencies; every name below is a global the hosts and
 * the unit tests read.
 */

// ─── The catalogue ───────────────────────────────────────────────────────────
//
// Three SELECTABLE themes in two families: `nightfall` is dark, `morning`/
// `noon` share the daylight overrides in styles.css (and each has its own
// Material palette in mobile.css). Listed in day order, which is the order
// the band steps through them. The retired `dark`/`light` ids are not
// recognized anywhere any more — a browser holding one falls through to
// DEFAULT_THEME.
//
// Adding a theme = one entry here, one position in THEME_BAND_POS, one token
// block in styles.css AND in mobile.css, one id in theme-init.js's KNOWN list.
var THEMES = [
  { id: "morning",   label: "Morning",   family: "light" },
  { id: "noon",      label: "Noon",      family: "light" },
  { id: "nightfall", label: "Nightfall", family: "dark" },
];

// Transit palettes: real themes with real token blocks that NOTHING can
// select. They exist so the band has somewhere to be between two selectable
// themes — advance() fades THROUGH each one that lies on the way and carries
// on without stopping, so noon → nightfall crosses the golden hour instead of
// cutting from near-white to indigo. Not in THEMES, so no keyboard step, and
// never persisted.
var TRANSIT_THEMES = [
  { id: "afternoon", label: "Afternoon", family: "light", transit: true },
];

// The plain pair (business rule 216): Default Dark / Default Light, neutral
// grays with no glow and no band. Real token blocks in styles.css and
// mobile.css, chosen only through the account's theme preference (the Themes
// dialog) — never by the band, so not in THEMES, and not acceptable as a bare
// saved `polaris-theme` either (_themeExists): with no preference the browser
// is on the time-of-day set, as it always was. A CUSTOM theme paints on one of
// these two ids with its grounds replaced inline (themeCustomVars).
var PLAIN_THEMES = [
  { id: "default-dark",  label: "Dark",  family: "dark",  plain: true },
  { id: "default-light", label: "Light", family: "light", plain: true },
];

// The fallback for an unknown or retired saved value. Deliberately NOT
// THEMES[0]: display order and the default move independently, so reordering
// the band never changes what a new install lands on.
var DEFAULT_THEME = "nightfall";

// Where each palette sits along the strip art, as a fraction of the strip's
// width. The desktop draws /img/brand/time-strip-desktop.webp and the phone
// /img/brand/time-strip.webp — one engraving at two resolutions with the same
// aspect ratio, so one table serves both. The engraving is a 24-hour clock
// unrolled, so six hours is a quarter of it and the two faces land half a
// strip apart the way noon and midnight should:
//
//   0.056   sun face                -> noon
//   0.306   red-rust late afternoon -> afternoon  (transit only)
//   0.556   moon face               -> nightfall
//   0.806   dawn gold               -> morning
//
// These are not decoration: each palette was sampled from its own position on
// this engraving, so the position and the tokens have to agree. Rightward
// along the strip is forward in time, which is why the ids read in day order.
// The anchor was set by eye on the two FACES (the marker has to sit on the
// face, not beside it) and then stepped by exactly a quarter — changing one
// means changing all four, keeping the quarter spacing and moving the anchor.
var THEME_BAND_POS = { noon: 0.056, afternoon: 0.306, nightfall: 0.556, morning: 0.806 };

// Matches the crossfade duration in styles.css and mobile.css (the
// data-theme-fading blocks). Change one, change the others.
var THEME_FADE_MS = 800;
// Steps that take longer than THEME_FADE_MS, by DESTINATION. Nightfall →
// morning is one step where noon → nightfall gets two (1.6 s), so dark to
// light came in a snap; it takes the same 1.6 s here. Every timer tied to a
// step's length reads _themeLegMs() — the fading attribute's removal (a
// transition whose rule leaves is cut short), the seam normalisation (never
// mid-travel) and the next leg's start — and the [data-theme="morning"] rules
// in the crossfade blocks of styles.css and mobile.css carry the same number
// for the palette and the band's travel.
var THEME_LEG_MS = { morning: 1600 };
function _themeLegMs(id) { return THEME_LEG_MS[id] || THEME_FADE_MS; }

// The page glows run on their own, longer clock (the bare `html` rule in the
// crossfade blocks). data-glow-turn names the turn — "morning-noon" — for that
// long, so a glow animation can key on WHICH turn it is (the sun rounding to a
// circle as it climbs) and outlive data-theme-fading. Change GLOW_MS with the
// CSS's 2000ms.
var GLOW_MS = 2000;

// ─── Lookups ─────────────────────────────────────────────────────────────────

// SELECTABLE ids only — transit palettes are deliberately absent, so a saved
// "afternoon" (which nothing should ever write) is rejected here the same way
// a retired "dark" is, and the browser lands on a real theme.
function _themeExists(id) {
  for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return true;
  return false;
}

/**
 * The theme record for `id`, or DEFAULT_THEME's when it names nothing.
 * Resolves selectable AND transit ids — set() has to be able to apply a
 * waypoint, and isLightTheme has to answer correctly while one is showing.
 */
function _getTheme(id) {
  for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i];
  for (var j = 0; j < TRANSIT_THEMES.length; j++) if (TRANSIT_THEMES[j].id === id) return TRANSIT_THEMES[j];
  for (var p = 0; p < PLAIN_THEMES.length; p++) if (PLAIN_THEMES[p].id === id) return PLAIN_THEMES[p];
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

// The saved theme, or — with nothing saved (a fresh browser, a wallboard, the
// first launch of the installed phone app) — the OS's: "morning" for a light
// preference, DEFAULT_THEME for dark or for a browser that states no
// preference. Mirrors js/theme-init.js. Writes data-theme and returns the id;
// deliberately does not persist, because staying unsaved is what keeps the
// user tracking their system and the band is the opt-out.
function _applySavedTheme() {
  var saved = null;
  try { saved = localStorage.getItem("polaris-theme"); } catch (e) {}
  if (saved && !_themeExists(saved)) saved = null;
  if (!saved) {
    var light = false;
    try { light = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches; } catch (e) {}
    saved = light ? "morning" : DEFAULT_THEME;
  }
  document.documentElement.setAttribute("data-theme", saved);
  return saved;
}

// Forward distance from position `a` to position `b` in the band's own
// direction of travel, 0–1. Used to work out which waypoints lie on the way.
function _bandForwardGap(a, b) { return ((b - a) % 1 + 1) % 1; }

// ─── The crossfade ───────────────────────────────────────────────────────────

var _themeFadeTimer = null;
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
// the CSS)? Chromium 125+, Safari 18.2+, Firefox 147+. Anything else takes the
// per-element crossfade (data-theme-xfade). See the "Theme changes as one
// crossfade" blocks in styles.css and mobile.css for why: per-element
// transitions on a busy page were the 100-150 ms frames.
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

// ─── The engine ──────────────────────────────────────────────────────────────

function _rectWidth(el) { return el.getBoundingClientRect().width; }

/**
 * Builds the page's theme engine. One per document: the delegated click and
 * the resize listener are wired once and always drive the most recently
 * built engine (window.__polarisThemeEngine), so a re-evaluated host takes
 * over instead of stacking a second listener — two listeners on one band
 * advance two steps per click.
 */
function createThemeEngine(host) {
  var trackSel = host.track;
  var measure = host.measure || _rectWidth;
  var onApply = host.onApply || function () {};

  // Where the band is now, in strip widths. May exceed 1 between a leg
  // landing and the seam being normalised away. null until first paint.
  var pos = null;
  var seamTimer = null;
  // Where the band is headed: the destination of a sweep still in flight, or
  // null. Clicking mid-sweep steps on from the DESTINATION, not from the
  // waypoint currently painted — otherwise a click during the golden hour
  // would treat afternoon as the current theme and never reach nightfall.
  var dest = null;
  var chainTimer = null;

  // Writes `pos` to every track on the page — a second shell or a specimen
  // card can each hold one, and they all read the same clock. `animate` false
  // parks it with the transition suppressed: the first paint, the seam jump
  // and a resize, where a visible slide would be a bug rather than feedback.
  function paint(animate) {
    var tracks = document.querySelectorAll(trackSel);
    for (var i = 0; i < tracks.length; i++) {
      var track = tracks[i];
      var copy = track.firstElementChild;
      var win = track.parentElement;
      if (!copy || !win) continue;
      // Measured, not assumed: the art is a 2x asset sized by height, so its
      // rendered width depends on the band's height and the display's pixel
      // ratio, and the sidebar is hidden outright under the narrow breakpoint.
      var stripW = measure(copy);
      // Before the art loads there is no width to measure and nothing to
      // position against. Seat on load rather than giving up, or the first
      // click travels from the band's left edge instead of from the theme
      // showing. A band that is display:none measures zero with the image
      // already complete — the resize listener repaints it once it is back.
      if (!stripW) {
        if (!copy.complete) {
          copy.addEventListener("load", function () { paint(false); }, { once: true });
        }
        continue;
      }
      // Anchored one strip width left: copy two sits under the centre and
      // copies one and three cover the window either side, so no position
      // leaves bare surface beside the art.
      var x = measure(win) / 2 - (pos + 1) * stripW;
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

  // Parks every track at the current position (or at the current theme's,
  // when there is none yet) with no animation. For first paint, and for a
  // track added after boot — renderNav rebuilds the whole rail and the phone
  // builds the More tab on demand, so the track painted a moment ago may be a
  // different node by the time anyone sees it.
  function seat() {
    if (pos === null) pos = THEME_BAND_POS[_getCurrentTheme()];
    if (pos === undefined) pos = THEME_BAND_POS[DEFAULT_THEME];
    paint(false);
  }

  // Travels to `id`'s position, always forward. Seats itself on `prevId`
  // first if this is the page's first change, so there is a from-value to
  // travel from rather than a snap straight to the destination.
  function travel(id, prevId) {
    var target = THEME_BAND_POS[id];
    if (target === undefined) return;
    if (seamTimer) {
      // A seam normalisation still owed from the previous leg: settle it now,
      // unanimated, before measuring this one — otherwise this leg would start
      // from a position a full strip width away from where it looks.
      clearTimeout(seamTimer);
      seamTimer = null;
      if (pos !== null && pos >= 1) { pos -= 1; paint(false); }
    }
    if (pos === null) {
      var seatAt = THEME_BAND_POS[prevId];
      pos = seatAt === undefined ? target : seatAt;
      paint(false);
      if (seatAt === undefined) return;
    }
    // Forward-only: a target that is "behind" is reached by continuing off the
    // end of the strip and into the identical copy, never by running
    // backwards. This is the whole reason the day keeps moving one way.
    var forward = target - pos;
    while (forward <= 0) forward += 1;
    pos += forward;
    paint(true);
    if (pos >= 1) {
      // The seam is what makes a finite strip endless: past the end of one
      // copy is identical pixels in the next, so exactly ONE strip width can
      // be subtracted unseen once the leg has landed. It must be a whole width
      // (anything else lands on different pixels and the jump shows) and it
      // must never run mid-transition.
      seamTimer = setTimeout(function () {
        seamTimer = null;
        pos -= 1;
        paint(false);
      }, _themeLegMs(id));
    }
  }

  // The DOM half of set(), split out so a view transition can run it as its
  // update callback (after the outgoing picture is captured). The track is
  // TRANSFORMED, never rebuilt: writing style.transform on the live node is
  // what lets the user watch it travel; re-rendering the <img> copies would
  // snap it.
  function apply(t, prevId) {
    document.documentElement.setAttribute("data-theme", t.id);
    // Waypoints are never saved: a reload mid-turn must land on a real theme.
    if (!t.transit) { try { localStorage.setItem("polaris-theme", t.id); } catch (e) {} }
    // A step of the band on the time-of-day set is the account's choice of
    // hour (rule 216): remember it, and tell the account so the phone and the
    // other browsers follow. Only the band moves the engine onto a THEMES id
    // while the set is erdtree; a preview from the Themes dialog goes through
    // applyThemePref, which does not save.
    if (!t.transit && !t.plain && host.savesAccountTheme && _themeSetShowing() === "erdtree" && !_themePreviewing) {
      var stepped = { set: "erdtree", hour: t.id };
      writeThemePref(stepped);
      _queueAccountThemeSave(stepped);
    }
    travel(t.id, prevId);
    onApply(t, prevId);
    // Anything that cached colors at render time — canvases, Leaflet layers,
    // Cytoscape stylesheets, hand-rolled SVG charts, the brand logo — listens
    // for this rather than hooking the band.
    document.dispatchEvent(new CustomEvent("themechange", { detail: { theme: t.id, family: t.family } }));
  }

  /**
   * Applies a theme. `phase` positions this change within a multi-leg turn:
   * "solo" (or omitted), "in", "mid", "out" — see the data-theme-fading
   * blocks in styles.css and mobile.css. An unknown id lands on DEFAULT_THEME.
   */
  function set(theme, phase) {
    var t = _getTheme(theme);
    var prevId = _getCurrentTheme();
    // Only fade a real change — re-applying the current theme (a page re-boot,
    // another tab syncing) should be instant.
    var change = t.id !== prevId;
    var legMs = _themeLegMs(t.id);
    var viaVT = change && !_prefersReducedMotion() && _themeViewTransitions();
    if (change) { _beginThemeFade(phase, legMs, viaVT); _markGlowTurn(prevId, t.id); }
    if (viaVT) {
      // One crossfade of the whole page instead of thousands of per-element
      // colour transitions. The update runs after the browser has captured
      // the outgoing picture; the incoming one is live, so the glow and the
      // band keep moving inside it.
      document.startViewTransition({
        update: function () { apply(t, prevId); },
        types: ["polaris-theme", "polaris-theme-" + (phase || "solo"),
                legMs > THEME_FADE_MS ? "polaris-theme-slow" : "polaris-theme-std"],
      });
    } else {
      apply(t, prevId);
    }
  }

  // One click, one step — but the step can have waypoints. It lands only on
  // THEMES entries; any TRANSIT_THEMES position between here and there is
  // faded through on the way, so noon → nightfall passes the red-rust late
  // afternoon and the room goes near-white → golden hour → indigo in one
  // gesture. The band travels in the same steps, so the palette and the
  // artwork always show the same hour.
  function advance() {
    if (chainTimer) { clearTimeout(chainTimer); chainTimer = null; }
    var from = dest || _getCurrentTheme();
    var i = THEMES.indexOf(_getTheme(from));
    var to = THEMES[(i + 1) % THEMES.length].id;

    var a = THEME_BAND_POS[from] || 0;
    var span = _bandForwardGap(a, THEME_BAND_POS[to] || 0) || 1;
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

    dest = to;
    var queue = stops.concat([to]);
    var legs = queue.length;
    var n = 0;
    (function step() {
      // No gap and no re-easing between legs: the next fade starts the instant
      // the last one lands, and the phase splits one ease across the whole
      // turn, so it reads as a single continuous sweep rather than two
      // changes with a stop in the middle.
      var phase = legs === 1 ? "solo" : (n === 0 ? "in" : (n === legs - 1 ? "out" : "mid"));
      n++;
      var leg = queue.shift();
      set(leg, phase);
      if (!queue.length) { dest = null; return; }
      chainTimer = setTimeout(step, _themeLegMs(leg));
    })();
  }

  var engine = {
    set: set,
    advance: advance,
    seat: seat,
    paint: paint,
    control: host.control,
    position: function () { return pos; },
  };
  window.__polarisThemeEngine = engine;

  // A resized window (or a rotated phone) moves the centre, so the band has
  // to be re-seated under it — without animation, because nothing about a
  // resize is a theme change. This is also what paints a band that could not
  // be measured at all while it was hidden.
  if (!window.__polarisThemeResize) {
    window.__polarisThemeResize = true;
    window.addEventListener("resize", function () {
      var e = window.__polarisThemeEngine;
      if (e && e.position() !== null) e.paint(false);
    });
  }
  // Delegated, so a band rendered by anything — renderNav, a second shell, a
  // tab built on demand — travels without being wired up. Never add a direct
  // listener to the control as well, or one click advances two steps.
  if (!document.documentElement.hasAttribute("data-theme-control-wired")) {
    document.documentElement.setAttribute("data-theme-control-wired", "");
    document.addEventListener("click", function (ev) {
      var e = window.__polarisThemeEngine;
      if (e && e.control && ev.target && ev.target.closest && ev.target.closest(e.control)) e.advance();
    });
  }
  return engine;
}

// ─── The account's theme (business rule 216) ─────────────────────────────────
//
// What the Themes dialog chooses, stored on the account (GET/PUT /me/theme,
// and the resolved value on /auth/me) so the desktop and the phone paint the
// same theme:
//
//   { set: "default", variant: "dark" | "light" | "auto" }   ("auto": server default only)
//   { set: "erdtree", hour: "morning" | "noon" | "nightfall" }
//   { set: "custom",  base: "dark" | "light", colors: { five #rrggbb } }
//
// null = nothing chosen and no server default: the time-of-day set, with the
// hour this browser last showed — exactly the behaviour before rule 216.
//
// This browser keeps three things so the first paint is right before
// /auth/me answers: `polaris-theme` (the data-theme id), `polaris-theme-pref`
// (the preference) and `polaris-theme-vars` (a custom theme's inline tokens).
// theme-init.js applies the last two in <head> without knowing what they mean.
//
// The Dash wallboard does NOT take part: it is unauthenticated, shows the
// time-of-day ribbon, and never calls any of this.

var THEME_PREF_KEY = "polaris-theme-pref";
var THEME_VARS_KEY = "polaris-theme-vars";

// The five grounds a custom theme replaces, ground → raised, as the CSS
// custom properties without `--color-`. Mirrors CUSTOM_COLOR_KEYS in
// src/services/userThemeService.ts.
var THEME_CUSTOM_KEYS = ["bg-secondary", "bg-tertiary", "bg-primary", "surface", "bg-elevated"];

// Default Dark / Light's grounds — the custom editor starts from these and
// "Reset to base" returns to them. Mirror the token blocks in styles.css.
var THEME_PLAIN_GROUNDS = {
  dark:  { "bg-secondary": "#121212", "bg-tertiary": "#181818", "bg-primary": "#1e1e1e", "surface": "#272727", "bg-elevated": "#303030" },
  light: { "bg-secondary": "#ebebeb", "bg-tertiary": "#f4f4f4", "bg-primary": "#ffffff", "surface": "#ffffff", "bg-elevated": "#f0f0f0" },
};

// Every inline property a custom theme may set, so switching away clears them
// all — a leftover one would tint a plain or time-of-day theme.
var THEME_INLINE_PROPS = THEME_CUSTOM_KEYS.map(function (k) { return "--color-" + k; }).concat([
  "--md-surface", "--md-surface-cont-lowest", "--md-surface-cont-low", "--md-surface-cont",
  "--md-surface-cont-high", "--md-surface-cont-highest", "--status-bar-color",
  "--color-text-primary", "--color-text-secondary", "--color-text-tertiary",
  "--md-on-surface", "--md-on-surface-variant", "--md-outline",
]);

// The two text colours the automatic choice picks between: Default Dark's and
// Default Light's primary text.
var THEME_AUTO_TEXT = { light: "#e6e6e6", dark: "#1f1f1f" };

// True while applyThemePref is moving the engine, so the band-step save in
// apply() does not mistake a preview or an adopted preference for a click.
var _themePreviewing = false;

function _validHex(c) { return typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c); }

/** The preference as a clean object, or null when it is not one. Mirrors normalizeThemePreference. */
function normalizeThemePref(p) {
  if (!p || typeof p !== "object") return null;
  if (p.set === "default" && (p.variant === "dark" || p.variant === "light" || p.variant === "auto")) {
    return { set: "default", variant: p.variant };
  }
  if (p.set === "erdtree" && _themeExists(p.hour)) return { set: "erdtree", hour: p.hour };
  if (p.set === "custom" && (p.base === "dark" || p.base === "light") && p.colors) {
    var colors = {};
    for (var i = 0; i < THEME_CUSTOM_KEYS.length; i++) {
      var c = p.colors[THEME_CUSTOM_KEYS[i]];
      if (!_validHex(c)) return null;
      colors[THEME_CUSTOM_KEYS[i]] = c.toLowerCase();
    }
    // Optional text colour; absent = automatic (themeTextFor).
    var t = p.colors.text;
    if (t !== undefined && t !== null) {
      if (!_validHex(t)) return null;
      colors.text = t.toLowerCase();
    }
    return { set: "custom", base: p.base, colors: colors };
  }
  return null;
}

function _prefersLight() {
  try { return !!(window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches); } catch (e) { return false; }
}

/** The data-theme id a preference paints on. `fallback` answers for null (the time-of-day set's saved hour). */
function themeIdForPref(p, fallback) {
  p = normalizeThemePref(p);
  if (!p) return fallback;
  if (p.set === "erdtree") return p.hour;
  if (p.set === "custom") return "default-" + p.base;
  var v = p.variant === "auto" ? (_prefersLight() ? "light" : "dark") : p.variant;
  return "default-" + v;
}

/** "default" | "erdtree" | "custom" — null is the time-of-day set. */
function themeSetOf(p) {
  p = normalizeThemePref(p);
  return p ? p.set : "erdtree";
}

/** The set painted right now, from <html data-theme-set>. */
function _themeSetShowing() {
  return document.documentElement.getAttribute("data-theme-set") || "erdtree";
}

/** The sidebar / More-tab banner's words, or null for the time-of-day set (which shows the band). */
function themeBannerLabel(p) {
  p = normalizeThemePref(p);
  if (!p || p.set === "erdtree") return null;
  if (p.set === "custom") return "Custom Theme";
  return _getTheme(themeIdForPref(p)).family === "light" ? "Light Theme" : "Dark Theme";
}

function _mix(a, b, pct) { return "color-mix(in srgb, " + a + " " + pct + "%, " + b + ")"; }

/** WCAG relative luminance of a #rrggbb colour. */
function _luminance(hex) {
  var n = parseInt(hex.slice(1), 16), ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  for (var i = 0; i < 3; i++) {
    var s = ch[i] / 255;
    ch[i] = s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

/** WCAG contrast ratio between two #rrggbb colours (1 – 21). */
function themeContrast(a, b) {
  var la = _luminance(a), lb = _luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** Light or dark text, whichever reads better on `bg`. */
function themeAutoText(bg) {
  return themeContrast(THEME_AUTO_TEXT.light, bg) >= themeContrast(THEME_AUTO_TEXT.dark, bg)
    ? THEME_AUTO_TEXT.light : THEME_AUTO_TEXT.dark;
}

/**
 * A custom theme's text colour: the one the account chose, or — automatic —
 * light text on a dark Panels colour and dark text on a light one. Panels
 * (bg-primary) is the ground most text sits on.
 */
function themeTextFor(p) {
  p = normalizeThemePref(p);
  if (!p || p.set !== "custom") return null;
  return p.colors.text || themeAutoText(p.colors["bg-primary"]);
}

/**
 * A custom theme's inline tokens: the five desktop grounds, and the phone's
 * container ladder derived from them by the mapping mobile.css documents —
 * nightfall's for a dark base (surface ← panels, lowest ← page ground, low ←
 * raised, high ← elevated), noon's for a light one (lowest ← raised, low ←
 * chrome, cont ← elevated, high ← page ground). {} for anything not custom.
 */
function themeCustomVars(p) {
  p = normalizeThemePref(p);
  if (!p || p.set !== "custom") return {};
  var c = p.colors, out = {};
  for (var i = 0; i < THEME_CUSTOM_KEYS.length; i++) out["--color-" + THEME_CUSTOM_KEYS[i]] = c[THEME_CUSTOM_KEYS[i]];
  out["--md-surface"] = c["bg-primary"];
  out["--status-bar-color"] = c["bg-primary"];
  if (p.base === "dark") {
    out["--md-surface-cont-lowest"] = c["bg-secondary"];
    out["--md-surface-cont-low"] = c["surface"];
    out["--md-surface-cont"] = _mix(c["surface"], c["bg-elevated"], 50);
    out["--md-surface-cont-high"] = c["bg-elevated"];
    out["--md-surface-cont-highest"] = _mix(c["bg-elevated"], "#ffffff", 94);
  } else {
    out["--md-surface-cont-lowest"] = c["surface"];
    out["--md-surface-cont-low"] = c["bg-tertiary"];
    out["--md-surface-cont"] = c["bg-elevated"];
    out["--md-surface-cont-high"] = c["bg-secondary"];
    out["--md-surface-cont-highest"] = _mix(c["bg-secondary"], "#000000", 96);
  }
  // Text: the primary colour, and the quieter two mixed toward the Panels
  // colour in the proportions the plain pair uses (secondary ≈ 70 %, tertiary
  // ≈ 58 % of the way from the panel to the text). The phone's on-surface
  // ladder takes the same three.
  var text = themeTextFor(p);
  out["--color-text-primary"] = text;
  out["--color-text-secondary"] = _mix(text, c["bg-primary"], 70);
  out["--color-text-tertiary"] = _mix(text, c["bg-primary"], 58);
  out["--md-on-surface"] = text;
  out["--md-on-surface-variant"] = out["--color-text-secondary"];
  out["--md-outline"] = out["--color-text-tertiary"];
  return out;
}

/** Writes a vars map onto <html>, clearing every custom property not in it. */
function _paintThemeVars(vars) {
  var style = document.documentElement.style;
  for (var i = 0; i < THEME_INLINE_PROPS.length; i++) {
    var prop = THEME_INLINE_PROPS[i];
    if (vars[prop]) style.setProperty(prop, vars[prop]);
    else style.removeProperty(prop);
  }
}

function readThemePref() {
  try { return normalizeThemePref(JSON.parse(localStorage.getItem(THEME_PREF_KEY) || "null")); } catch (e) { return null; }
}

/** Remembers the preference (and a custom theme's tokens) for theme-init.js's first paint. */
function writeThemePref(p) {
  p = normalizeThemePref(p);
  try {
    if (p) localStorage.setItem(THEME_PREF_KEY, JSON.stringify(p));
    else localStorage.removeItem(THEME_PREF_KEY);
    var vars = themeCustomVars(p);
    if (Object.keys(vars).length) localStorage.setItem(THEME_VARS_KEY, JSON.stringify(vars));
    else localStorage.removeItem(THEME_VARS_KEY);
  } catch (e) { /* storage blocked: this page still paints, the next one starts from /auth/me */ }
}

/**
 * Paints a preference: the set marker, a custom theme's inline tokens and the
 * data-theme id (through the engine, so a real change crossfades). Does NOT
 * remember or save it — `opts.persist` remembers it in this browser; saving
 * to the account is the caller's (the dialog's Save, adoptAccountTheme).
 * Fires `themesetchange` so the banner can redraw. A null preference is the
 * time-of-day set at this browser's saved hour.
 */
function applyThemePref(p, opts) {
  p = normalizeThemePref(p);
  opts = opts || {};
  var root = document.documentElement;
  var hourFallback = null;
  try { hourFallback = localStorage.getItem("polaris-theme"); } catch (e) {}
  if (!_themeExists(hourFallback)) hourFallback = _prefersLight() ? "morning" : DEFAULT_THEME;
  var id = themeIdForPref(p, hourFallback);
  var prevSet = _themeSetShowing();
  root.setAttribute("data-theme-set", themeSetOf(p));
  _paintThemeVars(themeCustomVars(p));
  if (opts.persist) writeThemePref(p);
  var engine = window.__polarisThemeEngine;
  _themePreviewing = true;
  try {
    if (engine) engine.set(id);
    else root.setAttribute("data-theme", id);
  } finally {
    _themePreviewing = false;
  }
  // engine.set remembers the id; a preview must not leave its id behind for
  // the next page's first paint, so the remembered one is put back.
  if (!opts.persist) {
    var kept = readThemePref();
    var keptId = themeIdForPref(kept, hourFallback);
    try { localStorage.setItem("polaris-theme", keptId); } catch (e) {}
  }
  document.dispatchEvent(new CustomEvent("themesetchange", { detail: { pref: p, set: themeSetOf(p), prevSet: prevSet } }));
  return id;
}

/**
 * The page's first paint of the account's theme, from what this browser
 * remembered (before /auth/me). Returns the id painted. For the desktop shell
 * and the phone; the wallboard calls _applySavedTheme instead.
 */
function applyRememberedThemePref() {
  var p = readThemePref();
  if (!p) {
    document.documentElement.setAttribute("data-theme-set", "erdtree");
    _paintThemeVars({});
    return _applySavedTheme();
  }
  var id = themeIdForPref(p, DEFAULT_THEME);
  document.documentElement.setAttribute("data-theme-set", p.set);
  _paintThemeVars(themeCustomVars(p));
  document.documentElement.setAttribute("data-theme", id);
  return id;
}

/**
 * /auth/me's answer: adopt it when it differs from what this browser painted
 * (another device changed it, an admin set a default). `theme` null keeps the
 * time-of-day set at this browser's hour.
 */
function adoptAccountTheme(theme) {
  var p = normalizeThemePref(theme);
  var had = readThemePref();
  if (JSON.stringify(p) === JSON.stringify(had) && themeSetOf(p) === _themeSetShowing()) return false;
  applyThemePref(p, { persist: true });
  return true;
}

// Band steps are saved to the account a moment after the last click, so a
// run of clicks through the day is one request rather than one per step.
var _accountThemeSaveTimer = null;
function _queueAccountThemeSave(p) {
  if (_accountThemeSaveTimer) clearTimeout(_accountThemeSaveTimer);
  _accountThemeSaveTimer = setTimeout(function () {
    _accountThemeSaveTimer = null;
    if (window.api && api.theme && typeof api.theme.set === "function") {
      api.theme.set(p).catch(function () { /* the next boot's /auth/me puts it right */ });
    }
  }, 1000);
}
