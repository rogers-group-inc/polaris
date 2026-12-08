/**
 * public/js/server-settings-customization.js — Server Settings →
 * Customization: branding (app name, subtitle, logo) and the reboot settings.
 *
 * Split out of server-settings.js (CQ-F051) as a byte-for-byte move. A plain
 * browser script: its functions and `var`s are page globals, called from the
 * core's tab dispatch (`loadCustomizationTab`). Loads AFTER server-settings.js
 * — tests/unit/serverSettingsSplit.test.ts holds the order.
 */

// ─── Customization Tab ─────────────────────────────────────────────────────

var _brandingLoaded = false;
// Shipped-default logo URLs, current first. "/logo.png" was retired 2026-08 but
// is still stored by installs seeded before then; only the pre-upgrade fallback
// below consults this. Mirrors DEFAULT_LOGO_URLS in services/brandingService.ts.
var DEFAULT_LOGO_URLS = ["/img/brand/polaris-symbol-dark.png", "/logo.png"];
var _brandingData = { appName: "Polaris", subtitle: "Network Management Tool", logoUrl: "/img/brand/polaris-symbol-dark.png" };

var _rebootSettingsData = null;
// The Default theme card (business rule 216): what was loaded, and the card's
// unsaved state. null = no server default (accounts keep their browser's
// time-of-day theme).
var _defaultThemeData = null;
var _defaultThemeDraft = null;

async function loadCustomizationTab() {
  var container = document.getElementById("tab-customization");
  container.innerHTML = '<div class="settings-card"><p class="empty-state">Loading...</p></div>';

  try {
    // The Reboots card's setting rides along; a failed read renders the card
    // as an error rather than failing the whole tab.
    var both = await Promise.all([
      api.serverSettings.getBranding(),
      api.serverSettings.rebootGet().then(function (r) { return r.reboot; }, function () { return null; }),
      api.serverSettings.satelliteGet().then(function (r) { return r.satellite; }, function () { return null; }),
      api.serverSettings.defaultThemeGet().then(function (r) { return { theme: r.theme || null }; }, function () { return null; }),
    ]);
    _brandingData = both[0];
    _rebootSettingsData = both[1];
    _satelliteSettingsData = both[2];
    _defaultThemeData = both[3];
    _defaultThemeDraft = _defaultThemeData && _defaultThemeData.theme ? JSON.parse(JSON.stringify(_defaultThemeData.theme)) : null;
    _brandingLoaded = true;
    renderCustomizationTab();
  } catch (err) {
    container.innerHTML = '<div class="settings-card"><p class="empty-state">Error: ' + escapeHtml(err.message) + '</p></div>';
  }
}

