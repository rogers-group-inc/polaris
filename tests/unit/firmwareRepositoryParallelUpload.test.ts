/**
 * tests/unit/firmwareRepositoryParallelUpload.test.ts — Server Settings →
 * Repository: two uploads in flight at once each keep their progress bar.
 *
 * The tab redraws as a whole (opening a node, another upload finishing). An
 * upload that held the bar element it started with kept writing to a detached
 * node after a redraw, so the first upload's progress vanished the moment the
 * operator opened a second model to upload into it — the uploads ran in
 * parallel, but the page made it look as if only one could.
 *
 * @vitest-environment node
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const MODELS = ["FortiGate-60F", "FortiGate-100F"];

function tree() {
  return { manufacturers: [{ name: "Fortinet", assetCount: 2, binding: null, effectiveBinding: null, assetTypes: [
    { assetType: "firewall", label: "Firewall", engine: "fortigate-https", assetCount: 2, binding: null, effectiveBinding: null,
      models: MODELS.map((model) => ({ model, assetCount: 1, orphaned: false, images: [], binding: null, effectiveBinding: null })) },
  ] }] };
}

type Pending = { model: string; progress: (f: number | null, loaded?: number, total?: number | null) => void; finish: () => void; fail: (msg: string) => void };

async function boot() {
  const win = new Window({ url: "https://polaris.test/server-settings.html" });
  const pending: Pending[] = [];
  Object.assign(win as unknown as Record<string, unknown>, {
    formatBytes: (n: number) => Math.round(n) + " B",
    timeAgo: () => "just now",
    escapeHtml: (x: unknown) => String(x ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c] as string)),
    showToast: () => {},
    calloutHTML: () => "",
    permAtLeast: () => true,
    isAdmin: () => true,
    requestAnimationFrame: (fn: () => void) => fn(),
    api: { serverSettings: {
      getFirmwareTree: async () => tree(),
      listFirmwareRuns: async () => ({ runs: [] }),
      uploadFirmwareImage: (_f: unknown, fields: Record<string, string>, onProgress: (f: number | null, loaded?: number, total?: number | null) => void) =>
        new Promise((res, rej) => {
          pending.push({
            model: fields.model,
            progress: onProgress,
            finish: () => res({ image: { versionLabel: "7.6.8" }, demoted: null, rotatedOut: null, warnings: [] }),
            fail: (msg: string) => rej(new Error(msg)),
          });
        }),
    } },
  });
  win.document.body.innerHTML = '<div id="tab-firmware"></div>';
  (win as unknown as { eval: (s: string) => void }).eval(readFileSync(resolve(__dirname, "../../public/js/server-settings-firmware.js"), "utf8"));
  const tab = (win as unknown as { PolarisFirmwareTab: { load: () => Promise<void>; nodeKey: (...p: string[]) => string } }).PolarisFirmwareTab;
  await tab.load();
  const doc = win.document as unknown as Document;
  const nodeEl = (model: string) => Array.from(doc.querySelectorAll(".fw-node[data-fw-key]"))
    .find((n) => n.getAttribute("data-fw-key") === tab.nodeKey("Fortinet", "firewall", model)) as HTMLElement;
  return { doc, pending, nodeEl };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

async function open(doc: Document, nodeEl: (m: string) => HTMLElement, model: string) {
  for (const depth of ["0", "1"]) {
    for (const n of Array.from(doc.querySelectorAll(`.fw-node[data-fw-depth="${depth}"]`)) as HTMLElement[]) {
      if ((n.querySelector(":scope > .fw-node-body") as HTMLElement).style.display === "none") (n.querySelector(":scope > .fw-node-header") as HTMLElement).click();
    }
    await settle();
  }
  const el = nodeEl(model);
  if ((el.querySelector(":scope > .fw-node-body") as HTMLElement).style.display === "none") {
    (el.querySelector(":scope > .fw-node-header") as HTMLElement).click();
    await settle();
  }
}

async function startUpload(nodeEl: (m: string) => HTMLElement, model: string) {
  const input = nodeEl(model).querySelector(".fw-upload-file") as HTMLInputElement;
  Object.defineProperty(input, "files", { value: [{ name: model + ".out", size: 1024 }] });
  (nodeEl(model).querySelector(".fw-upload-btn") as HTMLElement).click();
  await settle();
}

const rateOf = (el: HTMLElement) => (el.querySelector(".fw-upload-status .fw-upload-rate") as HTMLElement | null)?.textContent ?? "";
const statusOf = (el: HTMLElement) => el.querySelector(".fw-upload-status") as HTMLElement;

const fillWidth = (el: HTMLElement) => (el.querySelector(".fw-upload-status .fw-progress-fill") as HTMLElement | null)?.style.width;

describe("two uploads in flight", () => {
  it("keeps the first upload's progress when the second model is opened and uploaded into", async () => {
    const { doc, pending, nodeEl } = await boot();
    await open(doc, nodeEl, MODELS[0]);
    await startUpload(nodeEl, MODELS[0]);
    pending[0].progress(0.4);
    expect(fillWidth(nodeEl(MODELS[0]))).toBe("40%");

    // Opening the second model redraws the whole tab.
    await open(doc, nodeEl, MODELS[1]);
    expect(fillWidth(nodeEl(MODELS[0])), "the redraw dropped the first upload's progress").toBe("40%");

    await startUpload(nodeEl, MODELS[1]);
    pending[0].progress(0.7);
    pending[1].progress(0.2);
    expect(fillWidth(nodeEl(MODELS[0]))).toBe("70%");
    expect(fillWidth(nodeEl(MODELS[1]))).toBe("20%");
    expect((nodeEl(MODELS[0]).querySelector(".fw-upload-btn") as HTMLButtonElement).disabled).toBe(true);

    // The first finishing reloads the tab; the second's bar carries on.
    pending[0].finish();
    await settle();
    expect(nodeEl(MODELS[0]).querySelector(".fw-upload-status .fw-progress")).toBeNull();
    expect(fillWidth(nodeEl(MODELS[1]))).toBe("20%");
    pending[1].progress(0.9);
    expect(fillWidth(nodeEl(MODELS[1]))).toBe("90%");
  });

  it("shows bytes sent, the rate and the time left, and keeps them across a redraw", async () => {
    const { doc, pending, nodeEl } = await boot();
    await open(doc, nodeEl, MODELS[0]);
    await startUpload(nodeEl, MODELS[0]);
    pending[0].progress(0.1, 1000, 10000);
    // One tick: sizes only, no span yet to read a rate from.
    expect(rateOf(nodeEl(MODELS[0]))).toBe("1000 B / 10000 B");
    await new Promise((r) => setTimeout(r, 600));
    pending[0].progress(0.4, 4000, 10000);
    expect(rateOf(nodeEl(MODELS[0]))).toMatch(/^4000 B \/ 10000 B · \d+ B\/s · ~\d+ s left$/);
    await open(doc, nodeEl, MODELS[1]);
    expect(rateOf(nodeEl(MODELS[0])), "the redraw dropped the readout").toMatch(/^4000 B \/ 10000 B · /);
    pending[0].progress(1, 10000, 10000);
    expect(rateOf(nodeEl(MODELS[0]))).toBe("Sent 10000 B · checking the image…");
  });

  it("a failed upload's reason survives the redraw another upload's finish causes, and a new file clears it", async () => {
    const { doc, pending, nodeEl } = await boot();
    await open(doc, nodeEl, MODELS[0]);
    await open(doc, nodeEl, MODELS[1]);
    await startUpload(nodeEl, MODELS[0]);
    await startUpload(nodeEl, MODELS[1]);
    pending[0].fail("This exact image is already in the repository");
    await settle();
    expect(statusOf(nodeEl(MODELS[0])).className).toContain("is-error");
    // The second upload finishing reloads the whole tab.
    pending[1].finish();
    await settle();
    const st = statusOf(nodeEl(MODELS[0]));
    expect(st.className).toContain("is-error");
    expect(st.style.display).toBe("");
    expect(st.textContent).toBe("Upload of " + MODELS[0] + ".out failed: This exact image is already in the repository");
    expect((nodeEl(MODELS[0]).querySelector(".fw-upload-btn") as HTMLButtonElement).disabled).toBe(false);
    // Choosing a new file clears it.
    const input = nodeEl(MODELS[0]).querySelector(".fw-upload-file") as HTMLInputElement;
    Object.defineProperty(input, "files", { value: [{ name: "next.out", size: 5 }], configurable: true });
    input.dispatchEvent(new (input.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event("change", { bubbles: true }));
    expect(statusOf(nodeEl(MODELS[0])).className).not.toContain("is-error");
    // ...and stays cleared through the next redraw (folding the other model).
    (nodeEl(MODELS[1]).querySelector(":scope > .fw-node-header") as HTMLElement).click();
    await settle();
    expect(statusOf(nodeEl(MODELS[0])).className).not.toContain("is-error");
  });
});
