/**
 * tests/unit/eventsAlertsPanelDom.test.ts — the Events page's one Alerts
 * slide-over (public/js/events.js + public/events.html).
 *
 * Discovery conflicts used to have a slide-over of their own beside it. Both
 * are now views of one panel, and two things an operator reported are pinned:
 *   • the panel opens on the view that holds something (it used to open on
 *     "Stale reservations" while the only live item was a failed push), and
 *   • the badge is red for a pending conflict or a permanently failed push —
 *     the two things drawn red inside the panel — and yellow only for stale
 *     reservations or pushes still retrying.
 *
 * Only the two panel blocks of events.js are evaluated (sliced by their
 * section headers), over the panel markup sliced from events.html, so the
 * page's own boot code and its dozens of API calls stay out of it.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Window } from "happy-dom";

const html = readFileSync(resolve(__dirname, "../../public/events.html"), "utf8");
const js = readFileSync(resolve(__dirname, "../../public/js/events.js"), "utf8");

function slice(src: string, from: string, to: string): string {
  const a = src.indexOf(from);
  const b = src.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`marker not found: ${from} / ${to}`);
  return src.slice(a, b);
}

const button = slice(html, '<button class="btn btn-secondary" id="btn-alerts"', "<button class=\"btn btn-secondary btn-icon-only\"");
const overlay = slice(html, '<div class="slideover-overlay" id="alerts-overlay">', "<script ");
const conflictStart = js.indexOf("/* ─── Conflict views");
const alertsStart = js.indexOf("/* ─── Alerts Panel:");
const alertsEnd = js.indexOf("})();", alertsStart) + "})();".length;
const blocks = js.slice(conflictStart, alertsEnd);

interface Fixture {
  conflicts: number;
  queued: number;
  failed: number;
  stale: number;
  canReview?: boolean;
  /** The account's stored conflict scope, as GET /conflicts/count returns it (rule 141 (g)). */
  scope?: "all" | "mine";
  /** Conflicts counted under My conflicts. */
  mineConflicts?: number;
}

type Win = Window & Record<string, any>;

