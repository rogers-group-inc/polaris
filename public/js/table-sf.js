/**
 * public/js/table-sf.js — Per-column sort + inline filter for data tables
 *
 * Usage:
 *   var sf = new TableSF("tbody-id", onChange);
 *   var processed = sf.apply(rawData);
 *
 * Mark sortable/filterable columns with data-sf-key and data-sf-type attributes:
 *   <th data-sf-key="name" data-sf-type="string">Name</th>
 *
 * Supported types: string (default), number, date, ip, array, natural
 *
 * natural -> a string sorted with its digit runs compared as numbers and its
 * whitespace ignored, so "port1", "port 2", "port10" sort in that order (a
 * plain string sort gives port1, port10, port11, port2). Filters as string.
 *
 * data-sf-nosort -> filterable but NOT sortable (no sort icon, header click
 * does nothing) - for a server-side column the API cannot order by.
 * Nested keys work:  data-sf-key="block.name"  or  data-sf-key="_count.subnets"
 *
 * Multi-select dropdown filter: add data-sf-options="value1|value2|value3" to
 * render a checkbox popover instead of a free-text input. Each option may use
 * "value=Label" form to override the displayed label (defaults to capitalized
 * value). Selected values are matched case-insensitively against the row's
 * value via exact equality, and the filter is stored as an array.
 *
 * Suggestion list on a text filter: sf.setColumnSuggestions(key, values | loader)
 * lists known values under the box on focus and narrows them as the operator
 * types; picking one fills the box. The filter itself stays free text.
 *
 * Pick filter: th data-sf-filter="pick" + sf.setColumnSuggestions(key, …)
 * turns the box into a button that opens a checkbox menu of those values
 * (search, Any / All, Clear / Cancel / OK) — see _wirePickFilter.
 */

// Shared debounce. Declared at the top of table-sf.js (loaded before every
// consumer in every HTML) so TableSF._wireTextFilter can reach it without
// requiring each host page to redeclare it locally. Also reachable by any
// page-level code via the same global hoist (e.g. blocks.js's tag filter).
function debounce(fn, ms) {
  var timer;
  return function () {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
}

function TableSF(tbodyId, onChange) {
  var tbody = document.getElementById(tbodyId);
  this._thead = tbody ? tbody.closest("table").querySelector("thead") : null;
  this._onChange = onChange;
  this._sortKey = null;
  this._sortDir = "asc";
  this._filters = {};
  if (this._thead) this._setup();
}

TableSF.prototype._setup = function () {
  var self = this;
  this._thead.querySelectorAll("th[data-sf-key]").forEach(function (th) {
    var key     = th.getAttribute("data-sf-key");
    var label   = th.textContent.trim();
    var optsRaw = th.getAttribute("data-sf-options");

    th.classList.add("sf-th");

    var noSort = th.hasAttribute("data-sf-nosort");
    var headerHtml =
      '<div class="sf-header">' +
        '<span class="sf-label">' + escapeHtml(label) + '</span>' +
        (noSort ? '' : '<span class="sf-sort-icon">⇅</span>') +
      '</div>';

    var typeAttr = th.getAttribute("data-sf-type") || "string";
    // data-sf-nofilter → sortable but NOT filterable: render the header + sort
    // icon only, and skip the filter-control wiring below. Sorting stays wired
    // (it hangs off .sf-header, independent of any filter control).
    var noFilter = th.hasAttribute("data-sf-nofilter");
    if (noFilter) {
      th.innerHTML = headerHtml;
    } else if (optsRaw != null) {
      // Empty data-sf-options="" marks the column as a dynamic multi-select;
      // setColumnOptions() will populate the checkbox list once data loads.
      var checks = optsRaw.trim()
        ? self._renderOptionList(self._parseOptions(optsRaw))
        : "";
      th.innerHTML = headerHtml +
        '<div class="sf-filter-multi">' +
          '<button type="button" class="sf-filter sf-multi-button" title="Filter by value">All</button>' +
          '<div class="sf-multi-popover" hidden>' + checks + '</div>' +
        '</div>';
    } else if (typeAttr === "date") {
      th.innerHTML = headerHtml +
        '<div class="sf-filter-date">' +
          '<button type="button" class="sf-filter sf-date-button" title="Filter by date range">Any date</button>' +
          '<div class="sf-multi-popover sf-date-popover" hidden>' +
            '<label class="sf-date-row"><span>From</span><input type="date" data-sf-date="from"></label>' +
            '<label class="sf-date-row"><span>To</span><input type="date" data-sf-date="to"></label>' +
            '<div class="sf-date-actions"><button type="button" class="sf-btn-clear">Clear</button></div>' +
          '</div>' +
        '</div>';
    } else if (th.getAttribute("data-sf-filter") === "pick") {
      th.innerHTML = headerHtml +
        '<div class="sf-filter-pick">' +
          '<button type="button" class="sf-filter sf-multi-button sf-pick-button" title="Pick values to filter by">All</button>' +
          '<div class="sf-multi-popover sf-pick-popover" role="dialog" hidden></div>' +
        '</div>';
    } else if (th.getAttribute("data-sf-filter") === "ipnet") {
      th.innerHTML = headerHtml +
        '<div class="sf-filter-ipnet">' +
          '<div class="sf-multi-popover sf-op-popover" hidden>' +
            '<div class="sf-op-row" data-op="in-networks">In network</div>' +
            '<div class="sf-op-row" data-op="empty">Is empty</div>' +
            '<div class="sf-op-row" data-op="notempty">Is not empty</div>' +
          '</div>' +
        '</div>';
    } else {
      th.innerHTML = headerHtml +
        '<div class="sf-filter-text">' +
          '<button type="button" class="sf-filter-op" title="Filter mode">▾</button>' +
          '<input class="sf-filter" type="text" placeholder="' + escapeHtml(th.getAttribute("data-sf-placeholder") || "filter…") + '"' +
            ' title="Type to filter. Prefix with ! to exclude rows (e.g. !foo).">' +
          '<div class="sf-multi-popover sf-op-popover" hidden>' +
            '<div class="sf-op-row" data-op="contains">Contains text</div>' +
            '<div class="sf-op-row" data-op="not-contains">Does not contain</div>' +
            '<div class="sf-op-row" data-op="empty">Is empty</div>' +
            '<div class="sf-op-row" data-op="notempty">Is not empty</div>' +
          '</div>' +
        '</div>';
    }

    th.querySelector(".sf-header").addEventListener("click", function () {
      if (noSort) return;
      if (self._sortKey === key) {
        self._sortDir = self._sortDir === "asc" ? "desc" : "asc";
      } else {
        self._sortKey = key;
        self._sortDir = "asc";
      }
      self._updateIcons();
      self._onChange();
    });

    if (noFilter) {
      // Sort-only column — no filter control to wire.
    } else if (optsRaw != null) {
      var wrap = th.querySelector(".sf-filter-multi");
      var btn  = wrap.querySelector(".sf-multi-button");
      var pop  = wrap.querySelector(".sf-multi-popover");

      wrap.addEventListener("click", function (e) { e.stopPropagation(); });
      btn.addEventListener("click", function (e) {
        e.stopPropagation();
        var willOpen = pop.hasAttribute("hidden");
        document.querySelectorAll(".sf-multi-popover").forEach(function (p) {
          p.setAttribute("hidden", "");
        });
        if (willOpen) {
          pop.removeAttribute("hidden");
          self._positionPopover(btn, pop);
        }
      });
      pop.addEventListener("change", function () {
        var selected = Array.prototype.slice.call(
          pop.querySelectorAll('input[type="checkbox"]:checked')
        ).map(function (cb) { return cb.value; });
        // Every option ticked is labelled "All", so it is stored as no filter
        // too — otherwise the header reads "All" while a filter is live (and
        // a row whose value is not among the options would still drop out).
        var total = pop.querySelectorAll('input[type="checkbox"]').length;
        if (selected.length && selected.length < total) self._filters[key] = selected;
        else                                             delete self._filters[key];
        self._updateMultiButtonLabel(th);
        self._onChange();
      });
    } else if (typeAttr === "date") {
      self._wireDateFilter(th, key);
    } else if (th.querySelector(".sf-filter-pick")) {
      self._wirePickFilter(th, key);
    } else if (th.querySelector(".sf-filter-ipnet")) {
      self._wireIpNetFilter(th, key);
    } else {
      self._wireTextFilter(th, key);
    }
  });

  TableSF._wireDocClose();
};

// Document-wide "close every open popover" wiring, installed once per page.
// Popovers are position:fixed, so an ancestor scroll or a resize would leave
// them floating away from their button — hence the capture-phase scroll close.
// But a popover has its own overflow-y (max-height), and its INTERNAL scroll
// must not close it: wheel/scrollbar events whose target is inside a popover
// are ignored, and a scrollbar drag that starts inside one is ignored on the
// resulting click too (the mouseup lands outside, so the click targets a
// common ancestor and would otherwise dismiss the popover mid-drag).
TableSF._wireDocClose = function () {
  if (TableSF._docWired) return;
  TableSF._docWired = true;

  var inPopover = function (node) {
    return !!(node && node.closest && node.closest(".sf-multi-popover"));
  };
  var closeAll = function () {
    document.querySelectorAll(".sf-multi-popover").forEach(function (p) {
      p.setAttribute("hidden", "");
    });
  };
  var pressInPopover = false;

  document.addEventListener("mousedown", function (e) {
    pressInPopover = inPopover(e.target);
  }, true);
  document.addEventListener("click", function (e) {
    var skip = pressInPopover || inPopover(e.target);
    pressInPopover = false;
    if (!skip) closeAll();
  });
  // Only a scroll that MOVED the popover's button is a reason to close it (the
  // showRowMenu precedent in app.js): the dashboard's NOC auto-scroll creeps
  // every overflowing widget body by a pixel every 80ms, and closing on those
  // made a filter dropdown in the asset-details slide-over vanish the instant
  // it opened while a dashboard sat behind the panel. A scroll in a container
  // that doesn't hold the button leaves the popover correctly placed.
  window.addEventListener("scroll", function (e) {
    var t = e && e.target;
    if (inPopover(t)) return;
    // Document-level scroll (target is the Document node) moves everything.
    var docLevel = !t || t.nodeType === 9 || typeof t.contains !== "function";
    document.querySelectorAll(".sf-multi-popover").forEach(function (p) {
      if (p.hasAttribute("hidden")) return;
      if (docLevel || t.contains(TableSF._popoverAnchor(p))) p.setAttribute("hidden", "");
    });
  }, true);
  window.addEventListener("resize", closeAll);
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape") closeAll();
  });
};

TableSF.prototype._wireTextFilter = function (th, key) {
  var self = this;
  var wrap = th.querySelector(".sf-filter-text");
  var opBtn = wrap.querySelector(".sf-filter-op");
  var inp   = wrap.querySelector(".sf-filter");
  var pop   = wrap.querySelector(".sf-op-popover");

  wrap.addEventListener("click", function (e) { e.stopPropagation(); });
  inp.addEventListener("click", function (e) { e.stopPropagation(); });

  function commitText() {
    var v = inp.value.trim();
    var raw = self._filters[key];
    var op = "contains";
    if (raw && typeof raw === "object" && raw.op === "not-contains") op = "not-contains";
    if (op === "contains") {
      if (v && v !== "!") self._filters[key] = v;
      else                delete self._filters[key];
    } else {
      if (v) self._filters[key] = { op: "not-contains", q: v };
      else   delete self._filters[key];
    }
    self._updateTextOpUI(th, key);
    self._onChange();
  }
  inp.addEventListener("input", debounce(commitText, 200));
  self._wireTextSuggest(th, key, inp, commitText);

  opBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    var willOpen = pop.hasAttribute("hidden");
    document.querySelectorAll(".sf-multi-popover").forEach(function (p) { p.setAttribute("hidden", ""); });
    if (willOpen) {
      pop.removeAttribute("hidden");
      self._positionPopover(opBtn, pop);
    }
  });
  pop.addEventListener("click", function (e) {
    var row = e.target.closest(".sf-op-row");
    if (!row) return;
    var op = row.getAttribute("data-op");
    pop.setAttribute("hidden", "");
    if (op === "empty" || op === "notempty") {
      self._filters[key] = { op: op };
    } else if (op === "not-contains") {
      var v = inp.value.trim();
      if (v) self._filters[key] = { op: "not-contains", q: v };
      else   delete self._filters[key];
    } else {
      // contains (default) — drop any prior object form, leave plain text input
      var v2 = inp.value.trim();
      if (v2) self._filters[key] = v2;
      else    delete self._filters[key];
    }
    self._updateTextOpUI(th, key);
    self._onChange();
  });
};

// Pick filter (th data-sf-filter="pick") — the Assets page's Tags column. The
// box is a button; clicking it opens a menu listing every known value (from
// setColumnSuggestions, so the same loader + staleness as a suggestion list)
// as checkboxes, with a search box, an Any / All match switch, an optional
// "(No <thing>)" row (th data-sf-pick-none="(No tags)" — any-mode only), and
// Clear / Cancel / OK. Ticks are a DRAFT: nothing filters until OK, and
// Cancel, Escape or a click outside throw the draft away. The button reads
// "All", the single value, or "N selected".
//
// Stored as { op: "pick", mode: "any" | "all", values: [...], none: bool }.
// A preset saved while the column was a text filter (a string, or a
// not-contains / empty / notempty object) is KEPT and still applied — the
// button describes it — until the operator presses OK on a new pick.
TableSF.isPickFilter = function (raw) {
  return !!(raw && typeof raw === "object" && raw.op === "pick");
};

TableSF._pickSelectionCount = function (raw) {
  if (!TableSF.isPickFilter(raw)) return 0;
  return (raw.values || []).length + (raw.none && raw.mode !== "all" ? 1 : 0);
};

