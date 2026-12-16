// public/js/asset-shared.js
//
// The pure asset-detail helpers the desktop slide-over (public/js/assets.js)
// and the phone's asset sheet (public/js/mobile/asset-detail.js) both need.
// The phone does not load assets.js (it is ~1.6 MB), so each of these used to
// live twice with a "change one, change both" comment — and several pairs had
// drifted. One copy now, loaded by mobile.html and by every desktop page that
// loads assets.js, BEFORE it (tests/unit/assetSharedModules.test.ts guards
// the script order).
//
// Rules for what belongs here: pure functions and constants only — no DOM, no
// page globals beyond the ones api.js puts on every page (`timeAgo`). Markup
// stays with the surface that draws it: a helper here returns words, numbers,
// a verdict or a data structure, and each page turns that into its own HTML.

(function () {
  // "45s" / "12m" / "3h 04m". FortiOS reports an ARP entry's age in seconds;
  // anything non-numeric is absent rather than zero (null → the caller's dash).
  function arpAgeLabel(sec) {
    if (typeof sec !== "number" || !isFinite(sec) || sec < 0) return null;
    if (sec < 60) return Math.round(sec) + "s";
    if (sec < 3600) return Math.floor(sec / 60) + "m";
    var h = Math.floor(sec / 3600);
    var m = Math.floor((sec % 3600) / 60);
    return h + "h " + String(m).padStart(2, "0") + "m";
  }

  // An IPsec connection that is a person (FortiClient over IPsec or SSL-VPN)
  // rather than a site peer.
  function ipsecIsRemoteAccess(c) {
    return c.kind === "remote-access" || c.kind === "ssl-vpn";
  }

  // "3d 04h" / "5h 12m" / "40m" — how long a connection has been up. Null when
  // the source gave no start time (both surfaces render that as nothing).
  function ipsecUptimeLabel(since) {
    if (!since) return null;
    var sec = Math.max(0, Math.floor((Date.now() - new Date(since).getTime()) / 1000));
    if (sec < 3600) return Math.max(1, Math.floor(sec / 60)) + "m";
    if (sec < 86400) return Math.floor(sec / 3600) + "h " + String(Math.floor((sec % 3600) / 60)).padStart(2, "0") + "m";
    return Math.floor(sec / 86400) + "d " + String(Math.floor((sec % 86400) / 3600)).padStart(2, "0") + "h";
  }

  // Partial match for every child-table filter box (ARP, MAC table, Wireless,
  // a gate's child wireless / MAC tables). Plain substring over every field,
  // so a middle fragment of an IP ("41.30") or a colon-separated MAC ("a0:12")
  // hits; MAC fields are ALSO compared with separators stripped from both
  // sides, so "a012", "a0-12" and "a0.12" (Cisco-style dotted) find
  // AA:BB:A0:12:… too. That separator-free match must START ON AN OCTET (an
  // even offset): without the rule "a0" would hit BA:01 through "ba01", which
  // no one typing a0 means. `filter` is already lower-cased.
  function childFilterMatches(textParts, macParts, filter) {
    if (!filter) return true;
    if (textParts.concat(macParts).join(" ").toLowerCase().indexOf(filter) !== -1) return true;
    var compact = filter.replace(/[\s:.\-]/g, "");
    if (compact.length < 2 || !/^[0-9a-f]+$/.test(compact)) return false;
    return macParts.some(function (m) {
      if (!m) return false;
      var hex = String(m).toLowerCase().replace(/[:.\-]/g, "");
      for (var at = hex.indexOf(compact); at !== -1; at = hex.indexOf(compact, at + 1)) {
        if (at % 2 === 0) return true;
      }
      return false;
    });
  }

  /**
   * Attach each wireless station to the SSID it is actually on.
   *
   * BSSID first: it is the per-VAP radio address the client associated with,
   * so it identifies one SSID on one radio exactly. The (radio, SSID-name) pair
   * is the fallback for sources that publish no BSSID. A station's own
   * `wlanId` is deliberately NOT used — it is only as trustworthy as the
   * source's VAP numbering, and getting it wrong files a client under someone
   * else's SSID.
   *
   * Anything left over is returned rather than dropped: a client Polaris
   * cannot file is still a client, and hiding it would make the tree quietly
   * disagree with the station count.
   */
  function buildWirelessTree(radios, stations) {
    var byBssid = {}, byRadioSsid = {};
    var nodes = radios.map(function (r) {
      var vapNodes = (r.vaps || []).map(function (v) {
        var node = { vap: v, stations: [] };
        if (v.bssid) byBssid[String(v.bssid).toUpperCase()] = node;
        if (v.ssid)  byRadioSsid[r.radioIndex + "\u0000" + String(v.ssid).toLowerCase()] = node;
        return node;
      });
      return { radio: r, vaps: vapNodes };
    });

    var unplaced = [];
    stations.forEach(function (s) {
      var node = s.bssid ? byBssid[String(s.bssid).toUpperCase()] : null;
      if (!node && s.radioId != null && s.ssid) {
        node = byRadioSsid[s.radioId + "\u0000" + String(s.ssid).toLowerCase()];
      }
      if (node) node.stations.push(s);
      else unplaced.push(s);
    });
    return { radios: nodes, unplaced: unplaced };
  }

  // ─── The Wireless table: Access point → Radio → Client ────────────────────
  //
  // ONE table on both Wireless tabs (an AP's own, and a FortiGate's, which
  // aggregates every AP it controls), the same columns, filters and sort, and
  // the same rules on the phone. SSID is a COLUMN of a client row, not a level.
  //
  //   buildWirelessTable(input) → tree
  //   filterWirelessTable(tree, filters) → tree (filtered)
  //   sortWirelessTable(tree, sortKey, sortDir) → tree (sorted level by level)
  //   wirelessFilterOptions(tree) → { ssid: [string], band: [{ value, label }] }
  //
  // input = {
  //   accessPoints?: [{ id, hostname, ipAddress, model, serialNumber, monitored,
  //                     lastSystemInfoAt }]   // PRESENT = a FortiGate's tab (the
  //                                           // "controller" scope, one AP node
  //                                           // per entry, in the order given);
  //                                           // ABSENT = an AP's own tab (the
  //                                           // "ap" scope, one AP node, ap null)
  //   radios?: [{ apAssetId?, radioIndex, band, mode, radioType, channel,
  //               bandwidthMhz, txPowerPct, txPowerOper, txPowerConfig,
  //               txPowerMax, txPowerMode, clientCount, channelUtilPct,
  //               channelUtilAt, vaps?: [{ ssid, bssid, vlanId }] }] | null
  //               // null / absent / [] for an AP → its radios are grouped
  //               // from its clients (radioId, else band), no utilization
  //   stations: [{ apAssetId?, staMacAddr, staIpAddr, ssid, radioId, band,
  //                vlanId, bssid, signalStrength, matchedAsset }]
  // }
  // apAssetId is read only in the controller scope.
  //
  // tree = { scope: "ap" | "controller", aps: [ApNode], clientCount,
  //          radioCount, filtered: bool, shownClientCount }
  // ApNode    = { kind: "ap", key, apId, ap (the input entry, null in the ap
  //               scope), label, radios: [RadioNode], clientTotal,
  //               shownClientCount, match }
  // RadioNode = { kind: "radio", key, apId, radioIndex (null when unknown),
  //               radio (the input entry, null when grouped from clients),
  //               synthetic (grouped from clients), unmatched (the "Not
  //               matched to a radio" bucket, always last), label ("Radio 2"),
  //               band, mode, radioType, channel, bandwidthMhz, channelUtilPct,
  //               channelUtilAt, clients: [ClientNode], clientTotal, match }
  // ClientNode = { kind: "client", key, apId, radioIndex, station (the input
  //                entry), mac, name (the matched asset's hostname / IP, null
  //                when unknown), matchedAsset, ssid, vlanId (the station's,
  //                else its SSID's), band (ITS RADIO'S band — a client counts
  //                as its radio's band — else its own), ip, signal, match }
  // Keys: ap scope "ap" / "radio-<n>" / "radio-band-<band>" / "radio-unmatched";
  // controller scope the same prefixed with "<apId>|", the AP itself "ap:<id>".
  // Every count is COUNTED from the clients filed below it (clientTotal), never
  // the controller's own tally, which disagrees mid-roam.
  //
  // filters = TableSF's `_filters` map, keyed by column: name | ssid | vlan |
  //   band | channel | util | ip | power. Each value is a TableSF raw form: a
  //   string ("contains", a leading "!" excludes), { op: "not-contains", q },
  //   { op: "empty" }, { op: "notempty" }, or an array (a multi-select pick,
  //   exact and case-blind — SSID and Band). A text filter on a numeric column
  //   (vlan, channel, util, power) also takes a comparison: ">70", "<=-65",
  //   "=36"; a bare whole number on VLAN or Channel is exact (typing 6 must not
  //   find 36 or 165).
  // The rules: a filter tests only the rows that HAVE its column
  //   (WIRELESS_COLUMN_KINDS); a row is a match when every active filter passed
  //   on it or on one of its parents (a parent match keeps its children); a row
  //   that is not a match is kept as a heading when a row below it is; the
  //   name column matches an AP by name / IP / model / serial, a radio by
  //   "Radio 2", a client by its endpoint name or a MAC fragment
  //   (childFilterMatches).
  // Sorting is level by level: a column orders the rows that have it inside
  //   their parent and leaves the other levels in their natural order (APs as
  //   given, radios by index, clients as given). Blank values sort last both
  //   ways; the unmatched bucket stays last.

  var WIRELESS_BANDS = ["2.4GHz", "5GHz", "6GHz"];
  var WIRELESS_COLUMNS = ["name", "ssid", "vlan", "band", "channel", "util", "ip", "power"];
  // Which row kinds carry each column — a filter tests only those rows.
  var WIRELESS_COLUMN_KINDS = {
    name:    { ap: true, radio: true, client: true },
    ssid:    { client: true },
    vlan:    { client: true },
    band:    { radio: true, client: true },
    channel: { radio: true },
    util:    { radio: true },
    ip:      { client: true },
    power:   { radio: true, client: true },
  };
  var WIRELESS_NUMERIC = { vlan: true, channel: true, util: true, power: true };

  /**
   * How good a wireless client's received signal is, on the SAME bands the
   * Device Map colours a mesh link by (topology-render.js → meshSignalClass:
   * good ≥ −65, fair −66…−72, weak −73…−80, poor below −80), so a −70 dBm
   * client and a −70 dBm mesh link read the same colour. good → null (no
   * severity), fair → warning, weak → serious, poor → critical. Returns the
   * severity word (each surface maps it to its own --color-sev-* / --md-sev-*
   * token) or null for a good or absent reading. Fixed bands, not an
   * automation: they do not vary by site. tests/unit/wirelessTable.test.ts
   * holds the two functions equal — change one, change both.
   */
  var WIFI_SIGNAL_BANDS = [
    { below: -80, severity: "critical" },
    { below: -72, severity: "serious" },
    { below: -65, severity: "warning" },
  ];
  function wifiSignalSeverity(dbm) {
    if (dbm == null || dbm === "") return null;
    var n = Number(dbm);
    if (!isFinite(n)) return null;
    for (var i = 0; i < WIFI_SIGNAL_BANDS.length; i++) {
      if (n < WIFI_SIGNAL_BANDS[i].below) return WIFI_SIGNAL_BANDS[i].severity;
    }
    return null;
  }

  /** "5 GHz" for a stored band ("2.4GHz" | "5GHz" | "6GHz"); "" otherwise. */
  function wirelessBandLabel(band) {
    if (band === "2.4GHz") return "2.4 GHz";
    if (band === "5GHz")   return "5 GHz";
    if (band === "6GHz")   return "6 GHz";
    return "";
  }

  /**
   * Transmit power as the SOURCES reported it, never converted. The controller
   * states a PERCENTAGE of the radio's ceiling and is labelled as one; the AP's
   * own MIB publishes Config / Oper / Max as bare integers with no UNITS clause,
   * so those carry no unit ("17 (cfg 1, max 20)") — the gap between configured
   * and operating is what DARRP did. "" when neither reported anything.
   */
  function radioPowerLabel(r) {
    if (!r) return "";
    var bits = [];
    if (r.txPowerOper != null) {
      var parts = [];
      if (r.txPowerConfig != null) parts.push("cfg " + r.txPowerConfig);
      if (r.txPowerMax != null) parts.push("max " + r.txPowerMax);
      bits.push(r.txPowerOper + (parts.length ? " (" + parts.join(", ") + ")" : ""));
    } else if (r.txPowerMax != null) {
      bits.push("max " + r.txPowerMax);
    }
    if (r.txPowerPct != null) bits.push(r.txPowerPct + "%");
    return bits.join(" · ");
  }

  /**
   * The compact form for a narrow cell: the operating figure and the
   * percentage, each as its source reported it ("17 · 50%"), or the ceiling
   * alone ("max 20") when that is all there is; radioPowerLabel's full form
   * belongs in the cell's tooltip. "" when nothing was reported.
   */
  function radioPowerShort(r) {
    if (!r) return "";
    var bits = [];
    if (r.txPowerOper != null) bits.push(String(r.txPowerOper));
    if (r.txPowerPct != null) bits.push(r.txPowerPct + "%");
    if (!bits.length && r.txPowerMax != null) bits.push("max " + r.txPowerMax);
    return bits.join(" · ");
  }

  /** "36 · 40 MHz" — the Channel cell; "" when the radio states neither. */
  function radioChannelLabel(r) {
    if (!r) return "";
    if (r.channel != null) return r.channel + (r.bandwidthMhz != null ? " · " + r.bandwidthMhz + " MHz" : "");
    return r.bandwidthMhz != null ? r.bandwidthMhz + " MHz" : "";
  }

  /** A radio's mode worth naming ("Monitor"); "" for the ordinary AP mode. */
  function radioModeLabel(mode) {
    var m = String(mode || "").trim();
    if (!m || m.toLowerCase() === "ap") return "";
    return m.charAt(0).toUpperCase() + m.slice(1);
  }

  /** "3 clients" / "1 client" / "1 of 9 clients" (shown < total). */
  function wirelessCountText(shown, total) {
    var noun = total === 1 ? " client" : " clients";
    return shown < total ? shown + " of " + total + noun : total + noun;
  }

  function wlRadioNode(prefix, apId, r) {
    return {
      kind: "radio", key: prefix + "radio-" + r.radioIndex, apId: apId,
      radioIndex: r.radioIndex != null ? r.radioIndex : null, radio: r,
      synthetic: false, unmatched: false,
      label: "Radio " + r.radioIndex,
      band: r.band || null, mode: r.mode || null, radioType: r.radioType || null,
      channel: r.channel != null ? r.channel : null,
      bandwidthMhz: r.bandwidthMhz != null ? r.bandwidthMhz : null,
      channelUtilPct: r.channelUtilPct != null ? r.channelUtilPct : null,
      channelUtilAt: r.channelUtilAt || null,
      clients: [], clientTotal: 0, match: true,
    };
  }

  // A radio Polaris has no inventory row for, grouped from its clients: by
  // radioId when they state one ("Radio 2", linkable), else by band.
  function wlSyntheticRadio(prefix, apId, key, s) {
    var idx = s.radioId != null ? s.radioId : null;
    var band = s.band || null;
    return {
      kind: "radio", key: prefix + key, apId: apId, radioIndex: idx, radio: null,
      synthetic: true, unmatched: false,
      label: idx != null ? "Radio " + idx : (wirelessBandLabel(band) || "Unknown") + " radio",
      band: band, mode: null, radioType: null, channel: null, bandwidthMhz: null,
      channelUtilPct: null, channelUtilAt: null,
      clients: [], clientTotal: 0, match: true,
    };
  }

  function wlUnmatchedRadio(prefix, apId) {
    return {
      kind: "radio", key: prefix + "radio-unmatched", apId: apId, radioIndex: null, radio: null,
      synthetic: false, unmatched: true, label: "Not matched to a radio",
      band: null, mode: null, radioType: null, channel: null, bandwidthMhz: null,
      channelUtilPct: null, channelUtilAt: null,
      clients: [], clientTotal: 0, match: true,
    };
  }

  function wlBuildAp(ap, radios, stations, controller) {
    var apId = ap ? ap.id : null;
    var prefix = controller ? apId + "|" : "";
    var radioNodes = radios.slice().sort(function (a, b) {
      return (a.radioIndex == null ? Infinity : a.radioIndex) - (b.radioIndex == null ? Infinity : b.radioIndex);
    }).map(function (r) { return wlRadioNode(prefix, apId, r); });

    var byIndex = {}, byBssid = {}, byRadioSsid = {}, byBand = {};
    radioNodes.forEach(function (rn) {
      if (rn.radioIndex != null) byIndex[rn.radioIndex] = rn;
      if (rn.band) (byBand[rn.band] = byBand[rn.band] || []).push(rn);
      (rn.radio.vaps || []).forEach(function (v) {
        if (v.bssid) byBssid[String(v.bssid).toUpperCase()] = { rn: rn, vap: v };
        if (v.ssid) byRadioSsid[rn.radioIndex + "\u0000" + String(v.ssid).toLowerCase()] = { rn: rn, vap: v };
      });
    });

    var synthetic = {}, syntheticOrder = [], unmatched = null;
    stations.forEach(function (s) {
      // BSSID first: it names one SSID on one radio exactly. Then the radio
      // the client says it is on; then, with no inventory at all, a group per
      // radioId / band; then the one radio on the client's band.
      var hit = s.bssid ? byBssid[String(s.bssid).toUpperCase()] : null;
      var rn = hit ? hit.rn : null;
      var vap = hit ? hit.vap : null;
      if (!rn && s.radioId != null && byIndex[s.radioId]) {
        rn = byIndex[s.radioId];
        var vs = s.ssid ? byRadioSsid[s.radioId + "\u0000" + String(s.ssid).toLowerCase()] : null;
        if (vs) vap = vs.vap;
      }
      if (!rn && radioNodes.length === 0) {
        var sk = s.radioId != null ? "radio-" + s.radioId : (s.band ? "radio-band-" + s.band : null);
        if (sk) {
          if (!synthetic[sk]) { synthetic[sk] = wlSyntheticRadio(prefix, apId, sk, s); syntheticOrder.push(synthetic[sk]); }
          rn = synthetic[sk];
          if (!rn.band && s.band) rn.band = s.band;
        }
      }
      if (!rn && s.band && byBand[s.band] && byBand[s.band].length === 1) rn = byBand[s.band][0];
      if (!rn) rn = unmatched || (unmatched = wlUnmatchedRadio(prefix, apId));
      var m = s.matchedAsset && s.matchedAsset.id ? s.matchedAsset : null;
      rn.clients.push({
        kind: "client", key: prefix + "client-" + s.staMacAddr, apId: apId,
        radioIndex: rn.radioIndex, station: s, mac: s.staMacAddr || "",
        name: m ? (m.hostname || m.ipAddress || null) : null, matchedAsset: m,
        ssid: s.ssid || null,
        vlanId: s.vlanId != null ? s.vlanId : (vap && vap.vlanId != null ? vap.vlanId : null),
        band: null, ip: s.staIpAddr || null,
        signal: s.signalStrength != null ? s.signalStrength : null, match: true,
      });
    });
    syntheticOrder.sort(function (a, b) {
      if (a.radioIndex != null && b.radioIndex != null) return a.radioIndex - b.radioIndex;
      if (a.radioIndex != null) return -1;
      if (b.radioIndex != null) return 1;
      return WIRELESS_BANDS.indexOf(a.band) - WIRELESS_BANDS.indexOf(b.band);
    });
    var all = radioNodes.concat(syntheticOrder);
    if (unmatched) all.push(unmatched);
    var total = 0;
    all.forEach(function (rn) {
      // A client counts as its radio's band (the unmatched bucket has none).
      rn.clients.forEach(function (c) { c.band = rn.band || c.station.band || null; });
      rn.clientTotal = rn.clients.length;
      total += rn.clients.length;
    });
    return {
      kind: "ap", key: controller ? "ap:" + apId : "ap", apId: apId, ap: ap,
      label: ap ? (ap.hostname || ap.ipAddress || ap.serialNumber || ap.id) : "",
      radios: all, clientTotal: total, shownClientCount: total, match: true,
    };
  }

  function buildWirelessTable(input) {
    input = input || {};
    var controller = Array.isArray(input.accessPoints);
    var radios = Array.isArray(input.radios) ? input.radios : [];
    var stations = Array.isArray(input.stations) ? input.stations : [];
    var radiosBy = {}, stationsBy = {};
    radios.forEach(function (r) {
      var k = controller ? String(r.apAssetId) : "";
      (radiosBy[k] = radiosBy[k] || []).push(r);
    });
    stations.forEach(function (s) {
      var k = controller ? String(s.apAssetId) : "";
      (stationsBy[k] = stationsBy[k] || []).push(s);
    });
    var aps = (controller ? input.accessPoints : [null]).map(function (ap) {
      var k = controller ? String(ap.id) : "";
      return wlBuildAp(ap, radiosBy[k] || [], stationsBy[k] || [], controller);
    });
    var clients = 0, radioCount = 0;
    aps.forEach(function (a) {
      clients += a.clientTotal;
      a.radios.forEach(function (rn) { if (!rn.unmatched) radioCount++; });
    });
    return {
      scope: controller ? "controller" : "ap", aps: aps,
      clientCount: clients, radioCount: radioCount,
      filtered: false, shownClientCount: clients,
    };
  }

  /** The SSID and Band drop-downs' options — what this table actually holds. */
  function wirelessFilterOptions(tree) {
    var ssids = {}, bands = {};
    (tree && tree.aps || []).forEach(function (a) {
      a.radios.forEach(function (rn) {
        if (rn.band) bands[rn.band] = true;
        rn.clients.forEach(function (c) {
          if (c.ssid) ssids[c.ssid] = true;
          if (c.band) bands[c.band] = true;
        });
      });
    });
    var collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    var bandList = Object.keys(bands).sort(function (a, b) {
      var ia = WIRELESS_BANDS.indexOf(a), ib = WIRELESS_BANDS.indexOf(b);
      if (ia < 0) ia = 99;
      if (ib < 0) ib = 99;
      return ia !== ib ? ia - ib : collator.compare(a, b);
    });
    return {
      ssid: Object.keys(ssids).sort(collator.compare),
      band: bandList.map(function (b) { return { value: b, label: wirelessBandLabel(b) || b }; }),
    };
  }

  // The text a row shows in a column — what a "contains" filter reads.
  function wlCellText(node, col) {
    switch (col) {
      case "name":
        if (node.kind === "ap") {
          var ap = node.ap || {};
          return [node.label, ap.ipAddress, ap.model, ap.serialNumber].filter(Boolean).join(" ");
        }
        if (node.kind === "radio") return [node.label, radioModeLabel(node.mode)].filter(Boolean).join(" ");
        return [node.name, node.mac].filter(Boolean).join(" ");
      case "ssid": return node.ssid || "";
      case "vlan": return node.vlanId != null ? String(node.vlanId) : "";
      case "band": return node.band ? wirelessBandLabel(node.band) + " " + node.band : "";
      case "channel": return radioChannelLabel(node);
      case "util": return node.channelUtilPct != null ? Math.round(node.channelUtilPct) + "%" : "";
      case "ip": return node.ip || "";
      case "power":
        if (node.kind === "radio") return radioPowerLabel(node.radio);
        return node.signal != null ? node.signal + " dBm" : "";
    }
    return "";
  }

  // The number a numeric column compares and sorts by; null when blank.
  function wlCellNumber(node, col) {
    var v = null;
    if (col === "vlan") v = node.vlanId;
    else if (col === "channel") v = node.channel;
    else if (col === "util") v = node.channelUtilPct;
    else if (col === "power") {
      if (node.kind === "radio") v = node.radio ? (node.radio.txPowerPct != null ? node.radio.txPowerPct : node.radio.txPowerOper) : null;
      else v = node.signal;
    }
    var n = v == null || v === "" ? NaN : Number(v);
    return isFinite(n) ? n : null;
  }

  function wlTextMatch(node, col, q) {
    q = String(q || "").trim().toLowerCase();
    if (!q) return true;
    if (col === "name") {
      return childFilterMatches([wlCellText(node, "name")], node.kind === "client" ? [node.mac] : [], q);
    }
    if (WIRELESS_NUMERIC[col]) {
      var cmp = /^(<=|>=|<|>|=)\s*(-?\d+(?:\.\d+)?)\s*%?$/.exec(q);
      var exact = (col === "vlan" || col === "channel") && /^\d+$/.test(q);
      if (cmp || exact) {
        var n = wlCellNumber(node, col);
        if (n == null) return false;
        var t = Number(cmp ? cmp[2] : q);
        var op = cmp ? cmp[1] : "=";
        if (col === "util") n = Math.round(n);
        return op === "<" ? n < t : op === "<=" ? n <= t : op === ">" ? n > t : op === ">=" ? n >= t : n === t;
      }
    }
    return wlCellText(node, col).toLowerCase().indexOf(q) !== -1;
  }

  /** "pass" | "fail" | "na" (the row does not have this column). */
  function wirelessNodeTest(node, col, raw) {
    var kinds = WIRELESS_COLUMN_KINDS[col];
    if (!kinds || !kinds[node.kind] || (node.kind === "ap" && !node.ap)) return "na";
    var ok;
    if (Array.isArray(raw)) {
      var v = String(col === "band" ? (node.band || "") : col === "ssid" ? (node.ssid || "") : wlCellText(node, col)).toLowerCase();
      ok = raw.some(function (x) { return String(x).toLowerCase() === v; });
    } else if (raw && typeof raw === "object") {
      var empty = col === "name" ? false : WIRELESS_NUMERIC[col] ? wlCellNumber(node, col) == null : !wlCellText(node, col);
      if (raw.op === "empty") ok = empty;
      else if (raw.op === "notempty") ok = !empty;
      else if (raw.op === "not-contains") ok = !String(raw.q || "").trim() || !wlTextMatch(node, col, raw.q);
      else ok = true;
    } else {
      var s = String(raw == null ? "" : raw);
      var exclude = s.charAt(0) === "!";
      var q = exclude ? s.slice(1) : s;
      if (!q.trim()) ok = true;
      else ok = exclude ? !wlTextMatch(node, col, q) : wlTextMatch(node, col, q);
    }
    return ok ? "pass" : "fail";
  }

  // The filter keys that actually narrow something.
  function wlActiveKeys(filters) {
    return Object.keys(filters || {}).filter(function (k) {
      if (!WIRELESS_COLUMN_KINDS[k]) return false;
      var raw = filters[k];
      if (raw == null) return false;
      if (Array.isArray(raw)) return raw.length > 0;
      if (typeof raw === "string") { var t = raw.trim(); return t !== "" && t !== "!"; }
      if (typeof raw === "object") return raw.op === "empty" || raw.op === "notempty" || (raw.op === "not-contains" && !!String(raw.q || "").trim());
      return false;
    });
  }

  function filterWirelessTable(tree, filters) {
    var keys = wlActiveKeys(filters);
    if (!keys.length) return Object.assign({}, tree, { filtered: false, shownClientCount: tree.clientCount });
    function passed(node, inherited) {
      var s = Object.assign({}, inherited);
      keys.forEach(function (k) { if (wirelessNodeTest(node, k, filters[k]) === "pass") s[k] = true; });
      return s;
    }
    function all(s) { return keys.every(function (k) { return !!s[k]; }); }
    var shown = 0;
    var aps = [];
    tree.aps.forEach(function (apn) {
      var apS = passed(apn, {});
      var apMatch = !!apn.ap && all(apS);
      var radios = [];
      var apShown = 0;
      apn.radios.forEach(function (rn) {
        var rS = passed(rn, apS);
        var rMatch = all(rS);
        var clients = [];
        rn.clients.forEach(function (c) {
          if (all(passed(c, rS))) clients.push(Object.assign({}, c, { match: true }));
        });
        if (rMatch || clients.length) {
          apShown += clients.length;
          radios.push(Object.assign({}, rn, { clients: clients, match: rMatch }));
        }
      });
      if (apMatch || radios.length) {
        shown += apShown;
        aps.push(Object.assign({}, apn, { radios: radios, match: apMatch, shownClientCount: apShown }));
      }
    });
    return Object.assign({}, tree, { aps: aps, filtered: true, shownClientCount: shown });
  }

  function sortWirelessTable(tree, sortKey, sortDir) {
    var kinds = sortKey ? WIRELESS_COLUMN_KINDS[sortKey] : null;
    if (!kinds) return tree;
    var dir = sortDir === "desc" ? -1 : 1;
    var numeric = !!WIRELESS_NUMERIC[sortKey];
    var collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
    function value(node) {
      if (numeric) return wlCellNumber(node, sortKey);
      var t = sortKey === "name" ? (node.kind === "client" ? (node.name || node.mac) : node.label)
        : sortKey === "band" ? (node.band || "")
        : wlCellText(node, sortKey);
      return t ? String(t) : null;
    }
    function sortList(list, kind) {
      if (!kinds[kind] || list.length < 2) return list;
      var dec = list.map(function (n, i) { return { n: n, i: i, v: n.unmatched ? null : value(n), last: !!n.unmatched }; });
      dec.sort(function (a, b) {
        if (a.last !== b.last) return a.last ? 1 : -1;
        var an = a.v == null, bn = b.v == null;
        if (an || bn) return an === bn ? a.i - b.i : (an ? 1 : -1);
        var c = numeric ? (a.v - b.v) : collator.compare(a.v, b.v);
        return c !== 0 ? c * dir : a.i - b.i;
      });
      return dec.map(function (d) { return d.n; });
    }
    var aps = tree.scope === "controller" ? sortList(tree.aps, "ap") : tree.aps;
    aps = aps.map(function (apn) {
      var radios = sortList(apn.radios, "radio").map(function (rn) {
        return Object.assign({}, rn, { clients: sortList(rn.clients, "client") });
      });
      return Object.assign({}, apn, { radios: radios });
    });
    return Object.assign({}, tree, { aps: aps });
  }

  // ─── Booked firmware upgrades / reboots (business rule 93) ────────────────

  /** "YYYY-MM-DDTHH:MM" in the browser's zone — a datetime-local input's value. */
  function fwLocalInputValue(d) {
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
  }

  /**
   * "Tue, Oct 7, 2026, 2:00 AM CDT (in 9 h)" — a booking as the reader's clock
   * shows it. The year and the zone name are part of it on EVERY surface: a
   * booking is an absolute instant the server fires on, and the phone is the
   * surface most likely to be read from another zone (the phone copy had
   * dropped both until 2026-11-06).
   */
  function fwWhenText(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    var txt = d.toLocaleString(undefined, Object.assign({ weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" },
      typeof timeZoneOpts === "function" ? timeZoneOpts() : {}));
    var mins = Math.round((d.getTime() - Date.now()) / 60000);
    var rel = mins <= 0 ? "due now"
      : mins < 60 ? "in " + mins + " min"
      : mins < 48 * 60 ? "in " + Math.round(mins / 60) + " h"
      : "in " + Math.round(mins / 1440) + " days";
    return txt + " (" + rel + ")";
  }

  // The notify-recipient box: commas, semicolons, spaces or newlines.
  function fwParseEmails(text) {
    return String(text || "").split(/[\s,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);
  }

  // ─── Storage pools (Unraid / TrueNAS / Proxmox) ───────────────────────────

  // A pool's / group's / drive's health word as the platform reports it (ZFS
  // ONLINE / DEGRADED / FAULTED…, Unraid's array state STARTED / STOPPED, a
  // disk's DISK_OK…, a SMART verdict) → "good" | "bad" | "neutral". Unknown
  // words stay neutral. Each surface paints the verdict its own way.
  function storageHealthState(h) {
    var s = String(h == null ? "" : h).toUpperCase();
    if (/^(ONLINE|HEALTHY|STARTED|DISK_OK|OK|PASSED)$/.test(s)) return "good";
    if (/(FAULT|UNAVAIL|REMOVED|OFFLINE|DEGRADED|FAIL|INVALID|DSBL|WRONG|STOPPED)/.test(s)) return "bad";
    return "neutral";
  }

  // A pool member (a drive) that needs attention: any read / write / checksum
  // error, a health word outside the healthy set, or a failing SMART verdict.
  function poolMemberUnhealthy(m) {
    var errs = (m.readErrors || 0) + (m.writeErrors || 0) + (m.checksumErrors || 0) + (m.errors || 0);
    var h = String(m.health || "").toUpperCase();
    return errs > 0 || (h !== "" && !/^(ONLINE|DISK_OK|AVAIL|INUSE)$/.test(h)) ||
      (!!m.smart && !/^(OK|PASSED|UNKNOWN)$/i.test(m.smart));
  }

  // "Scrub: finished 3 days ago, 0 errors" — the last scrub / resilver /
  // parity check. `timeAgo` is api.js's, on every page.
  function poolScanText(scan) {
    if (!scan) return "";
    var kind = scan.kind === "parity-check" ? "Parity check" : scan.kind === "resilver" ? "Resilver" : scan.kind === "scrub" ? "Scrub" : (scan.kind || "Scan");
    var when = scan.at ? " " + (scan.state === "running" ? "started " : "") + timeAgo(scan.at) : "";
    var state = scan.state === "running"
      ? "running" + (scan.percent != null ? " (" + Number(scan.percent).toFixed(1) + "%)" : "")
      : (scan.state || "—");
    var errs = scan.errors != null ? ", " + scan.errors + " error" + (scan.errors === 1 ? "" : "s") : "";
    return kind + ": " + state + when + errs;
  }

  // ─── SD-WAN ───────────────────────────────────────────────────────────────

  // One colour per WAN member, by its position in the gate's member list, so a
  // member reads the same colour on every chart and on both surfaces.
  var SDWAN_MEMBER_COLORS = ["#2a9d8f", "#4361ee", "#f4a261", "#9b5de5", "#e76f51", "#43aa8b", "#577590", "#bc6c25"];
  function sdwanMemberColor(name, members) {
    if (!name) return "#7b8794";
    var idx = (members || []).indexOf(name);
    if (idx < 0) idx = 0;
    return SDWAN_MEMBER_COLORS[idx % SDWAN_MEMBER_COLORS.length];
  }

  window.PolarisAssetShared = {
    arpAgeLabel: arpAgeLabel,
    ipsecIsRemoteAccess: ipsecIsRemoteAccess,
    ipsecUptimeLabel: ipsecUptimeLabel,
    childFilterMatches: childFilterMatches,
    buildWirelessTree: buildWirelessTree,
    WIRELESS_COLUMNS: WIRELESS_COLUMNS,
    WIRELESS_COLUMN_KINDS: WIRELESS_COLUMN_KINDS,
    wirelessBandLabel: wirelessBandLabel,
    WIFI_SIGNAL_BANDS: WIFI_SIGNAL_BANDS,
    wifiSignalSeverity: wifiSignalSeverity,
    radioPowerLabel: radioPowerLabel,
    radioPowerShort: radioPowerShort,
    radioChannelLabel: radioChannelLabel,
    radioModeLabel: radioModeLabel,
    wirelessCountText: wirelessCountText,
    buildWirelessTable: buildWirelessTable,
    wirelessFilterOptions: wirelessFilterOptions,
    wirelessNodeTest: wirelessNodeTest,
    filterWirelessTable: filterWirelessTable,
    sortWirelessTable: sortWirelessTable,
    fwLocalInputValue: fwLocalInputValue,
    fwWhenText: fwWhenText,
    fwParseEmails: fwParseEmails,
    storageHealthState: storageHealthState,
    poolMemberUnhealthy: poolMemberUnhealthy,
    poolScanText: poolScanText,
    SDWAN_MEMBER_COLORS: SDWAN_MEMBER_COLORS,
    sdwanMemberColor: sdwanMemberColor,
  };
})();