function renderCustomizationTab() {
  var container = document.getElementById("tab-customization");
  // `customLogo` is computed server-side (brandingService.hasCustomLogo); the
  // path comparison is the fallback for a pre-upgrade payload.
  var isCustomLogo = _brandingData.customLogo !== undefined
    ? _brandingData.customLogo
    : Boolean(_brandingData.logoUrl && DEFAULT_LOGO_URLS.indexOf(_brandingData.logoUrl) === -1);
  // Placement + accent default ON/OFF the same way the server does, so an
  // install that has never saved this card renders its real behavior.
  var logoAccent    = _brandingData.logoAccent === true;
  var logoOnLogin   = _brandingData.logoOnLogin !== false;
  var logoOnSidebar = _brandingData.logoOnSidebar !== false;
  // The preview must show what the surfaces show — i.e. the composited PNG
  // once the accent is on. Cache-busted per render since the upload route
  // reuses one filename.
  var previewSrc = isCustomLogo
    ? (logoAccent
        // Same theme the surfaces will request, so the preview shows the
        // variant this operator is actually looking at.
        ? "/api/v1/server-settings/branding/logo-accent.png?theme=" +
          PolarisBrandLogo.currentTheme() + "&t=" + Date.now()
        : _brandingData.logoUrl)
    : PolarisBrandLogo.ASSETS.sidebar[PolarisBrandLogo.currentTheme()];
  // Pre-feature payloads carry no temperatureUnit — treat anything but "f" as °C,
  // matching normalizeTemperatureUnit server-side.
  var tempUnit = _brandingData.temperatureUnit === "f" ? "f" : "c";

  container.innerHTML =
    '<div class="settings-cards-row">' +
    '<div class="settings-card">' +
      '<h4>Application Name</h4>' +
      '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin-bottom:1rem">' +
        'Change the name shown in browser tabs and PDF exports. ' +
        'On the login page and in the sidebar it is printed <strong>only beside a custom logo</strong> — ' +
        'the Polaris logo already spells the name out, so it is not repeated underneath. ' +
        'Leave it blank if your own logo carries your wordmark.' +
      '</p>' +
      '<div class="form-group"><label>Application Name</label>' +
        '<input type="text" id="f-brand-appname" value="' + escapeHtml(_brandingData.appName || "") + '" placeholder="e.g. Polaris">' +
      '</div>' +
      '<div class="form-group"><label>Subtitle</label>' +
        '<input type="text" id="f-brand-subtitle" value="' + escapeHtml(_brandingData.subtitle || "") + '" placeholder="e.g. Network Management Tool">' +
        '<p class="hint">Shown beneath the application name on the sidebar and login page.</p>' +
      '</div>' +
      '<button class="btn btn-primary" id="btn-brand-save">Save</button>' +
    '</div>' +
    '<div class="settings-card">' +
      '<h4>Logo</h4>' +
      '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin-bottom:1rem">' +
        'Upload a custom logo to replace the Polaris one. Recommended size: 280\u00d7280px or larger. Supported formats: PNG, JPEG, WebP. ' +
        'Wherever your logo is switched off below, Polaris shows its own mark in the version that suits the current theme.' +
      '</p>' +
      '<div style="display:flex;align-items:flex-start;gap:1.5rem;flex-wrap:wrap">' +
        '<div style="flex-shrink:0">' +
          '<div class="logo-preview-box">' +
            '<img id="logo-preview" src="' + escapeHtml(previewSrc) + '" alt="Current logo">' +
          '</div>' +
          '<p style="font-size:0.78rem;color:var(--color-text-tertiary);margin-top:0.5rem;text-align:center">' +
            (isCustomLogo ? 'Custom logo' : 'Polaris logo') +
          '</p>' +
        '</div>' +
        '<div style="flex:1;min-width:200px">' +
          '<div class="upload-area" id="logo-upload-area">' +
            '<input type="file" id="logo-file-input" accept="image/png,image/jpeg,image/webp">' +
            '<strong style="color:var(--color-text-primary)">Upload New Logo</strong>' +
            '<p>Click to select an image file</p>' +
          '</div>' +
          (isCustomLogo
            ? '<button class="btn btn-secondary" id="btn-logo-reset" style="margin-top:0.75rem">Reset to Default</button>'
            : '') +
        '</div>' +
      '</div>' +
      // Placement + accent. Shown always so the options are discoverable, but
      // inert without a custom logo \u2014 they only choose where YOUR logo goes.
      '<div style="margin-top:1.25rem;border-top:1px solid var(--color-border);padding-top:1rem' +
        (isCustomLogo ? '' : ';opacity:0.55') + '">' +
        '<label style="display:flex;align-items:flex-start;gap:0.5rem;margin-bottom:0.6rem">' +
          '<input type="checkbox" id="f-logo-on-login"' + (logoOnLogin ? ' checked' : '') + (isCustomLogo ? '' : ' disabled') + ' style="margin-top:0.2rem">' +
          '<span><strong>Show my logo on the login page</strong>' +
            '<span style="display:block;font-size:0.78rem;color:var(--color-text-tertiary)">Off: the Polaris wordmark is shown there instead.</span>' +
          '</span>' +
        '</label>' +
        '<label style="display:flex;align-items:flex-start;gap:0.5rem;margin-bottom:0.6rem">' +
          '<input type="checkbox" id="f-logo-on-sidebar"' + (logoOnSidebar ? ' checked' : '') + (isCustomLogo ? '' : ' disabled') + ' style="margin-top:0.2rem">' +
          '<span><strong>Show my logo in the top-left corner after login</strong>' +
            '<span style="display:block;font-size:0.78rem;color:var(--color-text-tertiary)">Off: the Polaris mark is shown in the sidebar instead.</span>' +
          '</span>' +
        '</label>' +
        '<label style="display:flex;align-items:flex-start;gap:0.5rem">' +
          '<input type="checkbox" id="f-logo-accent"' + (logoAccent ? ' checked' : '') + (isCustomLogo ? '' : ' disabled') + ' style="margin-top:0.2rem">' +
          '<span><strong>Accent my logo with the Polaris symbol</strong>' +
            '<span style="display:block;font-size:0.78rem;color:var(--color-text-tertiary)">Overlays the Polaris star on the bottom-right corner of your logo, at about 50% of its size.</span>' +
          '</span>' +
        '</label>' +
        '<button class="btn btn-primary" id="btn-logo-placement-save" style="margin-top:0.9rem"' + (isCustomLogo ? '' : ' disabled') + '>Save</button>' +
      '</div>' +
    '</div>' +
    '<div class="settings-card">' +
      '<h4>Display Units</h4>' +
      '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin-bottom:1rem">' +
        'Hardware-sensor temperatures are always collected, stored, and alerted on in Celsius. ' +
        'This changes only how they are <strong>displayed</strong> — the asset Hardware Sensors table and ' +
        'sensor charts, the mobile app, the Highest Temperature widget, and the Dash wallboard. ' +
        'Automation thresholds are unaffected and stay in °C.' +
      '</p>' +
      '<div class="form-group"><label>Temperature</label>' +
        '<select id="f-brand-tempunit">' +
          '<option value="c"' + (tempUnit === "c" ? ' selected' : '') + '>Celsius (°C)</option>' +
          '<option value="f"' + (tempUnit === "f" ? ' selected' : '') + '>Fahrenheit (°F)</option>' +
        '</select>' +
        '<p class="hint">Applies to every operator and to the unauthenticated wallboard.</p>' +
      '</div>' +
      '<button class="btn btn-primary" id="btn-tempunit-save">Save</button>' +
    '</div>' +
    '<div class="settings-card" id="default-theme-card">' + _defaultThemeCardInnerHtml() + '</div>' +
    _rebootSettingsCardHtml(_rebootSettingsData) +
    _satelliteSettingsCardHtml(_satelliteSettingsData) +
    '</div>';
  _wireDefaultThemeCard();

  // Wire save buttons — every card PUTs the whole branding payload, so any one
  // of them persists whatever the operator changed on this tab.
  document.getElementById("btn-brand-save").addEventListener("click", function () { saveBranding(false); });
  document.getElementById("btn-tempunit-save").addEventListener("click", function () { saveBranding(false); });
  var placementBtn = document.getElementById("btn-logo-placement-save");
  // Re-render after this one: the preview swaps to (or away from) the
  // server-composited accent version.
  if (placementBtn) placementBtn.addEventListener("click", function () { saveBranding(true); });
  var rebootBtn = document.getElementById("btn-reboot-settings-save");
  if (rebootBtn) rebootBtn.addEventListener("click", saveRebootSettings);
  var satSave = document.getElementById("btn-satellite-save");
  if (satSave) satSave.addEventListener("click", function () { saveSatelliteSettings(false); });
  var satTest = document.getElementById("btn-satellite-test");
  if (satTest) satTest.addEventListener("click", function () { saveSatelliteSettings(true); });
  var satClear = document.getElementById("btn-satellite-clear-key");
  if (satClear) satClear.addEventListener("click", function () {
    _satelliteClearKey = true;
    var f = document.getElementById("f-sat-key");
    if (f) { f.value = ""; f.placeholder = "Removed when you save"; }
    satClear.disabled = true;
  });

  // Wire logo upload
  wireUploadArea("logo-upload-area", "logo-file-input", uploadLogo);

  // Wire reset button
  var resetBtn = document.getElementById("btn-logo-reset");
  if (resetBtn) {
    resetBtn.addEventListener("click", resetLogo);
  }
}

