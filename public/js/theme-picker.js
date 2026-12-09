/**
 * public/js/theme-picker.js — the Themes dialog (business rule 216).
 *
 * Opened from the account menu's Themes row and from the sidebar banner
 * ("Dark Theme" / "Light Theme" / "Custom Theme"). Fetched on first use by
 * app.js → openThemesDialog, so it costs nothing on a page that never opens it.
 *
 * Three sets: Default (plain Dark / Light), Erdtree (the time-of-day themes
 * with the band) and Custom (a Dark or Light base with its five grounds
 * replaced). EVERY pick paints the page at once (theme-core.js →
 * applyThemePref, which neither remembers nor saves); Save stores it on the
 * account (PUT /me/theme) and in this browser; Cancel, ×, Escape and a click
 * off the dialog put back the theme that was showing when it opened. Built on
 * buildOverlay rather than openModal because that is the dialog whose close
 * paths all report back (onClose) — openModal's ×, Escape and backdrop close
 * it without telling anyone, and a preview left on the page is the one thing
 * this dialog must never do.
 */
(function () {
  var SETS = [
    { id: "default", label: "Default", desc: "Plain Dark or Light." },
    { id: "erdtree", label: "Erdtree", desc: "Morning, Noon and Nightfall, with the moving band." },
    { id: "custom",  label: "Custom",  desc: "Your own five background colours." },
  ];
  var GROUNDS = [
    { key: "bg-secondary", label: "Page ground", use: "Behind everything, sticky headers" },
    { key: "bg-tertiary",  label: "Chrome",      use: "Sidebar, table headers, dialog header" },
    { key: "bg-primary",   label: "Panels",      use: "Cards, tables, secondary buttons" },
    { key: "surface",      label: "Raised",      use: "Menus, tooltips, active tab" },
    { key: "bg-elevated",  label: "Elevated",    use: "Popovers, row hover" },
  ];
  var HOURS = [
    { id: "morning", label: "Morning" },
    { id: "noon", label: "Noon" },
    { id: "nightfall", label: "Nightfall" },
  ];

  function esc(s) { return typeof escapeHtml === "function" ? escapeHtml(String(s)) : String(s); }

  function currentFamily() { return isLightTheme() ? "light" : "dark"; }

  function copyColors(c) {
    var out = {};
    for (var i = 0; i < GROUNDS.length; i++) out[GROUNDS[i].key] = c[GROUNDS[i].key];
    if (c.text) out.text = c.text;
    return out;
  }

  // Below this contrast against the Panels colour, a chosen text colour gets a
  // warning (WCAG AA for body text).
  var MIN_TEXT_CONTRAST = 4.5;

  function textWarning(d) {
    var ratio = themeContrast(themeTextFor(d), d.colors["bg-primary"]);
    return ratio < MIN_TEXT_CONTRAST
      ? "Hard to read on the Panels colour (contrast " + ratio.toFixed(1) + ":1). Pick a lighter or darker text, or tick Automatic."
      : "";
  }

  function textRowHTML(d) {
    var auto = !d.colors.text, text = themeTextFor(d), warn = auto ? "" : textWarning(d);
    return '<div class="theme-ground-row">' +
        '<input type="color" id="theme-text" data-theme-text value="' + esc(text) + '">' +
        '<label for="theme-text" class="theme-ground-text"><span class="theme-ground-label">Text</span>' +
        '<span class="hint" data-theme-text-hint>' + (auto ? "Automatic: light on dark panels, dark on light ones" : "Your own colour") + '</span></label>' +
        '<code class="theme-ground-hex" data-theme-hex="text">' + esc(text) + '</code></div>' +
      '<label class="theme-text-auto"><input type="checkbox" data-theme-text-auto' + (auto ? " checked" : "") + '> Automatic</label>' +
      '<div class="hint theme-text-warn" data-theme-text-warn' + (warn ? "" : " hidden") + '>' + esc(warn) + '</div>';
  }

  /** A complete draft for `set`, carrying over what the current one says. */
  function draftFor(set, from) {
    if (set === "default") {
      return { set: "default", variant: from && from.set === "default" && from.variant !== "auto" ? from.variant : currentFamily() };
    }
    if (set === "erdtree") {
      var hour = from && from.set === "erdtree" ? from.hour : null;
      if (!hour) { try { hour = localStorage.getItem("polaris-theme"); } catch (e) {} }
      if (!_themeExists(hour)) hour = "nightfall";
      return { set: "erdtree", hour: hour };
    }
    if (from && from.set === "custom") return { set: "custom", base: from.base, colors: copyColors(from.colors) };
    var base = currentFamily();
    return { set: "custom", base: base, colors: copyColors(THEME_PLAIN_GROUNDS[base]) };
  }

  function pickButtons(items, selected, attr) {
    return items.map(function (it) {
      return '<button type="button" class="btn ' + (it.id === selected ? "btn-primary" : "btn-secondary") +
        '" ' + attr + '="' + esc(it.id) + '" aria-pressed="' + (it.id === selected ? "true" : "false") + '">' +
        esc(it.label) + '</button>';
    }).join("");
  }

  function bodyHTML(d) {
    var html = '<p class="hint theme-picker-intro">Changes show on the page as you pick them. Save keeps them on your account, so the phone app uses them too. Cancel puts back the theme you had.</p>';
    html += '<div class="theme-set-grid" role="radiogroup" aria-label="Theme set">';
    for (var i = 0; i < SETS.length; i++) {
      var s = SETS[i], on = d.set === s.id;
      html += '<button type="button" role="radio" class="theme-set-card' + (on ? " is-selected" : "") +
        '" aria-checked="' + (on ? "true" : "false") + '" data-theme-set-pick="' + s.id + '">' +
        '<span class="theme-set-card-label">' + esc(s.label) + '</span>' +
        '<span class="theme-set-card-desc">' + esc(s.desc) + '</span></button>';
    }
    html += '</div>';

    if (d.set === "default") {
      html += '<div class="form-group"><label>Appearance</label><div class="theme-pick-row">' +
        pickButtons([{ id: "dark", label: "Dark" }, { id: "light", label: "Light" }], d.variant, "data-theme-variant") +
        '</div><div class="hint">Flat colours, no moving highlights. The sidebar shows "' +
        (d.variant === "light" ? "Light Theme" : "Dark Theme") + '".</div></div>';
    } else if (d.set === "erdtree") {
      html += '<div class="form-group"><label>Time of day</label><div class="theme-pick-row">' +
        pickButtons(HOURS, d.hour, "data-theme-hour") +
        '</div><div class="hint">The sidebar keeps the moving time-of-day band, and clicking it still steps through the day.</div></div>';
    } else {
      html += '<div class="form-group"><label>Base</label><div class="theme-pick-row">' +
        pickButtons([{ id: "dark", label: "Dark" }, { id: "light", label: "Light" }], d.base, "data-theme-base") +
        '</div><div class="hint">Borders, accent and status colours come from the base. Switching base resets the colours below.</div></div>';
      for (var g = 0; g < GROUNDS.length; g++) {
        var gr = GROUNDS[g], id = "theme-ground-" + gr.key;
        html += '<div class="theme-ground-row">' +
          '<input type="color" id="' + id + '" data-theme-ground="' + gr.key + '" value="' + esc(d.colors[gr.key]) + '">' +
          '<label for="' + id + '" class="theme-ground-text"><span class="theme-ground-label">' + esc(gr.label) +
          '</span><span class="hint">' + esc(gr.use) + '</span></label>' +
          '<code class="theme-ground-hex" data-theme-hex="' + gr.key + '">' + esc(d.colors[gr.key]) + '</code></div>';
      }
      html += '<div data-theme-text-row>' + textRowHTML(d) + '</div>';
      html += '<button type="button" class="btn btn-secondary btn-sm" data-theme-reset>Reset to base</button>';
    }
    return html;
  }

  var _open = null;

  function open() {
    if (_open) return;
    // What was showing when the dialog opened — what every way out but Save
    // puts back. The remembered preference, which /auth/me keeps current.
    var original = readThemePref();
    var draft = draftFor(themeSetOf(original), original || { set: "erdtree" });
    var saved = false;

    var footer = '<button type="button" class="btn btn-secondary" data-theme-cancel>Cancel</button>' +
      '<button type="button" class="btn btn-primary" data-theme-save>Save</button>';
    var o = buildOverlay(1000, "Themes", bodyHTML(draft), footer, function () {
      _open = null;
      if (!saved) applyThemePref(original);
    });
    _open = o;
    var body = o.dialog.querySelector(".modal-body");

    function paint() { applyThemePref(draft); }
    function redraw() {
      body.innerHTML = bodyHTML(draft);
      paint();
    }

    body.addEventListener("click", function (ev) {
      var t = ev.target && ev.target.closest ? ev.target.closest("button") : null;
      if (!t) return;
      if (t.hasAttribute("data-theme-set-pick")) {
        var set = t.getAttribute("data-theme-set-pick");
        if (set !== draft.set) { draft = draftFor(set, draft); redraw(); }
      } else if (t.hasAttribute("data-theme-variant")) {
        draft.variant = t.getAttribute("data-theme-variant"); redraw();
      } else if (t.hasAttribute("data-theme-hour")) {
        draft.hour = t.getAttribute("data-theme-hour"); redraw();
      } else if (t.hasAttribute("data-theme-base")) {
        var base = t.getAttribute("data-theme-base");
        if (base !== draft.base) { draft.base = base; draft.colors = copyColors(THEME_PLAIN_GROUNDS[base]); redraw(); }
      } else if (t.hasAttribute("data-theme-reset")) {
        draft.colors = copyColors(THEME_PLAIN_GROUNDS[draft.base]); redraw();
      }
    });
    // `input` fires as the picker is dragged: repaint the page live, but not
    // the dialog's own markup (that would close the native colour picker).
    // Brings the Text row up to date in place — never rebuilt, so a colour
    // picker open on it (or on a ground) stays open.
    function syncText(except) {
      if (draft.set !== "custom") return;
      var auto = !draft.colors.text, text = themeTextFor(draft), warn = auto ? "" : textWarning(draft);
      var input = body.querySelector("[data-theme-text]");
      if (input && input !== except) input.value = text;
      var hex = body.querySelector('[data-theme-hex="text"]');
      if (hex) hex.textContent = text;
      var hint = body.querySelector("[data-theme-text-hint]");
      if (hint) hint.textContent = auto ? "Automatic: light on dark panels, dark on light ones" : "Your own colour";
      var box = body.querySelector("[data-theme-text-auto]");
      if (box) box.checked = auto;
      var w = body.querySelector("[data-theme-text-warn]");
      if (w) { w.textContent = warn; w.hidden = !warn; }
    }

    body.addEventListener("input", function (ev) {
      var t = ev.target;
      if (!t || !t.getAttribute || draft.set !== "custom") return;
      if (t.hasAttribute("data-theme-text")) {
        // Picking a text colour is choosing one: Automatic turns off.
        draft.colors.text = String(t.value).toLowerCase();
        syncText(t);
        paint();
        return;
      }
      var key = t.getAttribute("data-theme-ground");
      if (!key) return;
      draft.colors[key] = String(t.value).toLowerCase();
      var hex = body.querySelector('[data-theme-hex="' + key + '"]');
      if (hex) hex.textContent = draft.colors[key];
      syncText(t); // an automatic text follows the Panels colour; a chosen one re-checks its contrast
      paint();
    });
    body.addEventListener("change", function (ev) {
      var t = ev.target;
      if (!t || !t.hasAttribute || !t.hasAttribute("data-theme-text-auto") || draft.set !== "custom") return;
      if (t.checked) delete draft.colors.text;
      else draft.colors.text = themeTextFor(draft);
      syncText();
      paint();
    });

    o.dialog.querySelector("[data-theme-cancel]").addEventListener("click", function () { o.close(); });
    var saveBtn = o.dialog.querySelector("[data-theme-save]");
    saveBtn.addEventListener("click", function () {
      saveBtn.disabled = true;
      api.theme.set(draft).then(function (res) {
        saved = true;
        applyThemePref(res && res.theme ? res.theme : draft, { persist: true });
        o.close();
        if (typeof showToast === "function") showToast("Theme saved", "success");
      }, function (err) {
        saveBtn.disabled = false;
        if (typeof showToast === "function") showToast((err && err.message) || "Couldn't save the theme", "error");
      });
    });
  }

  window.PolarisThemePicker = { open: open, _draftFor: draftFor, _bodyHTML: bodyHTML };
})();
