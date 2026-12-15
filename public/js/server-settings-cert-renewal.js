/**
 * public/js/server-settings-cert-renewal.js — the Automatic renewal card on
 * Server Settings → Web Server (business rule 222), global PolarisCertRenewal.
 *
 * One card for the certificate rotation engine (certRotationService): the
 * source (off / a watched folder / ACME), the Renewal and Rollover
 * Thresholds, the change in progress (pin uptake, rollover time, old-pin
 * retirement), the last failure, and the ACME settings — CA, names, HTTP-01
 * or DNS-01 with its provider, challenge alias records and ACME DNS lookups.
 * Secrets are write-only: the API says only whether one is stored, and a
 * blank secret field keeps it.
 *
 * The Web Server tab (server-settings-ntp-web.js) loads the status through
 * load(), draws cardHtml() in its card deck, calls wire() after rendering,
 * and asks expiryPill() how to colour the HTTPS Certificate card's expiry
 * (amber only once the Rollover Threshold passes with no new certificate
 * live, while the engine is on) and manualUploadAllowed() before a manual
 * rotation, which turns the engine off.
 *
 * Approved design: the "ACME automatic HTTPS renewal" canvas (2026-12-11).
 */
(function () {
  "use strict";

  var DAY_MS = 24 * 60 * 60 * 1000;
  // .hint is scoped to .form-group in styles.css; a note outside one takes its look inline.
  var NOTE = "font-size:0.72rem;color:var(--color-text-tertiary);";

  var PROVIDERS = {
    cloudflare: {
      label: "Cloudflare", secret: "apiToken", secretLabel: "API token", fields: [],
      hint: "A token with Zone › DNS › Edit on this zone (or the alias zone) only.",
    },
    azure: {
      label: "Azure DNS", secret: "clientSecret", secretLabel: "Client secret",
      fields: [["tenantId", "Tenant ID"], ["clientId", "Client ID"], ["subscriptionId", "Subscription ID"],
        ["resourceGroup", "Resource group"], ["zone", "DNS zone"]],
      hint: "An app registration with DNS Zone Contributor on this zone only.",
    },
    route53: {
      label: "Amazon Route 53", secret: "secretAccessKey", secretLabel: "Secret access key",
      fields: [["accessKeyId", "Access key ID"], ["hostedZoneId", "Hosted zone ID"]],
      hint: "An IAM key allowed route53:ChangeResourceRecordSets and route53:GetChange on this hosted zone only.",
    },
    rfc2136: {
      label: "RFC 2136 (BIND, Windows DNS)", secret: "keySecret", secretLabel: "TSIG key secret",
      fields: [["server", "DNS server"], ["port", "Port", "number"], ["keyName", "TSIG key name"],
        ["keyAlgorithm", "Algorithm", "algorithm"], ["zone", "Zone (blank: found from the name)"]],
      hint: "Polaris runs nsupdate on this server with the TSIG key. Allow the key to update only the _acme-challenge records.",
    },
  };

  var LISTENER_TEXT = {
    active: "nginx on this node answers the CA's check on this port and sends every other request to HTTPS.",
    "static": "Polaris does not render this nginx. Serve /.well-known/acme-challenge/ on port 80 yourself; the compose stack ships deploy/nginx/polaris-acme-http.conf for it.",
    "needs-adopt": "Adopt managed mode (the banner above) so Polaris can add the port 80 listener to nginx.",
    failed: "Adding the port 80 listener to nginx failed on this node. The Event log has nginx's output; Polaris tries again every hour.",
    off: "Saving adds a port 80 listener to nginx. It answers the CA's check and sends every other request to HTTPS.",
  };

  // Card state between renders: the loaded status, the names being edited,
  // the last test result, and why loading failed.
  var _status = null;
  var _loadError = null;
  var _names = null;
  var _test = null;

  function esc(v) { return escapeHtml(v == null ? "" : String(v)); }

  function when(iso) { return iso ? formatDateTime(iso) : "(unknown)"; }

  function daysUntil(iso) {
    if (!iso) return null;
    return Math.floor((Date.parse(iso) - Date.now()) / DAY_MS);
  }

  async function load() {
    try {
      _status = await api.serverSettings.certRenewalGet();
      _loadError = null;
    } catch (err) {
      _status = null;
      _loadError = (err && err.message) || "could not load the renewal settings";
    }
    _names = null;
    return _status;
  }

  function status() { return _status; }

  function failing(st) {
    return !!(st && st.config && st.config.source !== "off" && st.lastError);
  }

  // ─── The HTTPS Certificate card's expiry pill ────────────────────────────

  /**
   * { pillClass, edge, hint } for the live certificate's expiry. With the
   * engine on, a short-lived certificate is normal: amber only once the
   * Rollover Threshold has passed with nothing new live, red in the last
   * three days. With it off, the fixed <30 / <7 day bands.
   */
  function expiryPill(expiresAt, st) {
    var days = daysUntil(expiresAt);
    if (days === null) return { pillClass: "badge-available", label: "", edge: "ok", hint: "" };
    var label = days < 0 ? "EXPIRED" : days + " days";
    var on = st && st.config && st.config.source !== "off";
    if (days < 0) return { pillClass: "badge-deprecated", label: label, edge: "red", hint: "" };
    if (!on) {
      if (days < 7) return { pillClass: "badge-deprecated", label: label, edge: "red", hint: "" };
      if (days < 30) return { pillClass: "badge-reserved", label: label, edge: "amber", hint: "" };
      return { pillClass: "badge-available", label: label, edge: "ok", hint: "" };
    }
    var roll = st.config.rolloverThresholdDays;
    var hint = st.phase === "staged"
      ? "Renewal in progress. Turns amber only if the new certificate isn't live by the Rollover Threshold."
      : "Renewed automatically. Turns amber only if no new certificate is live by the Rollover Threshold (" + roll + " days).";
    if (days < 3) return { pillClass: "badge-deprecated", label: label, edge: "red", hint: hint };
    if (days < roll) return { pillClass: "badge-reserved", label: label, edge: "amber", hint: hint };
    return { pillClass: "badge-available", label: label, edge: "ok", hint: hint };
  }

  /** Before a manual upload: true to go on. Asks first while the engine is on. */
  async function manualUploadAllowed() {
    if (!_status || !_status.config || _status.config.source === "off") return { ok: true, disableAutomatic: false };
    var ok = await showConfirm(
      "Turn off automatic renewal?\n\n" +
      "Polaris is renewing this certificate automatically. Uploading one by hand turns automatic renewal off, " +
      "so the next renewal can't replace your certificate.\n\n" +
      "Your settings are kept. Turn renewal back on later and it takes over at the next renewal.");
    return { ok: ok, disableAutomatic: ok };
  }

  // ─── Rendering ───────────────────────────────────────────────────────────

  function headerBadge(st) {
    if (!st) return "";
    if (st.config.source === "off") return '<span class="badge badge-disabled">Off</span>';
    if (failing(st)) return '<span class="badge badge-level-warning">Renewal failing</span>';
    return '<span class="badge badge-active">' + (st.config.source === "acme" ? "On: ACME" : "On: watched folder") + "</span>";
  }

  function stepperHtml(doneThrough, active) {
    var steps = ["New certificate", "Pin to agents", "Live", "Old pin retired"];
    return '<div class="stepper" style="margin-bottom:0.7rem;justify-content:flex-start;flex-wrap:wrap;row-gap:0.4rem">' + steps.map(function (label, i) {
      var cls = i < doneThrough ? " done" : (i === active ? " active" : "");
      return (i ? '<div class="stepper-line' + (i <= doneThrough ? " done" : "") + '" style="width:12px"></div>' : "") +
        '<div class="stepper-step' + cls + '"><span class="stepper-num">' + (i + 1) + "</span> " + esc(label) + "</div>";
    }).join("") + "</div>";
  }

  function progressHtml(st) {
    if (st.phase === "staged" && st.pending) {
      var p = st.pending;
      var total = p.agentsTotal || 0;
      var pct = total ? Math.min(100, Math.round((p.agentsReported / total) * 1000) / 10) : 0;
      var missing = Math.max(0, total - p.agentsReported);
      return '<div class="cr-panel" style="border:1px solid var(--color-border);border-radius:8px;padding:0.9rem 1rem;background:var(--color-bg-tertiary);margin-bottom:1.1rem">' +
        '<div style="display:flex;align-items:baseline;gap:0.6rem;margin-bottom:0.7rem;flex-wrap:wrap"><strong style="font-size:0.9rem">Renewal in progress</strong>' +
          '<span style="' + NOTE + '">received ' + esc(when(p.receivedAt)) + (p.source === "acme" ? " from the CA" : " from the import folder") + "</span></div>" +
        stepperHtml(1, 1) +
        '<div style="display:flex;align-items:center;gap:0.6rem;font-size:0.85rem"><span style="width:10rem">Agents with the new pin</span>' +
          '<div class="util-bar-track" style="flex:1"><div class="util-bar-fill" style="width:' + pct + '%;background:var(--color-success)"></div></div>' +
          '<span class="mono">' + esc(p.agentsReported) + " / " + esc(total) + "</span></div>" +
        '<p style="font-size:0.82rem;margin:0.6rem 0 0;color:var(--color-text-secondary)">Goes live ' + esc(when(p.rolloverAt)) +
          ". The old pin is retired when the old certificate expires." +
          (missing ? " " + missing + " agent" + (missing === 1 ? " has" : "s have") + " not reported the new pin yet; any still without it when the old certificate expires will need reinstalling." : "") +
        "</p></div>";
    }
    if (st.phase === "rolledOver" && st.previous) {
      return '<div class="cr-panel" style="border:1px solid var(--color-border);border-radius:8px;padding:0.9rem 1rem;background:var(--color-bg-tertiary);margin-bottom:1.1rem">' +
        '<div style="display:flex;align-items:baseline;gap:0.6rem;margin-bottom:0.7rem"><strong style="font-size:0.9rem">New certificate live</strong>' +
          '<span style="' + NOTE + '">since ' + esc(when(st.liveAt)) + "</span></div>" +
        stepperHtml(3, 3) +
        '<p style="font-size:0.82rem;margin:0;color:var(--color-text-secondary)">Agents keep trusting the old certificate until it expires on ' +
          esc(when(st.previous.retiresAt)) + "; its pin is retired then.</p></div>";
    }
    return "";
  }

  function failureHtml(st) {
    if (!failing(st)) return "";
    var days = daysUntil(st.live && st.live.notAfter);
    var retry = st.config.source === "acme" && st.acme && st.acme.nextAttemptAt
      ? "Polaris tries again at " + esc(when(st.acme.nextAttemptAt)) + ", or press Renew now."
      : st.config.source === "acme" ? "Polaris tries again on its next check." : "Drop a corrected cert.pem and key.pem into the import folder.";
    return '<div class="cr-panel" style="border:1px solid var(--color-border);border-radius:8px;padding:0.9rem 1rem;background:var(--color-bg-tertiary);margin:0 0 1rem">' +
      '<strong style="font-size:0.9rem">' + (days === null ? "The current certificate's expiry is unknown"
        : days < 0 ? "The current certificate has expired" : "The current certificate expires in " + days + " day" + (days === 1 ? "" : "s")) + "</strong>" +
      '<p style="font-size:0.84rem;margin:0.4rem 0 0.5rem">' +
        (st.config.source === "acme" && st.acme.failures > 1 ? "The last " + esc(st.acme.failures) + " attempts failed. " : "") +
        "Latest, " + esc(when(st.lastError.at)) + ":</p>" +
      '<div class="mono" style="font-size:0.8rem;padding:0.5rem 0.6rem;border-radius:4px;background:var(--color-bg-primary);border:1px solid var(--color-border-light);white-space:pre-wrap;word-break:break-word">' +
        esc(st.lastError.message) + "</div>" +
      '<p style="' + NOTE + 'margin:0.5rem 0 0">' + retry + " Each failure is in Events.</p></div>";
  }

  function thresholdNoteText(renew, roll) {
    if (!(renew > roll && roll >= 1)) return "The Rollover Threshold must be below the Renewal Threshold.";
    var window = renew - roll;
    return "Agents have the " + window + " day" + (window === 1 ? "" : "s") + " between renewal and rollover to pick up the new pin; " +
      "one offline for all of them must be reinstalled. Agents keep trusting the old certificate until it expires, " +
      roll + " day" + (roll === 1 ? "" : "s") + " after rollover.";
  }

  function caChoice(url, presets) {
    if (url === presets.letsencrypt) return "letsencrypt";
    if (url === presets["letsencrypt-staging"]) return "letsencrypt-staging";
    return "custom";
  }

  function providerFieldsHtml(provider, dns) {
    var def = PROVIDERS[provider];
    if (!def) return "";
    var same = dns && dns.provider === provider;
    var html = '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 1rem">';
    def.fields.forEach(function (f) {
      var key = f[0], label = f[1], kind = f[2];
      var v = same && dns[key] != null ? dns[key] : (key === "port" ? 53 : "");
      if (kind === "algorithm") {
        html += '<div class="form-group"><label for="cr-dns-' + key + '">' + esc(label) + '</label><select id="cr-dns-' + key + '" data-dns-field="' + key + '">' +
          ["hmac-sha256", "hmac-sha512", "hmac-sha1"].map(function (a) {
            return '<option value="' + a + '"' + ((v || "hmac-sha256") === a ? " selected" : "") + ">" + a + "</option>";
          }).join("") + "</select></div>";
      } else {
        html += '<div class="form-group"><label for="cr-dns-' + key + '">' + esc(label) + '</label><input type="' + (kind === "number" ? "number" : "text") + '" id="cr-dns-' + key +
          '" data-dns-field="' + key + '" value="' + esc(v) + '"></div>';
      }
    });
    var secretSet = same && dns.secretSet;
    html += '<div class="form-group"><label for="cr-dns-secret">' + esc(def.secretLabel) + '</label>' +
      '<input type="password" id="cr-dns-secret" autocomplete="new-password" placeholder="' + (secretSet ? "Saved. Leave blank to keep it" : "") + '">' +
      '<div class="hint">' + esc(def.hint) + "</div></div>";
    return html + "</div>";
  }

  function namesHtml() {
    return (_names || []).map(function (n, i) {
      return '<span class="badge dr-chip" style="text-transform:none">' + esc(n) + ' <button type="button" data-cr-name-remove="' + i + '" aria-label="Remove ' + esc(n) + '">&times;</button></span>';
    }).join("");
  }

  function testResultHtml() {
    if (!_test) return "";
    var icon = function (ok) {
      return ok
        ? '<svg class="tr-ok" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" role="img" aria-label="Passed"><path d="M5 12l5 5 9-10"></path></svg>'
        : '<svg class="tr-no" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" role="img" aria-label="Failed"><path d="M6 6l12 12M18 6L6 18"></path></svg>';
    };
    return '<div style="border:1px solid var(--color-border);border-radius:8px;padding:0.8rem 1rem;background:var(--color-bg-tertiary);margin-bottom:1rem">' +
      '<strong style="font-size:0.88rem">Test result</strong> <span style="' + NOTE + '">' + esc(when(_test.at)) + ", no certificate was ordered</span>" +
      '<ul class="tr-list">' + (_test.steps || []).map(function (s) {
        return "<li>" + icon(s.ok) + "<span><strong>" + esc(s.step) + ":</strong> " + esc(s.message) + "</span></li>";
      }).join("") + "</ul></div>";
  }

  function acmeSectionHtml(st) {
    var a = st.config.acme;
    var presets = (st.acme && st.acme.presets) || {};
    var ca = caChoice(a.directoryUrl, presets);
    var dnsProvider = (a.dns && a.dns.provider) || "cloudflare";
    var aliasRecords = ((st.acme && st.acme.records) || []).filter(function (r) { return r.cname; });
    var listener = (st.acme && st.acme.httpListener) || "off";
    var nsupdateMissing = dnsProvider === "rfc2136" && st.availability && !st.availability.nsupdate;

    return '<div id="cr-acme" style="' + (st.config.source === "acme" ? "" : "display:none") + '">' +
      '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 1rem">' +
        '<div class="form-group"><label for="cr-ca">Certificate authority</label><select id="cr-ca">' +
          '<option value="letsencrypt"' + (ca === "letsencrypt" ? " selected" : "") + ">Let's Encrypt</option>" +
          '<option value="letsencrypt-staging"' + (ca === "letsencrypt-staging" ? " selected" : "") + ">Let's Encrypt (staging: test certificates)</option>" +
          '<option value="custom"' + (ca === "custom" ? " selected" : "") + ">Custom ACME directory</option>" +
        "</select></div>" +
        '<div class="form-group"><label for="cr-email">Contact email</label><input type="text" inputmode="email" autocomplete="email" id="cr-email" value="' + esc(a.email) + '">' +
          '<div class="hint">The CA writes here about expiry and account problems.</div></div>' +
      "</div>" +
      '<div id="cr-custom-ca" style="' + (ca === "custom" ? "" : "display:none") + '">' +
        '<div class="form-group"><label for="cr-directory">Directory URL</label><input type="url" id="cr-directory" class="mono" value="' + esc(ca === "custom" ? a.directoryUrl : "") + '" placeholder="https://ca.example.com/acme/directory">' +
          '<div class="hint">step-ca, DigiCert, Sectigo, ZeroSSL and other ACME servers. A private CA must be trusted under Trusted Certificate Authorities on this tab.</div></div>' +
        '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 1rem">' +
          '<div class="form-group"><label for="cr-eab-kid">EAB key ID (optional)</label><input type="text" id="cr-eab-kid" value="' + esc(a.eabKid || "") + '"></div>' +
          '<div class="form-group"><label for="cr-eab-hmac">EAB HMAC key (optional)</label><input type="password" id="cr-eab-hmac" autocomplete="new-password" placeholder="' + (a.eabHmacSet ? "Saved. Leave blank to keep it" : "") + '">' +
            '<div class="hint">External account binding, when the CA asks for one.</div></div>' +
        "</div>" +
      "</div>" +
      '<div class="form-group"><label for="cr-name-input">Names on the certificate</label>' +
        '<div style="display:flex;gap:0.4rem;flex-wrap:wrap;align-items:center"><span id="cr-names" style="display:contents">' + namesHtml() + "</span>" +
          '<input type="text" id="cr-name-input" placeholder="Add a name" style="width:14rem"></div>' +
        '<div class="hint">Press Enter to add. The first name is the certificate\'s subject. A wildcard (*.example.com) needs DNS-01; an IP address can\'t be on an ACME certificate.</div></div>' +
      '<div class="form-group"><label><input type="checkbox" id="cr-terms"' + (a.termsAgreed ? " checked" : "") + "> I agree to the certificate authority's terms of service</label></div>" +

      '<div class="form-group"><label>How the CA checks you own the names</label>' +
        '<div style="display:flex;gap:1.5rem;flex-wrap:wrap">' +
          '<label><input type="radio" name="cr-challenge" value="dns-01"' + (a.challenge === "dns-01" ? " checked" : "") + "> DNS record (DNS-01)</label>" +
          '<label><input type="radio" name="cr-challenge" value="http-01"' + (a.challenge === "http-01" ? " checked" : "") + "> Web request on port 80 (HTTP-01)</label>" +
        "</div></div>" +

      '<div id="cr-http" style="' + (a.challenge === "http-01" ? "" : "display:none") + '">' +
        '<div style="display:grid;grid-template-columns:minmax(0,1fr) minmax(0,2fr);gap:0 1rem">' +
          '<div class="form-group"><label for="cr-http-port">Challenge port</label><input type="number" id="cr-http-port" min="1" max="65535" value="' + esc(a.httpPort || 80) + '">' +
            '<div class="hint">80 unless a router forwards port 80 to another one.</div></div>' +
          '<div class="form-group"><label>On this node</label><div class="hint" style="padding-top:0.4rem;' + (listener === "failed" || listener === "needs-adopt" ? "color:var(--color-warning)" : "") + '">' +
            esc(LISTENER_TEXT[listener] || LISTENER_TEXT.off) + " Polaris never opens a firewall port: allow TCP/80 from the internet to this server.</div></div>" +
        "</div>" +
      "</div>" +

      '<div id="cr-dns" style="' + (a.challenge === "dns-01" ? "" : "display:none") + '">' +
        '<div class="form-group"><label for="cr-dns-provider">DNS provider</label><select id="cr-dns-provider">' +
          Object.keys(PROVIDERS).map(function (k) {
            return '<option value="' + k + '"' + (k === dnsProvider ? " selected" : "") + ">" + esc(PROVIDERS[k].label) + "</option>";
          }).join("") + "</select>" +
          (nsupdateMissing ? '<div class="hint" style="color:var(--color-warning)">nsupdate is not installed on this server: install bind-utils (RHEL) or bind9-dnsutils (Ubuntu).</div>' : "") +
        "</div>" +
        '<div id="cr-dns-fields">' + providerFieldsHtml(dnsProvider, a.dns) + "</div>" +
        '<div class="form-group"><label for="cr-alias">Challenge alias domain (optional)</label><input type="text" id="cr-alias" value="' + esc(a.aliasDomain || "") + '" placeholder="acme.example-dns.net">' +
          '<div class="hint">For names whose DNS host has no usable API (Namecheap, a registrar\'s DNS). The zone above holds the alias domain; create each record below once at the names\' own DNS host, and Polaris only ever writes to the alias zone.</div></div>' +
        (aliasRecords.length
          ? '<div class="cr-records" style="border:1px solid var(--color-border);border-radius:8px;padding:0.6rem 0.8rem;margin-bottom:1rem">' +
              '<div style="font-size:0.78rem;font-weight:600;margin-bottom:0.3rem">Create at your DNS host</div>' +
              aliasRecords.map(function (r) {
                return '<div style="padding:0.35rem 0;border-top:1px solid var(--color-border-light);font-size:0.78rem;word-break:break-all">' +
                  '<span class="mono">' + esc(r.cname) + "</span>" +
                  '<div style="' + NOTE + '">CNAME pointing to <span class="mono">' + esc(r.record) + "</span></div></div>";
              }).join("") +
            "</div>"
          : "") +
        '<div>' +
          '<div class="form-group"><label for="cr-lookups">ACME DNS lookups</label><select id="cr-lookups">' +
            '<option value="public"' + (a.dnsLookups === "public" ? " selected" : "") + ">Public resolvers, then this server's</option>" +
            '<option value="system"' + (a.dnsLookups === "system" ? " selected" : "") + ">This server's resolver only</option>" +
            '<option value="custom"' + (a.dnsLookups === "custom" ? " selected" : "") + ">Custom resolvers</option>" +
          "</select><div class=\"hint\">Which resolvers ACME's own checks use to find the zone's name servers and the alias record. No other DNS lookup in Polaris changes.</div></div>" +
          '<div class="form-group" id="cr-lookup-servers-group" style="' + (a.dnsLookups === "custom" ? "" : "display:none") + '"><label for="cr-lookup-servers">Resolver addresses</label>' +
            '<input type="text" id="cr-lookup-servers" class="mono" value="' + esc((a.dnsLookupServers || []).join(", ")) + '" placeholder="10.0.0.53, 10.0.1.53">' +
            '<div class="hint">One to four IP addresses, comma-separated.</div></div>' +
        "</div>" +
      "</div>" +
      '<div id="cr-test-result">' + testResultHtml() + "</div>" +
    "</div>";
  }

  function folderSectionHtml(st) {
    var f = (st.availability && st.availability.folder) || {};
    var warn = f.exists && !f.writable
      ? '<div class="hint" style="color:var(--color-warning)">Polaris cannot write to this folder. It needs to, to remove a certificate it has taken and to write status.json.</div>'
      : "";
    return '<div id="cr-folder" style="' + (st.config.source === "folder" ? "" : "display:none") + '">' +
      '<div class="form-group"><label for="cr-folder-path">Import folder</label><input type="text" id="cr-folder-path" class="mono" value="' + esc(st.config.folderPath || "") + '" placeholder="' + esc(f.path || "") + '">' +
        '<div class="hint">Drop cert.pem and key.pem (PEM, key unencrypted) here; Polaris checks every five minutes. It writes status.json beside them for the script that delivers the certificate. Blank uses ' +
          '<code>' + esc(f.path || "") + "</code>" + (f.exists ? "" : ", created on the first check") + ".</div>" + warn + "</div>" +
    "</div>";
  }

  function cardHtml() {
    var st = _status;
    if (!st) {
      return '<div class="settings-card"><h4>Automatic renewal</h4>' +
        '<p style="font-size:0.85rem;color:var(--color-text-secondary)">Unavailable: ' + esc(_loadError || "loading") +
        ". Automatic renewal needs nginx in front of Polaris (POLARIS_PROXY_CERT_PATH).</p></div>";
    }
    if (_names === null) {
      _names = (st.config.acme.names && st.config.acme.names.length) ? st.config.acme.names.slice()
        : ((st.live && st.live.names) || []).filter(function (n) { return !/^\d{1,3}(\.\d{1,3}){3}$/.test(n) && n.indexOf(":") < 0; });
    }
    var src = st.config.source;
    var installWarn = st.availability && !st.availability.installMethod
      ? '<p style="' + NOTE + 'color:var(--color-warning);margin:0 0 1rem">This node cannot install a certificate: there is no polaris-nginx-apply wrapper and the certificate directory is not writable.</p>'
      : "";
    var renewDays = st.config.renewalThresholdDays, rollDays = st.config.rolloverThresholdDays;

    return '<div class="settings-card severity-edge severity-edge-' + (failing(st) ? "amber" : "ok") + '" id="cr-card">' +
      '<div style="display:flex;align-items:center;gap:0.75rem;margin-bottom:0.8rem"><h4 style="margin:0;flex:1">Automatic renewal</h4>' + headerBadge(st) + "</div>" +
      // Source first: with Off chosen the card is only this choice and Save.
      '<div class="form-group"><label>Source</label><div style="display:flex;gap:1.5rem;flex-wrap:wrap">' +
        [["off", "Off"], ["folder", "Watched folder"], ["acme", "ACME"]].map(function (o) {
          return '<label><input type="radio" name="cr-source" value="' + o[0] + '"' + (src === o[0] ? " checked" : "") + "> " + o[1] + "</label>";
        }).join("") + "</div></div>" +
      '<div id="cr-body" style="' + (src === "off" ? "display:none" : "") + '">' +
      '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 1rem">Polaris takes a new certificate at the Renewal Threshold, gives every Polaris Agent its pin, ' +
        "and puts it live at the Rollover Threshold. Each HA node installs the same certificate. The certificate comes from a folder another system fills " +
        "(a load balancer that renews it, your PKI's automation) or from an ACME certificate authority Polaris asks itself.</p>" +
      installWarn + progressHtml(st) + failureHtml(st) +
      '<div id="cr-thresholds">' +
        '<div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 1rem">' +
          '<div class="form-group"><label for="cr-renew">Renewal Threshold (days before expiry)</label><input type="number" id="cr-renew" min="2" max="60" value="' + esc(renewDays) + '">' +
            '<div class="hint">A new certificate is due with this many days left on the current one, and agents start picking up its pin.</div></div>' +
          '<div class="form-group"><label for="cr-roll">Rollover Threshold (days before expiry)</label><input type="number" id="cr-roll" min="1" max="59" value="' + esc(rollDays) + '">' +
            '<div class="hint">The new certificate goes live with this many days left. Recommended: half the Renewal Threshold.</div></div>' +
        "</div>" +
        '<p id="cr-threshold-note" style="' + NOTE + 'margin:-0.4rem 0 1rem;color:var(--color-warning)">' + esc(thresholdNoteText(renewDays, rollDays)) + "</p>" +
      "</div>" +
      folderSectionHtml(st) + acmeSectionHtml(st) +
      "</div>" +
      '<div style="display:flex;gap:0.5rem;align-items:center;flex-wrap:wrap;border-top:1px solid var(--color-border-light);padding-top:0.9rem">' +
        '<button type="button" class="btn btn-sm btn-secondary" id="cr-test-btn" style="' + (src === "acme" ? "" : "display:none") + '">Test</button>' +
        '<button type="button" class="btn btn-sm btn-secondary" id="cr-check-btn" style="' + (src === "folder" ? "" : "display:none") + '">Check folder now</button>' +
        '<span id="cr-busy" style="' + NOTE + 'flex:1"></span>' +
        // Renew now orders with the SAVED ACME settings, so it exists only when ACME is saved, and shows only while ACME is chosen.
        (src === "acme" ? '<button type="button" class="btn btn-sm btn-secondary" id="cr-renew-btn">Renew now</button>' : "") +
        '<button type="button" class="btn btn-sm btn-primary" id="cr-save-btn">Save</button>' +
      "</div>" +
    "</div>";
  }

  // ─── Reading the form ────────────────────────────────────────────────────

  function val(id) { var el = document.getElementById(id); return el ? el.value.trim() : ""; }

  function addName(raw) {
    var n = String(raw || "").trim().toLowerCase().replace(/\.$/, "");
    if (!n) return;
    if ((_names || []).indexOf(n) < 0) _names.push(n);
  }

  /** The ACME patch the form describes. Secrets only when typed: blank keeps the stored one. */
  function collectAcme() {
    var presets = (_status.acme && _status.acme.presets) || {};
    var ca = val("cr-ca");
    var challenge = (document.querySelector('input[name="cr-challenge"]:checked') || {}).value || "dns-01";
    var pending = val("cr-name-input");
    if (pending) addName(pending);
    var patch = {
      directoryUrl: ca === "custom" ? val("cr-directory") : presets[ca],
      email: val("cr-email"),
      names: (_names || []).slice(),
      termsAgreed: !!(document.getElementById("cr-terms") || {}).checked,
      challenge: challenge,
      httpPort: parseInt(val("cr-http-port"), 10) || 80,
      aliasDomain: val("cr-alias") || null,
      dnsLookups: val("cr-lookups") || "public",
      dnsLookupServers: val("cr-lookup-servers").split(/[\s,]+/).filter(Boolean),
    };
    if (ca === "custom") {
      patch.eabKid = val("cr-eab-kid") || null;
      var hmac = val("cr-eab-hmac");
      if (hmac) patch.eabHmac = hmac;
    } else {
      patch.eabKid = null;
    }
    if (challenge === "dns-01") {
      var provider = val("cr-dns-provider");
      var def = PROVIDERS[provider];
      var dns = { provider: provider };
      def.fields.forEach(function (f) {
        var v = val("cr-dns-" + f[0]);
        if (f[0] === "port") dns.port = parseInt(v, 10) || 53;
        else if (f[0] === "zone" && provider === "rfc2136") dns.zone = v || null;
        else dns[f[0]] = v;
      });
      var secret = val("cr-dns-secret");
      if (secret) dns[def.secret] = secret;
      patch.dns = dns;
    }
    return patch;
  }

  function collect() {
    var source = (document.querySelector('input[name="cr-source"]:checked') || {}).value || "off";
    var body = {
      source: source,
      renewalThresholdDays: parseInt(val("cr-renew"), 10),
      rolloverThresholdDays: parseInt(val("cr-roll"), 10),
    };
    if (source === "folder") body.folderPath = val("cr-folder-path") || null;
    if (source === "acme") body.acme = collectAcme();
    return body;
  }

  // ─── Wiring ──────────────────────────────────────────────────────────────

  function show(id, on) { var el = document.getElementById(id); if (el) el.style.display = on ? "" : "none"; }

  function busy(text) { var el = document.getElementById("cr-busy"); if (el) el.textContent = text || ""; }

  /**
   * Wire the rendered card. onChanged() re-renders the tab after a save so
   * the HTTPS Certificate card's pill follows the new settings.
   */
  function setSelect(id, value) {
    var el = document.getElementById(id);
    if (el && value != null) el.value = value;
  }

  // Assign the selects' values from the status rather than trusting
  // <option selected> alone (renderBandCond does the same).
  function pinSelects() {
    var a = _status.config.acme;
    setSelect("cr-ca", caChoice(a.directoryUrl, (_status.acme && _status.acme.presets) || {}));
    setSelect("cr-dns-provider", (a.dns && a.dns.provider) || "cloudflare");
    setSelect("cr-lookups", a.dnsLookups || "public");
    pinAlgorithm(val("cr-dns-provider"));
  }

  function pinAlgorithm(provider) {
    var dns = _status.config.acme.dns;
    setSelect("cr-dns-keyAlgorithm", (dns && dns.provider === provider && dns.keyAlgorithm) || "hmac-sha256");
  }

  function wire(onChanged) {
    var card = document.getElementById("cr-card");
    if (!card) return;
    pinSelects();

    card.addEventListener("change", function (ev) {
      var t = ev.target;
      if (t.name === "cr-source") {
        show("cr-body", t.value !== "off");
        show("cr-folder", t.value === "folder");
        show("cr-acme", t.value === "acme");
        show("cr-test-btn", t.value === "acme");
        show("cr-check-btn", t.value === "folder");
        show("cr-renew-btn", t.value === "acme");
      } else if (t.name === "cr-challenge") {
        show("cr-http", t.value === "http-01");
        show("cr-dns", t.value === "dns-01");
      } else if (t.id === "cr-ca") {
        show("cr-custom-ca", t.value === "custom");
      } else if (t.id === "cr-lookups") {
        show("cr-lookup-servers-group", t.value === "custom");
      } else if (t.id === "cr-dns-provider") {
        var a = _status.config.acme;
        document.getElementById("cr-dns-fields").innerHTML = providerFieldsHtml(t.value, a.dns);
        pinAlgorithm(t.value);
      }
    });

    card.addEventListener("input", function (ev) {
      if (ev.target.id === "cr-renew" || ev.target.id === "cr-roll") {
        var note = document.getElementById("cr-threshold-note");
        if (note) note.textContent = thresholdNoteText(parseInt(val("cr-renew"), 10), parseInt(val("cr-roll"), 10));
      }
    });

    var nameInput = document.getElementById("cr-name-input");
    if (nameInput) {
      nameInput.addEventListener("keydown", function (ev) {
        if (ev.key !== "Enter" && ev.key !== ",") return;
        ev.preventDefault();
        addName(nameInput.value);
        nameInput.value = "";
        document.getElementById("cr-names").innerHTML = namesHtml();
      });
    }
    card.addEventListener("click", function (ev) {
      var rm = ev.target.closest("[data-cr-name-remove]");
      if (!rm) return;
      _names.splice(parseInt(rm.getAttribute("data-cr-name-remove"), 10), 1);
      document.getElementById("cr-names").innerHTML = namesHtml();
    });

    var saveBtn = document.getElementById("cr-save-btn");
    if (saveBtn) saveBtn.addEventListener("click", async function () {
      var body = collect();
      var was = _status.config.source;
      if (body.source === "off" && was !== "off" &&
          !(await showConfirm("Turn automatic renewal off? A change in progress stops where it is, and the certificate nginx serves now stays until you rotate it by hand."))) return;
      saveBtn.disabled = true;
      busy("Saving");
      try {
        _status = await api.serverSettings.certRenewalPut(body);
        _names = null;
        showToast(body.source === "off" ? "Automatic renewal is off" : "Automatic renewal saved");
        onChanged();
      } catch (err) {
        showToast("Could not save: " + ((err && err.message) || err), "error");
        saveBtn.disabled = false;
        busy("");
      }
    });

    var testBtn = document.getElementById("cr-test-btn");
    if (testBtn) testBtn.addEventListener("click", async function () {
      testBtn.disabled = true;
      busy("Testing: this proves the challenge without ordering a certificate, and can take two minutes");
      try {
        var r = await api.serverSettings.certRenewalTest({ acme: collectAcme() });
        _test = { at: new Date().toISOString(), ok: r.ok, steps: r.steps || [] };
      } catch (err) {
        _test = { at: new Date().toISOString(), ok: false, steps: [{ step: "test", ok: false, message: (err && err.message) || String(err) }] };
      }
      // Repaint only the result: the form may hold unsaved edits.
      var box = document.getElementById("cr-test-result");
      if (box) box.innerHTML = testResultHtml();
      testBtn.disabled = false;
      busy("");
    });

    var renewBtn = document.getElementById("cr-renew-btn");
    if (renewBtn) renewBtn.addEventListener("click", async function () {
      if (!(await showConfirm("Order a new certificate now? Polaris asks the CA within five minutes, then stages the new pin and puts it live at the Rollover Threshold, as for any renewal. The CA's rate limits apply."))) return;
      renewBtn.disabled = true;
      try {
        _status = await api.serverSettings.certRenewalRenewNow();
        showToast("Renewal requested. Polaris asks the CA within five minutes.");
        onChanged();
      } catch (err) {
        showToast("Could not request a renewal: " + ((err && err.message) || err), "error");
        renewBtn.disabled = false;
      }
    });

    var checkBtn = document.getElementById("cr-check-btn");
    if (checkBtn) checkBtn.addEventListener("click", async function () {
      checkBtn.disabled = true;
      busy("Checking the folder");
      try {
        _status = await api.serverSettings.certRenewalCheckNow();
        showToast("Folder checked");
        onChanged();
      } catch (err) {
        showToast("Could not check the folder: " + ((err && err.message) || err), "error");
        checkBtn.disabled = false;
        busy("");
      }
    });
  }

  window.PolarisCertRenewal = {
    load: load,
    status: status,
    cardHtml: cardHtml,
    wire: wire,
    expiryPill: expiryPill,
    manualUploadAllowed: manualUploadAllowed,
    // Exposed for tests.
    _thresholdNoteText: thresholdNoteText,
    _collect: collect,
  };
})();