/**
 * The Default theme card (business rule 216): the theme an account paints
 * with until it chooses one in the account menu's Themes dialog — new users,
 * and anyone who never saved a theme. Default may also "follow the device"
 * (dark or light by the OS). Reset clears the default, which puts those
 * accounts back on each browser's own time-of-day theme. Redraws only its own
 * card, so a half-edited card elsewhere on the tab is left alone.
 */
function _defaultThemeCardInnerHtml() {
  if (!_defaultThemeData) {
    return '<h4>Default Theme</h4><p class="empty-state">Could not load the default theme.</p>';
  }
  var d = _defaultThemeDraft;
  var set = d ? d.set : null;
  var btn = function (attr, id, label, on) {
    return '<button type="button" class="btn ' + (on ? "btn-primary" : "btn-secondary") + '" ' + attr + '="' + id +
      '" aria-pressed="' + (on ? "true" : "false") + '">' + label + '</button>';
  };
  var opt = function (value, label, on) {
    return '<option value="' + value + '"' + (on ? " selected" : "") + '>' + label + '</option>';
  };
  var html = '<h4>Default Theme</h4>' +
    '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin-bottom:1rem">' +
      'What a new user sees, and anyone who has never saved a theme of their own. ' +
      'A user\'s own choice in Themes (the account menu) always wins.' +
    '</p>' +
    '<div class="form-group"><label>Theme set</label><div class="theme-pick-row">' +
      btn("data-dt-set", "default", "Default", set === "default") +
      btn("data-dt-set", "erdtree", "Erdtree", set === "erdtree") +
      btn("data-dt-set", "custom", "Custom", set === "custom") +
    '</div>' +
    (set ? '' : '<p class="hint">No default: each browser keeps its own time-of-day theme.</p>') +
    '</div>';
  if (set === "default") {
    html += '<div class="form-group"><label for="f-dt-variant">Appearance</label><select id="f-dt-variant">' +
      opt("dark", "Dark", d.variant === "dark") + opt("light", "Light", d.variant === "light") +
      opt("auto", "Follow the device (dark or light)", d.variant === "auto") + '</select></div>';
  } else if (set === "erdtree") {
    html += '<div class="form-group"><label for="f-dt-hour">Starting hour</label><select id="f-dt-hour">' +
      opt("nightfall", "Nightfall", d.hour === "nightfall") + opt("morning", "Morning", d.hour === "morning") +
      opt("noon", "Noon", d.hour === "noon") + '</select>' +
      '<p class="hint">Users can still step through the day with the band; their pick is remembered on their account.</p></div>';
  } else if (set === "custom") {
    html += '<div class="form-group"><label for="f-dt-base">Base</label><select id="f-dt-base">' +
      opt("dark", "Dark", d.base === "dark") + opt("light", "Light", d.base === "light") + '</select>' +
      '<p class="hint">Switching base resets the five colours.</p></div>';
    var names = { "bg-secondary": "Page ground", "bg-tertiary": "Chrome", "bg-primary": "Panels", "surface": "Raised", "bg-elevated": "Elevated" };
    for (var i = 0; i < THEME_CUSTOM_KEYS.length; i++) {
      var k = THEME_CUSTOM_KEYS[i];
      html += '<div class="theme-ground-row">' +
        '<input type="color" id="f-dt-' + k + '" data-dt-ground="' + k + '" value="' + escapeHtml(d.colors[k]) + '">' +
        '<label for="f-dt-' + k + '" class="theme-ground-text"><span class="theme-ground-label">' + names[k] + '</span></label>' +
        '<code class="theme-ground-hex" data-dt-hex="' + k + '">' + escapeHtml(d.colors[k]) + '</code></div>';
    }
  }
  html += '<div style="display:flex;justify-content:flex-end;gap:8px;margin-top:0.9rem">' +
    '<button type="button" class="btn btn-secondary" id="btn-dt-reset" title="No server default">Reset</button>' +
    '<button type="button" class="btn btn-primary" id="btn-dt-save">Save</button></div>';
  return html;
}

