/**
 * public/js/network-import.js — IP management's Import (Networks tab):
 * networks from a CSV / .xlsx, each optionally with rows of IP assignments.
 *
 * The Import CSV dialog shape the Assets page uses (openImportCsvModal in
 * assets.js): pick a file → the server's preview (POST /subnets/import?dryRun)
 * → Import → the result. The browser does no parsing and no IP math: the
 * server reads the file, maps the columns by their headers and judges every
 * row (src/utils/networkImport.ts + services/subnetImportService.ts), and the
 * import re-sends the same file, so nothing half-planned lives on the server.
 *
 * Exposes window.PolarisNetworkImport = { open(file, onDone), downloadTemplate() }.
 */
(function () {
  "use strict";

  // The template's header — the first spelling of each field the server reads
  // (NETWORK_IMPORT_HEADERS in src/utils/networkImport.ts; any listed alias works).
  var TEMPLATE_HEADER = ["Network", "Name", "VLAN", "Description", "Tags", "IP Address", "Hostname", "MAC Address", "Owner", "Project", "Notes"];
  var TEMPLATE_ROWS = [
    ["10.20.30.0/24", "Plant 4 Office", "30", "Office LAN", "site:plant4", "", "", "", "", "", ""],
    ["10.20.30.0/24", "", "", "", "", "10.20.30.10", "printer-01", "00:11:22:33:44:55", "jdoe", "", "Front desk printer"],
    ["10.20.30.0/24", "", "", "", "", "10.20.30.11", "badge-reader-01", "", "", "", ""],
    ["10.20.31.0/24", "Plant 4 Cameras", "31", "", "site:plant4; cameras", "", "", "", "", "", ""],
  ];

  // Problems listed in the dialog; past this the count is given and the rest
  // are left for the file's own row numbers.
  var MAX_LISTED = 300;

  function downloadTemplate() {
    downloadCsv(TEMPLATE_HEADER, TEMPLATE_ROWS, "network-import-template.csv");
  }

  function plural(n, one, many) { return n + " " + (n === 1 ? one : (many || one + "s")); }

  function statusPill(action) {
    if (action === "create") return '<span class="badge badge-success">New</span>';
    if (action === "existing") return '<span class="badge badge-info">Exists</span>';
    return '<span class="badge badge-danger">Not imported</span>';
  }

  /** Every error and warning of the plan, in file order. */
  function collectMessages(plan) {
    var errors = [];
    var warnings = [];
    (plan.rowErrors || []).forEach(function (e) { errors.push({ row: e.row, where: "", text: e.message }); });
    plan.networks.forEach(function (n) {
      n.errors.forEach(function (t) { errors.push({ row: n.row, where: n.cidr, text: t }); });
      n.warnings.forEach(function (t) { warnings.push({ row: n.row, where: n.cidr, text: t }); });
      n.assignments.forEach(function (a) {
        // An address under a refused network says only that; the network's own line says why.
        a.errors.forEach(function (t) { errors.push({ row: a.row, where: n.cidr + " · " + a.ip, text: t }); });
      });
    });
    var byRow = function (x, y) { return x.row - y.row; };
    return { errors: errors.sort(byRow), warnings: warnings.sort(byRow) };
  }

  function messageListHTML(items) {
    var shown = items.slice(0, MAX_LISTED);
    var html = '<ul style="color:var(--color-text-secondary);font-size:0.82rem;margin:0.25rem 0 0;padding-left:1.1rem;max-height:220px;overflow:auto">' +
      shown.map(function (m) {
        return "<li><strong>Row " + m.row + "</strong>" + (m.where ? " · <span style=\"font-family:var(--font-mono)\">" + escapeHtml(m.where) + "</span>" : "") +
          " — " + escapeHtml(m.text) + "</li>";
      }).join("") + "</ul>";
    if (items.length > shown.length) {
      html += '<p style="color:var(--color-text-secondary);font-size:0.82rem;margin:0.25rem 0 0">…and ' + (items.length - shown.length) + " more.</p>";
    }
    return html;
  }

  function networksTableHTML(plan) {
    var rows = plan.networks.slice(0, MAX_LISTED).map(function (n) {
      var newIps = n.assignments.filter(function (a) { return a.action === "create"; }).length;
      var ips = n.assignments.length
        ? newIps + " of " + n.assignments.length + (n.pushGate && newIps ? ' <span style="color:var(--color-text-secondary)">(pushed to ' + escapeHtml(n.pushGate) + ")</span>" : "")
        : "—";
      return "<tr>" +
        "<td>" + n.row + "</td>" +
        '<td class="mono">' + escapeHtml(n.cidr) + "</td>" +
        "<td>" + escapeHtml(n.name || "") + "</td>" +
        "<td>" + (n.vlan ? escapeHtml(String(n.vlan)) : "") + "</td>" +
        "<td>" + (n.block ? escapeHtml(n.block.name) + ' <span style="font-family:var(--font-mono);color:var(--color-text-secondary)">' + escapeHtml(n.block.cidr) + "</span>" : "—") + "</td>" +
        "<td>" + ips + "</td>" +
        "<td>" + statusPill(n.action) + "</td>" +
        "</tr>";
    }).join("");
    var more = plan.networks.length > MAX_LISTED
      ? '<p style="color:var(--color-text-secondary);font-size:0.82rem;margin:0.25rem 0 0">Showing the first ' + MAX_LISTED + " of " + plan.networks.length + " networks.</p>"
      : "";
    return '<div style="overflow:auto;max-height:320px"><table class="data-table" style="font-size:0.82rem">' +
      "<thead><tr><th>Row</th><th>Network</th><th>Name</th><th>VLAN</th><th>Block</th><th>New IP assignments</th><th>Status</th></tr></thead>" +
      "<tbody>" + rows + "</tbody></table></div>" + more;
  }

  function previewHTML(file, plan) {
    var s = plan.summary;
    var html = '<p style="margin:0 0 0.75rem">' +
      "<strong>" + escapeHtml(file.name) + "</strong>: " +
      plural(s.networksToCreate, "new network") + ", " +
      plural(s.networksExisting, "existing network") +
      (s.networksWithErrors ? ", " + plural(s.networksWithErrors, "network") + " not imported" : "") +
      " · " + plural(s.assignmentsToCreate, "IP assignment") + " to add" +
      (s.assignmentsWithErrors ? ", " + s.assignmentsWithErrors + " not imported" : "") +
      ".</p>";

    if (!plan.canAssign && s.assignmentsToCreate > 0) {
      html += calloutHTML("warning", "You cannot add IP assignments",
        "This file lists IP assignments, and creating them needs Reservations Read-Write. Remove the IP Address column to import the networks alone, or ask an administrator.");
    }
    if (s.assignmentsToPush > 0) {
      var gates = {};
      plan.networks.forEach(function (n) { if (n.pushGate) gates[n.pushGate] = true; });
      html += calloutHTML("warning", plural(s.assignmentsToPush, "reservation") + " will be written to a FortiGate",
        "These networks are discovered with DHCP reservation push on, so each new assignment is also created as a DHCP reservation on " +
        Object.keys(gates).map(escapeHtml).join(", ") + ".");
    }
    if (plan.networks.some(function (n) { return n.action === "existing"; })) {
      html += calloutHTML("note", "",
        "A network that already exists is not changed — its name, VLAN, description and tags stay as they are. Its IP assignments are added to it.");
    }
    if (plan.ignoredColumns && plan.ignoredColumns.length) {
      html += calloutHTML("note", "",
        "Columns not read: " + plan.ignoredColumns.map(escapeHtml).join(", ") + ".");
    }

    html += '<div style="margin-top:0.75rem">' + networksTableHTML(plan) + "</div>";

    var msgs = collectMessages(plan);
    if (msgs.errors.length) {
      html += '<details open style="margin-top:0.75rem"><summary style="cursor:pointer;color:var(--color-danger)">' +
        plural(msgs.errors.length, "problem") + " — these rows are skipped</summary>" + messageListHTML(msgs.errors) + "</details>";
    }
    if (msgs.warnings.length) {
      html += '<details style="margin-top:0.5rem"><summary style="cursor:pointer;color:var(--color-warning)">' +
        plural(msgs.warnings.length, "warning") + "</summary>" + messageListHTML(msgs.warnings) + "</details>";
    }
    return html;
  }

  function importLabel(s) {
    var parts = [];
    if (s.networksToCreate) parts.push(plural(s.networksToCreate, "network"));
    if (s.assignmentsToCreate) parts.push(plural(s.assignmentsToCreate, "IP assignment"));
    return "Import " + parts.join(" and ");
  }

  function resultHTML(result) {
    var html = "<p style=\"margin:0 0 0.75rem\">Created " + plural(result.networksCreated, "network") +
      " and " + plural(result.assignmentsCreated, "IP assignment") + ".</p>";
    if (result.failures.length) {
      html += calloutHTML("warning", plural(result.failures.length, "row") + " failed while importing",
        "Nothing else was rolled back. Fix these rows and import the file again — rows already imported will show as existing or already reserved.");
      html += messageListHTML(result.failures.map(function (f) {
        return { row: f.row, where: f.cidr + (f.ip ? " · " + f.ip : ""), text: f.message };
      }));
    }
    return html;
  }

  async function open(file, onDone) {
    openModal("Import Networks",
      '<p style="color:var(--color-text-secondary);padding:1rem 0">Reading ' + escapeHtml(file.name) + "…</p>",
      '<button class="btn btn-secondary" id="netimp-cancel">Cancel</button>',
      { wide: true });
    document.getElementById("netimp-cancel").addEventListener("click", closeModal);

    var plan;
    try {
      plan = await api.subnets.importFile(file, true);
    } catch (e) {
      setBody('<p style="color:var(--color-danger)">' + escapeHtml(e.message) + "</p>" + formatHelpHTML());
      return;
    }
    if (!plan) return;

    var s = plan.summary;
    var canImport = (s.networksToCreate + s.assignmentsToCreate) > 0 && (plan.canAssign || s.assignmentsToCreate === 0);
    setBody(previewHTML(file, plan));
    setFooter(
      (canImport ? '<button class="btn btn-primary" id="netimp-apply">' + escapeHtml(importLabel(s)) + "</button>" : "") +
      '<button class="btn btn-secondary" id="netimp-cancel">Cancel</button>');
    document.getElementById("netimp-cancel").addEventListener("click", closeModal);
    if (!canImport) return;

    document.getElementById("netimp-apply").addEventListener("click", async function () {
      var btn = this;
      btn.disabled = true;
      btn.textContent = "Importing…";
      var cancel = document.getElementById("netimp-cancel");
      if (cancel) cancel.disabled = true;
      var result;
      try {
        result = await api.subnets.importFile(file, false);
      } catch (e) {
        showToast("Import failed: " + e.message, "error");
        btn.disabled = false;
        btn.textContent = importLabel(s);
        if (cancel) cancel.disabled = false;
        return;
      }
      if (!result) return;
      if (typeof onDone === "function") onDone(result);
      if (!result.failures.length) {
        closeModal();
        showToast("Imported " + plural(result.networksCreated, "network") + " and " + plural(result.assignmentsCreated, "IP assignment"));
        return;
      }
      setBody(resultHTML(result));
      setFooter('<button class="btn btn-primary" id="netimp-close">Close</button>');
      document.getElementById("netimp-close").addEventListener("click", closeModal);
    });
  }

  function formatHelpHTML() {
    return infoBox(
      "One row per network, with a <strong>Network</strong> column holding its CIDR (e.g. 10.20.30.0/24). " +
      "Optional columns: Name, VLAN, Description, Tags (separated by ;). " +
      "To add IP assignments, add rows under the network with <strong>IP Address</strong> and <strong>Hostname</strong> " +
      "(and optionally MAC Address, Owner, Project, Notes). Use <em>Download template</em> on the Import menu for an example.");
  }

  function setBody(html) {
    var el = document.querySelector("#modal-overlay .modal-body");
    if (el) el.innerHTML = html;
  }
  function setFooter(html) {
    var el = document.querySelector("#modal-overlay .modal-footer");
    if (el) el.innerHTML = html;
  }

  window.PolarisNetworkImport = { open: open, downloadTemplate: downloadTemplate };
})();
