/**
 * tests/integration/assistantSheets.test.ts
 *
 * A spreadsheet of assets attached to the AI assistant (business rule 205),
 * against real rows — the unit tests mock Prisma, so this is what proves:
 *  - beginTurn stores the parsed sheet nested in the user message;
 *  - matchSheet reads the real inventory (assets, their MAC list, their IP
 *    history) and stores results + summary;
 *  - querySheetRows filters and reads the matched assets' current facts;
 *  - the download is the whole sheet with results appended, as .xlsx and
 *    .csv, over HTTP for the owner;
 *  - every read is owner-only (another user's id answers 404), and the sheet
 *    goes with its conversation.
 */

import { afterAll, beforeAll, expect, it } from "vitest";
import writeXlsxFile from "write-excel-file/node";
import readXlsxFile from "read-excel-file/node";
import { prisma } from "../../src/db.js";
import { app } from "../../src/app.js";
import { dbDescribe, ensureTestUser, authedAgent } from "./_helpers.js";
import { parseSpreadsheet } from "../../src/utils/spreadsheetParse.js";
import { beginTurn } from "../../src/services/assistantConversationService.js";
import { matchSheet, querySheetRows, sheetDownload, conversationSheets } from "../../src/services/assetListMatchService.js";

const d = dbDescribe;
const PFX = "alm-sheet-test";
let ownerId = "";
let otherId = "";
let convId = "";
let sheetId = "";
let integrationId = "";
const assetIds: Record<string, string> = {};