function _redrawDefaultThemeCard() {
  var card = document.getElementById("default-theme-card");
  if (!card) return;
  card.innerHTML = _defaultThemeCardInnerHtml();
  _wireDefaultThemeCard();
}

function _wireDefaultThemeCard() {
  var card = document.getElementById("default-theme-card");
  if (!card || !_defaultThemeData) return;
  var d = _defaultThemeDraft;
  card.querySelectorAll("[data-dt-set]").forEach(function (b) {
    b.addEventListener("click", function () {
      var set = b.getAttribute("data-dt-set");
      if (d && d.set === set) return;
      if (set === "default") _defaultThemeDraft = { set: "default", variant: "dark" };
      else if (set === "erdtree") _defaultThemeDraft = { set: "erdtree", hour: "nightfall" };
      else _defaultThemeDraft = { set: "custom", base: "dark", colors: Object.assign({}, THEME_PLAIN_GROUNDS.dark) };
      _redrawDefaultThemeCard();
    });
  });
  var variant = document.getElementById("f-dt-variant");
  if (variant) variant.addEventListener("change", function () { d.variant = variant.value; });
  var hour = document.getElementById("f-dt-hour");
  if (hour) hour.addEventListener("change", function () { d.hour = hour.value; });
  var base = document.getElementById("f-dt-base");
  if (base) base.addEventListener("change", function () {
    d.base = base.value;
    d.colors = Object.assign({}, THEME_PLAIN_GROUNDS[d.base]);
    _redrawDefaultThemeCard();
  });
  card.querySelectorAll("[data-dt-ground]").forEach(function (inp) {
    inp.addEventListener("input", function () {
      var k = inp.getAttribute("data-dt-ground");
      d.colors[k] = String(inp.value).toLowerCase();
      var hex = card.querySelector('[data-dt-hex="' + k + '"]');
      if (hex) hex.textContent = d.colors[k];
    });
  });
  document.getElementById("btn-dt-reset").addEventListener("click", function () {
    _defaultThemeDraft = null;
    _redrawDefaultThemeCard();
  });
  document.getElementById("btn-dt-save").addEventListener("click", async function () {
    var btn = this;
    btn.disabled = true;
    try {
      var res = await api.serverSettings.defaultThemePut(_defaultThemeDraft);
      _defaultThemeData = { theme: res.theme || null };
      _defaultThemeDraft = _defaultThemeData.theme ? JSON.parse(JSON.stringify(_defaultThemeData.theme)) : null;
      showToast(_defaultThemeDraft ? "Default theme saved" : "Default theme cleared", "success");
      _redrawDefaultThemeCard();
    } catch (err) {
      btn.disabled = false;
      showToast(err.message || "Couldn't save the default theme", "error");
    }
  });
}