TableSF.prototype._wirePickFilter = function (th, key) {
  var self = this;
  var wrap = th.querySelector(".sf-filter-pick");
  var btn = wrap.querySelector(".sf-pick-button");
  var pop = wrap.querySelector(".sf-pick-popover");
  var noneLabel = th.getAttribute("data-sf-pick-none") || "";
  var draft = null; // { mode, values: {name: true}, order: [...], none }

  function source() { return self._suggest ? self._suggest[key] : null; }
  function close() { pop.setAttribute("hidden", ""); draft = null; }

  pop.innerHTML =
    '<div class="sf-pick-head">' +
      '<input class="sf-filter sf-pick-search" type="text" spellcheck="false" autocomplete="off" placeholder="Search…" aria-label="Search values">' +
    '</div>' +
    '<div class="sf-pick-list" role="group"></div>' +
    '<div class="sf-pick-foot">' +
      '<div class="sf-pick-mode" role="radiogroup" aria-label="Match">' +
        '<button type="button" class="sf-pick-mode-btn" data-mode="any" title="Rows carrying ANY ticked value">Any</button>' +
        '<button type="button" class="sf-pick-mode-btn" data-mode="all" title="Rows carrying EVERY ticked value">All</button>' +
      '</div>' +
      '<span class="sf-pick-count"></span>' +
    '</div>' +
    '<div class="sf-pick-actions">' +
      '<button type="button" class="sf-btn-clear sf-pick-clear">Clear</button>' +
      '<span class="sf-pick-spacer"></span>' +
      '<button type="button" class="btn btn-secondary btn-sm sf-pick-cancel">Cancel</button>' +
      '<button type="button" class="btn btn-primary btn-sm sf-pick-ok">OK</button>' +
    '</div>';
  var search = pop.querySelector(".sf-pick-search");
  var list = pop.querySelector(".sf-pick-list");
  var countEl = pop.querySelector(".sf-pick-count");

  function renderList() {
    if (!draft) return;
    var src = source();
    var q = search.value.trim().toLowerCase();
    // Ticked values the source no longer lists (a tag removed since) stay
    // visible and ticked, so OK never silently drops part of the selection.
    var known = (src ? src.values : []).slice();
    draft.order.forEach(function (v) { if (known.indexOf(v) < 0) known.push(v); });
    var hits = known.filter(function (v) { return !q || v.toLowerCase().indexOf(q) >= 0; });
    var html = "";
    if (noneLabel && !q) {
      html += '<label class="sf-multi-option sf-pick-none' + (draft.mode === "all" ? ' sf-pick-disabled' : '') + '"' +
        (draft.mode === "all" ? ' title="Only with Any — a row cannot be untagged and carry every tag"' : '') + '>' +
        '<input type="checkbox" data-pick-none' + (draft.none && draft.mode !== "all" ? " checked" : "") +
        (draft.mode === "all" ? " disabled" : "") + '>' +
        '<span>' + escapeHtml(noneLabel) + '</span></label>';
    }
    html += hits.slice(0, TableSF.SUGGEST_MAX).map(function (v) {
      return '<label class="sf-multi-option" title="' + escapeHtml(v) + '">' +
        '<input type="checkbox" value="' + escapeHtml(v) + '"' + (draft.values[v] ? " checked" : "") + '>' +
        '<span>' + escapeHtml(v) + '</span></label>';
    }).join("");
    if (!hits.length) {
      html += '<div class="sf-pick-empty">' +
        (src && src.pending && !known.length ? "Loading…" : q ? "No match" : "Nothing to pick") + '</div>';
    }
    list.innerHTML = html;
    renderFoot();
  }

  function renderFoot() {
    pop.querySelectorAll(".sf-pick-mode-btn").forEach(function (b) {
      var on = b.getAttribute("data-mode") === draft.mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    });
    var n = draft.order.length + (draft.none && draft.mode !== "all" ? 1 : 0);
    countEl.textContent = n ? n + " selected" : "";
  }

  function open() {
    var raw = self._filters[key];
    var pick = TableSF.isPickFilter(raw) ? raw : null;
    draft = { mode: pick && pick.mode === "all" ? "all" : "any", values: {}, order: [], none: !!(pick && pick.none) };
    ((pick && pick.values) || []).forEach(function (v) {
      if (!draft.values[v]) { draft.values[v] = true; draft.order.push(v); }
    });
    search.value = "";
    document.querySelectorAll(".sf-multi-popover").forEach(function (p) {
      if (p !== pop) p.setAttribute("hidden", "");
    });
    pop.removeAttribute("hidden");
    renderList();
    self._positionPopover(btn, pop);
    // Wider than its button, so on a right-hand column it would run off the
    // screen: slide it left by the overflow (a delta, so a transformed host's
    // offset from _positionPopover still holds).
    var over = pop.getBoundingClientRect().right - (window.innerWidth - 8);
    if (over > 0) pop.style.left = Math.max(8, parseFloat(pop.style.left) - over) + "px";
    // preventScroll: the popover lives inside its <th>, so a plain focus()
    // scrolls the table wrapper to "reveal" it — and a scroll of the
    // container holding the button closes every popover (_wireDocClose).
    search.focus({ preventScroll: true });
    var src = source();
    if (src && src.load && !src.pending && Date.now() - src.loadedAt > TableSF.SUGGEST_STALE_MS) {
      src.pending = true;
      Promise.resolve().then(src.load).then(function (l) {
        src.values = TableSF._normalizeSuggestions(l);
        src.loadedAt = Date.now();
      }, function () { /* keep the cached list */ }).then(function () {
        src.pending = false;
        if (draft) renderList();
      });
    }
  }

  function commit() {
    if (!draft) return;
    var values = draft.order.slice();
    var none = draft.none && draft.mode !== "all";
    if (values.length || none) {
      self._filters[key] = { op: "pick", mode: draft.mode, values: values, none: none };
    } else {
      delete self._filters[key];
    }
    close();
    self._updatePickButtonLabel(th, key);
    self._onChange();
  }

  wrap.addEventListener("click", function (e) { e.stopPropagation(); });
  btn.addEventListener("click", function (e) {
    e.stopPropagation();
    // A page-supplied picker (setPickOpener) replaces the built-in menu.
    var opener = self._pickOpeners && self._pickOpeners[key];
    if (opener) {
      document.querySelectorAll(".sf-multi-popover").forEach(function (p) { p.setAttribute("hidden", ""); });
      var cur = self._filters[key];
      opener(TableSF.isPickFilter(cur) ? JSON.parse(JSON.stringify(cur)) : null, function (next) {
        if (next && TableSF.isPickFilter(next) && TableSF._pickSelectionCount(next)) self._filters[key] = next;
        else delete self._filters[key];
        self._updatePickButtonLabel(th, key);
        self._onChange();
      });
      return;
    }
    if (pop.hasAttribute("hidden")) open(); else close();
  });
  search.addEventListener("input", renderList);
  search.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
  });
  list.addEventListener("change", function (e) {
    var cb = e.target;
    if (!draft || !cb || cb.type !== "checkbox") return;
    if (cb.hasAttribute("data-pick-none")) {
      draft.none = cb.checked;
    } else if (cb.checked) {
      if (!draft.values[cb.value]) { draft.values[cb.value] = true; draft.order.push(cb.value); }
    } else if (draft.values[cb.value]) {
      delete draft.values[cb.value];
      draft.order = draft.order.filter(function (v) { return v !== cb.value; });
    }
    renderFoot();
  });
  pop.addEventListener("click", function (e) {
    if (!draft) return;
    var modeBtn = e.target.closest(".sf-pick-mode-btn");
    if (modeBtn) {
      draft.mode = modeBtn.getAttribute("data-mode") === "all" ? "all" : "any";
      renderList();
    } else if (e.target.closest(".sf-pick-clear")) {
      draft.values = {}; draft.order = []; draft.none = false;
      renderList();
    } else if (e.target.closest(".sf-pick-cancel")) {
      close();
    } else if (e.target.closest(".sf-pick-ok")) {
      commit();
    }
  });
};

// Replace a pick column's built-in menu with the page's own picker (the Assets
// Tags column opens the grouped colour-chip tag picker in a dialog).
// `fn(current, done)`: `current` is a copy of the stored pick or null; call
// `done(next)` with a { op: "pick", … } object to apply it, or null to clear.
// Never call `done` to cancel. Passing null removes the opener.
TableSF.prototype.setPickOpener = function (key, fn) {
  if (!this._pickOpeners) this._pickOpeners = {};
  if (fn) this._pickOpeners[key] = fn; else delete this._pickOpeners[key];
};

TableSF.prototype._updatePickButtonLabel = function (th, key) {
  var btn = th.querySelector(".sf-pick-button");
  if (!btn) return;
  var raw = this._filters[key];
  var label = "All";
  var title = "Pick values to filter by";
  if (TableSF.isPickFilter(raw)) {
    var n = TableSF._pickSelectionCount(raw);
    var names = (raw.values || []).slice();
    if (raw.none && raw.mode !== "all") names.unshift(th.getAttribute("data-sf-pick-none") || "(none)");
    if (n === 1) label = names[0];
    else if (n > 1) label = n + " selected";
    if (n) title = (raw.mode === "all" ? "Every one of: " : "Any of: ") + names.join(", ");
  } else if (typeof raw === "string" && raw.trim()) {
    var neg = raw.charAt(0) === "!";
    label = (neg ? "not “" : "“") + (neg ? raw.slice(1) : raw).trim() + "”";
    title = "Text filter from a saved view — open to replace it with a pick";
  } else if (raw && typeof raw === "object") {
    if (raw.op === "not-contains") label = "not “" + (raw.q || "") + "”";
    else if (raw.op === "empty") label = "(is empty)";
    else if (raw.op === "notempty") label = "(is not empty)";
    title = "Text filter from a saved view — open to replace it with a pick";
  }
  btn.textContent = label;
  btn.title = title;
  btn.classList.toggle("sf-multi-active", raw != null);
};

// IP network filter (th data-sf-filter="ipnet"). Each box takes one IPv4 term —
// a partial address typed octet by octet ("10", "10.1.2"), a full address, or a
// CIDR ("10.1.0.0/16"), or with a leading "." the LAST octets (".50", ".1.50")
// — and "+" adds another box; a row matches when its IP
// falls in ANY term. Stored as { op: "in-networks", terms: [...] } (valid,
// non-empty terms only — an invalid box is marked, never sent). The ▾ menu
// keeps is empty / is not empty. The term grammar mirrors
// ipv4TermToMatchPrefixes in src/utils/cidr.ts, which is what matches it
// server-side; TableSF.parseIpNetTerm is the browser half.
TableSF.IPNET_PLACEHOLDER = "10.1, .50 or 10.1.0.0/16";

/** Pure: an IPv4 filter term → { base: BigInt, mask, len } (the network it names), or null.
 *  A suffix term (".1.50") masks the LOW octets instead, so the same
 *  (ip & mask) === base test matches it; it carries suffix: true. */
TableSF.parseIpNetTerm = function (raw) {
  var term = String(raw == null ? "" : raw).trim();
  if (!term) return null;
  if (term.charAt(0) === ".") {
    var sParts = term.slice(1).split(".");
    if (sParts.length > 3) return null;
    var sNum = 0n;
    for (var s = 0; s < sParts.length; s++) {
      if (!/^\d{1,3}$/.test(sParts[s])) return null;
      var sv = parseInt(sParts[s], 10);
      if (sv > 255) return null;
      sNum = (sNum << 8n) | BigInt(sv);
    }
    var sBits = sParts.length * 8;
    return { base: sNum, mask: (1n << BigInt(sBits)) - 1n, len: sBits, suffix: true };
  }
  var addr = term, len = null;
  var slash = term.indexOf("/");
  if (slash >= 0) {
    addr = term.slice(0, slash);
    var lenStr = term.slice(slash + 1);
    if (!/^\d{1,2}$/.test(lenStr)) return null;
    len = parseInt(lenStr, 10);
    if (len > 32) return null;
  }
  if (len == null && addr.charAt(addr.length - 1) === ".") addr = addr.slice(0, -1);
  var parts = addr.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  var octets = [];
  for (var i = 0; i < parts.length; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    var n = parseInt(parts[i], 10);
    if (n > 255) return null;
    octets.push(n);
  }
  if (len == null) len = octets.length * 8;
  else if (octets.length !== 4) return null;
  while (octets.length < 4) octets.push(0);
  var num = 0n;
  for (var j = 0; j < 4; j++) num = (num << 8n) | BigInt(octets[j]);
  var mask = len === 0 ? 0n : ((0xffffffffn << BigInt(32 - len)) & 0xffffffffn);
  return { base: num & mask, mask: mask, len: len };
};

/** The filter value's terms (a legacy plain-string value reads as one term). */
TableSF._ipNetTerms = function (raw) {
  if (raw && typeof raw === "object" && raw.op === "in-networks") return (raw.terms || []).slice();
  if (typeof raw === "string" && raw.trim() && raw.charAt(0) !== "!") return [raw.trim()];
  return [];
};

TableSF.prototype._wireIpNetFilter = function (th, key) {
  var self = this;
  var wrap = th.querySelector(".sf-filter-ipnet");
  var pop  = wrap.querySelector(".sf-op-popover");
  wrap.addEventListener("click", function (e) { e.stopPropagation(); });

  function boxes() { return Array.prototype.slice.call(wrap.querySelectorAll(".sf-ipnet-input")); }

  function commit() {
    var raw = self._filters[key];
    if (raw && typeof raw === "object" && (raw.op === "empty" || raw.op === "notempty")) return;
    var terms = [];
    boxes().forEach(function (inp) {
      var v = inp.value.trim();
      var ok = !v || !!TableSF.parseIpNetTerm(v);
      inp.classList.toggle("sf-filter-invalid", !ok);
      inp.title = ok ? "Type the first 1–3 octets (10.1), the last ones after a dot (.50, .1.50), or a network in CIDR form (10.1.0.0/16)"
                     : "Not an IPv4 prefix, suffix or CIDR — this box is ignored";
      if (v && ok && terms.indexOf(v) < 0) terms.push(v);
    });
    if (terms.length) self._filters[key] = { op: "in-networks", terms: terms };
    else              delete self._filters[key];
    self._updateIpNetOpUI(th, key);
    self._onChange();
  }
  var debounced = debounce(commit, 200);
  self._ipNetCommit = self._ipNetCommit || {};
  self._ipNetCommit[key] = commit;

  wrap.addEventListener("input", function (e) {
    if (e.target.classList.contains("sf-ipnet-input")) debounced();
  });
  wrap.addEventListener("click", function (e) {
    var add = e.target.closest(".sf-ipnet-add");
    var rm  = e.target.closest(".sf-ipnet-remove");
    var opBtn = e.target.closest(".sf-filter-op");
    if (add) {
      var values = boxes().map(function (i) { return i.value; });
      values.push("");
      self._renderIpNetRows(th, key, values);
      var all = boxes();
      all[all.length - 1].focus();
    } else if (rm) {
      var row = rm.closest(".sf-ipnet-row");
      var idx = Array.prototype.indexOf.call(wrap.querySelectorAll(".sf-ipnet-row"), row);
      var vals = boxes().map(function (i) { return i.value; });
      vals.splice(idx, 1);
      self._renderIpNetRows(th, key, vals);
      commit();
    } else if (opBtn) {
      var willOpen = pop.hasAttribute("hidden");
      document.querySelectorAll(".sf-multi-popover").forEach(function (p) { p.setAttribute("hidden", ""); });
      if (willOpen) {
        pop.removeAttribute("hidden");
        self._positionPopover(opBtn, pop);
      }
    }
  });
  pop.addEventListener("click", function (e) {
    var row = e.target.closest(".sf-op-row");
    if (!row) return;
    var op = row.getAttribute("data-op");
    pop.setAttribute("hidden", "");
    if (op === "empty" || op === "notempty") {
      self._filters[key] = { op: op };
      self._renderIpNetRows(th, key, [""]);
      self._updateIpNetOpUI(th, key);
      self._onChange();
    } else {
      delete self._filters[key];
      self._renderIpNetRows(th, key, [""]);
      commit();
    }
  });
  self._renderIpNetRows(th, key, TableSF._ipNetTerms(self._filters[key]));
  self._updateIpNetOpUI(th, key);
};

// (Re)draw the boxes: the first row carries ▾ and +, each extra row a × to drop it.
TableSF.prototype._renderIpNetRows = function (th, key, values) {
  var wrap = th.querySelector(".sf-filter-ipnet");
  if (!wrap) return;
  var pop = wrap.querySelector(".sf-op-popover");
  wrap.querySelectorAll(".sf-ipnet-row").forEach(function (r) { r.remove(); });
  var list = values && values.length ? values : [""];
  list.forEach(function (v, i) {
    var row = document.createElement("div");
    row.className = "sf-ipnet-row";
    row.innerHTML =
      (i === 0
        ? '<button type="button" class="sf-filter-op" title="Filter mode">▾</button>'
        : '<span class="sf-ipnet-spacer" aria-hidden="true"></span>') +
      '<input class="sf-filter sf-ipnet-input" type="text" spellcheck="false" autocomplete="off"' +
        ' placeholder="' + escapeHtml(i === 0 ? TableSF.IPNET_PLACEHOLDER : "another network…") + '"' +
        ' aria-label="IP network ' + (i + 1) + '">' +
      (i === 0
        ? '<button type="button" class="sf-ipnet-add" title="Add another network (matches any)">+</button>'
        : '<button type="button" class="sf-ipnet-remove" title="Remove this network">×</button>');
    row.querySelector("input").value = v || "";
    wrap.insertBefore(row, pop);
  });
  this._updateIpNetOpUI(th, key);
};

TableSF.prototype._updateIpNetOpUI = function (th, key) {
  var wrap = th.querySelector(".sf-filter-ipnet");
  if (!wrap) return;
  var raw = this._filters[key];
  var op = raw && typeof raw === "object" && raw.op ? raw.op : "in-networks";
  var fixed = op === "empty" || op === "notempty";
  var first = wrap.querySelector(".sf-ipnet-input");
  var add = wrap.querySelector(".sf-ipnet-add");
  if (first) {
    first.readOnly = fixed;
    first.classList.toggle("sf-filter-readonly", fixed);
    if (fixed) {
      first.value = "";
      first.placeholder = op === "empty" ? "(is empty)" : "(is not empty)";
    } else {
      first.placeholder = TableSF.IPNET_PLACEHOLDER;
    }
  }
  if (add) add.disabled = fixed;
  var opBtn = wrap.querySelector(".sf-filter-op");
  if (opBtn) {
    opBtn.classList.toggle("sf-filter-op-active", raw != null);
    opBtn.title = "Filter mode — current: " + (
      op === "empty" ? "is empty" : op === "notempty" ? "is not empty" : "in network"
    );
  }
};

