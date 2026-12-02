/**
 * tests/integration/assetPutContract.test.ts
 *
 * Contract coverage for PUT /api/v1/assets/:id — the ~292-line operator-edit
 * handler. Written as the PREREQUISITE for splitting it (2026-08 audit; same
 * tests-first sequencing as the agents /samples split): the guards, the
 * pin/override semantics, the status stamps, and the unmap side effect are
 * pinned here so the later re-homing has a net. The pin ENFORCEMENT halves
 * (applyHostnameOverride / applyIpOverride) are separately unit-tested; this
 * suite covers the route-level set/clear/echo behavior on top.
 */

import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { app } from "../../src/app.js";
import { prisma } from "../../src/db.js";
import { authedAgent, dbDescribe, dbReachable, ensureTestUser } from "./_helpers.js";

const d = dbDescribe;

const HOST = "asset-put-contract-test";
let assetId = "";

async function seedAsset(extra: Record<string, unknown> = {}): Promise<void> {
  await prisma.assetProcessConnection.deleteMany({ where: { asset: { hostname: { startsWith: HOST } } } });
  await prisma.asset.deleteMany({ where: { hostname: { startsWith: HOST } } });
  const asset = await prisma.asset.create({
    data: {
      hostname: HOST,
      assetType: "server",
      status: "active",
      ipAddress: "10.97.0.10",
      monitored: false,
      ...extra,
    } as never,
  });
  assetId = asset.id;
}

async function put(body: unknown, id = assetId) {
  const { agent, csrf } = await authedAgent(app);
  return agent
    .put(`/api/v1/assets/${id}`)
    .set("X-CSRF-Token", csrf)
    .send(body as object);
}

beforeAll(async () => {
  if (!dbReachable) return;
  await prisma.$connect();
  await ensureTestUser();
});

afterAll(async () => {
  if (!dbReachable) return;
  try {
    await prisma.assetProcessConnection.deleteMany({ where: { asset: { hostname: { startsWith: HOST } } } });
    await prisma.asset.deleteMany({ where: { hostname: { startsWith: HOST } } });
    await prisma.$disconnect();
  } catch { /* noop */ }
});

beforeEach(async () => {
  if (!dbReachable) return;
  await seedAsset();
});