/**
 * The Reboots card (business rule 115(d)): whether every reboot — now or
 * booked, from the desktop, the phone or the API — must say why. Pure.
 */
function _rebootSettingsCardHtml(s) {
  if (!s) {
    return '<div class="settings-card"><h4>Reboots</h4><p class="empty-state">Could not load the reboot settings.</p></div>';
  }
  return '<div class="settings-card">' +
    '<h4>Reboots</h4>' +
    '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin-bottom:1rem">' +
      'The Reboot dialog always offers a <strong>Reason</strong> field. It is recorded on the device’s Events, ' +
      'shown in its reboot history, and printed in the results email of a scheduled reboot.' +
    '</p>' +
    '<label style="display:flex;align-items:flex-start;gap:0.5rem">' +
      '<input type="checkbox" id="f-reboot-require-note"' + (s.requireNote ? ' checked' : '') + ' style="margin-top:0.2rem">' +
      '<span><strong>Require a reason for every reboot</strong>' +
        '<span style="display:block;font-size:0.78rem;color:var(--color-text-tertiary)">' +
          'A reboot or a scheduled reboot without one is refused — in the dialog, on the phone and over the API. ' +
          'Reboots an automation books give the automation’s name as their reason. Bookings made before this was turned on still run.' +
        '</span>' +
      '</span>' +
    '</label>' +
    '<button class="btn btn-primary" id="btn-reboot-settings-save" style="margin-top:0.9rem">Save</button>' +
  '</div>';
}

var _satelliteSettingsData = null;
var _satelliteClearKey = false;

/**
 * The Satellite imagery card: the optional satellite basemap of the Device
 * Map's Topology views (satelliteTileService). Polaris fetches the tiles from
 * the provider and passes them on, so the key never reaches a browser. Pure.
 */