// Suggestion list under a text filter. A column whose values come from a small,
// known set (the Assets page's Tags column) lists them when the box is clicked
// or focused, and narrows the list as the operator types. It stays a TEXT
// filter: picking a row writes that value into the box and commits it exactly as
// typing it would, so the filter semantics (substring match, the ▾ modes, the
// `!` exclude prefix) are unchanged and a saved preset still stores a string.
// Inert until setColumnSuggestions() gives the column a source.
TableSF.SUGGEST_MAX = 200;
TableSF.SUGGEST_STALE_MS = 15000;

TableSF.prototype._wireTextSuggest = function (th, key, inp, commit) {
  var self = this;
  var wrap = th.querySelector(".sf-filter-text");
  var pop = document.createElement("div");
  pop.className = "sf-multi-popover sf-suggest-popover";
  pop.setAttribute("role", "listbox");
  pop.setAttribute("hidden", "");
  wrap.appendChild(pop);
  var activeIdx = -1;

  function source() { return self._suggest ? self._suggest[key] : null; }
  function isOpen() { return !pop.hasAttribute("hidden"); }
  function hide() { pop.setAttribute("hidden", ""); activeIdx = -1; }
  function parts() {
    var v = inp.value.trim();
    var neg = v.charAt(0) === "!";
    return { neg: neg, q: (neg ? v.slice(1) : v).trim() };
  }

  // showAll: on open, a box already holding one of the known values lists the
  // whole set, so the operator can switch to another without clearing it first.
  function render(showAll) {
    var src = source();
    if (!src || inp.readOnly) { hide(); return; }
    var q = parts().q.toLowerCase();
    var values = src.values;
    if (showAll && values.some(function (s) { return s.toLowerCase() === q; })) q = "";
    var hits = values.filter(function (s) { return !q || s.toLowerCase().indexOf(q) >= 0; });
    if (!hits.length) { hide(); return; }
    pop.innerHTML = hits.slice(0, TableSF.SUGGEST_MAX).map(function (s) {
      return '<div class="sf-op-row sf-suggest-row" role="option" data-value="' +
        escapeHtml(s) + '">' + escapeHtml(s) + '</div>';
    }).join("");
    activeIdx = -1;
    if (!isOpen()) {
      document.querySelectorAll(".sf-multi-popover").forEach(function (p) {
        if (p !== pop) p.setAttribute("hidden", "");
      });
      pop.removeAttribute("hidden");
    }
    self._positionPopover(inp, pop);
  }

  // Stale-while-revalidate: draw what is cached, refetch when it is older than
  // SUGGEST_STALE_MS, and redraw if the box still has focus when it lands — so a
  // tag added anywhere else in the app shows up without a page reload.
  function open() {
    var src = source();
    if (!src) return;
    render(true);
    if (src.load && !src.pending && Date.now() - src.loadedAt > TableSF.SUGGEST_STALE_MS) {
      src.pending = true;
      Promise.resolve().then(src.load).then(function (list) {
        src.values = TableSF._normalizeSuggestions(list);
        src.loadedAt = Date.now();
      }, function () { /* keep the cached list */ }).then(function () {
        src.pending = false;
        if (document.activeElement === inp) render(true);
      });
    }
  }

  function pick(value) {
    inp.value = (parts().neg ? "!" : "") + value;
    hide();
    commit();
  }

  function highlight(idx) {
    var rows = pop.querySelectorAll(".sf-suggest-row");
    if (!rows.length) return;
    activeIdx = (idx + rows.length) % rows.length;
    rows.forEach(function (r, i) { r.classList.toggle("sf-suggest-active", i === activeIdx); });
    if (rows[activeIdx].scrollIntoView) rows[activeIdx].scrollIntoView({ block: "nearest" });
  }

  inp.addEventListener("focus", open);
  inp.addEventListener("click", function () { if (!isOpen()) open(); });
  inp.addEventListener("input", function () { if (source()) render(false); });
  inp.addEventListener("blur", hide);
  inp.addEventListener("keydown", function (e) {
    if (!source()) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!isOpen()) { open(); return; }
      highlight(activeIdx + (e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Enter" && isOpen() && activeIdx >= 0) {
      e.preventDefault();
      var row = pop.querySelectorAll(".sf-suggest-row")[activeIdx];
      if (row) pick(row.getAttribute("data-value"));
    }
  });
  // mousedown would blur the input (and the blur handler would close the list
  // before the click lands), so keep focus where it is.
  pop.addEventListener("mousedown", function (e) { e.preventDefault(); });
  pop.addEventListener("click", function (e) {
    var row = e.target.closest(".sf-suggest-row");
    if (row) pick(row.getAttribute("data-value"));
  });
};

TableSF._normalizeSuggestions = function (list) {
  var seen = {};
  var out = [];
  (list || []).forEach(function (s) {
    if (s == null) return;
    s = String(s);
    if (!s || seen[s]) return;
    seen[s] = true;
    out.push(s);
  });
  return out;
};

// Give a text-filter column a suggestion list (see _wireTextSuggest). `src` is
// either an array of strings or a function returning one (or a Promise of one),
// which is called lazily on the first open and again once the list is stale.
// Passing null removes the list.
TableSF.prototype.setColumnSuggestions = function (key, src) {
  if (!this._suggest) this._suggest = {};
  if (!src) { delete this._suggest[key]; return; }
  this._suggest[key] = typeof src === "function"
    ? { load: src, values: [], loadedAt: 0, pending: false }
    : { load: null, values: TableSF._normalizeSuggestions(src), loadedAt: Date.now(), pending: false };
};

TableSF.prototype._updateTextOpUI = function (th, key) {
  var wrap = th.querySelector(".sf-filter-text");
  if (!wrap) return;
  var opBtn = wrap.querySelector(".sf-filter-op");
  var inp   = wrap.querySelector(".sf-filter");
  var raw   = this._filters[key];
  var op    = "contains";
  if (raw && typeof raw === "object" && raw.op) op = raw.op;
  if (op === "empty" || op === "notempty") {
    // Don't write a sentinel value into the input — keeping value empty means
    // switching back to "contains" doesn't accidentally commit "(is empty)" as
    // the search query. Placeholder communicates the state instead.
    inp.value = "";
    inp.readOnly = true;
    inp.classList.add("sf-filter-readonly");
    inp.placeholder = (op === "empty" ? "(is empty)" : "(is not empty)");
  } else {
    inp.readOnly = false;
    inp.classList.remove("sf-filter-readonly");
    // th data-sf-placeholder: a column's own hint ("e.g. >70" on a column
    // whose filter takes a comparison — the Wireless table's).
    inp.placeholder = th.getAttribute("data-sf-placeholder") || "filter…";
    if (raw && typeof raw === "object" && raw.op === "not-contains") {
      if (inp.value !== raw.q) inp.value = raw.q || "";
    } else if (typeof raw === "string") {
      if (inp.value !== raw) inp.value = raw;
    }
  }
  var active = (raw != null);
  opBtn.classList.toggle("sf-filter-op-active", !!active);
  opBtn.title = "Filter mode — current: " + (
    op === "empty"        ? "is empty" :
    op === "notempty"     ? "is not empty" :
    op === "not-contains" ? "does not contain" :
                            "contains text"
  );
};

TableSF.prototype._wireDateFilter = function (th, key) {
  var self = this;
  var wrap = th.querySelector(".sf-filter-date");
  var btn  = wrap.querySelector(".sf-date-button");
  var pop  = wrap.querySelector(".sf-date-popover");
  var fromInp = pop.querySelector('input[data-sf-date="from"]');
  var toInp   = pop.querySelector('input[data-sf-date="to"]');
  var clearBtn = pop.querySelector(".sf-btn-clear");

  wrap.addEventListener("click", function (e) { e.stopPropagation(); });
  btn.addEventListener("click", function (e) {
    e.stopPropagation();
    var willOpen = pop.hasAttribute("hidden");
    document.querySelectorAll(".sf-multi-popover").forEach(function (p) { p.setAttribute("hidden", ""); });
    if (willOpen) {
      pop.removeAttribute("hidden");
      self._positionPopover(btn, pop);
    }
  });

  function commit() {
    var from = fromInp.value || null;
    var to   = toInp.value   || null;
    if (!from && !to) delete self._filters[key];
    else self._filters[key] = { type: "date", from: from, to: to };
    self._updateDateButtonLabel(th, key);
    self._onChange();
  }
  fromInp.addEventListener("change", commit);
  toInp.addEventListener("change", commit);
  clearBtn.addEventListener("click", function (e) {
    e.stopPropagation();
    fromInp.value = "";
    toInp.value = "";
    delete self._filters[key];
    self._updateDateButtonLabel(th, key);
    self._onChange();
  });
};

TableSF.prototype._updateDateButtonLabel = function (th, key) {
  var btn = th.querySelector(".sf-date-button");
  if (!btn) return;
  var raw = this._filters[key];
  function fmt(s) {
    if (!s) return "";
    var d = new Date(s + "T00:00:00");
    if (isNaN(d.getTime())) return s;
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }
  if (raw && raw.type === "date" && (raw.from || raw.to)) {
    var label;
    if (raw.from && raw.to) label = fmt(raw.from) + " – " + fmt(raw.to);
    else if (raw.from)      label = "Since " + fmt(raw.from);
    else                    label = "Until " + fmt(raw.to);
    btn.textContent = label;
    btn.classList.add("sf-multi-active");
  } else {
    btn.textContent = "Any date";
    btn.classList.remove("sf-multi-active");
  }
};

TableSF.prototype._isEmptyValue = function (v) {
  if (v == null) return true;
  if (typeof v === "string") return v.trim() === "";
  if (Array.isArray(v)) return v.length === 0;
  return false;
};

TableSF.prototype._parseOptions = function (raw) {
  return String(raw || "").split("|").filter(function (s) { return s.length > 0; }).map(function (entry) {
    var idx = entry.indexOf("=");
    if (idx >= 0) return { value: entry.slice(0, idx), label: entry.slice(idx + 1) };
    return { value: entry, label: entry.charAt(0).toUpperCase() + entry.slice(1).replace(/_/g, " ") };
  });
};

TableSF.prototype._renderOptionList = function (opts) {
  return opts.map(function (o) {
    return '<label class="sf-multi-option">' +
      '<input type="checkbox" value="' + escapeHtml(o.value) + '">' +
      '<span>' + escapeHtml(o.label) + '</span></label>';
  }).join("");
};

// Repopulate a multi-select column's checkbox list at runtime. Used when
// options are derived from the loaded data (e.g. integration names). Existing
// checked values are preserved if they still exist in the new option set.
TableSF.prototype.setColumnOptions = function (key, options) {
  if (!this._thead) return;
  var th = this._thead.querySelector('th[data-sf-key="' + key + '"]');
  if (!th) return;
  var pop = th.querySelector(".sf-multi-popover");
  if (!pop) return;
  var prevChecked = Array.prototype.slice.call(
    pop.querySelectorAll('input[type="checkbox"]:checked')
  ).map(function (cb) { return cb.value; });
  // Accept either an array of strings or { value, label } objects.
  var normalized = (options || []).map(function (o) {
    if (typeof o === "string") return { value: o, label: o };
    return { value: String(o.value), label: String(o.label != null ? o.label : o.value) };
  });
  pop.innerHTML = this._renderOptionList(normalized);
  var preserved = [];
  pop.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
    if (prevChecked.indexOf(cb.value) >= 0) { cb.checked = true; preserved.push(cb.value); }
  });
  // Also preserve any saved-pref values that aren't in the live DOM yet.
  var saved = this._filters[key];
  if (Array.isArray(saved)) {
    pop.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
      if (!cb.checked && saved.indexOf(cb.value) >= 0) { cb.checked = true; preserved.push(cb.value); }
    });
  }
  if (preserved.length) this._filters[key] = preserved;
  else delete this._filters[key];
  this._updateMultiButtonLabel(th);
};

/**
 * Nearest ancestor that makes a position:fixed descendant lay out against
 * ITSELF instead of the viewport — transform / perspective / filter /
 * backdrop-filter / will-change of those / contain all establish one (CSS
 * Position, "containing block"). Returns null when there is none, which is the
 * case on every ordinary list page.
 *
 * This exists because `.slideover` carries `transform: translateX(…)` for its
 * slide animation and `.modal` a `translateY(…)` — and a transform still
 * establishes the containing block at its identity value, so it applies while
 * the panel sits fully open at translateX(0). Every filter popover inside the
 * asset-details slide-over was therefore offset by the panel's own left edge and
 * landed roughly half a screen right of its button (vertically correct, since
 * the panel's top is 0). The gear's column chooser never showed the bug because
 * it appends itself to <body>; these popovers can't — they live inside their
 * <th>, which is where setColumnOptions / restoreFilterUI /
 * _updateMultiButtonLabel all go looking for them — so the offset is subtracted
 * here instead.
 */
TableSF._fixedHost = function (el) {
  var n = el && el.parentElement;
  while (n && n !== document.body && n !== document.documentElement) {
    var cs = getComputedStyle(n);
    if ((cs.transform && cs.transform !== "none") ||
        (cs.perspective && cs.perspective !== "none") ||
        (cs.filter && cs.filter !== "none") ||
        (cs.backdropFilter && cs.backdropFilter !== "none") ||
        /transform|perspective|filter/.test(cs.willChange || "") ||
        /paint|layout|strict|content/.test(cs.contain || "")) {
      return n;
    }
    n = n.parentElement;
  }
  return null;
};

// The element a popover is anchored to, for the scroll-close containment test.
// Stamped by every open path; falls back to the popover's own parent, which for
// the in-header filters holds both the button and the popover.
TableSF._popoverAnchor = function (pop) {
  return (pop && pop._sfAnchor) || (pop && pop.parentElement) || pop;
};

TableSF.prototype._positionPopover = function (btn, pop) {
  pop._sfAnchor = btn;
  var r = btn.getBoundingClientRect();
  var top  = r.bottom + 2;
  var left = r.left;
  var host = TableSF._fixedHost(pop);
  if (host) {
    // The containing block is the host's PADDING box, so its border comes off
    // too (.slideover has a 1px left border).
    var hr  = host.getBoundingClientRect();
    var hcs = getComputedStyle(host);
    top  -= hr.top  + (parseFloat(hcs.borderTopWidth)  || 0);
    left -= hr.left + (parseFloat(hcs.borderLeftWidth) || 0);
  }
  pop.style.position = "fixed";
  pop.style.top  = top + "px";
  pop.style.left = left + "px";
  pop.style.minWidth = r.width + "px";
};

TableSF.prototype._updateMultiButtonLabel = function (th) {
  var btn = th.querySelector(".sf-multi-button");
  var pop = th.querySelector(".sf-multi-popover");
  if (!btn || !pop) return;
  var checked = pop.querySelectorAll('input[type="checkbox"]:checked');
  if (checked.length === 0) {
    btn.textContent = "All";
    btn.classList.remove("sf-multi-active");
  } else if (checked.length === 1) {
    btn.textContent = checked[0].nextElementSibling.textContent;
    btn.classList.add("sf-multi-active");
  } else if (checked.length === pop.querySelectorAll('input[type="checkbox"]').length) {
    btn.textContent = "All";
    btn.classList.remove("sf-multi-active");
  } else {
    btn.textContent = checked.length + " selected";
    btn.classList.add("sf-multi-active");
  }
};

