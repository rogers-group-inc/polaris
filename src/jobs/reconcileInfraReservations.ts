/**
 * src/jobs/reconcileInfraReservations.ts
 *
 * Scheduled safety net: releases reservations held by managed FortiSwitches /
 * FortiAPs whose device is decommissioned or no longer present, and the
 * interface addresses of decommissioned FortiGates (business rule 40(l)), unlocks
 * the Interface rows of deleted gates (40(m)), and releases the DHCP reservations
 * of decommissioned assets (40(n)).
 *
 * The lifecycle hooks (Phase 2a controller cascade, Phase 2b stale-infra sweep,
 * the asset DELETE routes, the operator status change, and the auto-decommission
 * job) all release at the moment the device goes away. This job exists for the
 * cases those can't cover: a decommission that happened while the FortiGate was
 * unreachable, rows created before the release path existed, and any future code
 * path that decommissions a device without calling the hook. Without it, those
 * leak a claimed address — and, once auto-push lands, a real orphaned MAC→IP
 * binding on the gate.
 *
 * Every ~6 hours. Deliberately slow: nothing here is urgent, the hooks handle the
 * common cases immediately, and each pass is bounded so a large backlog drains
 * over several ticks rather than fanning out at the gates. Idempotent — a
 * released row stops matching.
 *
 * Import this module from src/app.ts to activate it.
 */

import {
  reconcileOrphanedInfraReservations,
  releaseDhcpReservationsOfDecommissionedAssets,
  releaseInterfaceIpsOfRetiredGates,
} from "../services/reservationService.js";
import { logger } from "../utils/logger.js";
import { defineJob } from "./_defineJob.js";

const INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

// Delayed first run: at boot the discovery integrations haven't necessarily
// synced yet, and "no managed device holds this address" is exactly the state a
// half-populated database is in. Waiting a few minutes keeps the weaker of the
// two release signals from firing on a cold start.
defineJob({
  name: "reconcileInfraReservations",
  intervalMs: INTERVAL_MS,
  firstRunDelayMs: 5 * 60 * 1000,
  run: async () => {
    const result = await reconcileOrphanedInfraReservations();
    if (result.released > 0 || result.failed > 0) {
      logger.info(result, "Reconciled orphaned managed-device reservations");
    }
    // Rule 40(l): interface addresses of decommissioned FortiGates — including
    // every one stranded before the decommission paths released them. Never
    // throws; logs its own count.
    await releaseInterfaceIpsOfRetiredGates({ reason: "reconcile: the gate is decommissioned" });
    // Rule 40(n): DHCP reservations of decommissioned assets — the backfill
    // for every decommission path that does not release them itself (directory
    // and workload sweeps, maintenance-ended decommissions). Never throws.
    const dhcp = await releaseDhcpReservationsOfDecommissionedAssets({
      reason: "reconcile: the asset is decommissioned",
      actor: "system",
    });
    if (dhcp.released > 0 || dhcp.failed > 0) {
      logger.info(dhcp, "Released DHCP reservations of decommissioned assets");
    }
  },
});