function _satelliteSettingsCardHtml(s) {
  if (!s) {
    return '<div class="settings-card"><h4>Satellite imagery</h4><p class="empty-state">Could not load the satellite imagery settings.</p></div>';
  }
  _satelliteClearKey = false;
  return '<div class="settings-card">' +
    '<h4>Satellite imagery</h4>' +
    '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin-bottom:1rem">' +
      'Adds a <strong>Map | Satellite</strong> switch to the Device Map’s Topology views. OpenStreetMap has no aerial ' +
      'imagery, so it comes from a provider you choose, under that provider’s terms and your own licence or API key. ' +
      'Polaris fetches the tiles and passes them on: the key never reaches a browser.' +
    '</p>' +
    // Business rule 183: an ArcGIS integration's basemap, while on, wins.
    (s.overriddenBy
      ? calloutHTML("note", "ArcGIS imagery is in use",
          'The ArcGIS integration <strong>' + escapeHtml(s.overriddenBy) + '</strong> supplies the satellite imagery while its basemap is on, so these settings are not used. ' +
          'They apply again if that basemap is turned off (Integrations → ' + escapeHtml(s.overriddenBy) + ' → Edit → Basemap).')
      : '') +
    '<div class="form-group"><label for="f-sat-url">Tile URL</label>' +
      '<input id="f-sat-url" type="text" maxlength="500" spellcheck="false" value="' + escapeHtml(s.urlTemplate || "") + '" placeholder="https://…/{z}/{y}/{x}?token={key}">' +
      '<p class="hint">An https address with <code>{z}</code>, <code>{x}</code> and <code>{y}</code>, in the order your provider uses. ' +
      'Write <code>{key}</code> where the API key goes rather than pasting the key into the URL. ' +
      'Satellite imagery is offered while a tile URL is saved; clear it and save to turn it off.</p></div>' +
    '<div class="form-group"><label for="f-sat-key">API key</label>' +
      '<div style="display:flex;gap:0.5rem">' +
        '<input id="f-sat-key" type="password" autocomplete="new-password" maxlength="2000" style="flex:1" placeholder="' + (s.apiTokenSet ? "Saved — leave blank to keep it" : "Optional") + '">' +
        (s.apiTokenSet ? '<button type="button" class="btn btn-secondary" id="btn-satellite-clear-key">Remove key</button>' : '') +
      '</div>' +
      '<p class="hint">Stored encrypted. Leave it blank for a provider that needs no key.</p></div>' +
    '<div class="form-group"><label for="f-sat-attr">Attribution</label>' +
      '<input id="f-sat-attr" type="text" maxlength="200" value="' + escapeHtml(s.attribution || "") + '" placeholder="Imagery © Esri, Maxar, Earthstar Geographics">' +
      '<p class="hint">The credit your provider’s terms require. It is shown in the corner of the map.</p></div>' +
    '<div class="form-group"><label for="f-sat-zoom">Deepest zoom</label>' +
      '<input id="f-sat-zoom" type="number" min="1" max="22" value="' + (s.maxNativeZoom || 19) + '" style="width:6rem">' +
      '<p class="hint">The most detailed zoom level your provider serves. Polaris enlarges its tiles beyond that.</p></div>' +
    '<div style="display:flex;gap:0.5rem;margin-top:0.4rem">' +
      '<button class="btn btn-secondary" id="btn-satellite-test">Test</button>' +
      '<button class="btn btn-primary" id="btn-satellite-save">Save</button>' +
    '</div>' +
    '<p style="margin:0.8rem 0 0;font-size:0.78rem;color:var(--color-text-tertiary)">Check with your IT team that the provider is approved and that the Polaris server may reach it.</p>' +
  '</div>';
}

function _satelliteFormValues() {
  var v = {
    urlTemplate: (document.getElementById("f-sat-url") || {}).value || "",
    attribution: (document.getElementById("f-sat-attr") || {}).value || "",
    maxNativeZoom: Number((document.getElementById("f-sat-zoom") || {}).value || 19),
  };
  var key = (document.getElementById("f-sat-key") || {}).value || "";
  // Blank keeps the stored key; Remove key sends "" to clear it.
  if (key) v.apiToken = key;
  else if (_satelliteClearKey) v.apiToken = "";
  return v;
}