TableSF.prototype.restoreFilterUI = function () {
  var self = this;
  if (!self._thead) return;
  self._thead.querySelectorAll("th[data-sf-key]").forEach(function (th) {
    var key = th.getAttribute("data-sf-key");
    var raw = self._filters[key];
    var multi = th.querySelector(".sf-filter-multi");
    var dateWrap = th.querySelector(".sf-filter-date");
    var textWrap = th.querySelector(".sf-filter-text");
    var ipWrap = th.querySelector(".sf-filter-ipnet");
    if (th.querySelector(".sf-filter-pick")) {
      // Anything but a pick or a still-meaningful text-filter form is dropped;
      // a pick with nothing in it is no filter at all.
      if (TableSF.isPickFilter(raw)) {
        if (!TableSF._pickSelectionCount(raw)) delete self._filters[key];
      } else if (Array.isArray(raw) || (raw != null && typeof raw !== "string" && typeof raw !== "object")) {
        delete self._filters[key];
      }
      var pickPop = th.querySelector(".sf-pick-popover");
      if (pickPop) pickPop.setAttribute("hidden", "");
      self._updatePickButtonLabel(th, key);
      return;
    }
    if (ipWrap) {
      // A preset saved before this column became a network filter holds a
      // plain "contains" string: read it as one term when it is a valid one,
      // drop anything else (a "!" exclude, a not-contains object).
      var isFixed = raw && typeof raw === "object" && (raw.op === "empty" || raw.op === "notempty");
      var terms = isFixed ? [] : TableSF._ipNetTerms(raw).filter(function (t) { return !!TableSF.parseIpNetTerm(t); });
      if (!isFixed) {
        if (terms.length) self._filters[key] = { op: "in-networks", terms: terms };
        else if (raw != null) delete self._filters[key];
      }
      self._renderIpNetRows(th, key, terms);
      return;
    }
    if (multi) {
      var values = Array.isArray(raw) ? raw : [];
      if (!Array.isArray(raw) && raw != null) delete self._filters[key];
      multi.querySelectorAll('input[type="checkbox"]').forEach(function (cb) {
        cb.checked = values.indexOf(cb.value) >= 0;
      });
      self._updateMultiButtonLabel(th);
    } else if (dateWrap) {
      var fromInp = dateWrap.querySelector('input[data-sf-date="from"]');
      var toInp   = dateWrap.querySelector('input[data-sf-date="to"]');
      if (raw && raw.type === "date") {
        if (fromInp) fromInp.value = raw.from || "";
        if (toInp)   toInp.value   = raw.to   || "";
      } else {
        if (raw != null) delete self._filters[key];
        if (fromInp) fromInp.value = "";
        if (toInp)   toInp.value   = "";
      }
      self._updateDateButtonLabel(th, key);
    } else if (textWrap) {
      var inp = textWrap.querySelector(".sf-filter");
      if (inp) {
        if (typeof raw === "string") {
          inp.value = raw;
        } else if (raw && typeof raw === "object" && raw.op === "not-contains") {
          inp.value = raw.q || "";
        } else if (raw && typeof raw === "object" && (raw.op === "empty" || raw.op === "notempty")) {
          // _updateTextOpUI sets the readonly placeholder
        } else {
          inp.value = "";
          if (raw != null) delete self._filters[key];
        }
      }
      self._updateTextOpUI(th, key);
    }
  });
};

TableSF.prototype.clearFilters = function () {
  this._filters = {};
  this.restoreFilterUI();
  this._syncClearButton();
};

/**
 * A "Clear" button for a table that has no page-controls row to carry one
 * (the asset panel's tabs, a results modal) — the list pages pass theirs as a
 * page-controls actionButton instead. With `host` (an existing toolbar above
 * the table) the button goes after its Refresh; without one it gets its own
 * right-aligned row directly above the table. Disabled while nothing is
 * filtered, so a live filter shows even when its column is hidden or too
 * narrow to read. Clearing runs the table's own onChange, which re-renders
 * and saves prefs.
 */
TableSF.prototype.addClearButton = function (host) {
  var self = this;
  var table = this._thead && this._thead.closest("table");
  if (!table) return null;
  var btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn btn-sm btn-secondary sf-clear-btn";
  btn.textContent = "Clear Filters";
  btn.title = "Clear every column filter on this table";
  btn.addEventListener("click", function () {
    self.clearFilters();
    self._onChange();
  });
  if (host) {
    var old = host.querySelector(".sf-clear-btn");
    if (old) old.remove();
    var refresh = host.querySelector(".btn-glyph-refresh");
    if (refresh) refresh.insertAdjacentElement("afterend", btn);
    else host.appendChild(btn);
  } else {
    var anchor = table.parentElement && table.parentElement.classList.contains("table-wrapper")
      ? table.parentElement : table;
    var bar = anchor.previousElementSibling;
    if (!bar || !bar.classList.contains("sf-clear-bar")) {
      bar = document.createElement("div");
      bar.className = "sf-clear-bar";
      bar.style.cssText = "display:flex;justify-content:flex-end;margin:0 0 0.35rem";
      anchor.parentNode.insertBefore(bar, anchor);
    }
    bar.innerHTML = "";
    bar.appendChild(btn);
  }
  this._clearBtn = btn;
  if (!this._clearWrapped) {
    var onChange = this._onChange;
    this._onChange = function () {
      if (typeof onChange === "function") onChange.apply(this, arguments);
      self._syncClearButton();
    };
    this._clearWrapped = true;
  }
  this._syncClearButton();
  return btn;
};

TableSF.prototype._syncClearButton = function () {
  if (this._clearBtn) this._clearBtn.disabled = Object.keys(this._filters || {}).length === 0;
};

TableSF.prototype._updateIcons = function () {
  var self = this;
  this._thead.querySelectorAll("th[data-sf-key]").forEach(function (th) {
    var icon = th.querySelector(".sf-sort-icon");
    if (!icon) return;
    var active = th.getAttribute("data-sf-key") === self._sortKey;
    icon.textContent = active ? (self._sortDir === "asc" ? "▲" : "▼") : "⇅";
    icon.classList.toggle("sf-sort-active", active);
  });
};

// Key paths are static per column, so split once — _val runs per row per
// filter key and (pre-decorate) ran per sort comparison.
TableSF.prototype._path = function (key) {
  var c = this._pathCache || (this._pathCache = {});
  return c[key] || (c[key] = key.split("."));
};

TableSF.prototype._val = function (row, key) {
  var v = row;
  var path = this._path(key);
  for (var i = 0; i < path.length; i++) v = v != null ? v[path[i]] : null;
  if (Array.isArray(v)) return v.join(" ");
  return v == null ? "" : v;
};

// Same path resolution as _val but without coercing null/array — used by the
// is-empty / is-not-empty / date-range filters that need to inspect the raw
// underlying value (so a literal "0" or false isn't mistaken for null, and so
// a missing string and an empty array are both correctly classified as empty).
TableSF.prototype._rawVal = function (row, key) {
  var v = row;
  var path = this._path(key);
  for (var i = 0; i < path.length; i++) v = v != null ? v[path[i]] : null;
  return v;
};

TableSF.prototype._ipNum = function (ip) {
  var s = String(ip || "").trim();
  if (!s) return 0n;
  var slash = s.indexOf("/");
  if (slash >= 0) s = s.slice(0, slash);
  if (s.indexOf(":") >= 0) return this._ipv6Num(s);
  var p = s.split(".");
  if (p.length !== 4) return 0n;
  var n = 0n;
  for (var i = 0; i < 4; i++) n = (n << 8n) | BigInt(parseInt(p[i], 10) || 0);
  return n;
};

TableSF.prototype._ipv6Num = function (addr) {
  // Convert a trailing dotted-quad (IPv4-mapped) into two hex groups.
  var lastColon = addr.lastIndexOf(":");
  var tail = addr.slice(lastColon + 1);
  if (tail.indexOf(".") >= 0) {
    var o = tail.split(".");
    if (o.length === 4) {
      var hi = ((parseInt(o[0], 10) || 0) << 8 | (parseInt(o[1], 10) || 0)).toString(16);
      var lo = ((parseInt(o[2], 10) || 0) << 8 | (parseInt(o[3], 10) || 0)).toString(16);
      addr = addr.slice(0, lastColon + 1) + hi + ":" + lo;
    }
  }

  // Expand "::" shorthand into enough zero groups to reach 8 total.
  var parts;
  var dbl = addr.indexOf("::");
  if (dbl >= 0) {
    var leftStr  = addr.slice(0, dbl);
    var rightStr = addr.slice(dbl + 2);
    var left  = leftStr  ? leftStr.split(":")  : [];
    var right = rightStr ? rightStr.split(":") : [];
    var missing = 8 - left.length - right.length;
    if (missing < 0) return 0n;
    var middle = [];
    for (var i = 0; i < missing; i++) middle.push("0");
    parts = left.concat(middle).concat(right);
  } else {
    parts = addr.split(":");
  }

  if (parts.length !== 8) return 0n;
  var n = 0n;
  for (var j = 0; j < 8; j++) n = (n << 16n) | BigInt(parseInt(parts[j] || "0", 16) || 0);
  return n;
};

TableSF.prototype.apply = function (data) {
  var self = this;
  var result = data;

  var fKeys = Object.keys(self._filters);
  var ipNets = {}; // in-networks terms, parsed once per apply
  if (fKeys.length) {
    result = result.filter(function (row) {
      return fKeys.every(function (k) {
        var raw = self._filters[k];
        if (Array.isArray(raw)) {
          if (!raw.length) return true;
          // When the row value itself is an array, a single row can satisfy
          // multiple filter options (e.g. a "Monitored Up" asset matches both
          // the "Monitored" and the "Up" filter selections). Check membership
          // instead of the default scalar string-equality.
          var rawV = self._rawVal(row, k);
          var rowVals = Array.isArray(rawV)
            ? rawV.map(function (v) { return String(v).toLowerCase(); })
            : [String(self._val(row, k)).toLowerCase()];
          for (var i = 0; i < raw.length; i++) {
            var sel = String(raw[i]).toLowerCase();
            for (var j = 0; j < rowVals.length; j++) {
              if (rowVals[j] === sel) return true;
            }
          }
          return false;
        }
        if (raw && typeof raw === "object") {
          // Operator-based text filter
          if (raw.op === "empty")    return self._isEmptyValue(self._rawVal(row, k));
          if (raw.op === "notempty") return !self._isEmptyValue(self._rawVal(row, k));
          if (raw.op === "not-contains") {
            var qn = String(raw.q || "").toLowerCase();
            if (!qn) return true;
            return !String(self._val(row, k)).toLowerCase().includes(qn);
          }
          if (raw.op === "pick") {
            var picks = raw.values || [];
            var pv = self._rawVal(row, k);
            var have = Array.isArray(pv) ? pv.map(String) : (pv == null || pv === "" ? [] : [String(pv)]);
            if (raw.mode === "all") {
              return picks.every(function (p) { return have.indexOf(p) >= 0; });
            }
            if (raw.none && !have.length) return true;
            if (!picks.length) return !raw.none;
            return picks.some(function (p) { return have.indexOf(p) >= 0; });
          }
          if (raw.op === "in-networks") {
            var nets = ipNets[k] || (ipNets[k] = (raw.terms || []).map(TableSF.parseIpNetTerm).filter(Boolean));
            if (!nets.length) return true;
            // Only a full dotted-quad row value can be in a network.
            var ipv = TableSF.parseIpNetTerm(self._val(row, k));
            if (!ipv || ipv.suffix || ipv.len !== 32) return false;
            return nets.some(function (n) { return (ipv.base & n.mask) === n.base; });
          }
          // Date range
          if (raw.type === "date") {
            var rv2 = self._rawVal(row, k);
            if (rv2 == null || rv2 === "") return false;
            var d = new Date(rv2);
            if (isNaN(d.getTime())) return false;
            if (raw.from) {
              var fromD = new Date(raw.from + "T00:00:00");
              if (d < fromD) return false;
            }
            if (raw.to) {
              var toD = new Date(raw.to + "T23:59:59.999");
              if (d > toD) return false;
            }
            return true;
          }
          return true;
        }
        var exclude = raw.charAt(0) === "!";
        var q       = (exclude ? raw.slice(1) : raw).toLowerCase();
        if (!q) return true;
        var match = String(self._val(row, k)).toLowerCase().includes(q);
        return exclude ? !match : match;
      });
    });
  }

  if (self._sortKey) {
    var k    = self._sortKey;
    var thEl = self._thead.querySelector('th[data-sf-key="' + k + '"]');
    var type = thEl ? (thEl.getAttribute("data-sf-type") || "string") : "string";
    var dir  = self._sortDir === "asc" ? 1 : -1;
    // Decorate-sort-undecorate: resolve each row's sort key ONCE. The old
    // comparator re-walked the key path and re-parsed dates / BigInt IPs on
    // both sides of every comparison — ~2·n·log₂(n) conversions per sort
    // click at 2000 rows, on a module shared by five list pages.
    var decorated = result.map(function (row) {
      var v = self._val(row, k);
      var sv;
      if (type === "number")    sv = parseFloat(v);
      else if (type === "date") sv = new Date(v).getTime();
      else if (type === "ip")   sv = self._ipNum(v);
      else if (type === "natural") sv = String(v).replace(/\s+/g, "");
      else                      sv = String(v).toLowerCase();
      return { row: row, v: sv };
    });
    // One collator per sort, not a localeCompare per comparison: building the
    // collation state is the expensive part.
    var natural = type === "natural"
      ? new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
      : null;
    decorated.sort(function (a, b) {
      if (natural) return natural.compare(a.v, b.v) * dir;
      if (type === "number" || type === "date") {
        // A blank cell (null / "" / unparseable) resolves to NaN, and
        // `NaN - x` is NaN — an inconsistent comparator that leaves the
        // column sorted only in the runs between blanks. Blanks sort last
        // in both directions.
        var an = a.v !== a.v, bn = b.v !== b.v;
        if (an || bn) return an === bn ? 0 : (an ? 1 : -1);
        return (a.v - b.v) * dir;
      }
      return (a.v < b.v ? -1 : a.v > b.v ? 1 : 0) * dir;
    });
    result = decorated.map(function (d) { return d.row; });
  }

  return result;
};

/**
 * setupColumnLayout(tableEl, options) — Resizable column widths + show/hide/
 * reorder column chooser. Independent of TableSF (works on any <table>), but
 * when a table uses both, construct TableSF FIRST: TableSF._setup rebuilds each
 * header th via innerHTML, which wipes the resize handles this helper appends.
 *
 * Each <th> is given a stable column id derived from data-sf-key, then
 * data-col-id, then "__col<index>". Columns marked data-col-required="true"
 * (or with class "cb-col" / "fav-col") cannot be hidden via the chooser, and
 * are anchors for reordering: they hold their authored index while the other
 * columns are dragged around them.
 *
 * data-col-no-resize="true" pins a column to its declared width (no handle);
 * data-col-fit="content" does the same at its widest rendered cell, re-measured
 * on every tbody repaint. The rightmost resizable column auto-fills; when one
 * of those static columns sits on its right, narrowing the auto-fill column at
 * that divider widens the static column (trailGive, persisted in getPrefs);
 * with nothing on its right its handle sizes the row itself (startEdgeDrag).
 * data-col-seed="declared" keeps a column resizable but starts it at its
 * declared <th> width instead of a measured render (saved widths still win).
 *
 * Reordering physically moves the <th>, its <col>, and each body row's cells,
 * because there is no CSS way to permute table columns. Pages that rebuild
 * their tbody keep working without changes — a MutationObserver re-applies the
 * order after each render (installed only once the order is non-default).
 *
 * options:
 *   chooserButton  — element; clicking it toggles the column chooser popover
 *   onChange       — callback invoked when widths or hidden cols change
 *   labelFor       — fn(thEl) -> string label override for the chooser entry
 *
 * Returns { getPrefs, setPrefs, openChooser, refresh } so callers can persist
 * { widths, hidden } themselves alongside their other prefs.
 */