d("PUT /assets/:id contract", () => {
  it("404s an unknown asset id", async () => {
    const resp = await put({ notes: "x" }, "00000000-0000-0000-0000-000000000000");
    expect(resp.status).toBe(404);
  });

  it("rejects a polling method incompatible with the asset's source kind", async () => {
    // The manual source kind allows every method — the guard bites on
    // integration-discovered assets. An AD-sourced asset can't be REST-probed
    // (rest_api is Fortinet-only in the compatibility matrix).
    const integration = await prisma.integration.create({
      data: { name: `${HOST}-ad-intg`, type: "activedirectory", enabled: false, config: {} as never },
    });
    try {
      await seedAsset({ discoveredByIntegrationId: integration.id });
      const resp = await put({ responseTimePolling: "rest_api" });
      expect(resp.status).toBe(400);
      expect(resp.body.error).toMatch(/not supported/i);
    } finally {
      await prisma.asset.deleteMany({ where: { hostname: { startsWith: HOST } } });
      await prisma.integration.delete({ where: { id: integration.id } });
    }
  });

  it("rejects vcenter polling at the input schema (set via the monitor-settings flow, not this PUT)", async () => {
    // UpdateAssetSchema's polling enum deliberately excludes "vcenter" — the
    // handler's deeper vcenter-vm-source check guards the monitor-settings
    // pathway. Through this route the rejection is schema-level.
    const wrongStream = await put({ responseTimePolling: "vcenter" });
    expect(wrongStream.status).toBe(400);

    const cpuMem = await put({ cpuMemoryPolling: "vcenter" });
    expect(cpuMem.status).toBe(400);
    expect(cpuMem.body.error).toMatch(/vcenter/i);
  });

  it("locks assetType on integration-discovered Fortinet infrastructure", async () => {
    const integration = await prisma.integration.create({
      data: { name: `${HOST}-intg`, type: "fortigate", enabled: false, config: {} as never },
    });
    try {
      await seedAsset({ assetType: "switch", discoveredByIntegrationId: integration.id });
      const resp = await put({ assetType: "server" });
      expect(resp.status).toBe(400);
      expect(resp.body.error).toMatch(/locked/i);
    } finally {
      await prisma.asset.deleteMany({ where: { hostname: { startsWith: HOST } } });
      await prisma.integration.delete({ where: { id: integration.id } });
    }
  });

  it("refuses quarantine transitions through the generic PUT", async () => {
    const intoQuarantine = await put({ status: "quarantined" });
    expect(intoQuarantine.status).toBe(400);
    expect(intoQuarantine.body.error).toMatch(/quarantine/i);

    await seedAsset({ status: "quarantined" });
    const outOfQuarantine = await put({ status: "active" });
    expect(outOfQuarantine.status).toBe(400);
    expect(outOfQuarantine.body.error).toMatch(/release the quarantine/i);
  });

  it("hostname: a real change pins, an echo does not, a clear releases to the projection", async () => {
    // Change → pin.
    let resp = await put({ hostname: `${HOST}-renamed` });
    expect(resp.status).toBe(200);
    let row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.hostname).toBe(`${HOST}-renamed`);
    expect(row?.hostnameOverride).toBe(`${HOST}-renamed`);

    // Echoing the current hostname back must NOT alter the pin state.
    await prisma.asset.update({ where: { id: assetId }, data: { hostnameOverride: null } });
    resp = await put({ hostname: `${HOST}-renamed` });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.hostnameOverride).toBeNull();

    // Clear → releases the pin and reverts to the discovery projection
    // (null for a manually created asset with no sources).
    await prisma.asset.update({ where: { id: assetId }, data: { hostnameOverride: `${HOST}-renamed` } });
    resp = await put({ hostname: "" });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.hostnameOverride).toBeNull();
    expect(row?.hostname).toBeNull();
  });

  it("manufacturer: a real change pins, an echo does not, a clear releases, and other writers cannot move it (rule 201)", async () => {
    // Change -> pin, stored in the canonical spelling.
    let resp = await put({ manufacturer: "Citrix" });
    expect(resp.status).toBe(200);
    let row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.manufacturer).toBe("Citrix");
    expect(row?.manufacturerOverride).toBe("Citrix");

    // A discovery-style write that stages another vendor is put back.
    await prisma.asset.update({ where: { id: assetId }, data: { manufacturer: "VMware", model: "VMware Virtual Platform" } });
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.manufacturer).toBe("Citrix");
    expect(row?.model).toBe("VMware Virtual Platform");

    // Echoing the current manufacturer back must NOT alter the pin state.
    await prisma.asset.update({ where: { id: assetId }, data: { manufacturerOverride: null } });
    resp = await put({ manufacturer: "Citrix" });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.manufacturerOverride).toBeNull();

    // Clear -> releases the pin and reverts to the discovery projection
    // (null for a manually created asset with no sources).
    await prisma.asset.update({ where: { id: assetId }, data: { manufacturerOverride: "Citrix" } });
    resp = await put({ manufacturer: "" });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.manufacturerOverride).toBeNull();
    expect(row?.manufacturer).toBeNull();

    // Blank on an asset that has none is the form's echo: nothing is written.
    resp = await put({ manufacturer: "" });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.manufacturer).toBeNull();
    expect(row?.manufacturerOverride).toBeNull();
  });

  it("ipAddress: a real change pins with ipSource=manual; clearing pins the asset BLANK", async () => {
    let resp = await put({ ipAddress: "10.97.0.99" });
    expect(resp.status).toBe(200);
    let row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.ipAddress).toBe("10.97.0.99");
    expect(row?.ipOverride).toBe("10.97.0.99");
    expect(row?.ipBlankPinned).toBe(false);
    expect(row?.ipSource).toBe("manual");

    // Clear → no address, and a blank pin (it used to re-project, which put a
    // discovered address straight back on save).
    resp = await put({ ipAddress: "" });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.ipOverride).toBeNull();
    expect(row?.ipAddress).toBeNull();
    expect(row?.ipBlankPinned).toBe(true);

    // A discovery-style write (stages ipAddress, never the pin fields) is dropped.
    await prisma.asset.update({ where: { id: assetId }, data: { ipAddress: "10.97.0.50", ipSource: "fortigate" } });
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.ipAddress).toBeNull();
    expect(row?.ipSource).toBeNull();

    // Re-saving the form with the field still empty changes nothing.
    resp = await put({ ipAddress: "", notes: "re-saved" });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.ipBlankPinned).toBe(true);

    // Revert → releases the pin and takes the projection (none here).
    resp = await put({ ipAddress: "", ipRevertToDiscovered: true });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.ipBlankPinned).toBe(false);
    expect(row?.ipAddress).toBeNull();

    // An asset that never had an address is NOT pinned by a blank save.
    resp = await put({ ipAddress: "" });
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.ipBlankPinned).toBe(false);

    // Typing an address ends a blank pin.
    await prisma.asset.update({ where: { id: assetId }, data: { ipBlankPinned: true } });
    resp = await put({ ipAddress: "10.97.0.77" });
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.ipAddress).toBe("10.97.0.77");
    expect(row?.ipBlankPinned).toBe(false);
  });

  // The edit form used to fold an emptied Location to undefined, which dropped
  // the key, so the stored value survived every save. It now always sends the
  // field and "" must clear it, letting the display fall back to learnedLocation.
  it("location: an empty string clears it to null, a value is trimmed", async () => {
    let resp = await put({ location: "  Mount Olive Road 1041, Whiteland  " });
    expect(resp.status).toBe(200);
    let row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.location).toBe("Mount Olive Road 1041, Whiteland");

    resp = await put({ location: "" });
    expect(resp.status).toBe(200);
    row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.location).toBeNull();
  });

  it("a status change stamps statusChangedAt/By, and decommissioned clamps monitored off", async () => {
    await prisma.asset.update({ where: { id: assetId }, data: { monitored: true } });
    const resp = await put({ status: "decommissioned" });
    expect(resp.status).toBe(200);
    const row = await prisma.asset.findUnique({ where: { id: assetId } });
    expect(row?.status).toBe("decommissioned");
    expect(row?.statusChangedAt).not.toBeNull();
    expect(row?.statusChangedBy).toBeTruthy();
    // Business rule 10: decommissioned/disabled force monitored=false.
    expect(row?.monitored).toBe(false);
  });

  // ── Credential assignment guards ─────────────────────────────────────────
  // Before these, a well-formed-but-unknown credential id reached Postgres and
  // came back as an FK violation the error handler renders as a bare 500, and a
  // wrong-TYPE credential was accepted outright and then dropped at collect
  // time — the asset saved clean and silently collected nothing.

  it("400s (not 500) a credential id that names no credential", async () => {
    const resp = await put({ monitorCredentialId: "00000000-0000-0000-0000-000000000001" });
    expect(resp.status).toBe(400);
    expect(resp.body.error).toMatch(/not found/i);
    expect(resp.body.error).toMatch(/monitorCredentialId/);
  });

  it("400s a per-stream credential whose type can't serve that stream's transport", async () => {
    const cred = await prisma.credential.create({
      data: { name: `${HOST}-ssh`, type: "ssh", config: { username: "svc", password: "x" } as never },
    });
    try {
      const resp = await put({ cpuMemoryPolling: "snmp", cpuMemoryCredentialId: cred.id });
      expect(resp.status).toBe(400);
      expect(resp.body.error).toMatch(/ssh credential/i);
      expect(resp.body.error).toMatch(/needs a snmp credential/i);
    } finally {
      await prisma.credential.delete({ where: { id: cred.id } });
    }
  });

  it("judges the type against the method in the SAME request, not the stored one", async () => {
    // The asset already polls cpuMemory over SNMP; this request moves it to SSH
    // and supplies an SSH credential. Judging against the stored column would
    // refuse a perfectly coherent switch.
    await prisma.asset.update({ where: { id: assetId }, data: { cpuMemoryPolling: "snmp" } as never });
    const cred = await prisma.credential.create({
      data: { name: `${HOST}-ssh2`, type: "ssh", config: { username: "svc", password: "x" } as never },
    });
    try {
      const resp = await put({ cpuMemoryPolling: "ssh", cpuMemoryCredentialId: cred.id });
      expect(resp.status).toBe(200);
    } finally {
      await prisma.asset.updateMany({ where: { id: assetId }, data: { cpuMemoryCredentialId: null } as never });
      await prisma.credential.delete({ where: { id: cred.id } });
    }
  });

  it("checks a credential against the method already stored on the asset", async () => {
    await prisma.asset.update({ where: { id: assetId }, data: { interfacesPolling: "snmp" } as never });
    const cred = await prisma.credential.create({
      data: { name: `${HOST}-winrm`, type: "winrm", config: { username: "svc", password: "x" } as never },
    });
    try {
      const resp = await put({ interfacesCredentialId: cred.id });
      expect(resp.status).toBe(400);
      expect(resp.body.error).toMatch(/needs a snmp credential/i);
    } finally {
      await prisma.credential.delete({ where: { id: cred.id } });
    }
  });

  it("never type-checks the asset-level default — it serves every stream at once", async () => {
    // monitorCredentialId is the fallback for all eight streams, which may
    // legitimately poll over different transports, so an SSH credential here is
    // valid config even on an SNMP-polled stream.
    await prisma.asset.update({ where: { id: assetId }, data: { cpuMemoryPolling: "snmp" } as never });
    const cred = await prisma.credential.create({
      data: { name: `${HOST}-default`, type: "ssh", config: { username: "svc", password: "x" } as never },
    });
    try {
      const resp = await put({ monitorCredentialId: cred.id });
      expect(resp.status).toBe(200);
    } finally {
      await prisma.asset.updateMany({ where: { id: assetId }, data: { monitorCredentialId: null } as never });
      await prisma.credential.delete({ where: { id: cred.id } });
    }
  });

  it("allows a credential alongside a method that takes none — staging, not a contradiction", async () => {
    const cred = await prisma.credential.create({
      data: { name: `${HOST}-stage`, type: "snmp", config: { version: "v2c", community: "public" } as never },
    });
    try {
      const resp = await put({ cpuMemoryPolling: "disabled", cpuMemoryCredentialId: cred.id });
      expect(resp.status).toBe(200);
    } finally {
      await prisma.asset.updateMany({ where: { id: assetId }, data: { cpuMemoryCredentialId: null } as never });
      await prisma.credential.delete({ where: { id: cred.id } });
    }
  });

  it("clearing a credential slot to null is never checked", async () => {
    const resp = await put({ monitorCredentialId: null, cpuMemoryCredentialId: null });
    expect(resp.status).toBe(200);
  });

  it("unmapping a process deletes its accumulated connection rows immediately", async () => {
    await prisma.asset.update({ where: { id: assetId }, data: { mappedProcesses: ["postgres", "nginx"] } });
    await prisma.assetProcessConnection.createMany({
      data: [
        { assetId, processName: "postgres", kind: "listen", proto: "tcp", localPort: 5432 },
        { assetId, processName: "nginx", kind: "listen", proto: "tcp", localPort: 80 },
      ] as never,
    });

    const resp = await put({ mappedProcesses: ["nginx"] });
    expect(resp.status).toBe(200);
    const rows = await prisma.assetProcessConnection.findMany({ where: { assetId } });
    expect(rows.map((r) => r.processName)).toEqual(["nginx"]);
  });
});