async function saveSatelliteSettings(testOnly) {
  var btn = document.getElementById(testOnly ? "btn-satellite-test" : "btn-satellite-save");
  if (!btn) return;
  btn.disabled = true;
  try {
    if (testOnly) {
      var t = await api.serverSettings.satelliteTest(_satelliteFormValues());
      showToast("The provider returned a tile (" + t.contentType + ", " + Math.max(1, Math.round(t.bytes / 1024)) + " KB)");
    } else {
      var res = await api.serverSettings.satellitePut(_satelliteFormValues());
      _satelliteSettingsData = res.satellite;
      showToast(res.satellite.enabled ? "Satellite imagery is on — the Map | Satellite switch appears on Topology views" : "Satellite imagery is off");
      renderCustomizationTab();
    }
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function saveRebootSettings() {
  var btn = document.getElementById("btn-reboot-settings-save");
  var box = document.getElementById("f-reboot-require-note");
  if (!btn || !box) return;
  btn.disabled = true;
  try {
    var res = await api.serverSettings.rebootPut({ requireNote: box.checked });
    _rebootSettingsData = res.reboot;
    showToast(res.reboot.requireNote ? "A reason is now required for every reboot" : "The reboot reason is now optional");
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function saveBranding(rerender) {
  var btns = ["btn-brand-save", "btn-tempunit-save", "btn-logo-placement-save"]
    .map(function (id) { return document.getElementById(id); })
    .filter(Boolean);
  // Remember which were already disabled (the placement block is, without a
  // custom logo) so re-enabling can't hand out a control the card had greyed.
  var wasDisabled = btns.map(function (b) { return b.disabled; });
  btns.forEach(function (b) { b.disabled = true; });
  try {
    var unitEl = document.getElementById("f-brand-tempunit");
    var loginEl = document.getElementById("f-logo-on-login");
    var sidebarEl = document.getElementById("f-logo-on-sidebar");
    var accentEl = document.getElementById("f-logo-accent");
    var data = {
      appName: document.getElementById("f-brand-appname").value.trim(),
      subtitle: document.getElementById("f-brand-subtitle").value.trim(),
      temperatureUnit: unitEl ? unitEl.value : undefined,
    };
    // Omitted rather than sent as undefined-ish: the PUT falls back to the
    // stored value per field, so a card that didn't render these can't clear them.
    if (loginEl)   data.logoOnLogin   = loginEl.checked;
    if (sidebarEl) data.logoOnSidebar = sidebarEl.checked;
    if (accentEl)  data.logoAccent    = accentEl.checked;
    _brandingData = await api.serverSettings.updateBranding(data);
    applyBranding(_brandingData);
    // Same URL, new bytes when the accent flipped — force the live sidebar to
    // re-fetch so the operator sees the change without a reload.
    PolarisBrandLogo.applyTo(document.querySelector(".sidebar-logo"), _brandingData, "sidebar", { bust: true });
    showToast("Branding saved");
    if (rerender) renderCustomizationTab();
  } catch (err) {
    showToast(err.message, "error");
  } finally {
    btns.forEach(function (b, i) { b.disabled = wasDisabled[i]; });
  }
}

async function uploadLogo(files) {
  if (!files || files.length === 0) return;
  var file = files[0];
  if (!file.type.startsWith("image/")) {
    showToast("Please select an image file", "error");
    return;
  }
  try {
    _brandingData = await api.serverSettings.uploadLogo(file);
    applyBranding(_brandingData);
    // The upload route reuses one filename, so the sidebar's <img> URL didn't
    // change even though the image did — force it to re-fetch.
    PolarisBrandLogo.applyTo(document.querySelector(".sidebar-logo"), _brandingData, "sidebar", { bust: true });
    renderCustomizationTab();
    showToast("Logo uploaded");
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function resetLogo() {
  var ok = await showConfirm("Reset to the default logo?");
  if (!ok) return;
  try {
    _brandingData = await api.serverSettings.deleteLogo();
    applyBranding(_brandingData);
    // The upload route reuses one filename, so the sidebar's <img> URL didn't
    // change even though the image did — force it to re-fetch.
    PolarisBrandLogo.applyTo(document.querySelector(".sidebar-logo"), _brandingData, "sidebar", { bust: true });
    renderCustomizationTab();
    showToast("Logo reset to default");
  } catch (err) {
    showToast(err.message, "error");
  }
}