function setupColumnLayout(tableEl, options) {
  options = options || {};
  if (!tableEl) return null;
  var thead = tableEl.querySelector("thead");
  if (!thead) return null;
  // A header band row (data-band-row: cells spanning a group of columns, as
  // the table with history's "From the device" / "Looked up by Polaris") is
  // not the column row; the page repaints it from onChange.
  var headerRow = thead.querySelector("tr:not([data-band-row])");
  if (!headerRow) return null;
  var ths = Array.prototype.slice.call(headerRow.children);
  if (!ths.length) return null;

  var colIds = ths.map(function (th, i) {
    var id = th.getAttribute("data-sf-key") ||
             th.getAttribute("data-col-id") ||
             ("__col" + i);
    th.setAttribute("data-col-id", id);
    return id;
  });

  var required = {};
  // Fixed utility columns (checkbox / favorite star): never hidden, never
  // resized — no drag handle of their own and skipped when a neighboring drag
  // looks for the column to absorb its delta. Pinned to FIXED_COL_W below.
  var noResize = {};
  // Static-width columns (data-col-no-resize="true"): non-resizable like
  // noResize, but keep their own width (from the <th> style / measured) rather
  // than being pinned to the 20px utility width. For columns whose content is a
  // fixed-size token (enum badge, MAC) so they shouldn't be draggable.
  var fixedW = {};
  // Content-fit columns (data-col-fit="content"): static-width like fixedW (no
  // handle, never stretched, never the auto-fill column), but the width is the
  // widest rendered cell, re-measured every time the page repaints its tbody —
  // a short-token column (the Events table's User) that would otherwise carry
  // its share of the slack, or all of it when it is the rightmost column.
  var fitContent = {};
  ths.forEach(function (th, i) {
    if (th.classList.contains("cb-col") || th.classList.contains("fav-col")) {
      required[colIds[i]] = true;
      noResize[colIds[i]] = true;
    }
    if (th.getAttribute("data-col-required") === "true") required[colIds[i]] = true;
    if (th.getAttribute("data-col-no-resize") === "true") fixedW[colIds[i]] = true;
    if (th.getAttribute("data-col-fit") === "content") {
      fixedW[colIds[i]] = true;
      fitContent[colIds[i]] = true;
    }
  });
  // A column the operator can drag — excludes both utility (noResize) and
  // static-width (fixedW) columns.
  function isResizableCol(id) { return !noResize[id] && !fixedW[id]; }

  // Inject a colgroup so widths apply consistently to header + body.
  var colgroup = tableEl.querySelector("colgroup");
  if (!colgroup) {
    colgroup = document.createElement("colgroup");
    ths.forEach(function () { colgroup.appendChild(document.createElement("col")); });
    tableEl.insertBefore(colgroup, thead);
  } else {
    while (colgroup.children.length < ths.length) colgroup.appendChild(document.createElement("col"));
  }
  var cols = Array.prototype.slice.call(colgroup.children).slice(0, ths.length);

  var srcIdxOf = {};
  colIds.forEach(function (id, i) { srcIdxOf[id] = i; });

  // ─── Column order ─────────────────────────────────────────────────────────
  // `order` is the operator's sequence for the MOVABLE columns — exactly the
  // set the chooser lists (everything not marked required / utility). Required
  // columns are anchors: they keep their authored index and the movable columns
  // fill the slots between them, so a leading checkbox column or a trailing
  // Actions column can't be dragged out of place.
  //
  // Storing a permutation of only the movable subset (rather than absolute
  // indexes) is what lets a saved order survive a Polaris update that adds a
  // column: normalizeOrder splices the newcomer back in next to its authored
  // neighbour instead of stranding it at the end.
  var movableSrc = colIds.filter(function (id) { return !required[id]; });
  var order = movableSrc.slice();

  // Prototype-less lookups: `saved` is untrusted — it comes back from
  // localStorage, or (for the Assets view tabs) from the server blob. A plain
  // {} inherits Object.prototype, so "constructor" / "toString" / "valueOf"
  // would read as KNOWN columns and get spliced into `order`, where they map to
  // no <th> and make placeInOrder bail — a table that silently stops honoring
  // its saved arrangement. Object.create(null) makes an unknown id unknown.
  function normalizeOrder(saved) {
    var known = Object.create(null);
    movableSrc.forEach(function (id) { known[id] = true; });
    var seen = Object.create(null);
    var out = [];
    (saved || []).forEach(function (id) {
      if (!known[id] || seen[id]) return;
      seen[id] = true;
      out.push(id);
    });
    // Columns missing from the saved order (added since it was written) land
    // immediately after their nearest preceding authored sibling.
    movableSrc.forEach(function (id, idx) {
      if (seen[id]) return;
      var pos = out.length;
      for (var k = idx - 1; k >= 0; k--) {
        var p = out.indexOf(movableSrc[k]);
        if (p >= 0) { pos = p + 1; break; }
      }
      out.splice(pos, 0, id);
    });
    return out;
  }

  function isDefaultOrder() {
    return order.every(function (id, i) { return movableSrc[i] === id; });
  }

  /** Column ids in DISPLAY order: required anchors at their authored index. */
  function displayIds() {
    var out = [];
    var mi = 0;
    for (var i = 0; i < colIds.length; i++) {
      if (required[colIds[i]]) out.push(colIds[i]);
      else out.push(order[mi++]);
    }
    return out;
  }

  /**
   * Move `els` (already in the desired order) into place under `parent`.
   * All-or-nothing: a gap in `els` means the caller's mapping doesn't describe
   * this parent, and a half-applied move is worse than none. Returns whether
   * it ran.
   */
  function placeInOrder(parent, els) {
    for (var g = 0; g < els.length; g++) if (!els[g]) return false;
    for (var i = 0; i < els.length; i++) {
      if (parent.children[i] !== els[i]) parent.insertBefore(els[i], parent.children[i] || null);
    }
    return true;
  }

  /** This table's own <tbody> elements (never a nested table's). */
  function ownBodies() {
    return Array.prototype.filter.call(tableEl.children, function (el) {
      return el.tagName === "TBODY";
    });
  }

  // The order each row's cells are CURRENTLY in. A row the page just rendered
  // is absent from the map and therefore in authored order; a row this helper
  // has already touched is in whatever order it left it. Reading the previous
  // order back is what makes a second reorder (or a reset) correct — mapping a
  // dragged row as though it were still authored-order scrambles it. WeakMap
  // rather than a data- attribute so re-rendered rows cost nothing and the
  // markup stays clean.
  var rowOrder = new WeakMap();

  function applyBodyOrder(disp) {
    var sig = disp.join(",");
    ownBodies().forEach(function (tb) {
      Array.prototype.forEach.call(tb.children, function (row) {
        if (row.tagName !== "TR") return;
        var prev = rowOrder.get(row);
        if (prev === sig) return;
        // Skip colspan / section-header rows: their cells don't map 1:1 onto
        // the column set (the interfaces table's group headers, empty states).
        if (row.children.length !== colIds.length) return;
        var curIdxOf = srcIdxOf;
        if (prev) {
          curIdxOf = {};
          prev.split(",").forEach(function (id, p) { curIdxOf[id] = p; });
        }
        var kids = Array.prototype.slice.call(row.children);
        if (placeInOrder(row, disp.map(function (id) { return kids[curIdxOf[id]]; }))) {
          rowOrder.set(row, sig);
        }
      });
    });
  }

  // Re-apply the order after the page re-renders its tbody. Only tbody
  // childList is observed, so our own cell moves (a mutation on the ROW) can't
  // re-trigger it. Installed lazily — a table left in authored order pays
  // nothing. Self-disconnects once the table is detached.
  var orderObserver = null;
  function ensureOrderObserver() {
    if (orderObserver || typeof MutationObserver !== "function") return;
    var bodies = ownBodies();
    if (!bodies.length) return;
    orderObserver = new MutationObserver(function () {
      if (!tableEl.isConnected) { orderObserver.disconnect(); orderObserver = null; return; }
      if (isDefaultOrder()) return;
      applyBodyOrder(displayIds());
    });
    bodies.forEach(function (tb) { orderObserver.observe(tb, { childList: true }); });
  }

  function applyColumnOrder() {
    var disp = displayIds();
    placeInOrder(headerRow, disp.map(function (id) { return ths[srcIdxOf[id]]; }));
    placeInOrder(colgroup, disp.map(function (id) { return cols[srcIdxOf[id]]; }));
    applyBodyOrder(disp);
    if (!isDefaultOrder()) ensureOrderObserver();
  }

  // Per-table <style> block holding hide rules. Targeted by data-sf-table-id
  // so multiple tables on the same page don't collide.
  var tableId = tableEl.getAttribute("data-sf-table-id");
  if (!tableId) {
    tableId = "sftbl-" + Math.random().toString(36).slice(2, 9);
    tableEl.setAttribute("data-sf-table-id", tableId);
  }
  var styleEl = document.getElementById("sf-style-" + tableId);
  if (!styleEl) {
    styleEl = document.createElement("style");
    styleEl.id = "sf-style-" + tableId;
    document.head.appendChild(styleEl);
  }

  // Utility-column track (checkbox / favourite star). 34, not 20: a ~16px box
  // in a 20px track has 2px either side, and the gap on its right also carries
  // the next cell's padding — so it read as left-hugging. 34 leaves even air
  // and still costs less than a data column.
  var FIXED_COL_W = 34;
  // Floor under EVERY width this helper writes. A column may be squeezed to a
  // 5px sliver — enough to see it's still there, and enough to grab its own
  // resize handle and pull it back out — but never to 0px, which reads as "the
  // column is gone" and leaves the operator nothing to drag. Deliberately far
  // below anything readable: the point is existence, not legibility, so an
  // operator packing many columns into one screen can park the ones they don't
  // need at a sliver instead of hiding them outright.
  var MIN_COL_W = 5;
  // Below this a column renders as mostly padding and its header label wraps a
  // letter per line, which stretches the whole thead. The auto-fill column is
  // floored here so a table that overflows scrolls horizontally instead of
  // ballooning its header height.
  var AUTOFILL_MIN_W = 36;
  // Width the operator handed from the auto-fill column to the static-width
  // column on its right ({ id, px }) by dragging the divider between them —
  // the Events table's Message | User border. That column keeps its declared /
  // content width as its floor and carries this on top, so narrowing the
  // auto-fill column moves its right edge instead of being undone by the fit
  // pass. Applied only while `id` is still the column right of the auto-fill
  // one (a hide or reorder that changes the pair leaves it inert).
  var trailGive = null;
  var widths = {};
  var hidden = {};
  var alwaysHidden = {};

  // Pin fixed utility columns to FIXED_COL_W up front so every applyWidths()
  // call honors them — otherwise, in table-layout:fixed, a column with no
  // width entry would absorb leftover space and balloon past its 20px floor.
  colIds.forEach(function (id, i) {
    if (!noResize[id]) return;
    var declared = parseFloat(ths[i].style.width);
    widths[id] = declared > 0 ? declared : FIXED_COL_W;
  });

  // Pin static-width columns to the width DECLARED on their <th>, not to a
  // measured render. These columns carry no drag handle, so a first render that
  // measured them crushed locks that width in permanently with no operator
  // recourse — and auto layout crushes readily: `overflow-wrap: anywhere` on
  // `thead th` makes a header's min-content one character, so an over-committed
  // table can squeeze a declared 120px column down to ~40px. The declared width
  // is the single source of truth (setPrefs ignores stale saved widths for them
  // the same way it does for the utility columns).
  ths.forEach(function (th, i) {
    if (!fixedW[colIds[i]]) return;
    var declaredW = parseFloat(th.style.width);
    if (declaredW > 0) widths[colIds[i]] = declaredW;
  });

  // Declared-seed columns (data-col-seed="declared"): RESIZABLE — they keep
  // their drag handle and the operator's saved width wins via setPrefs — but
  // their starting width is the one declared on the <th>, not a measured
  // render. For a table whose first paint is unrepresentative (the Wireless
  // table on a FortiGate's tab draws only colspan AP headings first, so a
  // measured seed caught IP and Power at their header widths).
  var seedDeclared = {};
  ths.forEach(function (th, i) {
    var id = colIds[i];
    if (th.getAttribute("data-col-seed") !== "declared" || !isResizableCol(id)) return;
    var declaredW = parseFloat(th.style.width);
    if (!(declaredW > 0)) return;
    seedDeclared[id] = true;
    widths[id] = declaredW;
  });

  // Seed default-hidden columns. A <th data-col-default-hidden="true"> starts
  // hidden until the user enables it. Saved prefs override this via setPrefs:
  // a `shown` snapshot un-hides anything the user explicitly turned on, so the
  // default only applies to columns the user has never made a choice about
  // (notably newly added columns, absent from older saved prefs).
  ths.forEach(function (th, i) {
    if (!required[colIds[i]] && th.getAttribute("data-col-default-hidden") === "true") {
      hidden[colIds[i]] = true;
    }
    // The checkbox column is never drawn — rows are selected by clicking them
    // (app.js → row selection) — so its <col> must not hold a track either.
    // Not an operator choice, so it never reaches the saved prefs.
    if (th.classList.contains("cb-col")) { hidden[colIds[i]] = true; alwaysHidden[colIds[i]] = true; }
  });

  // Below this a column is mostly padding: the 1rem horizontal cell padding on
  // each side plus borders is ~33px, and a table cell's border box can't render
  // narrower than its own padding — so a column dragged to the MIN_COL_W sliver
  // would stop dead around 33px with the floor looking broken. Those columns
  // get their padding dropped (below) so the width a column is given is the
  // width it renders at.
  var NARROW_COL_W = 36;

  // One generated stylesheet per table, carrying both position-dependent rules:
  // hidden columns, and padding-free narrow ones. nth-child indexes are DISPLAY
  // positions — a reordered table's cells sit at different offsets than their
  // authored ones. Written only on change: this runs on every resize-drag frame
  // (from applyWidths), and replacing a stylesheet's text invalidates style for
  // the whole table.
  function rewriteHideStyle() {
    var rules = [];
    var sel = 'table[data-sf-table-id="' + tableId + '"]';
    displayIds().forEach(function (id, pos) {
      var n = pos + 1;
      if (hidden[id]) {
        rules.push(sel + ' > thead > tr:not([data-band-row]) > :nth-child(' + n + ') { display: none; }');
        rules.push(sel + ' > tbody > tr > :nth-child(' + n + ') { display: none; }');
        rules.push(sel + ' > colgroup > col:nth-child(' + n + ') { display: none; }');
        return;
      }
      // Utility columns (cb/fav) already carry their own tight padding.
      if (noResize[id]) return;
      // The rendered width, not the stored base: the fit pass stretches
      // columns, and it owns the auto-fill column's width outright.
      var w = parseFloat(cols[srcIdxOf[id]].style.width) || 0;
      // `>` not `>=`: a column sitting exactly ON the threshold is the worst
      // case — too narrow to hold its label, but not stripped of the padding
      // that is squeezing it. It gets the strip.
      if (!w || w > NARROW_COL_W) return;
      rules.push(sel + ' > thead > tr:not([data-band-row]) > :nth-child(' + n + '),');
      // overflow:hidden as well: a header's filter control and a cell's button
      // group have their own intrinsic widths, and at a sliver they'd paint
      // over the neighboring column instead of being clipped by it.
      rules.push(sel + ' > tbody > tr > :nth-child(' + n + ') { padding-left: 1px; padding-right: 1px; overflow: hidden; }');
    });
    var text = rules.join("\n");
    if (styleEl.textContent !== text) styleEl.textContent = text;
  }

  // Source index of the rightmost visible, resizable (non-utility) column —
  // "rightmost" in DISPLAY order, so it follows a drag-reorder. This column is
  // deliberately left without an explicit width so it auto-fills the remaining
  // space — keeping its right edge pinned to the table border (no trailing
  // gap). It recomputes as columns are hidden/shown/reordered.
  function lastVisibleResizableIdx() {
    var disp = displayIds();
    for (var k = disp.length - 1; k >= 0; k--) {
      if (!hidden[disp[k]] && isResizableCol(disp[k])) return srcIdxOf[disp[k]];
    }
    return -1;
  }

  // Source index of the column on the auto-fill column's RIGHT when that is a
  // static-width one (`data-col-no-resize` / `data-col-fit="content"`), else
  // -1. That pair is the one divider the auto-fill column can be dragged at:
  // the static column takes the width the auto-fill one gives up (trailGive).
  // A utility column (cb/fav) there, or nothing, leaves the handle hidden —
  // the auto-fill column's right edge is then the table's own border.
  function trailAbsorberIdx(lastIdx) {
    if (lastIdx < 0) return -1;
    var disp = displayIds();
    for (var k = disp.indexOf(colIds[lastIdx]) + 1; k > 0 && k < disp.length; k++) {
      if (hidden[disp[k]]) continue;
      return fixedW[disp[k]] ? srcIdxOf[disp[k]] : -1;
    }
    return -1;
  }

  /** The width trailGive adds to column `absIdx`, or 0 when it is not the absorber. */
  function giveFor(absIdx) {
    if (absIdx < 0 || !trailGive || trailGive.id !== colIds[absIdx]) return 0;
    return trailGive.px > 0 ? trailGive.px : 0;
  }

  function applyWidths() {
    var lastIdx = lastVisibleResizableIdx();
    var absIdx = trailAbsorberIdx(lastIdx);
    var give = giveFor(absIdx);
    var anyWidth = false;
    colIds.forEach(function (id, i) {
      if (i === lastIdx) {
        // Auto-fill column: its width is owned by fitColumnsToContainer
        // (scheduled below), which computes it arithmetically. Never clear it
        // here — a transient un-sizing shrinks the table for one layout pass,
        // and when the table overflows horizontally that clamps the wrapper's
        // scrollLeft, yanking the view back left on every resize-drag frame.
      } else {
        var w = widths[id];
        if (typeof w === "number" && w > 0) {
          cols[i].style.width = (Math.max(MIN_COL_W, w) + (i === absIdx ? give : 0)) + "px";
          anyWidth = true;
        } else {
          cols[i].style.width = "";
        }
      }
    });
    tableEl.style.tableLayout = anyWidth ? "fixed" : "";
    rewriteHideStyle();
    scheduleColumnFit();
  }

  // NOT a floor (that's MIN_COL_W) — the width handed to a column that was
  // never measurable, so it lands somewhere readable rather than at the sliver
  // an operator would have had to choose deliberately.
  var UNMEASURED_COL_W = 40;
  var fitScheduled = false;

  /**
   * A column's BASE width — the operator's dragged / seeded / declared width,
   * never a stretched render. The fit pass below writes stretched widths onto
   * the <col> elements, so reading those back as the input would make its own
   * arithmetic self-fulfilling (every pass would treat the last result as the
   * new base and the distribution would never converge on the same answer).
   */
  function baseWidthOf(i) {
    var w = widths[colIds[i]];
    if (typeof w === "number" && w > 0) return w;
    var spec = parseFloat(cols[i].style.width);
    if (spec > 0) return spec;
    return ths[i].getBoundingClientRect().width || 0;
  }

  function setColWidth(i, px) {
    // Write only on change so the ResizeObserver below doesn't re-fire on
    // every pass.
    var next = px + "px";
    if (cols[i].style.width !== next) cols[i].style.width = next;
  }

  // Sizes the visible columns so their sum is EXACTLY the container's content
  // width, leaving no trailing gap at the table's right border. When the base
  // widths sum narrower than the container, the leftover is distributed across
  // every resizable column in proportion to its base width — not dumped whole
  // onto the rightmost one, which is what left a narrow table (Users, Roles,
  // Group Mappings) with cramped columns and one enormous last column holding
  // all the blank space. Columns pinned to a declared width — utility (cb/fav)
  // and static-width (`data-col-no-resize`) — are the "honor the declared
  // width" tier and never stretch; they're subtracted from the budget first.
  //
  // Computed arithmetically — NEVER by clearing a width and measuring the
  // auto-fill result: a transient clear shrinks the table for one layout pass,
  // and when the table overflows horizontally that clamps the wrapper's
  // scrollLeft and yanks the view back left (the drag-while-scrolled bug).
  // Always writing explicit widths also covers both fixed-layout quirks in one
  // place:
  //  - colspan first <tbody> row (interfaces table's section header): an
  //    auto-width column has no per-column width basis, so fixed layout
  //    strands the leftover as a trailing gap instead of growing the column.
  //  - CRUSHED column: when the other visible columns already sum past the
  //    container, fixed layout gives an auto column ~0px — invisible, with
  //    its header content painting past the table border into overflow the
  //    wrapper's scrollbar can't reach. Rescue with the column's
  //    saved/measured width so the table grows and the scrollbar covers it.
  /** What table width:100% resolves against (the parent's content box); 0 off-screen. */
  function containerContentWidth() {
    var tableRect = tableEl.getBoundingClientRect();
    if (!tableRect.width) return 0;
    var parent = tableEl.parentElement;
    if (!parent) return tableRect.width;
    var pcs = getComputedStyle(parent);
    return parent.clientWidth - (parseFloat(pcs.paddingLeft) || 0) - (parseFloat(pcs.paddingRight) || 0);
  }

  function fitColumnsToContainer() {
    var lastIdx = lastVisibleResizableIdx();
    if (lastIdx < 0) return;
    var availW = containerContentWidth();
    if (!availW) return;                            // off-screen; nothing to measure
    // Walked in DISPLAY order so the rounding residual lands on the column the
    // operator actually sees last (== lastIdx, by construction).
    var flex = [], flexSum = 0, fixedSum = 0;
    displayIds().forEach(function (id) {
      if (hidden[id]) return;
      var i = srcIdxOf[id];
      var w = baseWidthOf(i);
      if (isResizableCol(id)) { flex.push(i); flexSum += w; }
      else fixedSum += w;
    });
    if (!flex.length) return;
    // The width handed to the static column right of the auto-fill one
    // (trailGive) comes out of the room BEFORE the resizable columns share it,
    // and is the first thing given back when the container is too narrow — an
    // operator who narrowed Message to widen User should not get a horizontal
    // scrollbar while User still holds spare width.
    var absIdx = trailAbsorberIdx(lastIdx);
    var give = giveFor(absIdx);
    // Only once the column has a base of its own: an unmeasured one would read
    // its base back off the <col> this writes, and compound the give each pass.
    if (absIdx >= 0 && typeof widths[colIds[absIdx]] === "number") {
      var effGive = Math.max(0, Math.min(give, Math.floor(availW - fixedSum - flexSum)));
      setColWidth(absIdx, Math.max(MIN_COL_W, baseWidthOf(absIdx)) + effGive);
      fixedSum += effGive;
    }
    var budget = Math.floor(availW - fixedSum);     // px the resizable columns share

    if (flexSum > 0 && budget - flexSum >= 1) {
      // Slack to spread: scale every resizable column up proportionally.
      var scale = budget / flexSum;
      var assigned = 0;
      for (var k = 0; k < flex.length - 1; k++) {
        var base = baseWidthOf(flex[k]);
        // A zero base means the column was never measurable (nothing seeded,
        // nothing saved) — scaling it keeps it at 0px, i.e. invisible. Give it
        // a readable default instead; the last column absorbs the difference.
        var w = base > 0 ? Math.floor(base * scale) : UNMEASURED_COL_W;
        setColWidth(flex[k], w);
        assigned += w;
      }
      setColWidth(flex[flex.length - 1], Math.max(MIN_COL_W, budget - assigned));
      rewriteHideStyle();
      return;
    }

    // Exactly filled or over-committed: base widths stand and the last column
    // takes what's left. Rewritten rather than left alone because this pass
    // also runs on its own from the ResizeObserver — a container SHRINK has to
    // roll back the stretched widths an earlier pass wrote.
    var others = 0;
    flex.forEach(function (i) {
      if (i === lastIdx) return;
      var bw = baseWidthOf(i);
      // Written raw, not rounded, so the string matches what `applyWidths` puts
      // on the same <col> — otherwise the two passes would trade 137.5px for
      // 138px on every render.
      setColWidth(i, bw);
      others += bw;
    });
    var target = Math.floor(availW - fixedSum - others);
    // Over-committed means the auto-fill column's leftover is narrower than its
    // own saved/measured width — and there it KEEPS that width, like every
    // other column in this branch, so the row overflows into the wrapper's
    // horizontal scroll. Taking only the leftover squeezed it to the floor
    // with the table exactly filling the wrapper: its cells cut to "▲…" and,
    // the table not overflowing, no scrollbar to reach them with (the SD-WAN
    // Members Link column).
    var savedW = widths[colIds[lastIdx]];
    if (typeof savedW === "number" && savedW > target) target = savedW;
    // Never starve the auto-fill column: once it is narrower than its label's
    // min-content the header wraps a letter per line and stretches the whole
    // thead. A width declared on the th is an explicit statement of how much
    // the column needs, so it wins; otherwise fall back to AUTOFILL_MIN_W
    // (which also covers a saved sliver). Overflow goes to the wrapper's
    // horizontal scroll, which is recoverable — a 124px-tall header is not.
    var declaredLast = parseFloat(ths[lastIdx].style.width) || 0;
    target = Math.max(target, AUTOFILL_MIN_W, declaredLast);
    setColWidth(lastIdx, target);
    rewriteHideStyle();
  }
  function scheduleColumnFit() {
    if (typeof requestAnimationFrame !== "function") { fitColumnsToContainer(); return; }
    if (fitScheduled) return;
    fitScheduled = true;
    requestAnimationFrame(function () { fitScheduled = false; fitColumnsToContainer(); });
  }

  /**
   * Fold the widths the fit pass stretched back into `widths`, so they become
   * the base for what follows. Called at the start of a resize drag: the stored
   * base can sum narrower than the container, and a drag that moved a base
   * pixel would then move the divider by more than one screen pixel. After
   * committing, the base sums to the container width, so the drag tracks the
   * pointer 1:1 and creates no new slack for the fit pass to redistribute —
   * an operator narrowing a column widens its neighbour, never everything.
   */
  function commitStretchedWidths() {
    colIds.forEach(function (id, i) {
      if (hidden[id] || !isResizableCol(id)) return;
      var spec = parseFloat(cols[i].style.width);
      if (spec > 0) widths[id] = Math.round(spec);
    });
  }

  function ensureAllWidthsMeasured() {
    // Capture rendered widths on first resize so switching to fixed layout
    // doesn't collapse the columns the user hasn't touched yet.
    colIds.forEach(function (id, i) {
      if (widths[id] != null) return;
      var rect = ths[i].getBoundingClientRect();
      if (rect.width > 0) widths[id] = Math.round(rect.width);
    });
  }

  /** Horizontal padding + borders of a cell, in px. */
  function cellChromeX(cell) {
    var cs = getComputedStyle(cell);
    return (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0) +
           (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.borderRightWidth) || 0);
  }

  /**
   * The width column `i` needs to show its header label and every rendered
   * body cell without truncating — what a double-click on its handle sizes it
   * to. Each cell's content is cloned into an absolutely-positioned
   * max-content, nowrap probe appended INSIDE that cell, so the page's
   * descendant selectors (`.data-table td .badge`) still style it the way the
   * real content is styled; the probe is removed in the same task, so nothing
   * paints. The header measures only its label + sort icon (`.sf-header`) —
   * the filter input under it has an intrinsic width of its own and would size
   * every text column to the input rather than the label.
   */
  function contentWidthOf(i) {
    var pos = displayIds().indexOf(colIds[i]);
    // A column squeezed under NARROW_COL_W has had its padding stripped by
    // rewriteHideStyle; once fitted it gets it back, so measure with the
    // padding a normal cell in the same row carries.
    var narrow = (parseFloat(cols[i].style.width) || 0) <= NARROW_COL_W;
    function chromeFor(row, cell) {
      if (!narrow) return cellChromeX(cell);
      var disp = displayIds();
      for (var k = 0; k < row.children.length; k++) {
        var id = disp[k];
        if (k === pos || !id || hidden[id] || !isResizableCol(id)) continue;
        if ((parseFloat(cols[srcIdxOf[id]].style.width) || 0) > NARROW_COL_W) return cellChromeX(row.children[k]);
      }
      return cellChromeX(cell);
    }
    function measure(cell, nodes) {
      var probe = document.createElement("span");
      probe.className = "sf-autofit-probe";
      probe.style.cssText = "position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;" +
        "display:inline-block;width:max-content;white-space:nowrap;";
      Array.prototype.forEach.call(nodes, function (n) {
        // The resize handle is absolutely positioned and sizes nothing.
        if (n.nodeType === 1 && n.classList.contains("sf-resize-handle")) return;
        probe.appendChild(n.cloneNode(true));
      });
      cell.appendChild(probe);
      var w = probe.getBoundingClientRect().width || 0;
      cell.removeChild(probe);
      return w;
    }
    var th = ths[i];
    var sfHeader = th.querySelector(".sf-header");
    var best = measure(th, sfHeader ? [sfHeader] : th.childNodes) + chromeFor(headerRow, th);
    ownBodies().forEach(function (tb) {
      Array.prototype.forEach.call(tb.children, function (row) {
        // Colspan / section-header rows don't map onto the column set.
        if (row.tagName !== "TR" || row.children.length !== colIds.length) return;
        var cell = row.children[pos];
        if (!cell || !cell.childNodes.length) return;
        var w = measure(cell, cell.childNodes);
        if (w > 0) best = Math.max(best, w + chromeFor(row, cell));
      });
    });
    return Math.ceil(best);
  }

  /**
   * Double-click on a handle: size its column to fit its content. Behaves like
   * a drag to that width — the delta is traded with the right neighbour, so
   * the rest of the table stays put — except that a neighbour asked to GIVE
   * width only gives down to its own content width; whatever it can't give
   * widens the table into the wrapper's horizontal scroll instead of
   * truncating the column next door. Capped at the container width so one
   * long notes cell can't push a column off the screen.
   */
  /**
   * The floor a drag or autofit may take the auto-fill column to — the same
   * one the fit pass enforces (AUTOFILL_MIN_W, raised by a width declared on
   * its th), so the column never lands where the next pass would undo it.
   */
  function autofillFloor(lastIdx) {
    return Math.max(AUTOFILL_MIN_W, parseFloat(ths[lastIdx].style.width) || 0);
  }

  /** Set the auto-fill column's width and the matching give on `absIdx`. */
  function setTrailSplit(lastIdx, absIdx, lastW, givePx) {
    widths[colIds[lastIdx]] = Math.round(lastW);
    var px = Math.max(0, Math.round(givePx));
    trailGive = px > 0 ? { id: colIds[absIdx], px: px } : null;
  }

  /**
   * Resize drag on the auto-fill column's handle: the divider between it and
   * the static-width column on its right. Narrowing the auto-fill column hands
   * the width to that column (trailGive); widening takes it back, and past
   * zero give it grows the auto-fill column into the wrapper's horizontal
   * scroll, as an over-committed table does. 1:1 against what is on screen.
   */
  function startTrailDrag(lastIdx, absIdx, startX) {
    ensureAllWidthsMeasured();
    commitStretchedWidths();
    var startW = parseFloat(cols[lastIdx].style.width) || widths[colIds[lastIdx]] ||
      ths[lastIdx].getBoundingClientRect().width;
    // Width the absorber shows beyond its own base right now — what the fit
    // pass actually granted, which can be less than the stored give when the
    // container is narrow.
    var absBase = widths[colIds[absIdx]] || 0;
    var startGive = Math.max(0, (parseFloat(cols[absIdx].style.width) || absBase) - absBase);
    var floor = autofillFloor(lastIdx);
    function onMove(ev) {
      var d = Math.max(-(startW - floor), ev.clientX - startX);
      setTrailSplit(lastIdx, absIdx, startW + d, startGive - d);
      applyWidths();
    }
    function onUp() {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.classList.remove("sf-resizing");
      if (typeof options.onChange === "function") options.onChange();
    }
    document.body.classList.add("sf-resizing");
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  /**
   * The narrowest the auto-fill column may go when nothing sits on its right:
   * the width at which the row exactly fills the container (its right edge on
   * the table border), never under its own floor. Below that the fit pass
   * would re-spread the slack across every column. Read after
   * commitStretchedWidths, so the other columns' bases are what is on screen.
   */
  function edgeMinWidth(lastIdx) {
    var others = 0;
    colIds.forEach(function (id, i) {
      if (i !== lastIdx && !hidden[id]) others += baseWidthOf(i);
    });
    return Math.max(autofillFloor(lastIdx), Math.floor(containerContentWidth() - others));
  }

  /**
   * Resize drag on the auto-fill column's handle when its right edge is the
   * table's own border. Width narrowed off the other columns lands on this one
   * (each drag trades with its right neighbour), so in a table wider than its
   * container it ends up holding all of it — and with no handle of its own the
   * operator could never take the row's width back down (the Assets list's
   * Last Seen, 2026-12-02). Narrowing shortens the row until it fills the
   * container exactly and stops there; widening grows it into the wrapper's
   * horizontal scroll.
   */
  function startEdgeDrag(lastIdx, startX) {
    ensureAllWidthsMeasured();
    commitStretchedWidths();
    var id = colIds[lastIdx];
    var startW = parseFloat(cols[lastIdx].style.width) || widths[id] ||
      ths[lastIdx].getBoundingClientRect().width;
    var minW = edgeMinWidth(lastIdx);
    function onMove(ev) {
      widths[id] = Math.round(Math.max(minW, startW + (ev.clientX - startX)));
      applyWidths();
    }
    function onUp() {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.classList.remove("sf-resizing");
      if (typeof options.onChange === "function") options.onChange();
    }
    document.body.classList.add("sf-resizing");
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }

  function autofitColumn(i) {
    if (i === lastVisibleResizableIdx()) {
      // The auto-fill column fits like a drag on its divider: what it gives up
      // (or takes back) is the static column's give on its right.
      var absAt = trailAbsorberIdx(i);
      if (absAt < 0) {
        // Nothing on its right: fit to content, never narrower than the width
        // that fills the container.
        ensureAllWidthsMeasured();
        commitStretchedWidths();
        var edgeFit = contentWidthOf(i);
        if (!(edgeFit > 0)) return;
        widths[colIds[i]] = Math.round(Math.max(edgeMinWidth(i), edgeFit));
        applyWidths();
        if (typeof options.onChange === "function") options.onChange();
        return;
      }
      ensureAllWidthsMeasured();
      commitStretchedWidths();
      var parentEl = tableEl.parentElement;
      var capW = (parentEl && parentEl.clientWidth) || tableEl.getBoundingClientRect().width || 0;
      var fitW = contentWidthOf(i);
      if (!(fitW > 0)) return;
      if (capW > 0) fitW = Math.min(fitW, capW);
      fitW = Math.max(autofillFloor(i), fitW);
      var curW = parseFloat(cols[i].style.width) || widths[colIds[i]] || 0;
      var absBaseW = widths[colIds[absAt]] || 0;
      var curGive = Math.max(0, (parseFloat(cols[absAt].style.width) || absBaseW) - absBaseW);
      setTrailSplit(i, absAt, fitW, curGive + (curW - fitW));
      applyWidths();
      if (typeof options.onChange === "function") options.onChange();
      return;
    }
    ensureAllWidthsMeasured();
    commitStretchedWidths();
    var id = colIds[i];
    var parent = tableEl.parentElement;
    var cap = (parent && parent.clientWidth) || tableEl.getBoundingClientRect().width || 0;
    var fit = contentWidthOf(i);
    if (!(fit > 0)) return;
    if (cap > 0) fit = Math.min(fit, cap);
    fit = Math.max(MIN_COL_W, fit);
    var startW = widths[id] || ths[i].getBoundingClientRect().width;
    var d = fit - startW;
    var lastIdx = lastVisibleResizableIdx();
    var dispNow = displayIds();
    for (var nk = dispNow.indexOf(id) + 1; nk > 0 && nk < dispNow.length; nk++) {
      var nId = dispNow[nk];
      if (hidden[nId] || !isResizableCol(nId)) continue;
      var nIdx = srcIdxOf[nId];
      // The auto-fill column trades like any other neighbour (its committed
      // width is what is on screen), never below its own floor.
      var startWNext = widths[nId] || ths[nIdx].getBoundingClientRect().width;
      if (d < 0) widths[nId] = Math.round(startWNext - d);
      else {
        var keep = contentWidthOf(nIdx);
        if (nIdx === lastIdx) keep = Math.max(keep, autofillFloor(lastIdx));
        var give = Math.max(0, Math.min(d, startWNext - keep));
        widths[nId] = Math.round(startWNext - give);
      }
      break;
    }
    widths[id] = fit;
    applyWidths();
    if (typeof options.onChange === "function") options.onChange();
  }

  ths.forEach(function (th, i) {
    if (!isResizableCol(colIds[i])) return;        // utility + static-width columns get no handle
    if (th.querySelector(".sf-resize-handle")) return;
    // Only force a positioning context when the th has none. Setting inline
    // position:relative on a th whose stylesheet says position:sticky would
    // kill the sticky header (ip-panel); sticky is itself a containing block
    // for the absolute resize handle, so it needs no override.
    if (getComputedStyle(th).position === "static") th.style.position = "relative";
    var handle = document.createElement("span");
    handle.className = "sf-resize-handle";
    handle.title = "Drag to resize · double-click to fit";
    th.appendChild(handle);
    handle.addEventListener("click", function (e) { e.stopPropagation(); });
    handle.addEventListener("dblclick", function (e) {
      e.preventDefault();
      e.stopPropagation();
      autofitColumn(i);
    });
    handle.addEventListener("mousedown", function (e) {
      e.preventDefault();
      e.stopPropagation();
      // The auto-fill column's handle is the divider with the static-width
      // column on its right: dragging trades width with that column's give.
      // With no such column its right edge is the table border, and the drag
      // changes the row's own width.
      if (i === lastVisibleResizableIdx()) {
        var absAt = trailAbsorberIdx(i);
        if (absAt >= 0) startTrailDrag(i, absAt, e.clientX);
        else startEdgeDrag(i, e.clientX);
        return;
      }
      ensureAllWidthsMeasured();
      commitStretchedWidths();   // drag against what's on screen, 1:1
      var id = colIds[i];
      var startX = e.clientX;
      var startW = widths[id] || ths[i].getBoundingClientRect().width;
      // Divider behavior: a drag only affects the column on each side of the
      // handle. Find the next visible, resizable column to the right — the
      // "right neighbor" we trade width with (skip hidden / fixed columns).
      // Walked in DISPLAY order so a reordered table trades with the column
      // the operator actually sees to the right of the handle.
      var lastIdx = lastVisibleResizableIdx();
      var dispNow = displayIds();
      var nIdx = -1;
      for (var nk = dispNow.indexOf(id) + 1; nk > 0 && nk < dispNow.length; nk++) {
        if (!hidden[dispNow[nk]] && isResizableCol(dispNow[nk])) { nIdx = srcIdxOf[dispNow[nk]]; break; }
      }
      // Trade width 1:1 with the neighbor so every other column stays put —
      // the auto-fill column included. Its committed width is what is on
      // screen, so it trades like any other; leaving it to "absorb the delta"
      // meant a wider drag kept its saved width and pushed the table past its
      // border into the scroll, and a narrower one re-spread the slack across
      // every column, so the divider moved less than the pointer. It stops at
      // its own floor (AUTOFILL_MIN_W / declared), not the sliver.
      var nId = nIdx >= 0 ? colIds[nIdx] : null;
      var startWNext = nId ? (widths[nId] || ths[nIdx].getBoundingClientRect().width) : null;
      var nextFloor = (nIdx >= 0 && nIdx === lastIdx) ? autofillFloor(lastIdx) : MIN_COL_W;
      function onMove(ev) {
        var dx = ev.clientX - startX;
        if (startWNext != null) {
          // Clamp so neither the dragged column nor its neighbor goes below its floor.
          var d = Math.max(-(startW - MIN_COL_W), Math.min(Math.max(0, startWNext - nextFloor), dx));
          widths[id] = Math.round(startW + d);
          widths[nId] = Math.round(startWNext - d);
        } else {
          widths[id] = Math.max(MIN_COL_W, Math.round(startW + dx));
        }
        applyWidths();
      }
      function onUp() {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        document.body.classList.remove("sf-resizing");
        if (typeof options.onChange === "function") options.onChange();
      }
      document.body.classList.add("sf-resizing");
      document.addEventListener("mousemove", onMove);
      document.addEventListener("mouseup", onUp);
    });
  });

  // Seed table-layout:fixed so cells can truncate (an ellipsis only renders
  // with a bounded column width). Measure each visible column's natural render
  // width and lock it in; the cb/fav utility columns are pinned to FIXED_COL_W.
  // Bail if any visible column measures 0 — that means the table was rendered
  // off-screen (inactive SPA section, getBoundingClientRect == 0); leaving it
  // in auto-layout avoids collapsing columns, and a later visible re-render (or
  // setPrefs restoring saved widths) seeds it then. Saved prefs still override
  // per-column afterward via setPrefs. cb/fav are already pinned to FIXED_COL_W.
  (function seedFixedLayout() {
    var measured = {};
    var visibleIds = colIds.filter(function (id) { return !hidden[id]; });
    var ok = visibleIds.every(function (id) {
      if (noResize[id]) return true; // already pinned to FIXED_COL_W
      if (seedDeclared[id]) return true; // seeded from its declared <th> width
      var idx = colIds.indexOf(id);
      var w = ths[idx].getBoundingClientRect().width;
      if (w > 0) { measured[id] = Math.round(w); return true; }
      return false;
    });
    if (!ok) return;
    visibleIds.forEach(function (id) {
      if (widths[id] == null) widths[id] = measured[id];
    });
    applyWidths();
  })();

  // Size each content-fit column to its widest cell (header label included).
  // Capped at a third of the container so one runaway value can't crowd out
  // the prose columns; the cell truncates past that. Returns whether every
  // visible fit column could be measured (false while the table is off-screen).
  var fitContentIds = Object.keys(fitContent);
  function refitContentColumns() {
    if (!fitContentIds.length) return true;
    var parent = tableEl.parentElement;
    var cap = Math.floor(((parent && parent.clientWidth) || 0) / 3);
    var measuredAll = true, changed = false;
    fitContentIds.forEach(function (id) {
      if (hidden[id]) return;
      var i = srcIdxOf[id];
      var w = contentWidthOf(i);
      if (!(w > 0) || !cap) { measuredAll = false; return; }
      w = Math.max(MIN_COL_W, Math.min(w, cap));
      if (widths[id] !== w) { widths[id] = w; changed = true; }
    });
    if (changed) applyWidths();
    return measuredAll;
  }
  var fitContentMeasured = refitContentColumns();
  // childList on the tbody only (not its subtree): a page repaint replaces the
  // rows, while the measuring probe and the column-order pass touch cells.
  if (fitContentIds.length && typeof MutationObserver === "function") {
    var fitContentMo = new MutationObserver(function () {
      if (!tableEl.isConnected) { fitContentMo.disconnect(); return; }
      fitContentMeasured = refitContentColumns();
    });
    ownBodies().forEach(function (tb) { fitContentMo.observe(tb, { childList: true }); });
  }

  // Re-fit the columns when the table becomes measurable (revealed from an
  // inactive tab) or the container resizes. The parent is observed too: with
  // every column pinned to an explicit width, a container SHRINK doesn't
  // change the table's own size (fixed layout keeps the column sum), so only
  // the parent resize reveals that the stretch has to be given back.
  // Self-disconnects once the table is detached (every re-render builds a
  // fresh table + observer), so observers don't accumulate across the
  // interface table's refresh ticks.
  if (typeof ResizeObserver === "function") {
    var columnFitRo = new ResizeObserver(function () {
      if (!tableEl.isConnected) { columnFitRo.disconnect(); return; }
      // A content-fit column measured while hidden (an inactive tab) is sized
      // the first time the table can be measured.
      if (!fitContentMeasured) fitContentMeasured = refitContentColumns();
      scheduleColumnFit();
    });
    columnFitRo.observe(tableEl);
    if (tableEl.parentElement) columnFitRo.observe(tableEl.parentElement);
  }

  // Floating gear pinned to the top-right CORNER of the table's scroll
  // wrapper. It used to live inside the rightmost visible <th>, which meant a
  // horizontally-overflowing table forced the operator to scroll right to
  // find it. It now sits in a zero-height position:relative anchor <div>
  // inserted immediately BEFORE the scroll wrapper — outside the overflow
  // container, so scrolling (horizontal, or the sticky wrapper's internal
  // vertical) never moves it. On .table-wrapper-sticky pages the header row
  // is sticky at the wrapper top, so the gear stays visually attached to the
  // header. Revealed on wrapper hover via JS (it's no longer a thead
  // descendant, so the old CSS :hover reveal can't reach it); a short hide
  // delay lets the pointer cross from the wrapper onto the gear (which is
  // painted on top of the wrapper, so entering it fires the wrapper's
  // mouseleave first).
  var gearWrap = null;
  // The anchor host: the direct-parent scroll container when there is one
  // (every list page + asset-detail table wraps its <table> in a
  // .table-wrapper with overflow auto), else the table itself.
  var gearHost = (function () {
    var p = tableEl.parentElement;
    if (p && p !== document.body && /(auto|scroll)/.test(getComputedStyle(p).overflowX)) return p;
    return tableEl;
  })();
  // Idempotency across re-setups (applyTableLayout re-runs after every
  // render): an anchor stamped with this table's id and still holding a gear
  // means the same table DOM was set up before — keep the existing gear and
  // its listeners. A stale anchor from a replaced table render is emptied and
  // reclaimed.
  var gearAnchor = (function () {
    var prev = gearHost.previousElementSibling;
    return (prev && prev.classList && prev.classList.contains("sf-col-gear-anchor")) ? prev : null;
  })();
  if (ths.length > 0 && gearAnchor && gearAnchor.getAttribute("data-sf-for") === tableId &&
      gearAnchor.querySelector(".sf-col-gear-wrap")) {
    gearWrap = gearAnchor.querySelector(".sf-col-gear-wrap");
  } else if (ths.length > 0) {
    if (!gearAnchor) {
      gearAnchor = document.createElement("div");
      gearAnchor.className = "sf-col-gear-anchor";
      gearHost.parentNode.insertBefore(gearAnchor, gearHost);
    } else {
      gearAnchor.textContent = "";
    }
    gearAnchor.setAttribute("data-sf-for", tableId);
    // Fallback-host + sticky-header combo (ip-panel style: sticky ths inside
    // an ancestor scroller, no dedicated wrapper): make the anchor sticky at
    // the header's own offset so the gear rides with the pinned header
    // instead of scrolling away with the table top. Inert when nothing
    // scrolls; never applied when the host is a wrapper (there the scrolling
    // happens INSIDE the wrapper, below the anchor).
    if (gearHost === tableEl && getComputedStyle(ths[0]).position === "sticky") {
      gearAnchor.style.position = "sticky";
      gearAnchor.style.top = getComputedStyle(ths[0]).top;
    }
    gearWrap = document.createElement("span");
    gearWrap.className = "sf-col-gear-wrap";
    var gearBtn = document.createElement("button");
    gearBtn.type = "button";
    gearBtn.className = "sf-col-gear";
    gearBtn.title = "Show or hide columns";
    gearBtn.setAttribute("aria-label", "Show or hide columns");
    gearBtn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="3"/>' +
      '<path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 01-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>' +
      '</svg>';
    gearBtn.addEventListener("mousedown", function (e) { e.stopPropagation(); });
    gearBtn.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      var willOpen = !chooserPop || chooserPop.hasAttribute("hidden");
      document.querySelectorAll(".sf-multi-popover").forEach(function (p) { p.setAttribute("hidden", ""); });
      document.querySelectorAll(".sf-col-gear-wrap.open").forEach(function (g) { g.classList.remove("open"); });
      if (willOpen) {
        openChooser(gearBtn);
        gearWrap.classList.add("open");
        if (!gearWrap._observed && chooserPop) {
          gearWrap._observed = true;
          new MutationObserver(function () {
            if (chooserPop.hasAttribute("hidden")) {
              gearWrap.classList.remove("open");
              gearWrap.classList.remove("sf-gear-visible");
            }
          }).observe(chooserPop, { attributes: true, attributeFilter: ["hidden"] });
        }
      }
    });
    // Optional per-table screenshot button, sits to the LEFT of the gear
    // inside the floating wrap. Wired only when the caller passes
    // options.onScreenshot (asset-detail tables); other tables get the
    // gear alone, unchanged.
    if (typeof options.onScreenshot === "function") {
      var shotBtn = document.createElement("button");
      shotBtn.type = "button";
      shotBtn.className = "sf-col-gear sf-col-shot";
      shotBtn.title = "Copy this table as an image";
      shotBtn.setAttribute("aria-label", "Copy this table as an image");
      shotBtn.innerHTML =
        '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14" aria-hidden="true">' +
        '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>' +
        '<circle cx="12" cy="13" r="4"/>' +
        '</svg>';
      shotBtn.addEventListener("mousedown", function (e) { e.stopPropagation(); });
      shotBtn.addEventListener("click", function (e) {
        e.preventDefault();
        e.stopPropagation();
        try { options.onScreenshot(tableEl); } catch (_) {}
      });
      gearWrap.appendChild(shotBtn);
    }
    gearWrap.appendChild(gearBtn);
    gearAnchor.appendChild(gearWrap);

    // Hover reveal + scrollbar-aware placement. The right inset accounts for
    // the wrapper's vertical scrollbar (offsetWidth − clientWidth = scrollbar
    // + borders) so the gear never floats on top of it; recomputed on every
    // reveal since the scrollbar comes and goes with content height.
    var gearHideTimer = null;
    function showGear() {
      if (gearHideTimer) { clearTimeout(gearHideTimer); gearHideTimer = null; }
      gearWrap.style.right = (gearHost.offsetWidth - gearHost.clientWidth + 6) + "px";
      gearWrap.classList.add("sf-gear-visible");
    }
    function scheduleHideGear() {
      if (gearHideTimer) clearTimeout(gearHideTimer);
      gearHideTimer = setTimeout(function () {
        gearHideTimer = null;
        if (!gearWrap.classList.contains("open")) gearWrap.classList.remove("sf-gear-visible");
      }, 120);
    }
    [gearHost, gearWrap].forEach(function (el) {
      el.addEventListener("mouseenter", showGear);
      el.addEventListener("mouseleave", scheduleHideGear);
    });
  }

  var chooserPop = null;
  function buildChooser() {
    if (chooserPop) return chooserPop;
    chooserPop = document.createElement("div");
    chooserPop.className = "sf-col-chooser sf-multi-popover";
    chooserPop.setAttribute("hidden", "");
    chooserPop.addEventListener("click", function (e) { e.stopPropagation(); });
    chooserPop.addEventListener("change", function (e) {
      if (!e.target || e.target.type !== "checkbox") return;
      var id = e.target.getAttribute("data-col-id");
      if (!id) return;
      if (e.target.checked) delete hidden[id];
      else hidden[id] = true;
      rewriteHideStyle();
      applyWidths();   // recompute which column auto-fills to the right edge
      if (typeof options.onChange === "function") options.onChange();
    });
    wireChooserReorder();
    document.body.appendChild(chooserPop);
    return chooserPop;
  }

  // ─── Chooser drag-to-reorder ──────────────────────────────────────────────
  // Same idiom as the automations condition builder: a grip carries
  // draggable="true", the row it lives in is what moves, and the hovered row
  // shows a before/after edge cue. Delegated on the popover because
  // renderChooser() rebuilds its innerHTML on every open.
  var dragColId = null;
  var dropCueRow = null;

  function clearDropCue() {
    if (!dropCueRow) return;
    dropCueRow.classList.remove("sf-drop-before", "sf-drop-after");
    dropCueRow = null;
  }

  function wireChooserReorder() {
    chooserPop.addEventListener("dragstart", function (e) {
      var grip = e.target && e.target.classList && e.target.classList.contains("sf-col-grip") ? e.target : null;
      if (!grip) { return; }
      var row = grip.closest(".sf-col-chooser-row");
      dragColId = row ? row.getAttribute("data-col-id") : null;
      if (!dragColId) return;
      row.classList.add("sf-col-dragging");
      try { e.dataTransfer.setData("text/plain", dragColId); e.dataTransfer.effectAllowed = "move"; } catch (_) {}
    });
    chooserPop.addEventListener("dragover", function (e) {
      if (!dragColId) return;
      var row = e.target.closest && e.target.closest(".sf-col-chooser-row");
      if (!row || row.getAttribute("data-col-id") === dragColId) return;
      e.preventDefault();
      try { e.dataTransfer.dropEffect = "move"; } catch (_) {}
      clearDropCue();
      var rect = row.getBoundingClientRect();
      row.classList.add(e.clientY - rect.top < rect.height / 2 ? "sf-drop-before" : "sf-drop-after");
      dropCueRow = row;
    });
    chooserPop.addEventListener("drop", function (e) {
      var row = dropCueRow;
      var before = !!(row && row.classList.contains("sf-drop-before"));
      var targetId = row ? row.getAttribute("data-col-id") : null;
      clearDropCue();
      if (!dragColId || !targetId || targetId === dragColId) { dragColId = null; return; }
      e.preventDefault();
      moveColumn(dragColId, targetId, before);
      dragColId = null;
    });
    chooserPop.addEventListener("dragend", function () {
      clearDropCue();
      dragColId = null;
      var lifted = chooserPop.querySelector(".sf-col-dragging");
      if (lifted) lifted.classList.remove("sf-col-dragging");
    });
    // A grip inside the <label> would otherwise toggle that column's checkbox.
    chooserPop.addEventListener("click", function (e) {
      if (e.target && e.target.classList && e.target.classList.contains("sf-col-grip")) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      var reset = e.target && e.target.closest && e.target.closest(".sf-col-chooser-reset");
      if (!reset) return;
      e.preventDefault();
      order = movableSrc.slice();
      commitOrder();
    });
  }

  function moveColumn(fromId, toId, before) {
    var next = order.filter(function (id) { return id !== fromId; });
    var at = next.indexOf(toId);
    if (at < 0) return;
    next.splice(before ? at : at + 1, 0, fromId);
    order = next;
    commitOrder();
  }

  function commitOrder() {
    applyColumnOrder();
    rewriteHideStyle();   // nth-child hide rules are display-position based
    applyWidths();        // the auto-fill column may have changed
    renderChooser();
    if (typeof options.onChange === "function") options.onChange();
  }

  function renderChooser() {
    buildChooser();
    var html = '<div class="sf-col-chooser-title">Show columns</div>' +
      '<div class="sf-col-chooser-hint">Drag ⠿ to reorder</div>';
    var any = false;
    displayIds().forEach(function (id) {
      if (required[id]) return;
      any = true;
      var th = ths[srcIdxOf[id]];
      var label = (typeof options.labelFor === "function" ? options.labelFor(th) : null);
      if (!label) {
        var labelEl = th.querySelector(".sf-label");
        label = labelEl ? labelEl.textContent.trim() : th.textContent.trim();
      }
      if (!label) label = id;
      var checked = hidden[id] ? "" : "checked";
      html += '<label class="sf-col-chooser-row sf-multi-option" data-col-id="' + escapeHtml(id) + '">' +
        '<span class="sf-col-grip" draggable="true" title="Drag to reorder" aria-hidden="true">⠿</span>' +
        '<input type="checkbox" data-col-id="' + escapeHtml(id) + '" ' + checked + '>' +
        '<span class="sf-col-chooser-label">' + escapeHtml(label) + '</span></label>';
    });
    if (!any) html += '<div class="sf-col-chooser-empty">No optional columns.</div>';
    if (any && !isDefaultOrder()) {
      html += '<button type="button" class="sf-col-chooser-reset">Reset column order</button>';
    }
    chooserPop.innerHTML = html;
  }

  function openChooser(triggerEl) {
    renderChooser();
    document.querySelectorAll(".sf-multi-popover").forEach(function (p) { p.setAttribute("hidden", ""); });
    chooserPop.removeAttribute("hidden");
    var anchor = triggerEl || options.chooserButton || tableEl;
    chooserPop._sfAnchor = anchor;   // scroll-close containment test
    var r = anchor.getBoundingClientRect();
    chooserPop.style.position = "fixed";
    chooserPop.style.top  = (r.bottom + 4) + "px";
    chooserPop.style.left = Math.max(8, r.right - 240) + "px";
    chooserPop.style.minWidth = "220px";
  }

  if (options.chooserButton) {
    options.chooserButton.addEventListener("click", function (e) {
      e.stopPropagation();
      var willOpen = !chooserPop || chooserPop.hasAttribute("hidden");
      document.querySelectorAll(".sf-multi-popover").forEach(function (p) { p.setAttribute("hidden", ""); });
      if (willOpen) openChooser(options.chooserButton);
    });
  }

  // Reuse the doc-wide popover-close wiring TableSF._setup installs. If no
  // TableSF has been instantiated on the page (e.g. Events), install it here.
  TableSF._wireDocClose();

  return {
    getPrefs: function () {
      // Persist an explicit `shown` snapshot alongside `hidden` so a user's
      // "I turned this on" decision survives reloads even for columns that
      // default to hidden.
      var shown = colIds.filter(function (id) { return !required[id] && !hidden[id]; });
      var out = {
        widths: Object.assign({}, widths),
        hidden: Object.keys(hidden).filter(function (id) { return !alwaysHidden[id]; }),
        shown: shown,
        order: order.slice(),
      };
      // Only when set, so a table nobody has dragged this way saves the same
      // blob it always did.
      if (trailGive) out.trailGive = { id: trailGive.id, px: trailGive.px };
      return out;
    },
    setPrefs: function (p) {
      if (!p) return;
      if (Array.isArray(p.order)) order = normalizeOrder(p.order);
      // Untrusted (localStorage / server blob): a known static-width column and
      // a positive number, or nothing. A blob that omits the key leaves the
      // current give alone, like every other key here.
      if (p.trailGive === null) trailGive = null;
      else if (p.trailGive && typeof p.trailGive === "object") {
        var tg = p.trailGive;
        trailGive = (typeof tg.id === "string" && Object.prototype.hasOwnProperty.call(fixedW, tg.id) &&
                     typeof tg.px === "number" && isFinite(tg.px) && tg.px > 0)
          ? { id: tg.id, px: Math.round(tg.px) }
          : null;
      }
      if (p.widths && typeof p.widths === "object") {
        Object.keys(p.widths).forEach(function (id) {
          // Utility + static-width columns stay at their pinned/declared width;
          // ignore stale saved widths (they have no handle, so any saved value
          // is a measurement artifact — see the fixedW seed above).
          if (noResize[id] || fixedW[id]) return;
          var v = p.widths[id];
          if (typeof v === "number" && v > 0) widths[id] = Math.max(MIN_COL_W, v);
        });
      }
      // Apply `shown` (un-hide) before `hidden` (hide). `hidden` is pre-seeded
      // with default-hidden columns; un-hiding here lets a saved choice override
      // the default. Older prefs lack `shown`, so default-hidden columns stay
      // hidden and previously-hidden columns are still honored.
      if (Array.isArray(p.shown)) {
        p.shown.forEach(function (id) { delete hidden[id]; });
      }
      if (Array.isArray(p.hidden)) {
        p.hidden.forEach(function (id) {
          if (!required[id]) hidden[id] = true;
        });
      }
      applyColumnOrder();
      applyWidths();
      rewriteHideStyle();
    },
    openChooser: openChooser,
    refresh: function () { applyColumnOrder(); applyWidths(); rewriteHideStyle(); },
  };
}

