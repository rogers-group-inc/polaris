import { describe, it, expect } from "vitest";
import {
  reportableWorkloadIp,
  ALL_WORKLOAD_SOURCE_KINDS,
  assetTypeForWorkloadRole,
  isWorkloadPlatform,
  isStoragePlatform,
  isComputeWorkloadPlatform,
  workloadPlatformHasRole,
  parseWorkloadSourceKind,
  workloadContainerNoun,
  workloadPlatformLabel,
  workloadSourceKind,
  workloadSourceKindsFor,
  workloadSourceKindsForField,
  workloadFieldValue,
} from "../../src/utils/workloadSources.js";
import { projectAssetFromSources } from "../../src/utils/assetProjection.js";
import { assetMatchesIntegrationFilter } from "../../src/utils/integrationFilter.js";

describe("workload source kinds", () => {
  it("names one kind per platform + role, TrueNAS containers being Apps", () => {
    expect(workloadSourceKindsFor("unraid")).toEqual(["unraid-host", "unraid-vm", "unraid-container"]);
    expect(workloadSourceKindsFor("truenas")).toEqual(["truenas-host", "truenas-vm", "truenas-app"]);
    expect(workloadSourceKindsFor("proxmox")).toEqual(["proxmox-node", "proxmox-qemu", "proxmox-lxc"]);
    expect(workloadSourceKind("truenas", "container")).toBe("truenas-app");
    // The storage platforms have a host role only.
    expect(workloadSourceKindsFor("cohesity")).toEqual(["cohesity-node"]);
    expect(workloadSourceKindsFor("pure")).toEqual(["pure-array"]);
    expect(ALL_WORKLOAD_SOURCE_KINDS).toHaveLength(11);
  });

  it("refuses a role a storage platform does not have", () => {
    expect(workloadPlatformHasRole("pure", "host")).toBe(true);
    expect(workloadPlatformHasRole("pure", "vm")).toBe(false);
    expect(workloadPlatformHasRole("cohesity", "container")).toBe(false);
    expect(() => workloadSourceKind("cohesity", "vm")).toThrow();
    expect(parseWorkloadSourceKind("pure-vm")).toBeNull();
  });

  it("splits the platforms into compute and storage families", () => {
    expect(isStoragePlatform("cohesity")).toBe(true);
    expect(isStoragePlatform("pure")).toBe(true);
    expect(isStoragePlatform("proxmox")).toBe(false);
    expect(isComputeWorkloadPlatform("unraid")).toBe(true);
    expect(isComputeWorkloadPlatform("pure")).toBe(false);
    expect(isWorkloadPlatform("cohesity")).toBe(true);
  });

  it("names the container role the way each platform does", () => {
    expect(workloadContainerNoun("truenas")).toBe("App");
    expect(workloadContainerNoun("unraid")).toBe("Container");
    expect(workloadContainerNoun("proxmox")).toBe("Container");
  });

  it("parses every kind back, and nothing else", () => {
    for (const kind of ALL_WORKLOAD_SOURCE_KINDS) {
      const parsed = parseWorkloadSourceKind(kind)!;
      expect(workloadSourceKind(parsed.platform, parsed.role)).toBe(kind);
    }
    expect(parseWorkloadSourceKind("vcenter-vm")).toBeNull();
    expect(parseWorkloadSourceKind(null)).toBeNull();
  });

  it("maps roles to asset types and platforms to labels", () => {
    expect(assetTypeForWorkloadRole("host", "unraid")).toBe("hypervisor");
    expect(assetTypeForWorkloadRole("host", "proxmox")).toBe("hypervisor");
    expect(assetTypeForWorkloadRole("host", "cohesity")).toBe("storage");
    expect(assetTypeForWorkloadRole("host", "pure")).toBe("storage");
    expect(workloadPlatformLabel("pure")).toBe("Pure Storage");
    expect(assetTypeForWorkloadRole("vm", "proxmox")).toBe("server");
    expect(assetTypeForWorkloadRole("container", "truenas")).toBe("container");
    expect(workloadPlatformLabel("truenas")).toBe("TrueNAS SCALE");
    expect(workloadPlatformLabel("proxmox")).toBe("Proxmox VE");
    expect(isWorkloadPlatform("unraid")).toBe(true);
    expect(isWorkloadPlatform("proxmox")).toBe(true);
    expect(isWorkloadPlatform("vcenter")).toBe(false);
    expect(isWorkloadPlatform(undefined)).toBe(false);
  });
});

describe("workload projection rules", () => {
  it("projects a host's identity off its own report", () => {
    const { projected } = projectAssetFromSources([{
      sourceKind: "truenas-host", inferred: false,
      observed: { hostname: "nas01", os: "TrueNAS SCALE", osVersion: "25.10.1", serial: "ABC123", manufacturer: "iXsystems", model: "TrueNAS Mini X", ip: "10.0.0.5" },
    }]);
    expect(projected.hostname).toBe("nas01");
    expect(projected.os).toBe("TrueNAS SCALE");
    expect(projected.osVersion).toBe("25.10.1");
    expect(projected.serialNumber).toBe("ABC123");
    expect(projected.model).toBe("TrueNAS Mini X");
    expect(projected.ipAddress).toBe("10.0.0.5");
  });

  it("refuses a placeholder board serial (rule 84)", () => {
    const { projected } = projectAssetFromSources([{
      sourceKind: "unraid-host", inferred: false,
      observed: { hostname: "tower", serial: "To Be Filled By O.E.M." },
    }]);
    expect(projected.serialNumber ?? null).toBeNull();
  });

  it("projects a container's image as its OS and leaves a shared address unset", () => {
    const { projected } = projectAssetFromSources([{
      sourceKind: "unraid-container", inferred: false,
      observed: { name: "plex", image: "lscr.io/linuxserver/plex:latest", ip: null },
    }]);
    expect(projected.hostname).toBe("plex");
    expect(projected.os).toBe("lscr.io/linuxserver/plex:latest");
    expect(projected.ipAddress ?? null).toBeNull();
  });
});