async function wipe(): Promise<void> {
  await prisma.assistantConversation.deleteMany({ where: { title: { startsWith: PFX } } });
  const assets = await prisma.asset.findMany({ where: { hostname: { startsWith: PFX } }, select: { id: true } });
  if (assets.length) {
    const ids = assets.map((a) => a.id);
    await prisma.assetMacAddress.deleteMany({ where: { assetId: { in: ids } } });
    await prisma.assetIpHistory.deleteMany({ where: { assetId: { in: ids } } });
    await prisma.asset.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.user.deleteMany({ where: { username: `${PFX}-other` } });
  await prisma.integration.deleteMany({ where: { name: PFX } });
}

d("rule 205 — a spreadsheet of assets", () => {
  beforeAll(async () => {
    await wipe();
    const { username } = await ensureTestUser();
    ownerId = (await prisma.user.findUniqueOrThrow({ where: { username } })).id;
    const role = await prisma.role.findUniqueOrThrow({ where: { name: "admin" } });
    otherId = (await prisma.user.create({ data: { username: `${PFX}-other`, passwordHash: "x", roleId: role.id, authProvider: "local" } })).id;

    const mk = async (key: string, data: Record<string, unknown>) => {
      assetIds[key] = (await prisma.asset.create({ data: { assetType: "server", status: "active", ...data } as never })).id;
    };
    await mk("sw", { hostname: `${PFX}-sw01`, ipAddress: "10.251.0.10", serialNumber: "ALMSERIAL001", macAddress: "0A:51:00:00:00:01" });
    await mk("old", { hostname: `${PFX}-old`, ipAddress: "10.251.0.20", status: "decommissioned" });
    await mk("twin1", { hostname: `${PFX}-twin` });
    await mk("twin2", { hostname: `${PFX}-twin` });
    await prisma.assetMacAddress.create({ data: { assetId: assetIds.sw, mac: "0A:51:00:00:00:99", source: "test" } });
    await prisma.assetIpHistory.create({ data: { assetId: assetIds.old, ip: "10.251.9.9", source: "test" } });

    integrationId = (await prisma.integration.create({ data: { type: "llm", name: PFX, enabled: false, config: {} } as never })).id;
    convId = (await prisma.assistantConversation.create({ data: { userId: ownerId, title: `${PFX} conversation` } })).id;
  });

  afterAll(async () => {
    await wipe();
  });

  it("stores the parsed sheet with the question, matches it against the real inventory, and summarizes", async () => {
    const xlsx = await writeXlsxFile([
      [{ value: "Device Name" }, { value: "Mgmt IP" }, { value: "NIC" }, { value: "Serial #" }, { value: "Owner" }],
      [{ value: `${PFX.toUpperCase()}-SW01` }, null, null, null, { value: "Pat" }], // found by name, any case
      [null, null, { value: "0a51.0000.0099" }, null, null], // found by a MAC from the asset's MAC list
      [null, { value: "10.251.9.9" }, null, null, null], // partial: an address the decommissioned asset held
      [{ value: `${PFX}-twin` }, null, null, null, null], // ambiguous
      [{ value: `${PFX}-sw01` }, null, null, { value: "OTHER-SERIAL" }, null], // found; serial differs (no asset has it)
      [{ value: `${PFX}-ghost` }, { value: "10.251.200.1" }, null, null, null], // not found
      [null, null, null, null, { value: "Sam" }], // no identifier
    ] as never).toBuffer();
    const parsed = await parseSpreadsheet(xlsx);
    const turn = await beginTurn(ownerId, convId, { content: "are these in Polaris?", integrationId, sheets: parsed.map((t) => ({ ...t, fileName: "assets.xlsx" })) });
    expect(turn.sheets).toHaveLength(1);
    expect(turn.sheets[0]).toMatchObject({ fileName: "assets.xlsx", rowCount: 7 });
    sheetId = turn.sheets[0].id;

    const matched = await matchSheet(ownerId, convId, sheetId);
    expect(matched.summary.mapping).toEqual({ "Device Name": "hostname", "Mgmt IP": "ip", NIC: "mac", "Serial #": "serial" });
    expect(matched.summary.counts).toEqual({ found: 3, partial: 1, ambiguous: 1, conflict: 0, not_found: 1, no_identifier: 1 });
    expect(matched.summary.decommissioned).toBe(1);

    const headers = await conversationSheets(convId);
    expect(headers).toHaveLength(1);
    expect(headers[0].summary?.counts.found).toBe(3);
  });

  it("reads rows filtered by result, with the matched assets' facts read now", async () => {
    const missing = await querySheetRows(ownerId, convId, { result: ["not_found"] }, 50);
    expect(missing.total).toBe(1);
    expect(missing.rows[0]).toMatchObject({ "Device Name": `${PFX}-ghost`, polarisResult: "Not found", sheetRow: 6 });

    const found = await querySheetRows(ownerId, convId, { result: ["found"], matchedOn: ["mac"] }, 50);
    expect(found.rows).toHaveLength(1);
    expect(found.rows[0]).toMatchObject({ polarisHostname: `${PFX}-sw01`, polarisIp: "10.251.0.10", assetId: assetIds.sw });

    const retired = await querySheetRows(ownerId, convId, { assetStatus: ["decommissioned"] }, 50);
    expect(retired.rows.map((r) => r.polarisResult)).toEqual(["Partial match"]);

    const diff = await querySheetRows(ownerId, convId, { column: "Serial #", contains: "other" }, 50);
    expect(diff.rows[0].polarisNote).toContain("Serial in Polaris: ALMSERIAL001");
  });

  it("re-matches with a changed mapping", async () => {
    const res = await matchSheet(ownerId, convId, sheetId, { "Device Name": "hostname" });
    expect(res.summary.counts.no_identifier).toBe(3); // the MAC-only, IP-only and Owner-only rows
    // Back to the detected mapping for the download test.
    await matchSheet(ownerId, convId, sheetId, { "Device Name": "hostname", "Mgmt IP": "ip", NIC: "mac", "Serial #": "serial" });
  });

  it("downloads the whole sheet with results appended, as .xlsx and .csv, over HTTP for its owner", async () => {
    const xlsx = await sheetDownload(ownerId, convId, sheetId, "xlsx");
    const back = await readXlsxFile(xlsx.body);
    const data = back[0].data;
    expect(data[0].slice(5)).toEqual(["Polaris result", "Matched on", "Polaris hostname", "Polaris IP", "Polaris type", "Polaris status", "Notes"]);
    expect(data).toHaveLength(8);
    expect(data[1][5]).toBe("Found");

    const csv = await sheetDownload(ownerId, convId, sheetId, "csv");
    expect(csv.fileName).toBe("assets - Polaris match.csv");
    expect(csv.body.toString("utf-8")).toContain(`${PFX}-ghost,10.251.200.1,,,,Not found`);

    const { agent } = await authedAgent(app);
    const res = await agent.get(`/api/v1/assistant/conversations/${convId}/sheets/${sheetId}/download?format=csv`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^text\/csv/);
    expect(res.headers["content-disposition"]).toMatch(/attachment; filename="assets - Polaris match\.csv"/);
  });

  it("stores every worksheet of a workbook in order, and names each download after its worksheet", async () => {
    const xlsx = await writeXlsxFile([
      { sheet: "Switches", data: [[{ value: "Hostname" }], [{ value: `${PFX}-sw01` }]] },
      { sheet: "Read me", data: [[{ value: "Exported from the CMDB" }]] },
      { sheet: "Ghosts", data: [[{ value: "Hostname" }], [{ value: `${PFX}-ghost` }], [{ value: `${PFX}-ghost2` }]] },
    ] as never).toBuffer();
    const parsed = await parseSpreadsheet(xlsx);
    const turn = await beginTurn(ownerId, convId, { content: "", integrationId, sheets: parsed.map((t) => ({ ...t, fileName: "multi.xlsx" })) });
    expect(turn.sheets.map((s) => [s.sheetName, s.rowCount])).toEqual([["Switches", 1], ["Ghosts", 2]]);
    const [sw, ghosts] = turn.sheets;
    const a = await matchSheet(ownerId, convId, sw.id);
    const b = await matchSheet(ownerId, convId, ghosts.id);
    expect(a.summary.counts.found).toBe(1);
    expect(b.summary.counts.not_found).toBe(2);
    // Read back in workbook order, after the first upload's sheet.
    expect((await conversationSheets(convId)).slice(-2).map((s) => s.sheetName)).toEqual(["Switches", "Ghosts"]);
    expect((await sheetDownload(ownerId, convId, ghosts.id, "csv")).fileName).toBe("multi - Ghosts - Polaris match.csv");
  });

  it("is owner-only, and goes with its conversation", async () => {
    await expect(querySheetRows(otherId, convId, {}, 10)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(sheetDownload(otherId, convId, sheetId, "csv")).rejects.toMatchObject({ httpStatus: 404 });
    await prisma.assistantConversation.delete({ where: { id: convId } });
    expect(await prisma.assistantSheet.count({ where: { id: sheetId } })).toBe(0);
  });
});