/**
 * applyTableLayout(tableEl, typeKey, options?) — per-table-type wrapper around
 * setupColumnLayout for tables that are rebuilt on every render. Persists
 * widths + hidden cols + column order under
 * `polaris-table-layout-<typeKey>-<username>` so
 * the same Interface table widths apply to every asset and survive each
 * re-render. Safe to call after every innerHTML replacement; idempotent on
 * the same DOM since setupColumnLayout's chooser/resize handles are guarded
 * against duplicate install.
 */
function applyTableLayout(tableEl, typeKey, options) {
  if (!tableEl || !typeKey || typeof setupColumnLayout !== "function") return null;
  options = options || {};
  var user = (typeof currentUsername === "string" && currentUsername) ? currentUsername : "default";
  var storageKey = "polaris-table-layout-" + typeKey + "-" + user;
  var layout = setupColumnLayout(tableEl, {
    labelFor: options.labelFor,
    onScreenshot: options.onScreenshot,
    onChange: function () {
      try { localStorage.setItem(storageKey, JSON.stringify(layout.getPrefs())); } catch (_) {}
      if (typeof options.onChange === "function") options.onChange();
    },
  });
  if (!layout) return null;
  try {
    var raw = localStorage.getItem(storageKey);
    if (raw) layout.setPrefs(JSON.parse(raw));
  } catch (_) {}
  return layout;
}