d("the all-zero MAC on operator writes", () => {
  it("PUT with the all-zero MAC clears the field instead of storing it", async () => {
    await seedAsset({ macAddress: "AA:BB:CC:00:00:01" });
    const resp = await put({ macAddress: "00-00-00-00-00-00" });
    expect(resp.status).toBe(200);
    const after = await prisma.asset.findUnique({ where: { id: assetId }, select: { macAddress: true } });
    expect(after?.macAddress).toBeNull();
  });

  it("an asset still holding a zero MAC saves an unrelated edit and sheds the zero", async () => {
    await seedAsset({ macAddress: "00:00:00:00:00:00" });
    const resp = await put({ macAddress: "00:00:00:00:00:00", notes: "edited" });
    expect(resp.status).toBe(200);
    const after = await prisma.asset.findUnique({ where: { id: assetId }, select: { macAddress: true, notes: true } });
    expect(after).toEqual({ macAddress: null, notes: "edited" });
  });

  it("POST with the all-zero MAC creates the asset with no MAC", async () => {
    const { agent, csrf } = await authedAgent(app);
    const resp = await agent
      .post("/api/v1/assets")
      .set("X-CSRF-Token", csrf)
      .send({ hostname: `${HOST}-zero-create`, macAddress: "00:00:00:00:00:00" });
    expect(resp.status).toBe(201);
    const row = await prisma.asset.findUnique({ where: { id: resp.body.id }, select: { macAddress: true } });
    expect(row?.macAddress).toBeNull();
  });
});
