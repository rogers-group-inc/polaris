/**
 * tests/unit/manufacturerProfileMetricClear.test.ts — the Clear button on a
 * manufacturer profile's metric row.
 *
 * A row could only be emptied by opening Edit and blanking every field. Clear
 * does it in one step, behind a confirm: declining writes nothing, accepting
 * sends the empty row (which the server reads as "back to the standard
 * reading"). A row that holds nothing has nothing to clear.
 *
 * Loaded the way manufacturerProfileReadinessUi.test.ts loads the page script.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Window } from "happy-dom";
import { serverSettingsSource } from "./_serverSettingsSource.js";

interface Sandbox {
  _mfgMetricRowIsSet: (m: unknown) => boolean;
  clearMetricRow: (tr: unknown) => Promise<void>;
  document: Window["document"];
}

let sb: Sandbox;
let confirmAnswer = true;
let confirmText = "";
let sent: Array<{ profileId: string; metricKey: string; body: Record<string, unknown> }> = [];

beforeEach(() => {
  confirmAnswer = true;
  confirmText = "";
  sent = [];
  const win = new Window({ url: "https://polaris.test/server-settings.html" });
  Object.assign(win as unknown as Record<string, unknown>, {
    formatBytes: (n: number) => String(n),
    escapeHtml: (x: unknown) => String(x ?? ""),
    showToast: () => {},
    permAtLeast: () => true,
    showConfirm: async (msg: string) => { confirmText = msg; return confirmAnswer; },
    api: {
      serverSettings: {
        updateProfileMetric: async (profileId: string, metricKey: string, body: Record<string, unknown>) => {
          sent.push({ profileId, metricKey, body });
          return {};
        },
      },
    },
  });
  (win as unknown as { eval: (s: string) => void }).eval(serverSettingsSource());
  // The repaint needs the whole page; this test is about the confirm and the write.
  (win as unknown as { eval: (s: string) => void }).eval("renderIdentificationTab = function () {};");
  sb = win as unknown as Sandbox;
});

function rowEl(): unknown {
  const tr = sb.document.createElement("tr");
  tr.setAttribute("data-profile-id", "p1");
  tr.setAttribute("data-metric-key", "cpu");
  return tr;
}

describe("_mfgMetricRowIsSet", () => {
  const empty = {
    defaultSymbol: null, defaultSymbolB: null, defaultMibId: null, defaultMibStdKey: null, defaultTransform: null,
    defaultAggregate: "none", defaultLabel: null, defaultParsePattern: null, defaultParseTemplate: null, defaultSensorColumns: null,
  };

  it("is false for a row left on its standard reading", () => {
    expect(sb._mfgMetricRowIsSet(empty)).toBe(false);
    expect(sb._mfgMetricRowIsSet(null)).toBe(false);
  });

  it("is true once the row holds a symbol, a pinned MIB, a transform or an extra", () => {
    expect(sb._mfgMetricRowIsSet({ ...empty, defaultSymbol: "resCpuUsage" })).toBe(true);
    expect(sb._mfgMetricRowIsSet({ ...empty, defaultMibId: "mib-1" })).toBe(true);
    expect(sb._mfgMetricRowIsSet({ ...empty, defaultMibStdKey: "std:host-resources" })).toBe(true);
    expect(sb._mfgMetricRowIsSet({ ...empty, defaultTransform: "divide10" })).toBe(true);
    expect(sb._mfgMetricRowIsSet({ ...empty, defaultAggregate: "avg" })).toBe(true);
    expect(sb._mfgMetricRowIsSet({ ...empty, defaultParsePattern: "^(.*)$" })).toBe(true);
  });
});

describe("clearMetricRow", () => {
  it("asks first, naming the row, and writes nothing when declined", async () => {
    confirmAnswer = false;
    await sb.clearMetricRow(rowEl());
    expect(confirmText).toContain('Clear the "CPU" row?');
    expect(sent).toEqual([]);
  });

  it("sends the empty row when confirmed", async () => {
    await sb.clearMetricRow(rowEl());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ profileId: "p1", metricKey: "cpu" });
    expect(sent[0]!.body).toEqual({
      defaultSymbol: null, defaultSymbolB: null, defaultMibId: null, defaultMibStdKey: null,
      defaultType: "scalar", defaultTransform: null, defaultAggregate: null, defaultLabel: null,
      defaultParsePattern: null, defaultParseTemplate: null, defaultSensorColumns: null,
    });
  });
});