// ─── Shared prefs round-trip (2026-08 audit) ────────────────────────────────
//
// Every list page persisted the same TableSF sort/filter state + a per-user
// "polaris-prefs-<page>-<username>" JSON round-trip with hand-rolled copies.
// The sort/filter half lives on TableSF; the storage half is PolarisPrefs.
// Pages keep their own extra keys (pageSize, layout(s)) in the same blob.

/** The persistable sort/filter state — spread into the page's prefs blob. */
TableSF.prototype.getPrefs = function () {
  return {
    sortKey: this._sortKey,
    sortDir: this._sortDir,
    sfFilters: Object.assign({}, this._filters),
  };
};

/**
 * Apply a stored prefs blob's sort/filter state. Accepts both the standard
 * shape (sortKey/sortDir/sfFilters) and events.js's legacy stored shape
 * (sort:{key,dir} / filters) so pre-existing saved prefs keep restoring.
 */
TableSF.prototype.setPrefs = function (p) {
  if (!p || typeof p !== "object") return;
  var sortKey = p.sortKey || (p.sort && p.sort.key);
  var sortDir = p.sortDir || (p.sort && p.sort.dir);
  if (sortKey) this._sortKey = sortKey;
  if (sortDir === "asc" || sortDir === "desc") this._sortDir = sortDir;
  var filters = p.sfFilters || p.filters;
  if (filters && typeof filters === "object") {
    this._filters = filters;
    this.restoreFilterUI();
  }
  this._updateIcons();
  this._syncClearButton();
};

