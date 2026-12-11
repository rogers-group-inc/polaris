// @vitest-environment happy-dom
/**
 * The System tab's Hardware Sensors table takes the standard row gestures:
 * every row is a `<tr data-row-menu-row>` and the sensor name a
 * `[data-row-menu]` link, so app-modals.js replays a double click or right
 * click anywhere on the row as a click on the name. That click hands
 * showRowMenu an "Open sensor" PRIMARY item — a plain click / double click
 * opens the sensor's history straight away, a right click shows the menu. A
 * sensor has no Monitored switch, so Open is the only item.
 */
import { describe, it, expect, beforeEach } from "vitest";
import { assetsSource } from "./_assetsSource.js";

const g = globalThis as Record<string, any>;
const lines = assetsSource().split(/\r?\n/);

function fnSrc(name: string): string {
  const start = lines.findIndex((l) => l.startsWith(`function ${name}(`));
  if (start < 0) throw new Error(`assets.js: function ${name} not found`);
  const end = lines.findIndex((l, i) => i > start && l === "}");
  return lines.slice(start, end + 1).join("\n");
}
function varSrc(name: string): string {
  const line = lines.find((l) => l.startsWith(`var ${name} =`));
  if (!line) throw new Error(`assets.js: ${name} not found`);
  return line;
}

const FN_NAMES = ["_renderTemperatures", "_hwClassLabel", "_hwReadingText", "_hwTableWrapper", "_hwStatusCell"];
const SRC = varSrc("HW_SENSOR_SCROLL_ROWS") + "\n" +
  FN_NAMES.map(fnSrc).join("\n") + "\n" +
  FN_NAMES.map((n) => `globalThis.${n} = ${n};`).join("\n");

let menuCalls: { anchor: Element; items: any[]; opts: any }[];
let opened: string | null;

beforeEach(() => {
  menuCalls = [];
  opened = null;
  g.escapeHtml = (s: any) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  g._updateTemperatureUpdatedStamp = () => {};
  g._staleBannerHTML = () => "";
  g._assetTableTypeKey = () => "asset-hardware-sensors";
  g.applyTableLayout = undefined;
  g.PolarisTempUnit = undefined;
  g.showRowMenu = (anchor: Element, items: any[], opts: any) => { menuCalls.push({ anchor, items, opts }); };
  g.openSensorDetailPanel = (_a: any, name: string) => { opened = name; };
  (0, eval)(SRC);
});

function render() {
  document.body.innerHTML = '<div id="hw"></div>';
  const el = document.getElementById("hw")!;
  g._renderTemperatures(el, {
    hardwareSensors: [
      { sensorName: "CPU Temp", sensorClass: "temperature", value: 41, unit: "C", alarmStatus: "ok" },
      { sensorName: "PSU2", sensorClass: "power", value: null, unit: "W" },
    ],
  }, { id: "A1", assetType: "firewall" });
  return el;
}

describe("Hardware Sensors row gestures", () => {
  it("marks every row — the no-reading rows included — and its sensor name", () => {
    const el = render();
    const trs = Array.from(el.querySelectorAll("tbody tr"));
    expect(trs).toHaveLength(2);
    expect(trs.every((tr) => tr.hasAttribute("data-row-menu-row"))).toBe(true);
    expect(trs.every((tr) => tr.querySelector(".asset-temp-link[data-row-menu]"))).toBe(true);
  });

  it("the name hands the row menu one primary Open sensor item", () => {
    const el = render();
    (el.querySelector(".asset-temp-link") as HTMLElement).click();
    expect(menuCalls).toHaveLength(1);
    expect(menuCalls[0].items.map((i) => i.label)).toEqual(["Open sensor"]);
    expect(menuCalls[0].items[0].primary).toBe(true);
    expect(menuCalls[0].opts.label).toBe("CPU Temp");
    menuCalls[0].items[0].onSelect();
    expect(opened).toBe("CPU Temp");
  });
});