describe("workload integration filter", () => {
  const intg = (config: Record<string, unknown>) => ({ type: "unraid", config });

  it("filters VMs and containers on their own pairs; hosts never", () => {
    const cfg = intg({ vmExclude: ["test-*"], containerInclude: ["plex", "sonarr"] });
    expect(assetMatchesIntegrationFilter({ hostname: "test-vm1", learnedLocation: null, assetType: "server" }, cfg).included).toBe(false);
    expect(assetMatchesIntegrationFilter({ hostname: "prod-vm1", learnedLocation: null, assetType: "server" }, cfg).included).toBe(true);
    expect(assetMatchesIntegrationFilter({ hostname: "plex", learnedLocation: null, assetType: "container" }, cfg).included).toBe(true);
    expect(assetMatchesIntegrationFilter({ hostname: "radarr", learnedLocation: null, assetType: "container" }, cfg).included).toBe(false);
    expect(assetMatchesIntegrationFilter({ hostname: "test-host", learnedLocation: null, assetType: "hypervisor" }, cfg).included).toBe(true);
  });

  it("prefers the platform's name over the merged hostname", () => {
    const cfg = { type: "truenas", config: { vmInclude: ["win-*"] } };
    expect(assetMatchesIntegrationFilter(
      { hostname: "DESKTOP-ABC", vmName: "win-11", learnedLocation: null, assetType: "server" }, cfg,
    ).included).toBe(true);
  });
});

describe("reportableWorkloadIp", () => {
  it("keeps an operator bridge's address and drops Docker / libvirt plumbing and loopback", () => {
    expect(reportableWorkloadIp("br0", "192.0.2.10")).toBe("192.0.2.10");
    expect(reportableWorkloadIp("eno1", "192.0.2.11")).toBe("192.0.2.11");
    expect(reportableWorkloadIp("docker0", "172.17.0.1")).toBeNull();
    expect(reportableWorkloadIp("br-1a2b3c", "172.18.0.1")).toBeNull();
    expect(reportableWorkloadIp("vnet3", "192.0.2.12")).toBeNull();
    expect(reportableWorkloadIp("eno1", "169.254.1.1")).toBeNull();
    expect(reportableWorkloadIp("lo", "127.0.0.1")).toBeNull();
    expect(reportableWorkloadIp("eno1", null)).toBeNull();
    expect(reportableWorkloadIp("eno1", "2001:db8::10")).toBe("2001:db8::10");
    expect(reportableWorkloadIp("eno1", "fd12:3456::10")).toBe("fd12:3456::10");
    expect(reportableWorkloadIp("eno1", "fe80::1")).toBeNull();
    expect(reportableWorkloadIp("eno1", "::1")).toBeNull();
    expect(reportableWorkloadIp("docker0", "fd00:dead::1")).toBeNull();
    expect(reportableWorkloadIp("eno1", "0.0.0.0")).toBeNull();
  });
});

describe("workload automation fields (business rule 223)", () => {
  it("names VM + container kinds for state, container kinds alone for the update flag, never a host", () => {
    const state = workloadSourceKindsForField("workloadState");
    const update = workloadSourceKindsForField("containerUpdateAvailable");
    expect(state).toEqual(expect.arrayContaining(["unraid-vm", "unraid-container", "truenas-vm", "truenas-app", "proxmox-qemu", "proxmox-lxc"]));
    expect(update).toEqual(expect.arrayContaining(["unraid-container", "truenas-app", "proxmox-lxc"]));
    for (const k of [...state, ...update]) expect(parseWorkloadSourceKind(k)?.role).not.toBe("host");
    for (const k of update) expect(parseWorkloadSourceKind(k)?.role).toBe("container");
  });

  it("reads the state of a VM or container, and nothing else", () => {
    expect(workloadFieldValue("workloadState", { role: "container", state: "stopped" })).toBe("stopped");
    expect(workloadFieldValue("workloadState", { role: "vm", state: "paused" })).toBe("paused");
    expect(workloadFieldValue("workloadState", { role: "host", state: "running" })).toBeNull();
    expect(workloadFieldValue("workloadState", { role: "container", state: "EXITED" })).toBeNull();
    expect(workloadFieldValue("workloadState", null)).toBeNull();
    expect(workloadFieldValue("workloadState", "running")).toBeNull();
  });

  it("reads a container's update flag only when the platform answered", () => {
    expect(workloadFieldValue("containerUpdateAvailable", { role: "container", updateAvailable: true })).toBe(true);
    expect(workloadFieldValue("containerUpdateAvailable", { role: "container", updateAvailable: false })).toBe(false);
    expect(workloadFieldValue("containerUpdateAvailable", { role: "container", updateAvailable: null })).toBeNull();
    expect(workloadFieldValue("containerUpdateAvailable", { role: "vm", updateAvailable: true })).toBeNull();
  });
});