async function boot(f: Fixture): Promise<{ win: Win; calls: string[] }> {
  const win = new Window() as Win;
  const calls: string[] = [];
  let scope: "all" | "mine" = f.scope ?? "all";
  win.document.body.innerHTML = button + overlay;
  win.escapeHtml = (s: unknown) => String(s ?? "");
  win.showToast = () => {};
  win.showConfirm = async () => false;
  win.canReviewConflicts = () => f.canReview !== false;
  win.api = {
    conflicts: {
      count: async () => {
        calls.push(`conflicts.count:${scope}`);
        return { count: scope === "mine" ? (f.mineConflicts ?? 0) : f.conflicts, scope };
      },
      setScope: async (s: "all" | "mine") => { calls.push(`conflicts.setScope:${s}`); scope = s; return { scope }; },
      recheck: async () => { calls.push("conflicts.recheck"); return { closed: 0, raised: 0, failed: [] }; },
      list: async (q: { status: string; mine?: number }) => { calls.push(`conflicts.list:${q.status}${q.mine ? ":mine" : ""}`); return { conflicts: [] }; },
    },
    reservations: {
      pushQueueCount: async () => ({ count: f.queued, failed: f.failed }),
      alertsCount: async () => ({ count: f.stale }),
      listPushQueue: async () => { calls.push("listPushQueue"); return { reservations: [] }; },
      listAlerts: async (show: string) => { calls.push(`listAlerts:${show}`); return { alerts: [] }; },
      getStaleSettings: async () => ({ staleAfterDays: 60 }),
    },
  };
  win.eval(blocks);
  await settle();
  return { win, calls };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

async function openAlerts(win: Win): Promise<void> {
  (win.document.getElementById("btn-alerts") as unknown as HTMLButtonElement).click();
  await settle();
}

function badge(win: Win): { shown: boolean; text: string; background: string } {
  const el = win.document.getElementById("alerts-badge") as unknown as HTMLElement;
  return { shown: el.style.display === "block", text: el.textContent || "", background: el.style.background };
}

function view(win: Win): string {
  return (win.document.getElementById("alerts-panel-filter") as unknown as HTMLSelectElement).value;
}

describe("Events Alerts panel", () => {
  it("has no separate Conflicts button or slide-over any more", () => {
    expect(html).not.toContain('id="btn-conflicts"');
    expect(html).not.toContain('id="conflict-overlay"');
  });

  it("opens on the push queue when a failed push is the only thing live", async () => {
    const { win, calls } = await boot({ conflicts: 0, queued: 1, failed: 1, stale: 0 });
    await openAlerts(win);
    expect(view(win)).toBe("push-queue");
    expect(calls).toContain("listPushQueue");
    expect(calls).not.toContain("listAlerts:active");
  });

  it("opens on pending conflicts first, when there are any", async () => {
    const { win, calls } = await boot({ conflicts: 2, queued: 1, failed: 1, stale: 3 });
    await openAlerts(win);
    expect(view(win)).toBe("conflicts");
    expect(calls).toContain("conflicts.list:pending");
  });

  it("puts each view's count in the selector, Conflicts counting the pending ones", async () => {
    const { win } = await boot({ conflicts: 2, queued: 3, failed: 1, stale: 4 });
    win.api.reservations.listAlerts = async (show: string) => ({ alerts: show === "ignored" ? [{}, {}] : [] });
    await openAlerts(win);
    const sel = win.document.getElementById("alerts-panel-filter") as unknown as HTMLSelectElement;
    const labels = Array.from(sel.options).map((o) => o.textContent);
    expect(labels).toEqual(["Conflicts (2)", "Push queue (3)", "Stale reservations (4)", "Ignored stale (2)"]);
  });

  it("switches between All conflicts and My conflicts, saves the choice on the account, and recounts by it (rule 141 (g))", async () => {
    const { win, calls } = await boot({ conflicts: 3, mineConflicts: 0, queued: 1, failed: 0, stale: 0 });
    await openAlerts(win);
    const scope = win.document.getElementById("alerts-conflict-scope") as unknown as HTMLSelectElement;
    expect(scope.style.display).toBe("");
    expect(scope.value).toBe("all");
    expect(calls).toContain("conflicts.list:pending");
    expect(badge(win).text).toBe("4");
    scope.value = "mine";
    scope.dispatchEvent(new win.Event("change") as unknown as Event);
    await settle();
    expect(calls).toContain("conflicts.setScope:mine");
    expect(calls).toContain("conflicts.list:pending:mine");
    expect(calls).toContain("conflicts.count:mine");
    expect(win.document.getElementById("alerts-panel-body")!.textContent).toContain("No conflicts on devices carrying your tags");
    // The badge now counts My conflicts: none of mine, so only the queued push, in yellow.
    expect(badge(win).text).toBe("1");
    expect(badge(win).background).toContain("warning");
    const filter = win.document.getElementById("alerts-panel-filter") as unknown as HTMLSelectElement;
    expect(filter.options[0].textContent).toBe("Conflicts (0)");

    const sel = win.document.getElementById("alerts-panel-filter") as unknown as HTMLSelectElement;
    sel.value = "push-queue";
    sel.dispatchEvent(new win.Event("change") as unknown as Event);
    await settle();
    expect(scope.style.display).toBe("none");
  });

  it("opens on My conflicts when the account chose it, in any browser", async () => {
    const { win, calls } = await boot({ conflicts: 1, mineConflicts: 1, scope: "mine", queued: 0, failed: 0, stale: 0 });
    await openAlerts(win);
    expect((win.document.getElementById("alerts-conflict-scope") as unknown as HTMLSelectElement).value).toBe("mine");
    expect(calls).toContain("conflicts.list:pending:mine");
  });

  it("switches conflict status with its own selector, shown only on the Conflicts view", async () => {
    const { win, calls } = await boot({ conflicts: 1, queued: 1, failed: 0, stale: 0 });
    await openAlerts(win);
    const status = win.document.getElementById("alerts-conflict-status") as unknown as HTMLSelectElement;
    expect(status.style.display).toBe("");
    expect(status.value).toBe("pending");
    status.value = "all";
    status.dispatchEvent(new win.Event("change") as unknown as Event);
    await settle();
    expect(calls).toContain("conflicts.list:all");

    const sel = win.document.getElementById("alerts-panel-filter") as unknown as HTMLSelectElement;
    sel.value = "push-queue";
    sel.dispatchEvent(new win.Event("change") as unknown as Event);
    await settle();
    expect(status.style.display).toBe("none");
  });

  it("re-reads the counts and the open view from the header Refresh, without re-picking the view", async () => {
    const f = { conflicts: 0, queued: 1, failed: 1, stale: 0 };
    const { win, calls } = await boot(f);
    await openAlerts(win);
    expect(view(win)).toBe("push-queue");
    const sel = win.document.getElementById("alerts-panel-filter") as unknown as HTMLSelectElement;
    sel.value = "ignored";
    sel.dispatchEvent(new win.Event("change") as unknown as Event);
    await settle();
    // A stale reservation appears elsewhere; Refresh picks it up in the label
    // and badge but stays on the view the operator chose.
    f.stale = 2;
    calls.length = 0;
    const refresh = win.document.getElementById("alerts-panel-refresh") as unknown as HTMLButtonElement;
    expect(refresh.classList.contains("btn-glyph-refresh")).toBe(true);
    refresh.click();
    await settle();
    expect(view(win)).toBe("ignored");
    expect(calls).toContain("listAlerts:ignored");
    expect(sel.options[2].textContent).toBe("Stale reservations (2)");
    expect(badge(win).text).toBe("3");
    expect(refresh.disabled).toBe(false);
  });

  it("asks the server to re-check the conflicts before recounting, on Refresh and on open", async () => {
    const f = { conflicts: 2, queued: 0, failed: 0, stale: 0 };
    const { win, calls } = await boot(f);
    const toasts: string[] = [];
    win.showToast = (m: string) => { toasts.push(m); };
    // The recheck finds both conflicts resolved: the count read after it is 0.
    win.api.conflicts.recheck = async () => { calls.push("conflicts.recheck"); f.conflicts = 0; return { closed: 2, raised: 0, failed: [] }; };
    calls.length = 0;
    await openAlerts(win);
    expect(calls.indexOf("conflicts.recheck")).toBeGreaterThanOrEqual(0);
    expect(calls.indexOf("conflicts.recheck")).toBeLessThan(calls.indexOf("conflicts.count:all"));
    expect(badge(win).shown).toBe(false);
    expect(toasts).toEqual(["2 conflicts no longer apply and closed"]);

    calls.length = 0;
    (win.document.getElementById("alerts-panel-refresh") as unknown as HTMLButtonElement).click();
    await settle();
    expect(calls[0]).toBe("conflicts.recheck");
    expect(calls).toContain("conflicts.count:all");
  });

  it("still recounts when the re-check fails, and never re-checks without the conflicts gate", async () => {
    const { win, calls } = await boot({ conflicts: 1, queued: 0, failed: 0, stale: 0 });
    const toasts: string[] = [];
    win.showToast = (m: string) => { toasts.push(m); };
    win.api.conflicts.recheck = async () => { throw new Error("offline"); };
    calls.length = 0;
    await openAlerts(win);
    expect(calls).toContain("conflicts.count:all");
    expect(toasts[0]).toContain("Could not re-check conflicts");

    const gated = await boot({ conflicts: 0, queued: 0, failed: 0, stale: 1, canReview: false });
    await openAlerts(gated.win);
    expect(gated.calls).not.toContain("conflicts.recheck");
  });

  it("opens on stale reservations ahead of pushes that are only retrying", async () => {
    const { win } = await boot({ conflicts: 0, queued: 2, failed: 0, stale: 1 });
    await openAlerts(win);
    expect(view(win)).toBe("active");
  });

  it("colours the badge red for a failed push and yellow for stale or retrying items", async () => {
    const failed = await boot({ conflicts: 0, queued: 1, failed: 1, stale: 0 });
    expect(badge(failed.win)).toMatchObject({ shown: true, text: "1" });
    expect(badge(failed.win).background).toContain("--color-danger");

    const conflict = await boot({ conflicts: 1, queued: 0, failed: 0, stale: 0 });
    expect(badge(conflict.win).background).toContain("--color-danger");

    const warning = await boot({ conflicts: 0, queued: 1, failed: 0, stale: 2 });
    expect(badge(warning.win)).toMatchObject({ shown: true, text: "3" });
    expect(badge(warning.win).background).toContain("--color-warning");

    const none = await boot({ conflicts: 0, queued: 0, failed: 0, stale: 0 });
    expect(badge(none.win).shown).toBe(false);
  });

  it("drops the conflict views for a role that cannot review conflicts", async () => {
    const { win, calls } = await boot({ conflicts: 0, queued: 0, failed: 0, stale: 1, canReview: false });
    expect(win.document.getElementById("alerts-filter-conflicts")).toBeNull();
    expect(calls).not.toContain("conflicts.count");
    await openAlerts(win);
    expect(view(win)).toBe("active");
  });

  describe("conflict cards: copy an address, open or menu an asset name", () => {
    const dupIp = {
      id: "c1",
      entityType: "asset",
      status: "pending",
      assetId: "a1",
      proposedAssetFields: {
        collisionReason: "duplicate-ip",
        ipAddress: "10.0.0.5",
        members: [
          { assetId: "a1", hostname: "PC-ONE", assetType: "workstation", status: "active", monitored: true },
          { assetId: "a2", hostname: "PC-TWO", assetType: "workstation", status: "active", monitored: true },
        ],
      },
    };

    async function bootCard(gesture: { x: number; y: number } | null) {
      const { win } = await boot({ conflicts: 1, queued: 0, failed: 0, stale: 0 });
      const copied: string[] = [];
      const opened: string[] = [];
      const menus: Array<{ labels: string[]; at: unknown }> = [];
      win.api.conflicts.list = async () => ({ conflicts: [dupIp] });
      win.api.assets = { get: async (id: string) => ({ id, hostname: id === "a1" ? "PC-ONE" : "PC-TWO" }) };
      win.copyTextToClipboard = async (t: string) => { copied.push(t); return true; };
      win.timeAgo = () => "now";
      win.permAtLeast = () => false;
      win.rowMenuGesture = () => gesture;
      win.PolarisPanels = {
        openAsset: (id: string) => { opened.push(id); return Promise.resolve(true); },
        ensure: () => Promise.resolve(),
      };
      win._assetMenuItems = (a: { id: string }) => [{ label: "Open", primary: true, onSelect: () => opened.push(a.id) }, { label: "Edit", onSelect: () => {} }];
      win.showRowMenu = (_anchor: unknown, items: Array<{ label: string }>, opts: { menuAt?: unknown }) => {
        menus.push({ labels: items.map((i) => i.label), at: opts && opts.menuAt });
      };
      await openAlerts(win);
      return { win, copied, opened, menus };
    }

    it("copies an address on click", async () => {
      const { win, copied } = await bootCard(null);
      const ip = win.document.querySelector('.conflict-card [data-copy="10.0.0.5"]') as unknown as HTMLElement;
      expect(ip).not.toBeNull();
      ip.click();
      await settle();
      expect(copied).toEqual(["10.0.0.5"]);
    });

    it("opens the asset in place on a left click on its name, without a fetch", async () => {
      const { win, opened, menus } = await bootCard(null);
      const name = win.document.querySelector('[data-event-asset="a2"]') as unknown as HTMLElement;
      expect(name.classList.contains("row-menu-trigger")).toBe(true);
      name.click();
      await settle();
      expect(opened).toEqual(["a2"]);
      expect(menus).toEqual([]);
    });

    it("shows the asset's row menu at the pointer on a right click", async () => {
      const at = { x: 40, y: 50 };
      const { win, opened, menus } = await bootCard(at);
      (win.document.querySelector('[data-event-asset="a1"]') as unknown as HTMLElement).click();
      await settle();
      expect(opened).toEqual([]);
      expect(menus).toEqual([{ labels: ["Open", "Edit"], at }]);
    });
  });

  it("does not paint a conflict list over a view the operator has switched to", async () => {
    const { win } = await boot({ conflicts: 1, queued: 0, failed: 0, stale: 0 });
    let release: () => void = () => {};
    win.api.conflicts.list = () => new Promise((r) => { release = () => r({ conflicts: [] }); });
    await openAlerts(win);
    const sel = win.document.getElementById("alerts-panel-filter") as unknown as HTMLSelectElement;
    sel.value = "push-queue";
    sel.dispatchEvent(new win.Event("change") as unknown as Event);
    await settle();
    release();
    await settle();
    const body = win.document.getElementById("alerts-panel-body")!.textContent || "";
    expect(body).toContain("No push-queued reservations");
    expect(body).not.toContain("No conflicts found");
  });
});