/**
 * Does this table have a header for `key`? Compares each th's attribute VALUE
 * rather than interpolating the key into a selector string: a sortKey arrives
 * from a stored preset (and a public preset is authored by another operator),
 * so it is arbitrary text. Escaping only the double quote left the backslash
 * live — `foo\` produced `[data-sf-key="foo\"]`, whose trailing escape swallows
 * the closing quote and lets the rest of the key be read as selector syntax.
 * There is nothing to escape if no selector is built.
 */
TableSF.prototype._hasSortableColumn = function (key) {
  var ths = this._thead ? this._thead.querySelectorAll("th[data-sf-key]") : [];
  for (var i = 0; i < ths.length; i++) {
    if (ths[i].getAttribute("data-sf-key") === key) return true;
  }
  return false;
};

/**
 * Replace the live sort + filter state WHOLESALE — the saved-filter-preset
 * counterpart of setPrefs. The difference matters: setPrefs merges (an absent
 * sortKey keeps whatever the operator had), while loading a preset must land
 * on exactly what was saved, so absent members here CLEAR. The state shape is
 * getPrefs()'s, which is also what the server stores.
 */
TableSF.prototype.applyState = function (state) {
  state = state || {};
  var filters = (state.sfFilters && typeof state.sfFilters === "object" && !Array.isArray(state.sfFilters))
    ? state.sfFilters : {};
  // Deep copy so the caller's cached preset isn't mutated by later edits to
  // the live filters (restoreFilterUI deletes shape-mismatched entries).
  this._filters = JSON.parse(JSON.stringify(filters));
  // Drop a sort key this table no longer has a header for — a preset saved
  // before a column was removed would otherwise keep sorting by it, and
  // server-side tables reject an unknown sortBy with a 400 on every load.
  var sortKey = state.sortKey || null;
  if (sortKey && this._thead && !this._hasSortableColumn(sortKey)) {
    sortKey = null;
  }
  this._sortKey = sortKey;
  this._sortDir = state.sortDir === "desc" ? "desc" : "asc";
  this.restoreFilterUI();
  this._updateIcons();
  this._syncClearButton();
};

window.PolarisPrefs = {
  /** Persist a page's prefs blob under polaris-prefs-<page>-<username>. */
  save: function (page, username, obj) {
    if (!username) return;
    try {
      localStorage.setItem("polaris-prefs-" + page + "-" + username, JSON.stringify(obj));
    } catch (_) {}
  },
  /** Load a page's prefs blob; null when absent/unparseable/no user. */
  load: function (page, username) {
    if (!username) return null;
    var raw;
    try { raw = localStorage.getItem("polaris-prefs-" + page + "-" + username); } catch (_) { return null; }
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_) { return null; }
  },
};
