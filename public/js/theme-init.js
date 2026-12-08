// Runs before CSS loads to apply the user's saved theme and avoid a flash of
// wrong theme on pages like login and setup. Kept as a standalone file so we
// can drop 'unsafe-inline' from the script CSP.
//
// With nothing saved — a fresh browser, and always the case on the login page
// of a first visit — follow the OS: "morning" for a light preference, and
// "nightfall" for dark or for a browser that expresses no preference. Nothing
// is written to localStorage here: an unsaved preference is what keeps a user
// tracking their system, and the in-app theme picker is what opts them out.
// A retired theme id (the old "dark"/"light") fails the KNOWN check and falls
// back the same way as no preference at all.
//
// Business rule 216: an account that chose a theme in the Themes dialog has
// it remembered here by theme-core.js — `polaris-theme-pref` (which set, for
// <html data-theme-set>) and `polaris-theme-vars` (a custom theme's inline
// tokens). This file applies them without interpreting them, so the custom
// palette has one implementation (theme-core.js → themeCustomVars). The plain
// Default ids are acceptable only with such a preference: without one the
// browser is on the time-of-day set, as it always was.
(function () {
  // The selectable themes only. "afternoon" is deliberately absent: it is a
  // transit palette the dial fades through, never a saved preference, so a
  // reload mid-turn lands on a real theme instead of a waypoint.
  var KNOWN = ["morning", "noon", "nightfall"];
  var PLAIN = ["default-dark", "default-light"];
  var SETS = ["default", "erdtree", "custom"];
  var root = document.documentElement;
  var saved = null;
  var pref = null;
  var vars = null;
  try {
    saved = localStorage.getItem("polaris-theme");
    pref = JSON.parse(localStorage.getItem("polaris-theme-pref") || "null");
    vars = JSON.parse(localStorage.getItem("polaris-theme-vars") || "null");
  } catch (e) { pref = null; vars = null; }
  var set = pref && SETS.indexOf(pref.set) !== -1 ? pref.set : null;
  var allowed = set && set !== "erdtree" ? PLAIN : KNOWN;
  if (saved && allowed.indexOf(saved) === -1) saved = null;
  if (!saved) {
    var light = false;
    try { light = window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches; } catch (e) {}
    saved = set && set !== "erdtree" ? (light ? "default-light" : "default-dark") : (light ? "morning" : "nightfall");
  }
  root.setAttribute("data-theme", saved);
  root.setAttribute("data-theme-set", set || "erdtree");
  if (set === "custom" && vars && typeof vars === "object") {
    for (var k in vars) {
      // Only custom properties, and only colour-ish values: this is
      // localStorage, so treat it as untrusted.
      if (Object.prototype.hasOwnProperty.call(vars, k) && /^--[a-z-]+$/.test(k) && typeof vars[k] === "string" && /^[#a-z0-9 (),.%-]+$/i.test(vars[k])) {
        root.style.setProperty(k, vars[k]);
      }
    }
  }
})();
