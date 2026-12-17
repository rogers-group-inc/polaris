// ─── SSH deployment card (Windows + Linux) ─────────────────────────────────
//
// Standalone module loaded by integrations.html, rendering into
// #agent-ssh-onboarding-body on the "Agents" sub-tab. Mounted lazily
// by integrations.js alongside the discovery-rules and agent-build cards.
//
// What the card does, in the operator's order of operations:
//   1. Generate the deployment keypair (Polaris keeps the private half sealed
//      and never shows it; only the public half + fingerprint come back).
//   2. Per platform, configure which account Polaris connects as and whether
//      the script should create it. Windows and Linux share the keypair but
//      get their own managed credential, because a Credential holds one
//      username and a Windows DOMAIN\user is meaningless on Linux.
//   3. Download the onboarding script — and the detection script that pairs
//      with it for self-healing fleet rollout.
//
// Deliberately delivery-neutral: nothing in the generated scripts is
// Intune- or Ansible-specific, so the card presents the delivery vehicles as
// equal options rather than assuming one.
//
// Dependencies (globals from api.js / app.js):
//   - api.serverSettings.agentWindowsSsh{Get,Save,Generate,Script}
//   - escapeHtml, showToast, showConfirm

(function () {
  "use strict";

  var _state = null;
  // Cache scripts per (platform, kind) so Copy/Download don't re-hit the
  // server and the preview toggles instantly.
  var _scripts = {};
  var _activeKind = "remediation";
  var _platform = "windows";

  function scriptCacheKey(platform, kind) { return platform + ":" + kind; }
  function acct() { return (_state && _state[_platform]) || { accountMode: "existing", username: "" }; }

  function el(id) { return document.getElementById(id); }

  function cardBodyHtml(s) {
    var hasKey = !!(s && s.publicKey);
    return (
      keypairPaneHtml(s, hasKey) +
      platformTabsHtml() +
      configPaneHtml(s, hasKey) +
      scriptPaneHtml(hasKey) +
      publishPaneHtml(hasKey) +
      hostKeysPaneHtml()
    );
  }

  // ─── Publish pane ────────────────────────────────────────────────────────
  //
  // Pushes the generated scripts to a delivery vehicle instead of the operator
  // downloading and uploading them. Each vehicle is opt-in on its own
  // integration; a target that hasn't opted in is shown DISABLED with a pointer
  // to the checkbox rather than hidden, or the feature is undiscoverable.
  function publishPaneHtml(hasKey) {
    // Intune is Windows-only; Arc covers both platforms and is the only
    // vehicle here that reaches Linux or Windows Server.
    var intuneBlock = _platform !== "windows" ? "" : (
      '<h6 style="margin:0.75rem 0 0.25rem 0">Intune</h6>' +
      '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 0.5rem 0">' +
        'Uploads the pair above as a <strong>Remediation</strong>. Re-publishing updates the same policy. ' +
        '<strong>Polaris never assigns it</strong> &mdash; it arrives targeting nothing, and you choose the device ' +
        'groups in Intune after reading the script.' +
      '</p>' +
      '<div id="wssh-publish-targets"><p class="empty-state" style="padding:0.5rem 0;margin:0">Loading&hellip;</p></div>'
    );
    return (
      '<div style="padding-top:1rem;border-top:1px solid var(--color-border);margin-top:1rem">' +
        '<h5 style="margin:0 0 0.5rem 0">4. Publish <span style="font-weight:normal;color:var(--color-text-tertiary)">(optional)</span></h5>' +
        (hasKey
          ? intuneBlock +
            '<h6 style="margin:1rem 0 0.25rem 0">Azure Arc</h6>' +
            '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 0.5rem 0">' +
              'Runs the ' + (_platform === "linux" ? "Linux" : "Windows") + ' script directly on Arc-connected ' +
              'machines you select &mdash; each machine gets the script matching its OS. ' +
              '<strong>A run command executes immediately</strong>; there is no unassigned state, so your ' +
              'selection is the review step.' +
            '</p>' +
            '<div id="wssh-arc-targets"><p class="empty-state" style="padding:0.5rem 0;margin:0">Loading&hellip;</p></div>'
          : '<p class="empty-state" style="padding:0.5rem 0;margin:0">Generate a keypair first.</p>') +
      '</div>'
    );
  }

  // ─── Arc ────────────────────────────────────────────────────────────────

  function renderArcTargets(targets) {
    var host = el("wssh-arc-targets");
    if (!host) return;
    if (!targets || !targets.length) {
      host.innerHTML = '<p class="empty-state" style="padding:0.5rem 0;margin:0">' +
        'No Azure Arc integration configured.</p>';
      return;
    }
    host.innerHTML = targets.map(function (t) {
      return '<div style="display:flex;align-items:center;gap:8px;padding:0.4rem 0">' +
        '<span style="flex:1">' + escapeHtml(t.integrationName) + '</span>' +
        (t.enabled
          ? '<button class="btn btn-sm btn-secondary" data-wssh-arc="' + escapeHtml(t.integrationId) +
            '" data-wssh-arc-name="' + escapeHtml(t.integrationName) + '">Choose machines</button>'
          : '<span class="hint" style="margin:0">Not enabled &mdash; turn on <em>Allow Polaris to run deployment ' +
            'scripts</em> on this integration\'s Script Publishing tab.</span>') +
      '</div>';
    }).join("");
    Array.prototype.forEach.call(host.querySelectorAll("[data-wssh-arc]"), function (btn) {
      btn.addEventListener("click", function () { openArcMachinePicker(btn); });
    });
  }

  // Machine picker. Nothing is preselected on purpose — this dispatch executes
  // as root/SYSTEM, so "select all by default" would make a mis-click a
  // fleet-wide event.
  function openArcMachinePicker(btn) {
    var integrationId = btn.getAttribute("data-wssh-arc");
    var integrationName = btn.getAttribute("data-wssh-arc-name");
    btn.disabled = true;
    // TableSF is not a static script on integrations.html; the panel loader
    // fetches it once per page (a no-op where it is already there).
    _loadPanelScript("/js/table-sf.js")
      .then(function () { return api.serverSettings.arcMachines(integrationId); })
      .then(function (r) {
        var machines = (r && r.machines) || [];
        openModal(
          "Run onboarding on Arc machines — " + integrationName,
          arcPickerBodyHtml(machines),
          '<button class="btn btn-secondary" onclick="closeModal()">Cancel</button>' +
          '<button class="btn btn-primary" id="wssh-arc-run" disabled>Run on 0 machines</button>',
          { wide: true },
        );
        wireArcPicker(integrationId, machines);
      })
      .catch(function (err) {
        showToast((err && err.message) ? err.message : "Could not list Arc machines", "error");
      })
      .finally(function () { btn.disabled = false; });
  }

  function arcPickerBodyHtml(machines) {
    if (!machines.length) {
      return '<p class="empty-state">This integration\'s Arc roster is empty, or its filters exclude everything.</p>';
    }
    var rows = arcPickerRows(machines);
    var selectable = rows.filter(function (r) { return !r.unsupported; }).length;
    var withAgent = rows.filter(function (r) { return !!r.agent; }).length;
    // Every row disabled looks identical to a broken picker, so say plainly
    // what the gate is and where the missing value comes from. The OS column
    // is the reader's own evidence: "—" is Azure's answer, not ours.
    var noneSelectable = selectable === 0
      ? calloutHTML("warning", "None of these machines can be selected",
          'Polaris sends a script only when Azure reports the machine\'s OS ' +
          '(<code>properties.osType</code> on the Arc machine resource), and every row below came back without ' +
          'one &mdash; see the OS column. That is Azure\'s answer, not a Polaris filter: it usually means the ' +
          'Connected Machine agent has not completed a full check-in yet. Confirm the machines show an OS in the ' +
          'Azure portal, then reopen this picker.')
      : "";
    return (
      noneSelectable +
      '<p class="hint" style="color:var(--color-warning,#d98c00);margin:0 0 0.75rem 0">' +
        'Every machine you tick will run the onboarding script as root/SYSTEM as soon as you confirm. ' +
        'Machines whose OS Arc does not report are disabled &mdash; Polaris will not guess which script to send. ' +
        '<strong>' + selectable + ' of ' + machines.length + '</strong> selectable.' +
        (withAgent
          ? ' <strong>' + withAgent + '</strong> already ha' + (withAgent === 1 ? 's' : 've') + ' the Polaris Agent ' +
            '(Agent column) &mdash; the header tick box skips those whose agent is active.'
          : '') +
      '</p>' +
      // Per-column sort + filters (TableSF). The resource group column is
      // gone: one integration is normally scoped to one group, so it repeated
      // the same value on every row.
      '<div class="table-wrapper table-wrapper-modal-sticky" style="max-height:22rem">' +
        '<table class="data-table"><thead><tr>' +
          '<th style="width:2rem"><input type="checkbox" id="wssh-arc-all" ' +
            'aria-label="Select every machine the filters show"></th>' +
          '<th data-sf-key="name" data-sf-type="natural">Machine</th>' +
          '<th data-sf-key="osLabel" data-sf-options="">OS</th>' +
          '<th data-sf-key="statusLabel" data-sf-options="">Status</th>' +
          '<th data-sf-key="agentLabel" data-sf-options="">Agent</th>' +
        '</tr></thead><tbody id="wssh-arc-rows"></tbody></table>' +
      '</div>' +
      // The follow-up install is an agent deployment, so it is offered only to
      // a caller holding Agent Deploy (the server refuses it otherwise).
      (canInstallAfterOnboarding()
        ? '<label style="display:flex;gap:0.5rem;align-items:flex-start;margin:0.75rem 0 0 0">' +
            '<input type="checkbox" id="wssh-arc-install" checked style="margin-top:0.2rem">' +
            '<span>Install the Polaris Agent once onboarding succeeds' +
              '<span class="hint" style="display:block;margin:0">Over SSH with the deployment key the script authorizes. ' +
              'Machines whose agent is already active are left alone; a failed install is retried.</span></span>' +
          '</label>'
        : '')
    );
  }

  function canInstallAfterOnboarding() {
    return typeof canDeployAgent === "function" && canDeployAgent();
  }

  // One flat row per machine, carrying the plain values the column filters
  // and sorts read (TableSF matches the row value, not the cell's HTML).
  function arcPickerRows(machines) {
    return machines.map(function (m) {
      var os = (m.osType || "").toLowerCase();
      return {
        armId: m.armId,
        name: m.name || "",
        osLabel: m.osType || "—",
        statusLabel: m.status || "unknown",
        agentLabel: m.agent ? (m.agent.installStatus || "unknown") : "Not installed",
        agent: m.agent || null,
        connected: String(m.status || "").toLowerCase() === "connected",
        unsupported: os !== "windows" && os !== "linux",
        agentActive: !!(m.agent && m.agent.installStatus === "active"),
      };
    });
  }

  function arcPickerRowHtml(r, checked) {
    return '<tr>' +
      '<td><input type="checkbox" class="wssh-arc-pick" data-armid="' + escapeHtml(r.armId) + '"' +
        ' aria-label="Select ' + escapeHtml(r.name) + '"' +
        (checked && !r.unsupported ? ' checked' : '') +
        (r.agentActive ? ' data-agent-active="1"' : "") +
        (r.unsupported ? ' disabled title="Azure reports no OS type for this machine, so Polaris will not guess which script to send"' : "") + '></td>' +
      '<td>' + escapeHtml(r.name) + '</td>' +
      '<td>' + escapeHtml(r.osLabel) + '</td>' +
      '<td>' + (r.connected
        ? '<span class="badge badge-active">Connected</span>'
        : '<span class="hint" style="margin:0">' + escapeHtml(r.statusLabel) + '</span>') + '</td>' +
      '<td>' + arcAgentCellHtml(r.agent) + '</td>' +
    '</tr>';
  }

  function distinctSorted(rows, key) {
    var seen = {};
    rows.forEach(function (r) { seen[r[key]] = true; });
    return Object.keys(seen).sort(function (a, b) { return a.localeCompare(b); });
  }

  // Agent column: the Polaris Agent already on the machine's linked asset.
  // Status colours come from the Agents card (agent-build.js) so a status reads
  // the same here as there.
  function arcAgentCellHtml(agent) {
    if (!agent) return '<span class="hint" style="margin:0">Not installed</span>';
    var badge = (window.PolarisAgentBuild && window.PolarisAgentBuild.statusBadge)
      ? window.PolarisAgentBuild.statusBadge(agent.installStatus)
      : escapeHtml(agent.installStatus || "unknown");
    return badge + (agent.agentVersion
      ? ' <span class="hint" style="margin:0">' + escapeHtml(agent.agentVersion) + '</span>'
      : "");
  }

  function wireArcPicker(integrationId, machines) {
    var runBtn = el("wssh-arc-run");
    var all = el("wssh-arc-all");
    var tbody = el("wssh-arc-rows");
    var rows = arcPickerRows(machines);
    var byArmId = {};
    rows.forEach(function (r) { byArmId[r.armId] = r; });
    // The selection lives here, not in the DOM: a sort or filter repaints the
    // tbody, and a tick on a row the filter has just hidden still counts.
    var chosen = {};
    var visible = rows;

    var sf = (typeof TableSF === "function" && tbody) ? new TableSF("wssh-arc-rows", draw) : null;
    if (sf) {
      sf.setColumnOptions("osLabel", distinctSorted(rows, "osLabel"));
      sf.setColumnOptions("statusLabel", distinctSorted(rows, "statusLabel"));
      sf.setColumnOptions("agentLabel", distinctSorted(rows, "agentLabel"));
      sf.addClearButton();
    }

    function pickedIds() {
      return Object.keys(chosen).filter(function (id) {
        return chosen[id] && byArmId[id] && !byArmId[id].unsupported;
      });
    }
    function sync() {
      var n = pickedIds().length;
      if (runBtn) {
        runBtn.disabled = n === 0;
        runBtn.textContent = "Run on " + n + " machine" + (n === 1 ? "" : "s");
      }
    }
    function draw() {
      if (!tbody) return;
      visible = sf ? sf.apply(rows.slice()) : rows;
      if (all) all.checked = false;
      tbody.innerHTML = visible.length
        ? visible.map(function (r) { return arcPickerRowHtml(r, !!chosen[r.armId]); }).join("")
        : '<tr><td colspan="5" class="empty-state">No machines match the filters.</td></tr>';
    }

    if (tbody) {
      tbody.addEventListener("change", function (e) {
        var c = e.target;
        if (!c || !c.classList || !c.classList.contains("wssh-arc-pick")) return;
        chosen[c.getAttribute("data-armid")] = c.checked;
        sync();
      });
    }
    if (all) {
      all.addEventListener("change", function () {
        // Only the rows the filters show, never the disabled unknown-OS ones,
        // and never a machine whose agent is already active — it needs no
        // onboarding. Those can still be ticked one by one.
        visible.forEach(function (r) {
          if (r.unsupported) return;
          if (all.checked && r.agentActive) return;
          chosen[r.armId] = all.checked;
        });
        var keep = all.checked;
        draw();
        all.checked = keep;
        sync();
      });
    }
    draw();
    if (runBtn) {
      runBtn.addEventListener("click", function () {
        var armIds = pickedIds();
        var installBox = el("wssh-arc-install");
        var installAgent = !!(installBox && installBox.checked);
        showConfirm(
          "Run the onboarding script on " + armIds.length + " Arc machine" + (armIds.length === 1 ? "" : "s") + "?\n\n" +
          "This executes IMMEDIATELY as root/SYSTEM on each one. There is no unassigned state to review first.\n\n" +
          "The script authorizes the Polaris deployment key, granting administrative SSH access to those machines." +
          (installAgent ? "\n\nPolaris then installs the Polaris Agent on each machine where the script succeeds." : "")
        ).then(function (ok) {
          if (!ok) return;
          runBtn.disabled = true;
          runBtn.textContent = "Dispatching…";
          api.serverSettings.arcRun(integrationId, armIds, installAgent)
            .then(function (r) {
              // Deliberately do NOT close the dialog. Polaris reports
              // DISPATCH; the script then runs asynchronously on each machine,
              // so closing here would leave the operator with no way to see
              // whether it actually worked short of the Azure portal.
              showArcResults(integrationId, r);
              showToast(
                "Dispatched to " + r.dispatched + " machine(s)" +
                (r.skipped ? ", " + r.skipped + " skipped" : "") +
                (r.failed ? ", " + r.failed + " failed" : ""),
                r.failed ? "error" : "success",
              );
            })
            .catch(function (err) {
              showToast((err && err.message) ? err.message : "Dispatch failed", "error");
              runBtn.disabled = false;
              sync();
            });
        });
      });
    }
    sync();
    void machines;
  }

  // Run-command outcome polling. The dialog re-reads every machine whose script
  // has not finished, on a timer and on Check outcomes, until each one reaches
  // a terminal state, the dialog closes, or the ceiling passes.
  var ARC_POLL_FIRST_MS = 5000;
  var ARC_POLL_EVERY_MS = 10000;
  var ARC_POLL_CEILING_MS = 15 * 60 * 1000;
  var ARC_TERMINAL = { succeeded: 1, failed: 1, timedout: 1, canceled: 1, cancelled: 1 };

  // Classify one /arc/result reply. `executionState` is the SCRIPT's state;
  // `provisioningState` is only the ARM resource's ("Creating" while the
  // command is still being set up), so it never on its own means the script
  // ran — the server withholds exitCode until the script has finished.
  function classifyArcOutcome(v) {
    if (!v) return { final: false, tone: "pending", label: "Not started yet" };
    var exec = v.executionState ? String(v.executionState) : "";
    var prov = v.provisioningState ? String(v.provisioningState) : "";
    var detail = v.executionMessage || v.stderr || "";
    if (exec && ARC_TERMINAL[exec.toLowerCase()]) {
      var ok = exec.toLowerCase() === "succeeded" && v.exitCode === 0;
      return {
        final: true,
        tone: ok ? "success" : "danger",
        label: exec + (v.exitCode === null || v.exitCode === undefined ? "" : " (exit " + v.exitCode + ")"),
        detail: ok ? (v.stdout || "") : (detail || v.stdout || ""),
      };
    }
    // The resource itself failed to provision: the script never ran and never will.
    if (/^(failed|canceled|cancelled)$/i.test(prov)) {
      return { final: true, tone: "danger", label: "Run command " + prov.toLowerCase(), detail: detail };
    }
    return { final: false, tone: "pending", label: exec || prov || "Pending" };
  }

  function renderArcOutcome(cell, outcome) {
    var color = outcome.tone === "success" ? "var(--color-success)"
      : outcome.tone === "danger" ? "var(--color-danger)"
        : "var(--color-text-secondary)";
    cell.innerHTML =
      '<span style="color:' + color + '">' + escapeHtml(outcome.label) + '</span>' +
      (outcome.detail ? '<br><span class="hint" style="margin:0">' +
        escapeHtml(String(outcome.detail).slice(0, 200)) + '</span>' : "");
  }

  // Replace the picker with a per-machine result view. Dispatch is only half
  // the story — the script runs asynchronously on the machine afterwards, so
  // the operator needs somewhere to see the exit code without leaving Polaris.
  // Agent column of the Run results dialog: the server's install follow-up.
  // "waiting" until the script finishes and Polaris hands the machine to the
  // installer; then "installing" (follow it on the asset) or "skipped" + why.
  function arcInstallCellHtml(s) {
    if (!s) return '<span class="hint" style="margin:0">&mdash;</span>';
    if (s.state === "installing") {
      return '<span class="badge badge-active">installing</span>' +
        '<br><span class="hint" style="margin:0">Follow it on the asset&rsquo;s Agent card.</span>';
    }
    if (s.state === "skipped") {
      return '<span style="color:var(--color-text-secondary)">not installed</span>' +
        (s.detail ? '<br><span class="hint" style="margin:0">' + escapeHtml(String(s.detail).slice(0, 200)) + '</span>' : "");
    }
    return '<span class="hint" style="margin:0">waiting for the script</span>';
  }

  function showArcResults(integrationId, r) {
    var install = r.agentInstall || { requested: false };
    var following = !!install.following;
    var rows = (r.results || []).map(function (m) {
      var state = m.dispatched
        ? '<span class="badge badge-active">dispatched</span>'
        : m.skipped
          ? '<span class="hint" style="margin:0">skipped &mdash; ' + escapeHtml(m.skipped) + '</span>'
          : '<span style="color:var(--color-danger)">failed &mdash; ' + escapeHtml(m.error || "unknown") + '</span>';
      // data-pending marks a row the poll still has to read: dispatched and
      // not yet in a terminal state. Rows that were never dispatched have
      // nothing to read.
      return '<tr data-armid="' + escapeHtml(m.armId) + '"' + (m.dispatched ? ' data-pending="1"' : "") + '>' +
        '<td>' + escapeHtml(m.name) + '</td>' +
        '<td>' + state + '</td>' +
        '<td class="wssh-arc-outcome mono" style="font-size:0.8rem">' +
          (m.dispatched ? '<span class="hint" style="margin:0">not checked yet</span>' : "&mdash;") +
        '</td>' +
        (following
          ? '<td class="wssh-arc-install">' + arcInstallCellHtml(m.dispatched ? { state: "waiting" } : null) + '</td>'
          : '') +
      '</tr>';
    }).join("");

    var body =
      (install.requested && install.reason
        ? calloutHTML("warning", "The Polaris Agent will not be installed",
            escapeHtml(install.reason) + ' The onboarding script still ran; deploy the agent from the assets page once this is fixed.')
        : '') +
      '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 0.75rem 0">' +
        'Polaris reports <strong>dispatch</strong> &mdash; Azure then runs the script on each machine ' +
        'asynchronously, so outcomes appear a few moments later. This view reads them back from Azure ' +
        'until every machine finishes.' +
        (following
          ? ' Polaris then installs the agent on each machine whose script succeeds, whether or not this dialog stays open.'
          : '') +
      '</p>' +
      '<p id="wssh-arc-poll" class="hint" style="margin:0 0 0.5rem 0"></p>' +
      '<div style="max-height:22rem;overflow:auto">' +
        '<table class="data-table"><thead><tr><th>Machine</th><th>Dispatch</th><th>Outcome</th>' +
          (following ? '<th>Agent</th>' : '') + '</tr></thead>' +
        '<tbody id="wssh-arc-results">' + rows + '</tbody></table>' +
      '</div>';

    openModal(
      "Run results",
      body,
      '<button class="btn btn-secondary" id="wssh-arc-check">Check outcomes</button>' +
      '<button class="btn btn-primary" onclick="closeModal()">Done</button>',
      { wide: true },
    );

    var tbody = el("wssh-arc-results");
    var check = el("wssh-arc-check");
    var status = el("wssh-arc-poll");
    var startedAt = Date.now();
    var busy = false;
    var timer = null;

    function pendingRows() {
      return tbody ? Array.prototype.slice.call(tbody.querySelectorAll('tr[data-pending="1"]')) : [];
    }
    // closeModal() only drops the overlay's "open" class and leaves this body
    // in place, so "still open" means both: our tbody is still the one in the
    // DOM (no later openModal replaced it) and the overlay is still open.
    function dialogOpen() {
      if (!tbody || !tbody.isConnected) return false;
      var overlay = document.getElementById("modal-overlay");
      return !overlay || overlay.classList.contains("open");
    }
    function setStatus(text) { if (status) status.textContent = text; }
    function schedule(ms) {
      if (timer) clearTimeout(timer);
      timer = null;
      if (!pendingRows().length) { setStatus("Every machine has finished."); return; }
      if (Date.now() - startedAt >= ARC_POLL_CEILING_MS) {
        setStatus("Stopped refreshing automatically after 15 minutes. Check outcomes reads again.");
        return;
      }
      setStatus("Refreshing automatically until every machine finishes.");
      timer = setTimeout(function () {
        timer = null;
        if (dialogOpen()) runPass();
      }, ms);
    }

    // One pass over every row still pending. Sequential on purpose: at most a
    // couple of hundred rows, and ARM throttles per subscription. A lookup
    // error leaves the row pending so the next pass retries it.
    function runPass() {
      if (busy || !dialogOpen()) return;
      busy = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (check) { check.disabled = true; check.textContent = "Checking"; }
      var trs = pendingRows();
      var i = 0;
      (function next() {
        if (i >= trs.length || !dialogOpen()) {
          busy = false;
          if (check) { check.disabled = false; check.textContent = "Check outcomes"; }
          if (dialogOpen()) schedule(ARC_POLL_EVERY_MS);
          return;
        }
        var tr = trs[i++];
        var cell = tr.querySelector(".wssh-arc-outcome");
        api.serverSettings.arcRunResult(integrationId, tr.getAttribute("data-armid"))
          .then(function (res) {
            var outcome = classifyArcOutcome(res && res.result);
            renderArcOutcome(cell, outcome);
            // With the install follow-up on, a finished script is not the end
            // of the row: keep reading until the server has decided the install.
            var settled = true;
            var installCell = tr.querySelector(".wssh-arc-install");
            if (installCell) {
              var s = res && res.agentInstall;
              installCell.innerHTML = arcInstallCellHtml(s || null);
              settled = !s || s.state !== "waiting";
            }
            if (outcome.final && settled) tr.removeAttribute("data-pending");
          })
          .catch(function (err) {
            renderArcOutcome(cell, {
              tone: "danger",
              label: (err && err.message) ? err.message : "Lookup failed",
              detail: "Retrying on the next refresh.",
            });
          })
          .finally(next);
      })();
    }

    if (check) {
      check.addEventListener("click", function () {
        // A manual check restarts the ceiling: the operator is watching again.
        startedAt = Date.now();
        runPass();
      });
    }
    schedule(ARC_POLL_FIRST_MS);
  }

  function loadArcTargets() {
    if (!(_state && _state.publicKey)) return;
    api.serverSettings.scriptPublishTargets()
      .then(function (r) { renderArcTargets(r && r.arc); })
      .catch(function () { /* the Intune loader already surfaces a shared failure */ });
  }

  function renderPublishTargets(targets) {
    var host = el("wssh-publish-targets");
    if (!host) return;
    if (!targets || !targets.length) {
      host.innerHTML = '<p class="empty-state" style="padding:0.5rem 0;margin:0">' +
        'No Entra ID integration configured. Add one on the Integrations tab to publish to Intune.</p>';
      return;
    }
    host.innerHTML = targets.map(function (t) {
      return '<div style="display:flex;align-items:center;gap:8px;padding:0.4rem 0">' +
        '<span style="flex:1">' + escapeHtml(t.integrationName) + '</span>' +
        (t.enabled
          ? '<button class="btn btn-sm btn-primary" data-wssh-publish="' + escapeHtml(t.integrationId) +
            '" data-wssh-publish-name="' + escapeHtml(t.integrationName) + '">Publish to Intune</button>'
          : '<span class="hint" style="margin:0">Not enabled &mdash; turn on <em>Publish deployment scripts to Intune</em> ' +
            'on this integration\'s Script Publishing tab.</span>') +
      '</div>';
    }).join("");

    Array.prototype.forEach.call(host.querySelectorAll("[data-wssh-publish]"), function (btn) {
      btn.addEventListener("click", function () { onPublishIntune(btn); });
    });
  }

  function onPublishIntune(btn) {
    var id = btn.getAttribute("data-wssh-publish");
    var name = btn.getAttribute("data-wssh-publish-name");
    showConfirm(
      "Publish the Windows onboarding scripts to Intune via \"" + name + "\"?\n\n" +
      "This creates (or updates) a Remediation in your tenant. It will NOT be assigned to any device " +
      "group — you assign it in the Intune console after reviewing the script.\n\n" +
      "The script grants administrative SSH access to every device it eventually runs on."
    ).then(function (ok) {
      if (!ok) return;
      btn.disabled = true;
      api.serverSettings.scriptPublishIntune(id)
        .then(function (r) {
          showToast(
            (r.created ? "Created" : "Updated") + " Intune Remediation \"" + r.displayName + "\" (unassigned)",
            "success",
          );
        })
        .catch(function (err) {
          showToast((err && err.message) ? err.message : "Publish failed", "error");
        })
        .finally(function () { btn.disabled = false; });
    });
  }

  function loadPublishTargets() {
    // The Intune block only renders on the Windows tab; Arc renders on both.
    if (_platform !== "windows" || !(_state && _state.publicKey)) return;
    api.serverSettings.scriptPublishTargets()
      .then(function (r) { renderPublishTargets(r && r.intune); })
      .catch(function (err) {
        var host = el("wssh-publish-targets");
        if (host) {
          host.innerHTML = '<p class="empty-state" style="padding:0.5rem 0;margin:0">Could not load: ' +
            escapeHtml((err && err.message) || "unknown error") + "</p>";
        }
      });
  }

  // Pinned server identities. Live here as well as on Server Settings → Web
  // Server because this is where an operator lands when an install starts
  // failing after a rebuild. One summary + slide-over for both kinds of pin —
  // SSH host keys and TLS certificates — from the shared module
  // (public/js/pinned-tls-certs.js), with one filter and Trust new
  // certificate for a changed one (rule 113(f)).
  function hostKeysPaneHtml() {
    return (
      '<div style="padding-top:1rem;border-top:1px solid var(--color-border);margin-top:1rem">' +
        '<h5 style="margin:0 0 0.5rem 0">Pinned server identities</h5>' +
        '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 0.75rem 0">' +
          'Polaris records the SSH host key, or the TLS certificate of a WinRM listener, a device it upgrades or a FortiGate / FortiManager with SSL verification off, the ' +
          'first time it connects, and refuses to send a password or token if it later changes. If a host was ' +
          'legitimately rebuilt, re-keyed or given a new certificate, delete its pin here &mdash; the next connection ' +
          'will trust and re-pin whatever answers.' +
        '</p>' +
        '<div id="wssh-pins"><p class="empty-state" style="padding:0.5rem 0;margin:0">Loading&hellip;</p></div>' +
      '</div>'
    );
  }

  function loadHostKeys() {
    var host = el("wssh-pins");
    if (host && window.PolarisPinnedTlsCerts) window.PolarisPinnedTlsCerts.mount(host);
  }

  function keypairPaneHtml(s, hasKey) {
    var rows = "";
    if (hasKey) {
      rows =
        '<div class="detail-row"><span class="detail-label">Fingerprint</span>' +
          '<span class="detail-value mono">' + escapeHtml(s.fingerprint || "—") + '</span></div>' +
        '<div class="detail-row"><span class="detail-label">Credentials</span>' +
          '<span class="detail-value">' +
            escapeHtml((s.credentialNames && s.credentialNames.windows) || "—") + '<br>' +
            escapeHtml((s.credentialNames && s.credentialNames.linux) || "—") +
          '</span></div>' +
        '<div class="detail-row"><span class="detail-label">Generated</span>' +
          '<span class="detail-value">' + escapeHtml(s.generatedAt ? formatDateTime(s.generatedAt) : "—") + '</span></div>' +
        '<div class="form-group" style="margin-top:0.75rem">' +
          '<label>Public key <span style="font-weight:normal;color:var(--color-text-tertiary)">(what the scripts install on each host)</span></label>' +
          '<textarea readonly rows="2" class="mono" id="wssh-pubkey" style="width:100%">' + escapeHtml(s.publicKey) + '</textarea>' +
        '</div>';
    }

    return (
      '<div style="padding-bottom:1rem;border-bottom:1px solid var(--color-border);margin-bottom:1rem">' +
        '<h5 style="margin:0 0 0.5rem 0">1. Deployment keypair</h5>' +
        (hasKey
          ? rows
          : '<p class="empty-state" style="padding:0.5rem 0;margin:0">No keypair yet. Generate one to get started — Polaris keeps the private half and never displays it.</p>') +
        '<div style="display:flex;gap:8px;align-items:center;margin-top:0.75rem">' +
          '<button class="btn ' + (hasKey ? "btn-secondary" : "btn-primary") + '" id="wssh-generate">' +
            (hasKey ? "Regenerate keypair" : "Generate keypair") + '</button>' +
        '</div>' +
        (hasKey
          ? '<p class="hint" style="color:var(--color-warning,#d98c00);margin-top:0.5rem">Regenerating invalidates the current key everywhere. Every endpoint must re-run the onboarding script before Polaris can reach it again; that run also removes the old key from the endpoint.</p>'
          : '') +
        '<p class="hint" style="margin-top:0.5rem">The private key is stored encrypted and is never shown or downloadable. There is no escrow copy: if it is lost, regenerate and re-run the script (which is safe to re-run).</p>' +
      '</div>'
    );
  }

  function platformTabsHtml() {
    function tab(id, label) {
      return '<button class="btn btn-sm ' + (_platform === id ? "btn-primary" : "btn-secondary") +
        '" data-wssh-platform="' + id + '">' + label + '</button>';
    }
    return (
      '<div style="display:flex;gap:8px;align-items:center;margin-bottom:1rem">' +
        tab("windows", "Windows") + tab("linux", "Linux") +
        '<span class="hint" style="margin:0 0 0 0.5rem">' +
          'Both platforms share one keypair; the account differs, so each has its own managed credential.' +
        '</span>' +
      '</div>'
    );
  }

  function configPaneHtml(s, hasKey) {
    var a = (s && s[_platform]) || {};
    var mode = a.accountMode || "existing";
    var isLinux = _platform === "linux";
    return (
      '<div style="padding-bottom:1rem;border-bottom:1px solid var(--color-border);margin-bottom:1rem">' +
        '<h5 style="margin:0 0 0.5rem 0">2. Windows account</h5>' +
        '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 0.75rem 0">' +
          'Polaris signs in as this account. It must be a member of the local Administrators group — the agent installer writes to <code>%ProgramFiles%</code> and registers a service.' +
        '</p>' +
        '<div class="form-group">' +
          '<label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:normal">' +
            '<input type="radio" name="wssh-mode" value="existing"' + (mode === "existing" ? " checked" : "") + '>' +
            '<span>Use an existing administrator account</span>' +
          '</label>' +
          '<label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:normal;margin-top:4px">' +
            '<input type="radio" name="wssh-mode" value="create"' + (mode === "create" ? " checked" : "") + '>' +
            '<span>Create a dedicated local account on each ' + (isLinux ? "host" : "endpoint") + '</span>' +
          '</label>' +
          '<p class="hint" id="wssh-mode-hint"></p>' +
        '</div>' +
        '<div class="form-group">' +
          '<label>Username</label>' +
          '<input type="text" id="wssh-username" value="' + escapeHtml(a.username || "") + '" placeholder="' + escapeHtml(usernamePlaceholder(mode)) + '">' +
          '<p class="hint"><code>DOMAIN\\user</code> is allowed only with an existing account — a domain account cannot be created locally.</p>' +
        '</div>' +
        '<div class="form-group">' +
          '<label>Polaris server address <span style="font-weight:normal;color:var(--color-text-tertiary)">(optional)</span></label>' +
          '<input type="text" id="wssh-serverip" value="' + escapeHtml((s && s.polarisServerIp) || "") + '" placeholder="10.0.0.42 or 10.0.0.0/24">' +
          (isLinux
            ? '<p class="hint">When set, the script scopes inbound TCP/22 to this address. Left blank it does not touch the firewall — restrict port 22 some other way, or every host on the network can reach sshd.</p>'
            : '<p class="hint">When set, the script scopes inbound TCP/22 to this address on <em>every</em> firewall profile, and disables the OpenSSH rule Windows creates for itself — that one allows any source, so leaving it enabled would undo the scoping. Left blank the script opens nothing — restrict port 22 some other way — but it still adds the Domain profile to Windows\' rule, which is created for Private only: a domain-joined machine runs sshd that nothing can reach until it does.</p>') +
        '</div>' +
        (isLinux
          ? '<p class="hint" style="color:var(--color-warning,#d98c00)">The sudoers drop-in grants this account passwordless root on every host it is applied to. That is what the agent installer requires; scope the account accordingly and have someone review the script before it goes into your config management.</p>'
          : '') +
        '<button class="btn btn-secondary" id="wssh-save"' + (hasKey ? "" : " disabled") + '>Save settings</button>' +
      '</div>'
    );
  }

  function scriptPaneHtml(hasKey) {
    if (!hasKey) {
      return (
        '<div>' +
          '<h5 style="margin:0 0 0.5rem 0">3. Onboarding script</h5>' +
          '<p class="empty-state" style="padding:0.5rem 0;margin:0">Generate a keypair first — the script embeds the public key.</p>' +
        '</div>'
      );
    }
    return (
      '<div>' +
        '<h5 style="margin:0 0 0.5rem 0">3. Onboarding script</h5>' +
        '<p style="font-size:0.82rem;color:var(--color-text-secondary);margin:0 0 0.75rem 0">' +
          (_platform === "linux"
            ? 'Plain bash with no machine-specific values, so the same file runs unchanged on every host. Run it as <strong>root</strong>; it is idempotent. '
            : 'Plain PowerShell with no machine-specific values, so the same file runs unchanged on every endpoint. Run it as SYSTEM with the 64-bit PowerShell host. ') +
          'The <strong>detection</strong> script is optional but recommended: pairing the two makes rollout self-healing, ' +
          'because a one-shot script never retries on machines that were offline or have since been reimaged. ' +
          'The <strong>offboarding</strong> script is the reverse: it removes the Polaris key' +
          (_platform === "linux" ? ', the passwordless-sudo file' : '') +
          ', the account when the onboarding script created it, and the Polaris firewall rule from a host that is leaving Polaris. ' +
          'Uninstall the Polaris Agent from that host first &mdash; afterwards Polaris can no longer sign in to do it.' +
        '</p>' +
        '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:0.75rem">' +
          '<button class="btn btn-sm btn-secondary" id="wssh-show-remediation">Onboarding script</button>' +
          '<button class="btn btn-sm btn-secondary" id="wssh-show-detection">Detection script</button>' +
          '<button class="btn btn-sm btn-secondary" id="wssh-show-offboarding">Offboarding script</button>' +
          '<span style="flex:1"></span>' +
          '<button class="btn btn-sm btn-secondary" id="wssh-copy">Copy</button>' +
          '<button class="btn btn-sm btn-primary" id="wssh-download">Download ' + (_platform === "linux" ? ".sh" : ".ps1") + '</button>' +
        '</div>' +
        '<textarea readonly rows="16" class="mono" id="wssh-script" style="width:100%" placeholder="Loading…"></textarea>' +
        deliveryNoteHtml() +
      '</div>'
    );
  }

  // Operators reasonably assume "we use Intune" covers the whole estate. It
  // does not — Intune has never managed traditional Windows Server, and the
  // AD/Entra auto-deploy config has a Servers class. Saying so here is
  // cheaper than a half-onboarded fleet.
  function deliveryNoteHtml() {
    if (_platform === "linux") {
      return (
        '<details style="margin-top:0.75rem">' +
          '<summary style="cursor:pointer;font-size:0.82rem;color:var(--color-text-secondary)">How to deploy this across a fleet</summary>' +
          '<div style="font-size:0.82rem;color:var(--color-text-secondary);padding:0.5rem 0 0 0.5rem">' +
            '<p style="margin:0 0 0.4rem 0"><strong>Ansible</strong> &mdash; <code>ansible all -b -m script -a polaris-ssh-onboarding.sh</code>, or pair it with the detection script for a check/apply split.</p>' +
            '<p style="margin:0 0 0.4rem 0"><strong>Salt / Chef / Puppet</strong> &mdash; any run-as-root script resource; the detection script gives you an <code>onlyif</code>-style guard.</p>' +
            '<p style="margin:0 0 0.4rem 0"><strong>cloud-init</strong> &mdash; drop it in <code>runcmd</code> so new instances onboard at first boot.</p>' +
            '<p style="margin:0 0 0.4rem 0"><strong>No tooling</strong> &mdash; <code>scp</code> it over, then <code>sudo bash polaris-ssh-onboarding.sh</code>.</p>' +
            '<p style="margin:0"><strong>Not installed by the script:</strong> <code>openssh-server</code>. That needs distro-specific package management, and a host you cannot already reach over SSH is not one this script was delivered to &mdash; it detects and reports instead.</p>' +
          '</div>' +
        '</details>'
      );
    }
    return (
      '<details style="margin-top:0.75rem">' +
        '<summary style="cursor:pointer;font-size:0.82rem;color:var(--color-text-secondary)">How to deploy this across a fleet</summary>' +
        '<div style="font-size:0.82rem;color:var(--color-text-secondary);padding:0.5rem 0 0 0.5rem">' +
          '<p style="margin:0 0 0.4rem 0"><strong>Intune (Windows 10/11)</strong> — Remediations, using both scripts. Devices &gt; Scripts also works but runs once per device and never retries.</p>' +
          '<p style="margin:0 0 0.4rem 0"><strong>Domain-joined, no Intune</strong> — GPO startup script (Computer Config &gt; Policies &gt; Windows Settings &gt; Scripts &gt; Startup). Runs as SYSTEM at boot; re-running every boot is harmless.</p>' +
          '<p style="margin:0 0 0.4rem 0"><strong>Configuration Manager</strong> — Configuration Baseline with the detection + remediation pair.</p>' +
          '<p style="margin:0 0 0.4rem 0"><strong>Windows Server</strong> — not Intune. Use GPO, Configuration Manager, or Azure Arc. The script body is identical.</p>' +
          '<p style="margin:0 0 0.4rem 0"><strong>RMM tools</strong> — paste as a run-as-SYSTEM script job.</p>' +
          '<p style="margin:0"><strong>No tooling</strong> — <code>Invoke-Command -ComputerName (Get-ADComputer -Filter ...).Name -FilePath .\\polaris-ssh-onboarding.ps1</code>. This uses WinRM once to bootstrap SSH, after which Polaris no longer needs a password on the wire.</p>' +
        '</div>' +
      '</details>'
    );
  }

  // An existing account has no default, so the placeholder shows the shape to
  // type. A created account left blank is saved as polaris-agent server-side.
  function usernamePlaceholder(mode) {
    if (mode === "create") return "polaris-agent";
    return _platform === "linux" ? "<username>" : "<domain>\\<username>";
  }

  function syncModeHint() {
    var create = document.querySelector('input[name="wssh-mode"][value="create"]');
    var user = el("wssh-username");
    if (user) user.placeholder = usernamePlaceholder(create && create.checked ? "create" : "existing");
    var hint = el("wssh-mode-hint");
    if (!hint) return;
    var isLinux = _platform === "linux";
    if (create && create.checked) {
      hint.textContent = isLinux
        ? "The script creates the account with its password locked — authentication is by key only — and gives it passwordless sudo."
        : "The script creates the account with a random password it never reports — authentication is by key only — and adds it to the local Administrators group. Max 20 characters — the limit New-LocalUser enforces.";
    } else {
      hint.textContent = isLinux
        ? "The script installs the key and the sudoers drop-in, but will not create the account — it fails if the account is missing."
        : "The script only installs the key. It will not create the account or change its group membership.";
    }
  }

  function render() {
    var body = el("agent-ssh-onboarding-body");
    if (!body) return;
    body.innerHTML = cardBodyHtml(_state);
    wire();
    syncModeHint();
    if (_state && _state.publicKey) loadScript(_activeKind);
    loadPublishTargets();
    loadArcTargets();
    // Independent of the keypair — pins can exist from hand-made credentials
    // that never went through this card.
    loadHostKeys();
  }

  function wire() {
    var gen = el("wssh-generate");
    if (gen) gen.addEventListener("click", onGenerate);

    var save = el("wssh-save");
    if (save) save.addEventListener("click", onSave);

    Array.prototype.forEach.call(
      document.querySelectorAll('input[name="wssh-mode"]'),
      function (r) { r.addEventListener("change", syncModeHint); },
    );

    Array.prototype.forEach.call(
      document.querySelectorAll("[data-wssh-platform]"),
      function (b) {
        b.addEventListener("click", function () {
          var next = b.getAttribute("data-wssh-platform");
          if (next === _platform) return;
          _platform = next;
          _activeKind = "remediation";
          render();
        });
      },
    );

    var showRem = el("wssh-show-remediation");
    if (showRem) showRem.addEventListener("click", function () { loadScript("remediation"); });
    var showDet = el("wssh-show-detection");
    if (showDet) showDet.addEventListener("click", function () { loadScript("detection"); });
    var showOff = el("wssh-show-offboarding");
    if (showOff) showOff.addEventListener("click", function () { loadScript("offboarding"); });

    var copy = el("wssh-copy");
    if (copy) copy.addEventListener("click", onCopy);
    var dl = el("wssh-download");
    if (dl) dl.addEventListener("click", onDownload);
  }

  function onGenerate() {
    var hasKey = !!(_state && _state.publicKey);
    var proceed = hasKey
      ? showConfirm(
          "Regenerate the deployment keypair?\n\n" +
          "The current key stops working immediately. Polaris will not be able to reach any Windows endpoint over SSH " +
          "until the onboarding script has re-run everywhere and installed the new key.\n\n" +
          "This affects BOTH the Windows and Linux credentials — they share one keypair.\n\n" +
          "Agents already installed keep reporting — this only affects installing, upgrading and removing them."
        )
      : Promise.resolve(true);

    Promise.resolve(proceed).then(function (ok) {
      if (!ok) return;
      var btn = el("wssh-generate");
      if (btn) btn.disabled = true;
      return api.serverSettings.agentWindowsSshGenerate()
        .then(function (s) {
          _state = s;
          _scripts = {};
          showToast(hasKey ? "Keypair regenerated" : "Keypair generated", "success");
          render();
        })
        .catch(function (err) {
          showToast((err && err.message) ? err.message : "Could not generate the keypair", "error");
          if (btn) btn.disabled = false;
        });
    });
  }

  function onSave() {
    var modeEl = document.querySelector('input[name="wssh-mode"]:checked');
    var body = {
      platform: _platform,
      accountMode: modeEl ? modeEl.value : "existing",
      username: (el("wssh-username") || {}).value || "",
      polarisServerIp: (el("wssh-serverip") || {}).value || "",
    };
    var btn = el("wssh-save");
    if (btn) btn.disabled = true;
    api.serverSettings.agentWindowsSshSave(body)
      .then(function (s) {
        _state = s;
        // Config feeds the remediation script, so drop the cached copies.
        _scripts = {};
        showToast("Settings saved", "success");
        render();
      })
      .catch(function (err) {
        showToast((err && err.message) ? err.message : "Could not save settings", "error");
      })
      .finally(function () { if (btn) btn.disabled = false; });
  }

  function loadScript(kind) {
    _activeKind = kind;
    var ta = el("wssh-script");
    var remBtn = el("wssh-show-remediation");
    var detBtn = el("wssh-show-detection");
    if (remBtn) remBtn.classList.toggle("btn-primary", kind === "remediation");
    if (detBtn) detBtn.classList.toggle("btn-primary", kind === "detection");
    var offBtn = el("wssh-show-offboarding");
    if (offBtn) offBtn.classList.toggle("btn-primary", kind === "offboarding");

    var ck = scriptCacheKey(_platform, kind);
    if (_scripts[ck]) {
      if (ta) ta.value = _scripts[ck].script;
      return;
    }
    if (ta) ta.value = "Loading…";
    var forPlatform = _platform;
    api.serverSettings.agentWindowsSshScript(kind, forPlatform)
      .then(function (r) {
        _scripts[ck] = r;
        // Guard against a platform/kind switch landing mid-flight.
        if (_activeKind === kind && _platform === forPlatform && el("wssh-script")) {
          el("wssh-script").value = r.script;
        }
      })
      .catch(function (err) {
        if (el("wssh-script")) {
          el("wssh-script").value = "Could not load the script: " + ((err && err.message) || "unknown error");
        }
      });
  }

  function onCopy() {
    var cur = _scripts[scriptCacheKey(_platform, _activeKind)];
    if (!cur) return;
    navigator.clipboard.writeText(cur.script)
      .then(function () { showToast("Script copied to clipboard", "success"); })
      .catch(function () { showToast("Could not copy — select the text and copy manually", "error"); });
  }

  function onDownload() {
    var cur = _scripts[scriptCacheKey(_platform, _activeKind)];
    if (!cur) return;
    // Client-side Blob download: the route returns JSON so the same fetch can
    // feed the inline preview, and there's no second endpoint to gate.
    var blob = new Blob([cur.script], { type: "text/plain;charset=utf-8" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url;
    a.download = cur.filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  function initSshOnboardingCard() {
    var body = el("agent-ssh-onboarding-body");
    if (!body) return;
    api.serverSettings.agentWindowsSshGet()
      .then(function (s) { _state = s; render(); })
      .catch(function (err) {
        // 403 is the expected path for a role without serverSettingsSystem —
        // hide the whole card rather than showing a broken one.
        var card = document.getElementById("agent-ssh-onboarding-card");
        if (err && err.status === 403) { if (card) card.style.display = "none"; return; }
        body.innerHTML = '<p class="empty-state" style="padding:1rem 0">Could not load: ' +
          escapeHtml((err && err.message) || "unknown error") + "</p>";
      });
  }

  window.PolarisAgentSshOnboarding = {
    init: initSshOnboardingCard,
    // For tests/unit/arcMachinePickerDom.test.ts: the picker is otherwise
    // reachable only through the rendered card's Arc button.
    _openArcMachinePicker: openArcMachinePicker,
    // For tests/unit/arcRunResultsDom.test.ts: the Run results view and its
    // poll cadence (shortened there so the timer path runs in milliseconds).
    _showArcResults: showArcResults,
    _setArcPollTiming: function (t) {
      if (t.first != null) ARC_POLL_FIRST_MS = t.first;
      if (t.every != null) ARC_POLL_EVERY_MS = t.every;
      if (t.ceiling != null) ARC_POLL_CEILING_MS = t.ceiling;
    },
  };
})();
